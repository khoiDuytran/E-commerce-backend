import { Global, Module } from '@nestjs/common';
import { CacheService } from './cache.service.js';

/** Cache kết quả tốn kém trong Redis; xem CacheService */
@Global()
@Module({
  providers: [CacheService],
  exports: [CacheService],
})
export class CacheModule {}
