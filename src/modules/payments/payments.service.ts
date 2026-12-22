import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import mongoose, { Model, type ClientSession, type Connection } from 'mongoose';
import {
  detectTransactionSupport,
  runInTransaction,
  sessionArgs,
} from '../../helpers/transaction.js';
import { Order, OrderDocument } from '../orders/schemas/order.schema.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import { CreatePaymentDto } from './dto/create-payment.dto.js';
import {
  Payment,
  PaymentDocument,
  paymentOrderFilter,
} from './schemas/payment.schema.js';
import { VnpayService } from '../../integrations/vnpay/vnpay.service.js';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { NotificationsService } from '../notifications/notifications.service.js';

const CLOSED_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.CANCELLED,
  OrderStatus.DELIVERY_FAILED,
  OrderStatus.REFUNDED,
];

// Giao dịch đã có kết quả cuối: IPN gọi lại chỉ cần xác nhận, không ghi gì thêm
const FINAL_PAYMENT_STATUSES: PaymentTransactionStatus[] = [
  PaymentTransactionStatus.SUCCESS,
  PaymentTransactionStatus.REFUNDED,
];

@Injectable()
export class PaymentsService implements OnModuleInit {
  private readonly logger = new Logger(PaymentsService.name);
  private transactionsSupported = false;

  constructor(
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    private readonly vnpayService: VnpayService,
    private readonly notificationsService: NotificationsService,
    @InjectConnection() private readonly connection?: Connection,
  ) {}

