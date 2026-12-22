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
  transactionNo: string;
  transactionDate: string; // vnp_CreateDate của request pay gốc (không phải vnp_PayDate)
  createdBy: string;
}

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

  /** Hoàn toàn bộ giao dịch qua merchant API. Throw nếu VNPay không chấp nhận. */
  async refund(input: VnpayRefundInput): Promise<Record<string, unknown>> {
    if (!input.transactionNo) {
      throw new Error('Thiếu mã giao dịch VNPay (vnp_TransactionNo)');
    }
    if (!/^\d{14}$/.test(input.transactionDate)) {
      throw new Error(
        `vnp_TransactionDate không hợp lệ: "${input.transactionDate}"`,
      );
    }
    const now = this.formatDate(new Date());
    const params = {
      vnp_RequestId: randomBytes(16).toString('hex'),
      vnp_Version: '2.1.0',
      vnp_Command: 'refund',
      vnp_TmnCode: this.requiredConfig('VNPAY_TMN_CODE'),
      vnp_TransactionType: '02', // 02: hoàn toàn phần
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

    const response = await fetch(
      this.configService.get<string>(
        'VNPAY_API_URL',
        'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      ),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...params,
          vnp_SecureHash: this.sign(signingData),
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    // VNPay có thể trả HTML khi lỗi hệ thống hoặc sai URL: giữ lại nội dung để biết lỗi gốc
    const text = await response.text();
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error(
        `VNPay trả phản hồi không hợp lệ (HTTP ${response.status}): ${text.slice(0, 200)}`,
      );
    }
    if (result.vnp_ResponseCode !== '00') {
      throw new Error(
        `VNPay từ chối hoàn tiền: ${String(result.vnp_ResponseCode)} ${String(result.vnp_Message ?? '')}`,
      );
    }
    return result;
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
