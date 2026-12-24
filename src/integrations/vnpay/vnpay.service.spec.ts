import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VnpayRefundRejectedError, VnpayService } from './vnpay.service.js';

const CONFIG: Record<string, string> = {
  VNPAY_TMN_CODE: 'TESTCODE',
  VNPAY_HASH_SECRET: 'test-secret',
  VNPAY_RETURN_URL: 'http://localhost:3000/checkout/result',
};

describe('VnpayService.getPaymentInfo', () => {
  const service = new VnpayService({
    get: (key: string, fallback?: string) => CONFIG[key] ?? fallback,
  } as any);
  const paramsOf = (expiresAt?: Date) =>
    Object.fromEntries(
      new URL(
        service.getPaymentInfo('ORD-1', 84999, '20260101233000', expiresAt)
          .checkoutUrl,
      ).searchParams,
    );

  it('gửi vnp_ExpireDate theo giờ Việt Nam và ký cả trường này', () => {
    // 17:00 UTC là 00:00 ngày hôm sau ở Việt Nam
    const params = paramsOf(new Date('2026-01-01T17:00:00Z'));

    expect(params.vnp_ExpireDate).toBe('20260102000000');
    expect(service.verifyResponse(params)).toBe(true);
    expect(
      service.verifyResponse({ ...params, vnp_ExpireDate: '20270102000000' }),
    ).toBe(false);
  });

  it('payment cũ không có hạn thì không gửi vnp_ExpireDate', () => {
    const params = paramsOf();

    expect(params).not.toHaveProperty('vnp_ExpireDate');
    expect(service.verifyResponse(params)).toBe(true);
  });
});