  async onModuleInit() {
    try {
      this.transactionsSupported = await detectTransactionSupport(
        this.connection,
      );
    } catch (error) {
      this.logger.error(
        'Không kiểm tra được MongoDB có hỗ trợ transaction hay không',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private assertOrderPayable(order: OrderDocument) {
    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
      throw new BadRequestException('Đơn hàng đã đóng, không thể thanh toán');
    }
    if (order.paymentStatus !== PaymentStatus.UNPAID) {
      throw new BadRequestException('Đơn hàng đã được thanh toán');
    }
  }

  private async paymentView(payment: PaymentDocument) {
    // Chỉ cấp link thanh toán khi giao dịch còn đang chờ và chưa quá hạn.
    // Quá hạn mà đơn còn mở thì khách dùng retry để mở lượt thanh toán mới
    if (
      payment.paymentMethod !== PaymentMethod.VNPAY ||
      payment.status !== PaymentTransactionStatus.PENDING ||
      (payment.expiresAt && payment.expiresAt.getTime() <= Date.now())
    ) {
      return { payment };
    }
    // Payment tạo trước khi có field này: gán một lần, điều kiện $exists để
    // các request đồng thời cùng dùng một giá trị
    if (!payment.vnpCreateDate) {
      const updated = await this.paymentModel.findOneAndUpdate(
        { _id: payment._id, vnpCreateDate: { $exists: false } },
        { $set: { vnpCreateDate: this.vnpayService.newCreateDate() } },
        { returnDocument: 'after' },
      );
      payment.vnpCreateDate =
        updated?.vnpCreateDate ??
        (await this.paymentModel.findById(payment._id))?.vnpCreateDate;
    }
    return {
      payment,
      paymentInfo: this.vnpayService.getPaymentInfo(
        payment.orderCode,
        payment.amount,
        payment.vnpCreateDate!,
        payment.expiresAt,
      ),
    };
  }

  private async ownedPaymentOrThrow(id: string, userId: string) {
    if (!mongoose.isValidObjectId(id))
      throw new BadRequestException('payment id không hợp lệ');
    const payment = await this.paymentModel.findById(id);
    if (!payment) throw new NotFoundException('Không tìm thấy payment');
    if (payment.userId.toString() !== userId)
      throw new ForbiddenException('Bạn không có quyền truy cập payment này');
    return payment;
  }

  async create(userId: string, createPaymentDto: CreatePaymentDto) {
    const order = await this.orderModel.findOne({
      _id: createPaymentDto.orderId,
      user: userId,
    });
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng');
    this.assertOrderPayable(order);
    const payment = await this.paymentModel.findOneAndUpdate(
      paymentOrderFilter(order._id),
      {
        $setOnInsert: {
          orderId: order._id,
          orderCode: order.orderCode,
          userId,
          paymentMethod: createPaymentDto.paymentMethod,
          amount: order.total,
          expiresAt:
            createPaymentDto.paymentMethod === PaymentMethod.VNPAY
              ? new Date(Date.now() + 30 * 60 * 1000)
              : undefined,
          vnpCreateDate:
            createPaymentDto.paymentMethod === PaymentMethod.VNPAY
              ? this.vnpayService.newCreateDate()
              : undefined,
        },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
    // Đơn cũ chưa có paymentMethod: lấy theo payment vừa tìm hoặc vừa tạo.
    // Điều kiện $exists để không ghi đè phương thức đã lưu trên đơn
    if (!order.paymentMethod) {
      await this.orderModel.updateOne(
        { _id: order._id, paymentMethod: { $exists: false } },
        { $set: { paymentMethod: payment.paymentMethod } },
      );
    }
    return this.paymentView(payment);
  }

  async createForOrder(
    userId: string,
    orderId: string,
    orderCode: string,
    amount: number,
    paymentMethod: PaymentMethod,
    // Session của transaction tạo đơn, để payment được huỷ cùng đơn khi lỗi
    session?: ClientSession,
  ) {
    const [payment] = await this.paymentModel.create(
      [
        {
          orderId,
          orderCode,
          userId,
          paymentMethod,
          amount,
          expiresAt:
            paymentMethod === PaymentMethod.VNPAY
              ? new Date(Date.now() + 30 * 60 * 1000)
              : undefined,
          vnpCreateDate:
            paymentMethod === PaymentMethod.VNPAY
              ? this.vnpayService.newCreateDate()
              : undefined,
        },
      ],
      { session },
    );
    // Payment mới đã có vnpCreateDate nên paymentView không ghi thêm vào DB
    return this.paymentView(payment);
  }

  async findOne(id: string, userId: string) {
    return this.paymentView(await this.ownedPaymentOrThrow(id, userId));
  }

  async findByOrder(orderId: string, userId: string) {
    if (!mongoose.isValidObjectId(orderId))
      throw new BadRequestException('order id không hợp lệ');
    const payment = await this.paymentModel.findOne({ orderId, userId });
    if (!payment) throw new NotFoundException('Không tìm thấy payment');
    return this.paymentView(payment);
  }

  async retry(id: string, userId: string) {
    const payment = await this.ownedPaymentOrThrow(id, userId);
    if (
      payment.status === PaymentTransactionStatus.SUCCESS ||
      payment.status === PaymentTransactionStatus.REFUNDED
    ) {
      throw new BadRequestException('Payment đã thành công, không thể retry');
    }
    const order = await this.orderModel.findById(payment.orderId);
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng');
    this.assertOrderPayable(order);
    payment.status = PaymentTransactionStatus.PENDING;
    payment.transactionId = undefined;
    payment.paidAt = undefined;
    payment.expiresAt =
      payment.paymentMethod === PaymentMethod.VNPAY
        ? new Date(Date.now() + 30 * 60 * 1000)
        : undefined;
    // Lượt thanh toán mới thì vnp_CreateDate mới
    payment.vnpCreateDate =
      payment.paymentMethod === PaymentMethod.VNPAY
        ? this.vnpayService.newCreateDate()
        : undefined;
    await payment.save();
    return this.paymentView(payment);
  }

  async handleVnpayIpn(query: Record<string, string>) {
    return this.processVnpayResponse(query);
  }

  async handleVnpayReturn(query: Record<string, string>) {
    const result = await this.processVnpayResponse(query);
    return {
      ...result,
      orderCode: query.vnp_TxnRef,
      responseCode: query.vnp_ResponseCode,
    };
  }

  private async processVnpayResponse(query: Record<string, string>) {
    // Xác thực chữ ký trước mọi thao tác dữ liệu
    if (!this.vnpayService.verifyResponse(query)) {
      return { RspCode: '97', Message: 'Invalid signature' };
    }

    // Có transaction thì đánh dấu đơn PAID và ghi payment là một khối. Hai IPN
    // chạy cùng lúc thì transaction sau bị xung đột ghi, được chạy lại và đọc
    // thấy payment đã SUCCESS. Thông báo gửi sau khi commit
    const outcome = await runInTransaction(
      this.connection,
      this.transactionsSupported,
      (session) => this.applyVnpayResult(query, session),
    );

    // IPN có thể bị gọi lại: chỉ request chuyển đơn sang PAID mới gửi thông báo
    if (outcome.paidOrder) {
      await this.notificationsService.notifyPaymentStatus(
        outcome.paidOrder,
        PaymentStatus.PAID,
      );
    }
    if (outcome.manualRefund) {
      const { orderCode, amount } = outcome.manualRefund;
      this.logger.error(
        `Đơn ${orderCode} đã đóng nhưng nhận được tiền VNPay (${query.vnp_TransactionNo}), cần hoàn tiền thủ công`,
      );
      await this.notificationsService.notifyAdminsManualRefund(
        orderCode,
        amount,
        query.vnp_TransactionNo,
      );
    }

    return outcome.response;
  }

  /**
   * Ghi kết quả thanh toán VNPay vào payment và order. Chỉ ghi database (có
   * thể được transaction chạy lại); không gửi thông báo.
   */
  private async applyVnpayResult(
    query: Record<string, string>,
    session?: ClientSession,
  ): Promise<{
    response: { RspCode: string; Message: string };
    paidOrder?: OrderDocument;
    manualRefund?: { orderCode: string; amount: number };
  }> {
    const confirmed = { RspCode: '00', Message: 'Confirm Success' };

    const payment = await this.paymentModel.findOne(
      { orderCode: query.vnp_TxnRef },
      null,
      ...sessionArgs(session),
    );
    if (!payment) {
      return { response: { RspCode: '01', Message: 'Order not found' } };
    }

    // So sánh theo đơn vị của VNPay (amount * 100) để tránh sai số số thực
    if (Number(query.vnp_Amount) !== Math.round(payment.amount * 100)) {
      return { response: { RspCode: '04', Message: 'Invalid amount' } };
    }

    if (FINAL_PAYMENT_STATUSES.includes(payment.status)) {
      return { response: confirmed };
    }

    const isSuccess =
      query.vnp_ResponseCode === '00' && query.vnp_TransactionStatus === '00';

    let paidOrder: OrderDocument | undefined;
    let orderClosed = false;
    if (isSuccess) {
      // Cùng điều kiện với cancel() trên document order: chỉ 1 trong 2 thắng.
      // Lấy bản trước khi cập nhật để biết request nào thật sự chuyển sang PAID.
      const order = await this.orderModel.findOneAndUpdate(
        { _id: payment.orderId, status: { $nin: CLOSED_ORDER_STATUSES } },
        { paymentStatus: PaymentStatus.PAID },
        { returnDocument: 'before', session },
      );
      if (order && order.paymentStatus !== PaymentStatus.PAID) {
        paidOrder = order;
      }
      // Tiền đã bị trừ nên vẫn ghi nhận giao dịch, nhưng không mở lại đơn đã đóng
      orderClosed = !order;
    }

    // Chỉ ghi khi payment chưa kết thúc: một IPN thất bại đến muộn không được
    // ghi đè lên giao dịch đã SUCCESS (đúng cả khi không có transaction)
    const written = await this.paymentModel.updateOne(
      { _id: payment._id, status: { $nin: FINAL_PAYMENT_STATUSES } },
      isSuccess
        ? {
            status: PaymentTransactionStatus.SUCCESS,
            transactionId: query.vnp_TransactionNo,
            paidAt: new Date(),
            gatewayResponse: query,
            ...(orderClosed && { requiresManualRefund: true }),
          }
        : {
            status: PaymentTransactionStatus.FAILED,
            transactionId: query.vnp_TransactionNo,
            gatewayResponse: query,
            $unset: { paidAt: 1 },
          },
      ...sessionArgs(session),
    );

    return {
      response: confirmed,
      paidOrder,
      // Chỉ request thật sự ghi nhận tiền về mới báo admin, IPN lặp lại thì không
      manualRefund:
        orderClosed && written.matchedCount > 0
          ? { orderCode: payment.orderCode, amount: payment.amount }
          : undefined,
    };
  }
}
