import { describe, expect, it } from 'vitest';
import { VnpayService } from './vnpay.service.js';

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
