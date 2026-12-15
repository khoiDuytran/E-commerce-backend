import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';

// @nestjs/throttler không export kiểu này ra ngoài
type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

const KEY_PREFIX = 'throttler:';

/**
 * Đếm theo cửa sổ cố định, chạy nguyên tử trong Redis.
 * KEYS[1]: số lượt trong cửa sổ, KEYS[2]: cờ đang bị khoá.
 * ARGV: ttl (ms), limit, blockDuration (ms).
 * Trả về { totalHits, msToExpire, isBlocked, msToBlockExpire }.
 * Vượt limit thì đặt khoá blockDuration và xoá bộ đếm, để hết khoá thì đếm lại
 * từ đầu như storage trong bộ nhớ của @nestjs/throttler.
 */
const INCREMENT_SCRIPT = `
local blockTtl = redis.call('PTTL', KEYS[2])
if blockTtl > 0 then
  local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
  return {hits, math.max(redis.call('PTTL', KEYS[1]), 0), 1, blockTtl}
end
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if hits > tonumber(ARGV[2]) then
  local block = tonumber(ARGV[3])
  if block <= 0 then
    return {hits, ttl, 1, ttl}
  end
  redis.call('SET', KEYS[2], '1', 'PX', block)
  redis.call('DEL', KEYS[1])
  return {hits, ttl, 1, block}
end
return {hits, ttl, 0, 0}
`;

const toSeconds = (ms: number) => Math.max(Math.ceil(ms / 1000), 0);

/** Lưu bộ đếm rate limit trong Redis để mọi instance dùng chung */
export class RedisThrottlerStorage implements ThrottlerStorage {
  constructor(private readonly redis: Redis) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<ThrottlerStorageRecord> {
    // key đã gồm tên throttler (guard sinh khoá theo route, tracker và throttler)
    const [totalHits, msToExpire, isBlocked, msToBlockExpire] =
      (await this.redis.eval(
        INCREMENT_SCRIPT,
        2,
        `${KEY_PREFIX}${key}:hits`,
        `${KEY_PREFIX}${key}:block`,
        ttl,
        limit,
        blockDuration,
      )) as [number, number, number, number];

    return {
      totalHits,
      timeToExpire: toSeconds(msToExpire),
      isBlocked: isBlocked === 1,
      timeToBlockExpire: isBlocked === 1 ? toSeconds(msToBlockExpire) : 0,
    };
  }
}
