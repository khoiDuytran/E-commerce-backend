import { Inject, Injectable, Logger } from '@nestjs/common';
import { REDIS_CLIENT, type RedisClient } from '../redis/redis.module.js';

const KEY_PREFIX = 'cache:';

/**
 * Cache kết quả tính toán tốn kém (như thống kê dashboard) trong Redis, dùng
 * chung cho mọi instance. Giá trị lưu dạng JSON nên chỉ dùng cho dữ liệu trả
 * thẳng ra API: Date thành chuỗi, document Mongoose thành object thường, đúng
 * như khi Express serialize response.
 *
 * - Không có Redis, hoặc Redis đang mất kết nối: tính trực tiếp, không cache.
 * - Lỗi Redis không làm hỏng request: ghi log rồi tính trực tiếp.
 * - Nhiều request cùng khoá trong một instance chỉ tính một lần (single-flight),
 *   kể cả khi không có Redis, để lúc cache hết hạn database không bị dồn tải.
 */
@Injectable()
export class CacheService {
  private readonly logger = new Logger(CacheService.name);
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(@Inject(REDIS_CLIENT) private readonly redis: RedisClient) {}

  async getOrSet<T>(
    key: string,
    ttlSeconds: number,
    load: () => Promise<T>,
  ): Promise<T> {
    const fullKey = `${KEY_PREFIX}${key}`;
    const pending = this.inflight.get(fullKey);
    if (pending) return pending as Promise<T>;

    const task = this.readThrough(fullKey, ttlSeconds, load).finally(() =>
      this.inflight.delete(fullKey),
    );
    this.inflight.set(fullKey, task);
    return task;
  }

  private async readThrough<T>(
    key: string,
    ttlSeconds: number,
    load: () => Promise<T>,
  ): Promise<T> {
    // Không chờ Redis kết nối lại: lệnh sẽ nằm trong hàng đợi và làm request treo
    const redis = this.redis?.status === 'ready' ? this.redis : null;
    if (!redis) return load();

    try {
      const cached = await redis.get(key);
      if (cached !== null) return JSON.parse(cached) as T;
    } catch (error) {
      this.logger.warn(
        `Không đọc được cache ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const value = await load();
    try {
      await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    } catch (error) {
      this.logger.warn(
        `Không ghi được cache ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return value;
  }
}
