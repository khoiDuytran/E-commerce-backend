import { beforeEach, describe, expect, it, vi } from 'vitest';

const queueAdd = vi.fn();
const workerOn = vi.fn();
vi.mock('bullmq', () => ({
  Queue: vi.fn(function () {
    return { add: queueAdd, close: vi.fn() };
  }),
  Worker: vi.fn(function () {
    return { on: workerOn, close: vi.fn() };
  }),
}));

const { MailQueueService } = await import('./mail-queue.service.js');

const mail = {
  to: 'a@example.com',
  subject: 'S',
  template: 'register',
  context: { name: 'A', activationCode: 'x' },
};

describe('MailQueueService', () => {
  let mailer: { sendMail: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    mailer = { sendMail: vi.fn().mockResolvedValue({}) };
  });

  it('không có Redis thì gửi trực tiếp và trả lỗi SMTP cho caller', async () => {
    const service = new MailQueueService(mailer as any, null);
    service.onModuleInit();

    await service.sendMail(mail);
    expect(mailer.sendMail).toHaveBeenCalledWith(mail);
    expect(queueAdd).not.toHaveBeenCalled();

    mailer.sendMail.mockRejectedValueOnce(new Error('smtp down'));
    await expect(service.sendMail(mail)).rejects.toThrow('smtp down');
  });

  it('có Redis thì chỉ đẩy job vào hàng đợi, không gửi trong request', async () => {
    const redis = { duplicate: vi.fn().mockReturnValue({}) };
    const service = new MailQueueService(mailer as any, redis as any);
    service.onModuleInit();

    await service.sendMail(mail);

    expect(queueAdd).toHaveBeenCalledWith('send', mail);
    expect(mailer.sendMail).not.toHaveBeenCalled();
    // Worker cần kết nối riêng với maxRetriesPerRequest: null
    expect(redis.duplicate).toHaveBeenCalledWith({
      maxRetriesPerRequest: null,
    });
  });

  it('có Redis mà không đẩy được job thì báo lỗi cho caller', async () => {
    queueAdd.mockRejectedValueOnce(new Error('redis down'));
    const redis = { duplicate: vi.fn().mockReturnValue({}) };
    const service = new MailQueueService(mailer as any, redis as any);
    service.onModuleInit();

    await expect(service.sendMail(mail)).rejects.toThrow('redis down');
  });
});
