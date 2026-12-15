import { describe, expect, it, vi } from 'vitest';
import { RedisThrottlerStorage } from './redis-throttler.storage.js';

describe('RedisThrottlerStorage', () => {
  const storageWith = (reply: number[]) => {
    const redis = { eval: vi.fn().mockResolvedValue(reply) };
    return { redis, storage: new RedisThrottlerStorage(redis as any) };
  };

  it('gửi ttl, limit, blockDuration và khoá riêng cho bộ đếm, cờ khoá', async () => {
    const { redis, storage } = storageWith([1, 60000, 0, 0]);

    await storage.increment('abc', 60000, 5, 300000);

    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      2,
      'throttler:abc:hits',
      'throttler:abc:block',
      60000,
      5,
      300000,
    );
  });

  it('đổi mili-giây sang giây, làm tròn lên', async () => {
    const { storage } = storageWith([3, 59001, 0, 0]);

    await expect(storage.increment('k', 60000, 5, 60000)).resolves.toEqual({
      totalHits: 3,
      timeToExpire: 60,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
  });

  it('báo bị khoá kèm thời gian khoá còn lại', async () => {
    const { storage } = storageWith([6, 0, 1, 299500]);

    await expect(storage.increment('k', 60000, 5, 300000)).resolves.toEqual({
      totalHits: 6,
      timeToExpire: 0,
      isBlocked: true,
      timeToBlockExpire: 300,
    });
  });
});