describe('VnpayService hoàn tiền', () => {
  const service = new VnpayService({
    get: (key: string, fallback?: string) => CONFIG[key] ?? fallback,
  } as any);
  const hmac = (data: string) =>
    createHmac('sha512', CONFIG.VNPAY_HASH_SECRET).update(data).digest('hex');
  const mockFetch = (body: string) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(body));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  afterEach(() => vi.unstubAllGlobals());

  const refund = (isPartial = false) =>
    service.refund({
      orderCode: 'ORD-1',
      amount: 84999,
      isPartial,
      transactionNo: 'TXN-1',
      transactionDate: '20260101120000',
      createdBy: 'admin',
    });

  // 94: VNPay đã nhận yêu cầu hoàn trước đó và đang xử lý
  it.each(['00', '94'])('mã %s: VNPay đã nhận hoàn tiền', async (code) => {
    mockFetch(JSON.stringify({ vnp_ResponseCode: code }));
    await expect(refund()).resolves.toEqual({ vnp_ResponseCode: code });
  });

  it.each([
    [false, '02'],
    [true, '03'],
  ])('hoàn một phần = %s thì gửi và ký loại %s', async (isPartial, type) => {
    const fetchMock = mockFetch(JSON.stringify({ vnp_ResponseCode: '00' }));
    await refund(isPartial);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.vnp_TransactionType).toBe(type);
    expect(body.vnp_Amount).toBe('8499900');
    expect(body.vnp_SecureHash).toBe(
      hmac(
        [
          body.vnp_RequestId,
          '2.1.0',
          'refund',
          'TESTCODE',
          type,
          'ORD-1',
          '8499900',
          'TXN-1',
          '20260101120000',
          'admin',
          body.vnp_CreateDate,
          body.vnp_IpAddr,
          body.vnp_OrderInfo,
        ].join('|'),
      ),
    );
  });

  it('hoàn một phần gặp mã 94: chưa rõ kết quả, phải truy vấn lại', async () => {
    mockFetch(JSON.stringify({ vnp_ResponseCode: '94' }));
    const error = await refund(true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(VnpayRefundRejectedError);
  });

  it.each(['02', '03', '91', '95', '97'])(
    'mã %s: chắc chắn chưa hoàn',
    async (code) => {
      mockFetch(JSON.stringify({ vnp_ResponseCode: code }));
      await expect(refund()).rejects.toBeInstanceOf(VnpayRefundRejectedError);
    },
  );

  it.each([
    ['mã 99', JSON.stringify({ vnp_ResponseCode: '99' })],
    ['mã lạ', JSON.stringify({ vnp_ResponseCode: '42' })],
    ['thiếu mã', '{}'],
    ['HTML', '<html>502</html>'],
  ])('%s: chưa rõ kết quả, không coi là bị từ chối', async (_name, body) => {
    mockFetch(body);
    const error = await refund().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(VnpayRefundRejectedError);
  });

  it('timeout: chưa rõ kết quả', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new DOMException('timeout', 'TimeoutError')),
    );
    const error = await refund().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(VnpayRefundRejectedError);
  });

  describe('queryRefund', () => {
    const answer = (overrides: Record<string, string> = {}) => {
      const r: Record<string, string> = {
        vnp_ResponseId: 'r1',
        vnp_Command: 'querydr',
        vnp_ResponseCode: '00',
        vnp_Message: 'OK',
        vnp_TmnCode: 'TESTCODE',
        vnp_TxnRef: 'ORD-1',
        vnp_Amount: '8499900',
        vnp_BankCode: 'NCB',
        vnp_PayDate: '20260101120100',
        vnp_TransactionNo: '123',
        vnp_TransactionType: '02',
        vnp_TransactionStatus: '05',
        vnp_OrderInfo: 'x',
        ...overrides,
      };
      // Không có khuyến mãi: hai trường cuối để trống
      return {
        ...r,
        vnp_SecureHash: hmac([...Object.values(r), '', ''].join('|')),
      };
    };
    const query = () => service.queryRefund('ORD-1', '20260101120000');

    it('ký request đúng thứ tự VNPay quy định', async () => {
      const fetchMock = mockFetch(JSON.stringify(answer()));
      await query();
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.vnp_SecureHash).toBe(
        hmac(
          [
            body.vnp_RequestId,
            '2.1.0',
            'querydr',
            'TESTCODE',
            'ORD-1',
            '20260101120000',
            body.vnp_CreateDate,
            body.vnp_IpAddr,
            body.vnp_OrderInfo,
          ].join('|'),
        ),
      );
    });

    it.each([
      ['02', '00', 'REFUNDED'],
      ['02', '05', 'REFUNDED'],
      ['02', '06', 'REFUNDED'],
      ['02', '09', 'NOT_REFUNDED'],
      ['01', '00', 'NOT_REFUNDED'],
      ['02', '02', 'UNKNOWN'],
      ['03', '00', 'UNKNOWN'],
      ['01', '07', 'UNKNOWN'],
    ])('loại %s, trạng thái %s: %s', async (type, status, state) => {
      mockFetch(
        JSON.stringify(
          answer({ vnp_TransactionType: type, vnp_TransactionStatus: status }),
        ),
      );
      expect((await query()).state).toBe(state);
    });

    it.each([
      // answer() trả vnp_Amount = 84999
      ['03', '05', 84999, 99999, 'REFUNDED'],
      ['03', '05', 50000, 84999, 'REFUNDED'],
      ['03', '09', 50000, 84999, 'NOT_REFUNDED'],
      ['03', '05', 50000, 60000, 'UNKNOWN'],
      ['02', '00', 50000, 84999, 'REFUNDED'],
      ['01', '00', 50000, 84999, 'NOT_REFUNDED'],
    ])(
      'hoàn một phần: loại %s, trạng thái %s, hoàn %s trên %s: %s',
      async (type, status, refundAmount, paidAmount, state) => {
        mockFetch(
          JSON.stringify(
            answer({
              vnp_TransactionType: type,
              vnp_TransactionStatus: status,
            }),
          ),
        );
        const result = await service.queryRefund(
          'ORD-1',
          '20260101120000',
          { refundAmount, paidAmount },
        );
        expect(result.state).toBe(state);
      },
    );

    it('sai chữ ký, sai đơn hoặc VNPay báo lỗi thì không kết luận', async () => {
      const forged = { ...answer(), vnp_TransactionType: '01' };
      for (const body of [
        forged,
        answer({ vnp_TxnRef: 'ORD-2' }),
        answer({ vnp_ResponseCode: '91' }),
      ]) {
        mockFetch(JSON.stringify(body));
        expect((await query()).state).toBe('UNKNOWN');
      }
    });
  });
});
