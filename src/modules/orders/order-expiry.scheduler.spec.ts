import { describe, expect, it, vi } from 'vitest';
import { OrderExpiryScheduler } from './order-expiry.scheduler.js';

describe('OrderExpiryScheduler', () => {
  it('không chạy chồng khi lần quét trước chưa xong', async () => {
    let finish!: (count: number) => void;
    const ordersService = {
      cancelExpiredUnpaidOrders: vi
        .fn()
        .mockImplementationOnce(
          () => new Promise<number>((resolve) => (finish = resolve)),
        )
        .mockResolvedValue(0),
    };
    const scheduler = new OrderExpiryScheduler(ordersService as any);

    const first = scheduler.run();
    await scheduler.run();
    expect(ordersService.cancelExpiredUnpaidOrders).toHaveBeenCalledTimes(1);

    finish(0);
    await first;
    await scheduler.run();
    expect(ordersService.cancelExpiredUnpaidOrders).toHaveBeenCalledTimes(2);
  });

  it('nuốt lỗi để timer chạy tiếp ở lần sau', async () => {
    const ordersService = {
      cancelExpiredUnpaidOrders: vi
        .fn()
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce(0),
    };
    const scheduler = new OrderExpiryScheduler(ordersService as any);

    await expect(scheduler.run()).resolves.toBeUndefined();
    await scheduler.run();
    expect(ordersService.cancelExpiredUnpaidOrders).toHaveBeenCalledTimes(2);
  });
});
