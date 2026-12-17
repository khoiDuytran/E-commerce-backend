import { describe, expect, it, vi } from 'vitest';
import { CacheService } from './cache.service.js';

const makeRedis = (overrides: Record<string, unknown> = {}) => ({
  status: 'ready',
  get: vi.fn().mockResolvedValue(null),
  set: vi.fn().mockResolvedValue('OK'),
  ...overrides,
});

describe('CacheService', () => {
  it('không có Redis thì luôn tính trực tiếp', async () => {
    const service = new CacheService(null);
    const load = vi.fn().mockResolvedValue({ a: 1 });

    await expect(service.getOrSet('k', 30, load)).resolves.toEqual({ a: 1 });
    await service.getOrSet('k', 30, load);

    expect(load).toHaveBeenCalledTimes(2);
  });

  it('Redis đang mất kết nối thì tính trực tiếp, không gửi lệnh để khỏi treo request', async () => {
    const redis = makeRedis({ status: 'reconnecting' });
    const service = new CacheService(redis as any);
    const load = vi.fn().mockResolvedValue(1);

    await expect(service.getOrSet('k', 30, load)).resolves.toBe(1);

    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('có trong cache thì trả giá trị đã lưu, không tính lại', async () => {
    const redis = makeRedis({
      get: vi.fn().mockResolvedValue(JSON.stringify({ revenue: 100 })),
    });
    const service = new CacheService(redis as any);
    const load = vi.fn();

    await expect(service.getOrSet('dashboard:stats', 30, load)).resolves.toEqual(
      { revenue: 100 },
    );

    expect(redis.get).toHaveBeenCalledWith('cache:dashboard:stats');
    expect(load).not.toHaveBeenCalled();
  });

  it('chưa có thì tính rồi lưu với TTL', async () => {
    const redis = makeRedis();
    const service = new CacheService(redis as any);

    await service.getOrSet('orders:stats', 30, async () => ({ total: 5 }));

    expect(redis.set).toHaveBeenCalledWith(
      'cache:orders:stats',
      JSON.stringify({ total: 5 }),
      'EX',
      30,
    );
  });

  it('lưu giá trị đã serialize như response JSON (Date thành chuỗi)', async () => {
    const redis = makeRedis();
    const service = new CacheService(redis as any);
    const at = new Date('2026-12-17T00:00:00.000Z');

    await service.getOrSet('k', 30, async () => ({ at }));

    expect(redis.set.mock.calls[0][1]).toBe(
      '{"at":"2026-12-17T00:00:00.000Z"}',
    );
  });

  it('đọc cache lỗi thì vẫn tính và trả kết quả', async () => {
    const redis = makeRedis({
      get: vi.fn().mockRejectedValue(new Error('timeout')),
    });
    const service = new CacheService(redis as any);

    await expect(service.getOrSet('k', 30, async () => 7)).resolves.toBe(7);
  });

  it('ghi cache lỗi thì vẫn trả kết quả', async () => {
    const redis = makeRedis({
      set: vi.fn().mockRejectedValue(new Error('OOM')),
    });
    const service = new CacheService(redis as any);

    await expect(service.getOrSet('k', 30, async () => 7)).resolves.toBe(7);
  });

  it('nhiều request cùng khoá lúc chưa có cache chỉ tính một lần', async () => {
    const redis = makeRedis();
    const service = new CacheService(redis as any);
    let resolveLoad!: (value: number) => void;
    const load = vi.fn(
      () => new Promise<number>((resolve) => (resolveLoad = resolve)),
    );

    const calls = [1, 2, 3].map(() => service.getOrSet('k', 30, load));
    // Chờ lần đọc Redis của request đầu xong để load được gọi
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    resolveLoad(42);

    await expect(Promise.all(calls)).resolves.toEqual([42, 42, 42]);
    expect(load).toHaveBeenCalledOnce();
    expect(redis.get).toHaveBeenCalledOnce();
  });

  it('single-flight vẫn chạy khi không có Redis, và tính lại sau khi lần trước xong', async () => {
    const service = new CacheService(null);
    const load = vi.fn().mockResolvedValue(1);

    await Promise.all([1, 2, 3].map(() => service.getOrSet('k', 30, load)));
    expect(load).toHaveBeenCalledOnce();

    await service.getOrSet('k', 30, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('tính lỗi thì báo lỗi cho mọi request đang chờ và lần sau tính lại', async () => {
    const service = new CacheService(makeRedis() as any);
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce(5);

    const calls = [1, 2].map(() => service.getOrSet('k', 30, load));
    await expect(Promise.all(calls)).rejects.toThrow('db down');

    await expect(service.getOrSet('k', 30, load)).resolves.toBe(5);
  });

  it('khoá khác nhau không chờ nhau', async () => {
    const service = new CacheService(null);
    const load = vi.fn().mockResolvedValue(1);

    await Promise.all([
      service.getOrSet('a', 30, load),
      service.getOrSet('b', 30, load),
    ]);

    expect(load).toHaveBeenCalledTimes(2);
  });
});
