import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { assertCouponPeriod, toCouponBoundary } from './coupon-dates.js';

describe('toCouponBoundary', () => {
  it('ngày bắt đầu là 00:00 giờ Việt Nam', () => {
    expect(toCouponBoundary('2026-12-31', 'start')).toEqual(
      new Date('2026-12-30T17:00:00.000Z'),
    );
    expect(toCouponBoundary('2026/12/31', 'start')).toEqual(
      new Date('2026-12-30T17:00:00.000Z'),
    );
  });

  it('ngày kết thúc dùng được hết ngày theo giờ Việt Nam', () => {
    expect(toCouponBoundary('2026-12-31', 'end')).toEqual(
      new Date('2026-12-31T16:59:59.999Z'),
    );
  });

  it('giữ nguyên thời điểm khi có kèm giờ', () => {
    expect(toCouponBoundary('2026-12-31T10:00:00Z', 'end')).toEqual(
      new Date('2026-12-31T10:00:00Z'),
    );
  });

  it('báo 400 với ngày không có thật', () => {
    expect(() => toCouponBoundary('2026-02-31', 'end')).toThrow(
      BadRequestException,
    );
  });

  it('kết thúc trước bắt đầu thì báo 400, cùng một ngày thì hợp lệ', () => {
    const day = '2026-12-31';
    expect(() =>
      assertCouponPeriod(
        toCouponBoundary(day, 'start'),
        toCouponBoundary(day, 'end'),
      ),
    ).not.toThrow();
    expect(() =>
      assertCouponPeriod(
        toCouponBoundary('2027-01-01', 'start'),
        toCouponBoundary(day, 'end'),
      ),
    ).toThrow(BadRequestException);
  });
});
