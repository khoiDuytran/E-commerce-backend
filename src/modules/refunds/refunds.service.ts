import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Model, type ClientSession, type Connection, Types } from 'mongoose';
import {
  detectTransactionSupport,
  runInTransaction,
  sessionArgs,
} from '../../helpers/transaction.js';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import { RefundStatus } from '../../common/enums/refund-status.enum.js';
import { validateObjectIdHelper } from '../../helpers/utils.js';
import { parseListQuery } from '../../helpers/list-query.js';
import { restockItem } from '../../helpers/product-stock.js';
import { Order, OrderDocument } from '../orders/schemas/order.schema.js';
import {
  Payment,
  PaymentDocument,
  paymentOrderFilter,
} from '../payments/schemas/payment.schema.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import {
  VnpayRefundRejectedError,
  VnpayService,
} from '../../integrations/vnpay/vnpay.service.js';
import {
  Product,
  ProductDocument,
} from '../products/schemas/product.schema.js';
import {
  ProductVariant,
  ProductVariantDocument,
} from '../product-variants/schemas/product-variant.schema.js';
import { CreateRefundDto } from './dto/create-refund.dto.js';
import { UpdateRefundDto } from './dto/update-refund.dto.js';
import { Refund, RefundDocument } from './schemas/refund.schema.js';
import { NotificationsService } from '../notifications/notifications.service.js';

// Trạng thái đơn tương ứng với từng bước xử lý yêu cầu hoàn
const ORDER_STATUS_BY_REFUND: Record<
  Exclude<RefundStatus, RefundStatus.REQUESTED>,
  OrderStatus
> = {
  [RefundStatus.APPROVED]: OrderStatus.RETURN_APPROVED,
  [RefundStatus.REJECTED]: OrderStatus.RETURN_REJECTED,
  [RefundStatus.RECEIVED]: OrderStatus.RETURN_RECEIVED,
  [RefundStatus.REFUNDED]: OrderStatus.REFUNDED,
};

// Các bước admin được quyết định ai chịu phí vận chuyển. Sang bước hoàn tiền thì
// không đổi được nữa, vì số tiền có thể đã gửi sang VNPay
const SHIPPING_DECISION_STATUSES: RefundStatus[] = [
  RefundStatus.APPROVED,
  RefundStatus.RECEIVED,
];

/** Khách trả hàng chỉ được hoàn phí vận chuyển khi lỗi do cửa hàng */
const getRefundAmount = (
  order: Pick<Order, 'total' | 'shippingFee'>,
  refundShippingFee: boolean,
) =>
  refundShippingFee
    ? order.total
    : Math.max(order.total - (order.shippingFee ?? 0), 0);

// Trong khoảng này coi như request trước còn đang gọi VNPay. Phải dài hơn tổng
// thời gian chờ của truy vấn và hoàn tiền (2 x 15 giây)
export const GATEWAY_LOCK_MS = 60 * 1000;

@Injectable()
export class RefundsService implements OnModuleInit {
  private readonly logger = new Logger(RefundsService.name);
  private transactionsSupported = false;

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

  private runInTransaction<T>(
    work: (session?: ClientSession) => Promise<T>,
  ): Promise<T> {
    return runInTransaction(this.connection, this.transactionsSupported, work);
  }

  constructor(
    @InjectModel(Refund.name)
    private readonly refundModel: Model<RefundDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(ProductVariant.name)
    private readonly productVariantModel: Model<ProductVariantDocument>,
    private readonly vnpayService: VnpayService,
    private readonly notificationsService: NotificationsService,
    @InjectConnection() private readonly connection?: Connection,
  ) {}

  /** findByIdAndUpdate trả bản trước khi cập nhật, nên truyền trạng thái mới vào */
  private notifyOrder(order: OrderDocument | null, status: OrderStatus) {
    if (!order) return;
    return this.notificationsService.notifyOrderStatus({
      _id: order._id,
      user: order.user,
      orderCode: order.orderCode,
      status,
    });
  }

