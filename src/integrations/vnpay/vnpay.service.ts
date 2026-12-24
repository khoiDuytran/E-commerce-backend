import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface VnpayPaymentInfo {
  checkoutUrl: string;
  orderCode: string;
  amount: number;
}

export interface VnpayRefundInput {
  orderCode: string;
  amount: number;
  isPartial: boolean; // hoàn ít hơn số tiền đã thanh toán
  transactionNo: string;
  transactionDate: string; // vnp_CreateDate của request pay gốc (không phải vnp_PayDate)
  createdBy: string;
}

/**
 * Chắc chắn VNPay không hoàn tiền: dữ liệu sai nên chưa gửi, hoặc VNPay từ chối
 * rõ ràng. Mọi lỗi khác (timeout, mất mạng, phản hồi hỏng) đều phải coi là chưa
 * biết kết quả, vì tiền có thể đã được hoàn.
 */
export class VnpayRefundRejectedError extends Error {}

/** Kết quả hỏi VNPay: giao dịch đã có hoàn tiền chưa */
export interface VnpayRefundQueryResult {
  state: 'REFUNDED' | 'NOT_REFUNDED' | 'UNKNOWN';
  response: Record<string, unknown>;
}

// Mã VNPay từ chối yêu cầu hoàn: 02 sai TmnCode, 03 sai định dạng, 91 không thấy
// giao dịch, 95 giao dịch gốc không thành công, 97 sai chữ ký
const REFUND_REJECTED_CODES = ['02', '03', '91', '95', '97'];
// 00: đã nhận yêu cầu
const REFUND_ACCEPTED_CODE = '00';
// 94: đã có yêu cầu hoàn trước đó và VNPay đang xử lý. Hoàn toàn phần thì yêu cầu
// trước cũng trả đủ tiền nên coi là đã nhận. Hoàn một phần thì chưa chắc cùng số
// tiền (có thể do thao tác tay trên cổng VNPay) nên phải truy vấn lại
const REFUND_DUPLICATE_CODE = '94';
// Trạng thái giao dịch hoàn khi truy vấn: 00 thành công, 05 VNPay đang xử lý,
// 06 đã gửi sang ngân hàng
const REFUND_IN_PROGRESS_STATUSES = ['00', '05', '06'];

@Injectable()
export class VnpayService {
  constructor(private readonly configService: ConfigService) {}

  /** Giá trị vnp_CreateDate cho một lượt thanh toán mới, cần lưu lại để hoàn tiền */
  newCreateDate(): string {
    return this.formatDate(new Date());
  }

  /**
   * createDate phải là giá trị đã lưu của lượt thanh toán, để mọi link cấp
   * cho cùng một lượt đều có cùng vnp_CreateDate mà API hoàn tiền yêu cầu.
   * expiresAt là hạn thanh toán đã lưu, để VNPay từ chối link quá hạn thay vì
   * nhận tiền cho đơn đã tự huỷ. Payment cũ không có hạn thì không gửi.
   */
  getPaymentInfo(
    orderCode: string,
    amount: number,
    createDate: string,
    expiresAt?: Date,
  ): VnpayPaymentInfo {
    const params = this.buildPaymentParams(
      orderCode,
      amount,
      createDate,
      expiresAt,
    );
    const query = this.buildQuery(params); // đã encode, sort
    const secureHash = this.sign(query); // ký đúng chuỗi này
    return {
      checkoutUrl: `${this.getPaymentUrl()}?${query}&vnp_SecureHash=${secureHash}`,
      orderCode,
      amount,
    };
  }

  verifyResponse(query: Record<string, string>): boolean {
    const receivedHash = query.vnp_SecureHash;
    if (!receivedHash) return false;

    const signingQuery = this.buildQuery(
      Object.fromEntries(
        Object.entries(query).filter(
          ([key]) => key !== 'vnp_SecureHash' && key !== 'vnp_SecureHashType',
        ),
      ),
    );
    const expected = Buffer.from(this.sign(signingQuery), 'utf8');
    const received = Buffer.from(receivedHash.toLowerCase(), 'utf8');
    return (
      expected.length === received.length && timingSafeEqual(expected, received)
    );
  }

