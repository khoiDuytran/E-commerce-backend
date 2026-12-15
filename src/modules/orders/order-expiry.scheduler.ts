import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { OrdersService } from './orders.service.js';

// Chu kỳ quét đơn VNPay quá hạn thanh toán
const EXPIRY_SCAN_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Định kỳ huỷ đơn VNPay quá hạn thanh toán để trả hàng về kho.
 * Mỗi instance tự chạy timer riêng; OrdersService huỷ đơn bằng cập nhật có
 * điều kiện nên nhiều instance cùng quét không huỷ trùng.
 */
@Injectable()
export class OrderExpiryScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(OrderExpiryScheduler.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly ordersService: OrdersService) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.run(), EXPIRY_SCAN_INTERVAL_MS);
    // Quét luôn lúc khởi động để đơn quá hạn trong lúc server tắt được xử lý ngay
    void this.run();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Không chạy chồng lần quét khi lần trước chưa xong */
  async run() {
    if (this.running) return;
    this.running = true;
    try {
      const cancelled = await this.ordersService.cancelExpiredUnpaidOrders();
      if (cancelled > 0) {
        this.logger.log(`Đã huỷ ${cancelled} đơn VNPay quá hạn thanh toán`);
      }
    } catch (error) {
      this.logger.error(
        'Lỗi khi quét đơn quá hạn thanh toán',
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.running = false;
    }
  }
}
