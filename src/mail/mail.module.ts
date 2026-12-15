import { Global, Module } from '@nestjs/common';
import { MailQueueService } from './mail-queue.service.js';

/** Dùng MailQueueService thay cho MailerService khi gửi mail trong request */
@Global()
@Module({
  providers: [MailQueueService],
  exports: [MailQueueService],
})
export class MailModule {}
