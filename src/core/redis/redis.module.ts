import {
  Global,
  Inject,
  Logger,
  Module,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';

/** Client Redis dùng chung, hoặc null khi không cấu hình REDIS_URL */
export const REDIS_CLIENT = Symbol('REDIS_CLIENT');
export type RedisClient = Redis | null;

const logger = new Logger('Redis');

/**
 * Tạo client từ REDIS_URL, hoặc null khi không cấu hình.
 * Throw khi chạy nhiều worker PM2 mà thiếu Redis.
 */
export function createRedisClient(
  url: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RedisClient {
  // PM2 cluster mode truyền exec_mode và instances cho từng worker
  const multiInstance =
    env.exec_mode === 'cluster_mode' && env.instances !== '1';
  if (!url && multiInstance) {
    // Không có Redis mà chạy nhiều worker thì rate limit và Socket.IO sai
    // mà không báo lỗi gì: dừng hẳn để người deploy biết
    throw new Error(
      'Chạy nhiều instance (PM2 cluster) bắt buộc phải cấu hình REDIS_URL',
    );
  }
  if (!url) {
    logger.warn(
      'Chưa cấu hình REDIS_URL: rate limit, Socket.IO và mail chạy trong bộ nhớ (chỉ hợp với 1 instance)',
    );
    return null;
  }
  // Lệnh lỗi sau vài lần thử thay vì treo request khi Redis mất kết nối
  const client = new Redis(url, { maxRetriesPerRequest: 3 });
  // Không có listener thì ioredis in "Unhandled error event" mỗi lần thử lại
  client.on('error', (error) =>
    logger.error(`Lỗi kết nối Redis: ${error.message}`),
  );
  return client;
}

/**
 * Redis là tuỳ chọn. Có REDIS_URL thì rate limit, Socket.IO và hàng đợi mail
 * dùng Redis để chạy được nhiều instance. Không có thì các phần đó chạy trong
 * bộ nhớ, chỉ đúng khi chạy 1 instance.
 */
@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (configService: ConfigService) =>
        createRedisClient(configService.get<string>('REDIS_URL')),
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: RedisClient) {}

  async onApplicationShutdown() {
    await this.redis?.quit();
  }
}
