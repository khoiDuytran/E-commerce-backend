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
import aqp from 'api-query-params';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import { RefundStatus } from '../../common/enums/refund-status.enum.js';
import {
  escapeRegex,
  readQueryDate,
  readQueryString,
  sanitizeQueryFilter,
  validateObjectIdHelper,
  validateFilterValues,
} from '../../helpers/utils.js';
import { restockItem } from '../../helpers/product-stock.js';
import { Order, OrderDocument } from '../orders/schemas/order.schema.js';
import {
  Payment,
  PaymentDocument,
  paymentOrderFilter,
} from '../payments/schemas/payment.schema.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import { VnpayService } from '../../integrations/vnpay/vnpay.service.js';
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

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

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
    // Tham số riêng, không đi qua aqp: tìm mã đơn và khoảng ngày gửi yêu cầu
    const search = readQueryString(query, 'search');
    const createdFrom = readQueryDate(query, 'createdFrom');
    const createdTo = readQueryDate(query, 'createdTo');
    if (createdFrom && createdTo && createdFrom >= createdTo) {
      throw new BadRequestException('Khoảng ngày lọc không hợp lệ');
    }
    const rest = { ...query };
    for (const key of ['search', 'createdFrom', 'createdTo', 'paymentMethod']) {
      delete rest[key];
    }

    const { filter, sort } = aqp(rest);
    sanitizeQueryFilter(filter);
    // Giá trị enum/boolean sai trả 400 thay vì danh sách rỗng hoặc CastError
    validateFilterValues(filter, { status: Object.values(RefundStatus) });
    delete filter.current;
    delete filter.pageSize;

    if (search) filter.orderCode = new RegExp(escapeRegex(search), 'i');
    if (createdFrom || createdTo) {
      filter.createdAt = {
        ...(createdFrom && { $gte: createdFrom }),
        ...(createdTo && { $lt: createdTo }),
      };
    }

    // Gán SAU khi parse query để client không ghi đè được filter bắt buộc
    Object.assign(filter, baseFilter);

    const page =
      Number.isInteger(current) && (current as number) > 0
        ? (current as number)
        : 1;
    const size =
      Number.isInteger(pageSize) && (pageSize as number) > 0
        ? Math.min(pageSize as number, MAX_PAGE_SIZE)
        : DEFAULT_PAGE_SIZE;

    const sortOption =
      sort && Object.keys(sort).length > 0 ? sort : { createdAt: -1 };

    const query$ = this.refundModel
      .find(filter)
      .sort(sortOption as any)
      .skip((page - 1) * size)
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
              refundAmount: order.total,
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
    const paymentMethod = readQueryString(query, 'paymentMethod');
    if (
      paymentMethod !== undefined &&
      !Object.values(PaymentMethod).includes(paymentMethod as PaymentMethod)
    ) {
      throw new BadRequestException('Phương thức thanh toán không hợp lệ');
    }
    const baseFilter = paymentMethod
      ? { orderId: { $in: await this.orderIdsPaidBy(paymentMethod as PaymentMethod) } }
      : {};

    const page = await this.paginate(baseFilter, query, current, pageSize, true);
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

    // Kiểm tra đủ dữ liệu hoàn tiền VNPay trước khi chuyển trạng thái,
    // để không gửi request chắc chắn bị VNPay từ chối
    const payment =
      dto.status === RefundStatus.REFUNDED
        ? await this.paymentModel.findOne(paymentOrderFilter(refund.orderId))
        : null;
    const isVnpayRefund =
      payment?.paymentMethod === PaymentMethod.VNPAY &&
      payment.status === PaymentTransactionStatus.SUCCESS;
    if (isVnpayRefund && (!payment.transactionId || !payment.vnpCreateDate)) {
      throw new BadRequestException(
        'Giao dịch VNPay thiếu mã giao dịch hoặc thời gian tạo giao dịch nên không thể hoàn tiền tự động. Vui lòng hoàn tiền thủ công trên cổng VNPay',
      );
    }

    const previousStatus = refund.status;
    const orderStatus = ORDER_STATUS_BY_REFUND[dto.status];

    if (isVnpayRefund) {
      // Không gọi VNPay trong transaction: transaction có thể chạy lại và gọi
      // hoàn tiền 2 lần. Giành trạng thái refund trước (commit riêng) để làm
      // khoá: request đồng thời thua ở đây và không gọi VNPay
      const claimed = await this.claimRefund(id, previousStatus, dto);
      let gatewayResponse: Record<string, unknown>;
      try {
        gatewayResponse = await this.vnpayService.refund({
          orderCode: payment.orderCode,
          // Hoàn toàn phần (vnp_TransactionType 02): VNPay đối chiếu với số tiền đã thanh toán
          amount: payment.amount,
          transactionNo: payment.transactionId!,
          transactionDate: payment.vnpCreateDate!,
          createdBy: 'admin',
        });
      } catch (error) {
        // Trả lại trạng thái để admin có thể thử lại
        await this.refundModel.updateOne(
          { _id: id },
          { status: previousStatus, $unset: { refundedAt: 1 } },
        );
        this.logger.error(
          `Không hoàn được tiền VNPay cho đơn ${payment.orderCode}`,
          error instanceof Error ? error.stack : String(error),
        );
        throw new BadGatewayException(
          'Không thể hoàn tiền qua VNPay lúc này. Vui lòng thử lại',
        );
      }

      let order: OrderDocument | null;
      try {
        order = await this.runInTransaction(async (session) => {
          await this.refundModel.updateOne(
            { _id: id },
            { gatewayResponse },
            ...sessionArgs(session),
          );
          return this.applyToOrder(refund.orderId, dto.status, session);
        });
      } catch (error) {
        // Tiền đã hoàn nên không trả trạng thái refund về: thử lại sẽ hoàn 2 lần
        this.logger.error(
          `Đã hoàn tiền VNPay cho đơn ${payment.orderCode} nhưng không cập nhật được đơn hàng, cần xử lý thủ công. Phản hồi VNPay: ${JSON.stringify(gatewayResponse)}`,
          error instanceof Error ? error.stack : String(error),
        );
        throw new InternalServerErrorException(
          'Đã hoàn tiền qua VNPay nhưng chưa cập nhật được đơn hàng. Vui lòng liên hệ kỹ thuật để kiểm tra, không thực hiện hoàn tiền lại',
        );
      }
      claimed.gatewayResponse = gatewayResponse;
      await this.notifyOrder(order, orderStatus);
      return claimed;
    }

    // Có transaction thì đổi trạng thái refund, cập nhật đơn, payment và hoàn
    // kho là một khối; thông báo gửi sau khi commit
    const { claimed, order } = await this.runInTransaction(async (session) => {
      const claimed = await this.claimRefund(id, previousStatus, dto, session);
      const order = await this.applyToOrder(refund.orderId, dto.status, session);
      return { claimed, order };
    });
    await this.notifyOrder(order, orderStatus);
    return claimed;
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
  ) {
    const claimed = await this.refundModel.findOneAndUpdate(
      { _id: id, status: previousStatus },
      {
        status: dto.status,
        ...(dto.adminNote !== undefined && { adminNote: dto.adminNote }),
        ...(dto.status === RefundStatus.REFUNDED && { refundedAt: new Date() }),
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