  /**
   * Hoàn toàn bộ hoặc một phần giao dịch qua merchant API.
   * Throw VnpayRefundRejectedError khi chắc chắn không hoàn; lỗi khác nghĩa là
   * chưa biết kết quả, phải gọi queryRefund trước khi hoàn lại.
   */
  async refund(input: VnpayRefundInput): Promise<Record<string, unknown>> {
    if (!input.transactionNo) {
      throw new VnpayRefundRejectedError(
        'Thiếu mã giao dịch VNPay (vnp_TransactionNo)',
      );
    }
    if (!/^\d{14}$/.test(input.transactionDate)) {
      throw new VnpayRefundRejectedError(
        `vnp_TransactionDate không hợp lệ: "${input.transactionDate}"`,
      );
    }
    const now = this.formatDate(new Date());
    const params = {
      vnp_RequestId: randomBytes(16).toString('hex'),
      vnp_Version: '2.1.0',
      vnp_Command: 'refund',
      vnp_TmnCode: this.requiredConfig('VNPAY_TMN_CODE'),
      vnp_TransactionType: input.isPartial ? '03' : '02', // 02: toàn phần, 03: một phần
      vnp_TxnRef: input.orderCode,
      vnp_Amount: String(Math.round(input.amount * 100)),
      vnp_TransactionNo: input.transactionNo,
      vnp_TransactionDate: input.transactionDate,
      vnp_CreateBy: input.createdBy,
      vnp_CreateDate: now,
      vnp_IpAddr: this.configService.get<string>('VNPAY_IP_ADDR', '127.0.0.1'),
      vnp_OrderInfo: `Hoan tien don hang ${input.orderCode}`,
    };
    // Thứ tự trường ký do VNPay quy định, khác với thứ tự của URL thanh toán
    const signingData = [
      params.vnp_RequestId,
      params.vnp_Version,
      params.vnp_Command,
      params.vnp_TmnCode,
      params.vnp_TransactionType,
      params.vnp_TxnRef,
      params.vnp_Amount,
      params.vnp_TransactionNo,
      params.vnp_TransactionDate,
      params.vnp_CreateBy,
      params.vnp_CreateDate,
      params.vnp_IpAddr,
      params.vnp_OrderInfo,
    ].join('|');

    const result = await this.callMerchantApi({
      ...params,
      vnp_SecureHash: this.sign(signingData),
    });
    const code = String(result.vnp_ResponseCode);
    if (
      code === REFUND_ACCEPTED_CODE ||
      (code === REFUND_DUPLICATE_CODE && !input.isPartial)
    ) {
      return result;
    }

    const message = `${code} ${String(result.vnp_Message ?? '')}`;
    if (REFUND_REJECTED_CODES.includes(code)) {
      throw new VnpayRefundRejectedError(`VNPay từ chối hoàn tiền: ${message}`);
    }
    throw new Error(`VNPay chưa xác nhận kết quả hoàn tiền: ${message}`);
  }

  /**
   * Hỏi VNPay giao dịch đã được hoàn chưa (querydr). Chỉ kết luận khi phản hồi
   * đúng chữ ký, đúng đơn và rõ nghĩa; còn lại trả UNKNOWN.
   * Chỉ truyền partial khi hệ thống đã gửi một yêu cầu hoàn một phần chưa rõ kết
   * quả; bỏ trống khi yêu cầu đó là hoàn toàn phần.
   */
  async queryRefund(
    orderCode: string,
    transactionDate: string,
    partial?: { refundAmount: number; paidAmount: number },
  ): Promise<VnpayRefundQueryResult> {
    const params = {
      vnp_RequestId: randomBytes(16).toString('hex'),
      vnp_Version: '2.1.0',
      vnp_Command: 'querydr',
      vnp_TmnCode: this.requiredConfig('VNPAY_TMN_CODE'),
      vnp_TxnRef: orderCode,
      vnp_TransactionDate: transactionDate,
      vnp_CreateDate: this.formatDate(new Date()),
      vnp_IpAddr: this.configService.get<string>('VNPAY_IP_ADDR', '127.0.0.1'),
      vnp_OrderInfo: `Truy van hoan tien don hang ${orderCode}`,
    };
    // Thứ tự khai báo ở trên cũng là thứ tự ký VNPay quy định cho querydr
    const response = await this.callMerchantApi({
      ...params,
      vnp_SecureHash: this.sign(Object.values(params).join('|')),
    });

    const trusted =
      this.verifyQueryResponse(response) &&
      response.vnp_ResponseCode === '00' &&
      response.vnp_TxnRef === orderCode;
    if (!trusted) return { state: 'UNKNOWN', response };

    const type = String(response.vnp_TransactionType);
    const status = String(response.vnp_TransactionStatus);
    // 02: hoàn toàn phần, khách đã nhận lại đủ tiền nên không được hoàn thêm.
    // 03: hoàn một phần. Tài liệu VNPay ghi vnp_Amount của querydr là số tiền thanh
    // toán gốc, nên nhận cả số gốc lẫn số đã yêu cầu hoàn. Số khác, hoặc hệ thống
    // không yêu cầu hoàn một phần, là do thao tác tay trên cổng VNPay: để UNKNOWN
    const isOurPartialRefund =
      type === '03' &&
      partial !== undefined &&
      [partial.refundAmount, partial.paidAmount].some(
        (amount) =>
          String(response.vnp_Amount) === String(Math.round(amount * 100)),
      );
    if (type === '02' || isOurPartialRefund) {
      if (REFUND_IN_PROGRESS_STATUSES.includes(status)) {
        return { state: 'REFUNDED', response };
      }
      // 09: giao dịch hoàn bị từ chối
      if (status === '09') return { state: 'NOT_REFUNDED', response };
    }
    // 01: vẫn chỉ có giao dịch thanh toán gốc
    if (type === '01' && status === '00') {
      return { state: 'NOT_REFUNDED', response };
    }
    return { state: 'UNKNOWN', response };
  }

