import { Module } from '@nestjs/common';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { UsersModule } from '../modules/users/users.module.js';
import { JwtModule } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { LocalStrategy } from './passport/local.strategy.js';
import { JwtStrategy } from './passport/jwt.strategy.js';
import { RefreshTokensModule } from '../modules/refresh-tokens/refresh-tokens.module.js';
import { parseDurationToMs } from '../helpers/utils.js';
import { ThrottlerModule } from '@nestjs/throttler';
import {
  DEFAULT_AUTH_THROTTLE,
  THROTTLE_ERROR_MESSAGE,
} from './auth-throttle.js';
import { REDIS_CLIENT, type RedisClient } from '../core/redis/redis.module.js';
import { RedisThrottlerStorage } from '../core/redis/redis-throttler.storage.js';

@Module({
  imports: [
    UsersModule,
    // Có Redis thì bộ đếm dùng chung cho mọi instance; không có thì lưu trong
    // bộ nhớ, chỉ đúng khi chạy 1 instance
    ThrottlerModule.forRootAsync({
      inject: [REDIS_CLIENT],
      useFactory: (redis: RedisClient) => ({
        throttlers: [{ name: 'default', ...DEFAULT_AUTH_THROTTLE }],
        errorMessage: THROTTLE_ERROR_MESSAGE,
        storage: redis ? new RedisThrottlerStorage(redis) : undefined,
      }),
    }),
    RefreshTokensModule,
    JwtModule.registerAsync({
      useFactory: async (configService: ConfigService) => ({
        global: true,
        secret: configService.get<string>('JWT_SECRET'),
        signOptions: {
          // expiresIn dạng số được tính bằng giây
          expiresIn: Math.floor(
            parseDurationToMs(
              configService.get<string>('JWT_ACCESS_TOKEN_EXPIRED', '30m'),
            ) / 1000,
          ),
        },
      }),
      inject: [ConfigService],
    }),
    PassportModule.register({ defaultStrategy: 'local' }),
  ],
  controllers: [AuthController],
  providers: [AuthService, LocalStrategy, JwtStrategy],
})
export class AuthModule {}