  private async paginate(
    baseFilter: Record<string, unknown>,
    query: Record<string, any>,
    current?: number,
    pageSize?: number,
    populateUser = false,
  ) {
    const { filter, sort, searchRegex, params, page, size, skip } =
      parseListQuery(query, current, pageSize, {
        allowedValues: { status: Object.values(RefundStatus) },
        // Phương thức thanh toán nằm ở Payment, không phải field của refund
        params: { paymentMethod: Object.values(PaymentMethod) },
        createdAtRange: true,
        defaultSort: { createdAt: -1 },
      });

    if (searchRegex) filter.orderCode = searchRegex;
    if (params.paymentMethod) {
      filter.orderId = {
        $in: await this.orderIdsPaidBy(params.paymentMethod as PaymentMethod),
      };
    }

    // Gán SAU khi parse query để client không ghi đè được filter bắt buộc
    Object.assign(filter, baseFilter);

    const query$ = this.refundModel
      .find(filter)
      .sort(sort as any)
      .skip(skip)
      .limit(size)
      .populate('orderId');
    if (populateUser) query$.populate('userId', 'name email');
    const [totalItems, results] = await Promise.all([
      this.refundModel.countDocuments(filter),
      query$,
    ]);

    return {
      meta: {
        current: page,
        pageSize: size,
        pages: Math.ceil(totalItems / size),
        total: totalItems,
      },
      results,
    };
  }

  async create(userId: string, dto: CreateRefundDto) {
    const order = await this.orderModel.findOne({
      orderCode: dto.orderCode,
      user: userId,
    });
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng');
    if (order.status !== OrderStatus.DELIVERED) {
      throw new BadRequestException('Chỉ có thể hoàn hàng sau khi đơn đã giao');
    }
    if (order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException(
        'Chỉ có thể hoàn hàng với đơn đã thanh toán',
      );
    }

    const existing = await this.refundModel.findOne({ orderId: order._id });
    if (existing) throw new BadRequestException('Đơn hàng đã có yêu cầu hoàn');

    // Có transaction thì chuyển trạng thái đơn và tạo yêu cầu hoàn là một khối
    const refund = await this.runInTransaction(async (session) => {
      // Chuyển đơn có điều kiện: 2 request cùng lúc thì chỉ 1 request tạo được
      // yêu cầu, và không tạo yêu cầu cho đơn vừa đổi trạng thái
      const claimed = await this.orderModel.findOneAndUpdate(
        {
          _id: order._id,
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
        },
        { status: OrderStatus.RETURN_REQUESTED },
        { session },
      );
      if (!claimed) {
        throw new BadRequestException(
          'Đơn hàng vừa được cập nhật, không thể tạo yêu cầu hoàn. Vui lòng tải lại',
        );
      }
      try {
        const [created] = await this.refundModel.create(
          [
            {
              orderId: order._id,
              orderCode: order.orderCode,
              userId,
              reason: dto.reason,
              description: dto.description,
              // Admin quyết định lại khi duyệt nếu lỗi do cửa hàng
              refundAmount: getRefundAmount(order, false),
            },
          ],
          ...sessionArgs(session),
        );
        return created;
      } catch (error) {
        // Không có transaction: tự trả đơn về trạng thái đã giao
        if (!session) {
          await this.orderModel
            .updateOne(
              { _id: order._id, status: OrderStatus.RETURN_REQUESTED },
              { status: OrderStatus.DELIVERED },
            )
            .catch((revertError: unknown) =>
              this.logger.error(
                `Không trả được đơn ${order.orderCode} về trạng thái đã giao`,
                revertError instanceof Error
                  ? revertError.stack
                  : String(revertError),
              ),
            );
        }
        // Index unique trên orderId: request khác vừa tạo yêu cầu cho đơn này
        if ((error as { code?: number }).code === 11000) {
          throw new BadRequestException('Đơn hàng đã có yêu cầu hoàn');
        }
        throw error;
      }
    });
    await this.notifyOrder(order, OrderStatus.RETURN_REQUESTED);
    await this.notificationsService.notifyAdminsRefundRequested(
      order,
      dto.reason,
    );
    return refund;
  }

