import { describe, expect, it } from 'vitest';
import { createRedisClient } from './redis.module.js';

describe('createRedisClient', () => {
  it('không có REDIS_URL khi chạy 1 process thì trả null (chạy trong bộ nhớ)', () => {
    expect(createRedisClient(undefined, {})).toBeNull();
  });

  it('PM2 cluster 1 worker không có REDIS_URL vẫn chạy được', () => {
    expect(
      createRedisClient(undefined, {
        exec_mode: 'cluster_mode',
        instances: '1',
      }),
    ).toBeNull();
  });

  it('PM2 cluster nhiều worker mà thiếu REDIS_URL thì dừng khởi động', () => {
    for (const instances of ['2', 'max', '0']) {
      expect(() =>
        createRedisClient(undefined, { exec_mode: 'cluster_mode', instances }),
      ).toThrow('bắt buộc phải cấu hình REDIS_URL');
    }
  });
});
