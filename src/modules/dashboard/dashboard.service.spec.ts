import { describe, expect, it } from 'vitest';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { toStatusDistribution } from './dashboard.service.js';

describe('toStatusDistribution', () => {
  it('xếp theo thứ tự vòng đời của OrderStatus, không theo thứ tự $group trả về', () => {
    const result = toStatusDistribution({
      [OrderStatus.REFUNDED]: 3,
      [OrderStatus.CANCELLED]: 2,
      [OrderStatus.PENDING]: 5,
      [OrderStatus.DELIVERED]: 9,
      [OrderStatus.CONFIRMED]: 1,
    });

    expect(result).toEqual([
      { status: OrderStatus.PENDING, count: 5 },
      { status: OrderStatus.CONFIRMED, count: 1 },
      { status: OrderStatus.DELIVERED, count: 9 },
      { status: OrderStatus.CANCELLED, count: 2 },
      { status: OrderStatus.REFUNDED, count: 3 },
    ]);
  });

  it('cùng dữ liệu thì cùng thứ tự dù đầu vào đổi chỗ', () => {
    const a = toStatusDistribution({
      [OrderStatus.SHIPPING]: 1,
      [OrderStatus.PENDING]: 2,
    });
    const b = toStatusDistribution({
      [OrderStatus.PENDING]: 2,
      [OrderStatus.SHIPPING]: 1,
    });

    expect(a).toEqual(b);
  });

  it('giữ trạng thái lạ của dữ liệu cũ, xếp cuối theo tên', () => {
    const result = toStatusDistribution({
      ZZZ_LEGACY: 1,
      AAA_LEGACY: 4,
      [OrderStatus.DELIVERED]: 2,
    });

    expect(result.map((row) => row.status)).toEqual([
      OrderStatus.DELIVERED,
      'AAA_LEGACY',
      'ZZZ_LEGACY',
    ]);
  });

  it('không có đơn thì trả mảng rỗng', () => {
    expect(toStatusDistribution({})).toEqual([]);
  });
});