  async findAllForUser(
    userId: string,
    query: Record<string, any>,
    current?: number,
    pageSize?: number,
  ) {
    return this.paginate({ userId }, query, current, pageSize);
  }

  /**
   * Id các đơn có yêu cầu hoàn và thanh toán bằng phương thức đã chọn. Lấy theo
   * Payment như cột "Thanh toán" của bảng; chỉ xét đơn có refund nên tập nhỏ.
   */
  private async orderIdsPaidBy(
    paymentMethod: PaymentMethod,
  ): Promise<Types.ObjectId[]> {
    const refundOrderIds: Types.ObjectId[] =
      await this.refundModel.distinct('orderId');
    const payments = await this.paymentModel
      .find({ orderId: { $in: refundOrderIds }, paymentMethod })
      .select('orderId')
      .lean();
    return payments.map((payment) => payment.orderId);
  }

  /**
   * Kèm phương thức thanh toán để admin biết bước hoàn tiền sẽ gọi VNPay
   * hay phải tự hoàn tay (COD), và thông tin khách đã gửi yêu cầu.
   */
  async findAllForAdmin(
    query: Record<string, any>,
    current?: number,
    pageSize?: number,
  ) {
    const page = await this.paginate({}, query, current, pageSize, true);
    const orderIds = page.results.map((refund) => refund.orderId?._id ?? refund.orderId);
    const payments = await this.paymentModel
      .find({ orderId: { $in: orderIds } })
      .select('orderId paymentMethod status')
      .lean();
    const paymentByOrder = new Map(
      payments.map((payment) => [String(payment.orderId), payment]),
    );
    return {
      ...page,
      results: page.results.map((refund) => {
        const payment = paymentByOrder.get(
          String(refund.orderId?._id ?? refund.orderId),
        );
        return {
          ...refund.toObject(),
          paymentMethod: payment?.paymentMethod ?? null,
          paymentStatus: payment?.status ?? null,
        };
      }),
    };
  }

  async findOne(id: string, userId?: string, isAdmin = false) {
    validateObjectIdHelper(id);
    const filter = isAdmin ? { _id: id } : { _id: id, userId };
    const refund = await this.refundModel.findOne(filter).populate('orderId');
    if (!refund) throw new NotFoundException('Không tìm thấy yêu cầu hoàn');
    return refund;
  }

