import { describe, expect, it } from 'vitest';
import { couponStatusFilter, couponUsableFilter } from './coupon-status.js';
import { toCouponBoundary } from './coupon-dates.js';

// Kiểm tra điều kiện bằng cách so tay như MongoDB làm, đủ cho các toán tử dùng ở đây
const matchesDate = (value: Date, cond: Record<string, Date>) =>
  Object.entries(cond).every(([op, at]) => {
    switch (op) {
      case '$lte':
        return value <= at;
      case '$lt':
        return value < at;
      case '$gte':
        return value >= at;
      case '$gt':
        return value > at;
      default:
        throw new Error(op);
    }
  });

describe('coupon-status', () => {
  const endDate = toCouponBoundary('2026-12-31', 'end');

  it('mã còn hiệu lực đến hết mili-giây cuối của ngày kết thúc', () => {
    const filter = couponUsableFilter(endDate);
    expect(matchesDate(endDate, filter.endDate)).toBe(true);

    const oneMsLater = new Date(endDate.getTime() + 1);
    expect(
      matchesDate(endDate, couponUsableFilter(oneMsLater).endDate),
    ).toBe(false);
  });

  it('"đang chạy" của bộ lọc/thống kê chính là điều kiện áp mã', () => {
    const now = new Date('2026-12-17T03:00:00Z');
    expect(couponStatusFilter('running', now)).toEqual(couponUsableFilter(now));
  });

  it('"đã kết thúc" bắt đầu đúng sau mốc cuối, không chồng với "đang chạy"', () => {
    const ended = couponStatusFilter('ended', endDate) as {
      $or: [{ endDate: Record<string, Date> }];
    };
    expect(matchesDate(endDate, ended.$or[0].endDate)).toBe(false);
    const after = couponStatusFilter(
      'ended',
      new Date(endDate.getTime() + 1),
    ) as { $or: [{ endDate: Record<string, Date> }] };
    expect(matchesDate(endDate, after.$or[0].endDate)).toBe(true);
  });
});
