import {
  BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { MailerService, type ISendMailOptions } from '@nestjs-modules/mailer';
import { Queue, Worker, type Job } from 'bullmq';
import { REDIS_CLIENT, type RedisClient } from '../core/redis/redis.module.js';

export const MAIL_QUEUE_NAME = 'mail';

// Mã trong mail hết hạn sau 5 phút nên chỉ thử lại trong khoảng 1 phút
// (5s, 10s, 20s, 40s)
const MAIL_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
  // Giữ một ít job để tra cứu khi cần, không để Redis phình ra
  removeOnComplete: 1_000,
  removeOnFail: 5_000,
};
const WORKER_CONCURRENCY = 5;

/**
 * Gửi mail qua hàng đợi BullMQ khi có Redis: request chỉ đẩy job rồi trả về
 * ngay, SMTP chậm hay lỗi tạm thời không làm chậm API và được tự thử lại.
 * Không có Redis thì gửi trực tiếp như trước.
 * Mỗi instance chạy một worker; BullMQ đảm bảo mỗi job chỉ một worker xử lý.
 */
@Injectable()
export class MailQueueService
  implements OnModuleInit, BeforeApplicationShutdown
{
  private readonly logger = new Logger(MailQueueService.name);
  private queue?: Queue<ISendMailOptions>;
  private worker?: Worker<ISendMailOptions>;

  constructor(
    private readonly mailerService: MailerService,
    @Inject(REDIS_CLIENT) private readonly redis: RedisClient,
  ) {}

  onModuleInit() {
    if (!this.redis) return;
    this.queue = new Queue(MAIL_QUEUE_NAME, {
      connection: this.redis,
      defaultJobOptions: MAIL_JOB_OPTIONS,
    });
    // Worker giữ kết nối chặn (BRPOPLPUSH) và BullMQ yêu cầu
    // maxRetriesPerRequest: null, nên dùng kết nối riêng
    this.worker = new Worker(
      MAIL_QUEUE_NAME,
      (job: Job<ISendMailOptions>) => this.mailerService.sendMail(job.data),
      {
        connection: this.redis.duplicate({ maxRetriesPerRequest: null }),
        concurrency: WORKER_CONCURRENCY,
      },
    );
    this.worker.on('failed', (job, error) => {
      const attempts = job?.opts.attempts ?? 1;
      if (job && job.attemptsMade < attempts) return;
      this.logger.error(
        `Gửi mail thất bại sau ${attempts} lần tới ${String(job?.data.to)}: ${error.message}`,
      );
    });
    // Không có listener thì lỗi kết nối của worker bị in dạng unhandled
    this.worker.on('error', (error) =>
      this.logger.error(`Lỗi worker mail: ${error.message}`),
    );
  }

  /**
   * Có Redis: chỉ throw khi không đẩy được job vào hàng đợi.
   * Không có Redis: throw khi SMTP lỗi, giống MailerService.sendMail.
   */
  async sendMail(options: ISendMailOptions) {
    if (this.queue) {
      await this.queue.add('send', options);
      return;
    }
    await this.mailerService.sendMail(options);
  }

  // Chạy trước onApplicationShutdown của RedisModule: hàng đợi dùng client Redis
  // chung nên phải đóng trước khi client đó bị quit
  async beforeApplicationShutdown() {
    // Worker đóng trước để job đang gửi dở được xử lý xong
    await this.worker?.close();
    await this.queue?.close();
  }
}