  async update(id: string, dto: UpdateRefundDto) {
    // Admin duyệt/cập nhật refund dựa theo ID đơn hoàn (không phụ thuộc userId của admin)
    validateObjectIdHelper(id);
    const refund = await this.refundModel.findById(id);
    if (!refund) throw new NotFoundException('Không tìm thấy yêu cầu hoàn');
    const allowed: Record<RefundStatus, RefundStatus[]> = {
      [RefundStatus.REQUESTED]: [RefundStatus.APPROVED, RefundStatus.REJECTED],
      [RefundStatus.APPROVED]: [RefundStatus.RECEIVED],
      [RefundStatus.RECEIVED]: [RefundStatus.REFUNDED],
      [RefundStatus.REFUNDED]: [],
      [RefundStatus.REJECTED]: [],
    };
    if (!allowed[refund.status].includes(dto.status)) {
      throw new BadRequestException(
        `Không thể chuyển trạng thái từ ${refund.status} sang ${dto.status}`,
      );
    }

    if (
      dto.refundShippingFee !== undefined &&
      !SHIPPING_DECISION_STATUSES.includes(dto.status)
    ) {
      throw new BadRequestException(
        'Chỉ được chọn hoàn phí vận chuyển khi duyệt yêu cầu hoặc khi nhận hàng',
      );
    }

    // Kiểm tra đủ dữ liệu hoàn tiền VNPay trước khi chuyển trạng thái,
    // để không gửi request chắc chắn bị VNPay từ chối
    const payment =
      dto.status === RefundStatus.REFUNDED
        ? await this.paymentModel.findOne(paymentOrderFilter(refund.orderId))
        : null;
    const isVnpayRefund =
      payment?.paymentMethod === PaymentMethod.VNPAY &&
      payment.status === PaymentTransactionStatus.SUCCESS &&
      // Mã giảm hết tiền hàng, khách chỉ trả phí vận chuyển: không có gì để hoàn
      refund.refundAmount > 0;
    if (isVnpayRefund && (!payment.transactionId || !payment.vnpCreateDate)) {
      throw new BadRequestException(
        'Giao dịch VNPay thiếu mã giao dịch hoặc thời gian tạo giao dịch nên không thể hoàn tiền tự động. Vui lòng hoàn tiền thủ công trên cổng VNPay',
      );
    }

    const previousStatus = refund.status;
    const orderStatus = ORDER_STATUS_BY_REFUND[dto.status];

    if (isVnpayRefund) return this.refundViaVnpay(refund, payment, dto);

    // Có transaction thì đổi trạng thái refund, cập nhật đơn, payment và hoàn
    // kho là một khối; thông báo gửi sau khi commit
    const shippingDecision = await this.getShippingDecision(refund.orderId, dto);
    const { claimed, order } = await this.runInTransaction(async (session) => {
      const claimed = await this.claimRefund(
        id,
        previousStatus,
        dto,
        session,
        shippingDecision,
      );
      const order = await this.applyToOrder(refund.orderId, dto.status, session);
      return { claimed, order };
    });
    await this.notifyOrder(order, orderStatus);
    return claimed;
  }

  /** Số tiền hoàn theo lựa chọn của admin; admin không chọn thì giữ nguyên */
  private async getShippingDecision(
    orderId: Types.ObjectId,
    { refundShippingFee }: UpdateRefundDto,
  ) {
    if (refundShippingFee === undefined) return {};
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Không tìm thấy đơn hàng');
    return {
      refundShippingFee,
      refundAmount: getRefundAmount(order, refundShippingFee),
    };
  }