  private verifyQueryResponse(response: Record<string, unknown>): boolean {
    const signingData = [
      'vnp_ResponseId',
      'vnp_Command',
      'vnp_ResponseCode',
      'vnp_Message',
      'vnp_TmnCode',
      'vnp_TxnRef',
      'vnp_Amount',
      'vnp_BankCode',
      'vnp_PayDate',
      'vnp_TransactionNo',
      'vnp_TransactionType',
      'vnp_TransactionStatus',
      'vnp_OrderInfo',
      'vnp_PromotionCode',
      'vnp_PromotionAmount',
    ]
      .map((field) => response[field] ?? '')
      .join('|');
    const expected = Buffer.from(this.sign(signingData), 'utf8');
    const received = Buffer.from(String(response.vnp_SecureHash ?? ''), 'utf8');
    return (
      expected.length === received.length && timingSafeEqual(expected, received)
    );
  }

  /** Gọi merchant API (hoàn tiền, truy vấn). Throw khi không có phản hồi JSON. */
  private async callMerchantApi(
    body: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(
      this.configService.get<string>(
        'VNPAY_API_URL',
        'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      ),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      },
    );
    // VNPay có thể trả HTML khi lỗi hệ thống hoặc sai URL: giữ lại nội dung để biết lỗi gốc
    const text = await response.text();
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(
        `VNPay trả phản hồi không hợp lệ (HTTP ${response.status}): ${text.slice(0, 200)}`,
      );
    }
  }

  private buildPaymentParams(
    orderCode: string,
    amount: number,
    createDate: string,
    expiresAt?: Date,
  ) {
    return {
      vnp_Version: '2.1.0',
      vnp_Command: 'pay',
      vnp_TmnCode: this.requiredConfig('VNPAY_TMN_CODE'),
      vnp_Amount: String(Math.round(amount * 100)),
      vnp_CreateDate: createDate,
      ...(expiresAt && { vnp_ExpireDate: this.formatDate(expiresAt) }),
      vnp_CurrCode: 'VND',
      vnp_IpAddr: this.configService.get<string>('VNPAY_IP_ADDR', '127.0.0.1'),
      vnp_Locale: 'vn',
      vnp_OrderInfo: `Thanh toan don hang ${orderCode}`,
      vnp_OrderType: 'other',
      vnp_ReturnUrl: this.requiredConfig('VNPAY_RETURN_URL'),
      vnp_TxnRef: orderCode,
    };
  }

  private buildQuery(params: Record<string, string>): string {
    return Object.keys(params)
      .sort()
      .map((key) => `${this.encode(key)}=${this.encode(params[key])}`)
      .join('&');
  }

  private encode(value: string): string {
    return encodeURIComponent(value).replace(/%20/g, '+');
  }

  private sign(query: string): string {
    return createHmac('sha512', this.requiredConfig('VNPAY_HASH_SECRET'))
      .update(query, 'utf8')
      .digest('hex');
  }

  private getPaymentUrl(): string {
    return this.configService.get<string>(
      'VNPAY_PAYMENT_URL',
      'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
    );
  }

  private requiredConfig(key: string): string {
    const value = this.configService.get<string>(key);
    if (!value) throw new Error(`${key} chưa được cấu hình`);
    return value;
  }

  private formatDate(date: Date): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)!.value;
    return `${get('year')}${get('month')}${get('day')}${get('hour')}${get('minute')}${get('second')}`;
  }
}