  /**
   * Hoàn tiền qua VNPay, không bao giờ gửi yêu cầu hoàn thứ hai khi chưa biết
   * kết quả của yêu cầu trước:
   * - Ghi gatewayPendingAt (commit riêng) trước khi gọi VNPay. Giá trị này vừa là
   *   khoá chống bấm đồng thời, vừa còn lại nếu timeout hoặc server sập.
   * - Lần sau thấy gatewayPendingAt thì hỏi VNPay trước: đã hoàn thì chỉ cập nhật
   *   đơn, chưa hoàn mới gửi lại, không rõ thì dừng.
   * - Refund giữ RECEIVED tới khi VNPay xác nhận, nên khách không thấy "đã hoàn
   *   tiền" khi chưa chắc.
   * Không gọi VNPay trong transaction vì transaction có thể chạy lại.
   */
  private async refundViaVnpay(
    refund: RefundDocument,
    payment: PaymentDocument,
    dto: UpdateRefundDto,
  ) {
    const pendingAt = refund.gatewayPendingAt;
    const lock = new Date();
    if (pendingAt && lock.getTime() - pendingAt.getTime() < GATEWAY_LOCK_MS) {
      throw new BadRequestException(
        'Yêu cầu hoàn tiền vừa được gửi sang VNPay. Vui lòng thử lại sau 1 phút',
      );
    }
    const locked = await this.refundModel.findOneAndUpdate(
      {
        _id: refund._id,
        status: refund.status,
        // null khớp cả khi chưa có field
        gatewayPendingAt: pendingAt ?? null,
      },
      { gatewayPendingAt: lock },
      { returnDocument: 'after' },
    );
    if (!locked) {
      throw new BadRequestException(
        'Yêu cầu hoàn vừa được cập nhật. Vui lòng tải lại',
      );
    }

    // Đã có phản hồi thành công từ lần trước (chỉ lỗi lúc cập nhật đơn)
    let gatewayResponse = locked.gatewayResponse as
      | Record<string, unknown>
      | undefined;
    if (!gatewayResponse) {
      gatewayResponse = await this.requestVnpayRefund(
        refund,
        payment,
        lock,
        !!pendingAt,
      );
      // Lưu ngay, ngoài transaction: cập nhật đơn có lỗi thì vẫn biết đã hoàn.
      // Lưu không được thì lần sau vẫn hỏi lại VNPay nhờ gatewayPendingAt
      try {
        await this.refundModel.updateOne(
          { _id: refund._id },
          { gatewayResponse },
        );
      } catch (error) {
        this.logger.error(
          `Không lưu được phản hồi hoàn tiền VNPay của đơn ${payment.orderCode}: ${JSON.stringify(gatewayResponse)}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    try {
      const { completed, order } = await this.runInTransaction(
        async (session) => {
          // Cập nhật đơn trước: không có transaction mà lỗi giữa chừng thì
          // refund vẫn RECEIVED và admin bấm lại được
          const order = await this.applyToOrder(
            refund.orderId,
            dto.status,
            session,
          );
          const completed = await this.claimRefund(
            String(refund._id),
            refund.status,
            dto,
            session,
          );
          return { completed, order };
        },
      );
      await this.notifyOrder(order, OrderStatus.REFUNDED);
      return completed;
    } catch (error) {
      this.logger.error(
        `Đã hoàn tiền VNPay cho đơn ${payment.orderCode} nhưng không cập nhật được đơn hàng. Phản hồi VNPay: ${JSON.stringify(gatewayResponse)}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new InternalServerErrorException(
        'Đã hoàn tiền qua VNPay nhưng chưa cập nhật được đơn hàng. Vui lòng bấm hoàn tiền lại sau 1 phút, hệ thống sẽ không hoàn lần hai',
      );
    }
  }

  /** Trả phản hồi khi VNPay đã nhận hoàn tiền; throw lỗi HTTP trong mọi trường hợp khác */
  private async requestVnpayRefund(
    refund: RefundDocument,
    payment: PaymentDocument,
    lock: Date,
    hasUnresolvedAttempt: boolean,
  ): Promise<Record<string, unknown>> {
    // Yêu cầu hoàn đủ số đã thanh toán (đơn không có phí vận chuyển) là hoàn toàn phần
    const isPartial = refund.refundAmount < payment.amount;
    try {
      if (hasUnresolvedAttempt) {
        const { state, response } = await this.vnpayService.queryRefund(
          payment.orderCode,
          payment.vnpCreateDate!,
          isPartial
            ? { refundAmount: refund.refundAmount, paidAmount: payment.amount }
            : undefined,
        );
        if (state === 'REFUNDED') return response;
        if (state === 'UNKNOWN') {
          throw new Error(
            `Truy vấn VNPay không rõ kết quả: ${JSON.stringify(response)}`,
          );
        }
      }
      return await this.vnpayService.refund({
        orderCode: payment.orderCode,
        amount: refund.refundAmount,
        isPartial,
        transactionNo: payment.transactionId!,
        transactionDate: payment.vnpCreateDate!,
        createdBy: 'admin',
      });
    } catch (error) {
      const rejected = error instanceof VnpayRefundRejectedError;
      this.logger.error(
        rejected
          ? `Không hoàn được tiền VNPay cho đơn ${payment.orderCode}`
          : `Chưa rõ kết quả hoàn tiền VNPay cho đơn ${payment.orderCode}, giữ lại để truy vấn`,
        error instanceof Error ? error.stack : String(error),
      );
      if (rejected) {
        // Chắc chắn chưa hoàn: bỏ đánh dấu để admin thử lại ngay
        await this.refundModel.updateOne(
          { _id: refund._id, gatewayPendingAt: lock },
          { $unset: { gatewayPendingAt: 1 } },
        );
        throw new BadGatewayException(
          'VNPay từ chối hoàn tiền. Vui lòng kiểm tra giao dịch trên cổng VNPay rồi thử lại',
        );
      }
      throw new BadGatewayException(
        'Chưa xác nhận được kết quả hoàn tiền từ VNPay. Vui lòng thử lại sau 1 phút, hệ thống sẽ kiểm tra với VNPay trước khi hoàn. Nếu vẫn lỗi, hãy kiểm tra trên cổng VNPay',
      );
    }
  }

  /**
   * Chuyển trạng thái refund nguyên tử: 2 request cùng lúc thì chỉ 1 request
   * thắng, tránh cộng kho hoặc hoàn tiền 2 lần.
   */
  private async claimRefund(
    id: string,
    previousStatus: RefundStatus,
    dto: UpdateRefundDto,
    session?: ClientSession,
    shippingDecision: Partial<
      Pick<Refund, 'refundShippingFee' | 'refundAmount'>
    > = {},
  ) {
    const claimed = await this.refundModel.findOneAndUpdate(
      { _id: id, status: previousStatus },
      {
        status: dto.status,
        ...(dto.adminNote !== undefined && { adminNote: dto.adminNote }),
        ...shippingDecision,
        ...(dto.status === RefundStatus.REFUNDED && {
          refundedAt: new Date(),
          $unset: { gatewayPendingAt: 1 },
        }),
      },
      { returnDocument: 'after', session },
    );
    if (!claimed) {
      throw new BadRequestException(
        'Yêu cầu hoàn vừa được cập nhật. Vui lòng tải lại',
      );
    }
    return claimed;
  }

  /**
   * Cập nhật đơn (và payment khi hoàn tiền, kho khi nhận hàng trả) theo trạng
   * thái refund mới. Trả bản đơn trước khi cập nhật.
   */
  private async applyToOrder(
    orderId: Types.ObjectId,
    status: RefundStatus,
    session?: ClientSession,
  ) {
    const orderStatus = ORDER_STATUS_BY_REFUND[status];
    const order = await this.orderModel.findByIdAndUpdate(
      orderId,
      status === RefundStatus.REFUNDED
        ? { status: orderStatus, paymentStatus: PaymentStatus.REFUNDED }
        : { status: orderStatus },
      ...sessionArgs(session),
    );
    if (status === RefundStatus.REFUNDED) {
      await this.paymentModel.findOneAndUpdate(
        paymentOrderFilter(orderId),
        { status: PaymentTransactionStatus.REFUNDED },
        ...sessionArgs(session),
      );
    }
    // Refund chỉ cộng kho khi hàng trả đã về, không hoàn coupon
    if (status === RefundStatus.RECEIVED && order) {
      await this.restock(order, session);
    }
    return order;
  }

  /**
   * Hàng đã về kho.
   * - Không có session: không throw để không chặn luồng hoàn; lỗi được log để
   *   xử lý thủ công.
   * - Có session: để lỗi nổi lên cho transaction huỷ toàn bộ, không commit khi
   *   mới cộng kho được một phần.
   */
  private async restock(order: OrderDocument, session?: ClientSession) {
    for (const { product, variant, quantity } of order.items) {
      try {
        await restockItem(
          this.productModel,
          this.productVariantModel,
          product,
          variant,
          quantity,
          session,
        );
      } catch (error) {
        if (session) throw error;
        this.logger.error(
          `Không hoàn được kho cho sản phẩm ${product.toString()} (+${quantity})`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
  }
}
