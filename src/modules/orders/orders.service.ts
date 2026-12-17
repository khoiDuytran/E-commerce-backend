import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import aqp from 'api-query-params';
import type { ClientSession, Connection } from 'mongoose';
import { Model, Types } from 'mongoose';
import { DiscountType } from '../../common/enums/discount-type.enum.js';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import {
  escapeRegex,
  readQueryDate,
  readQueryString,
  removeQueryField,
  sanitizeQueryFilter,
  validateObjectIdHelper,
  validateFilterValues,
} from '../../helpers/utils.js';
import { restockItem } from '../../helpers/product-stock.js';
import {
  detectTransactionSupport,
  runInTransaction,
  sessionArgs,
} from '../../helpers/transaction.js';

// select: false chỉ áp dụng cho query; đơn vừa tạo trả về cho khách phải tự bỏ giá vốn
const hideItemCosts = (order: OrderDocument) => {
  const plain = order.toObject();
  return {
    ...plain,
    items: plain.items.map(({ costPrice: _cost, ...item }) => item),
  };
};
import { AddressesService } from '../addresses/addresses.service.js';
import { Coupon, CouponDocument } from '../coupons/schemas/coupon.schema.js';
import {
  Payment,
  PaymentDocument,
  paymentOrderFilter,
} from '../payments/schemas/payment.schema.js';
import {
  ProductVariant,
  ProductVariantDocument,
} from '../product-variants/schemas/product-variant.schema.js';
import { UserRole } from '../../common/enums/user-role.enum.js';
import {
  Product,
  ProductDocument,
} from '../products/schemas/product.schema.js';
import { Cart, CartDocument } from '../carts/schemas/cart.schema.js';
import { CreateOrderDto } from './dto/create-order.dto.js';
import { UpdateOrderDto } from './dto/update-order.dto.js';
import { Order, OrderDocument } from './schemas/order.schema.js';
import { PaymentsService } from '../payments/payments.service.js';
import {
  LOW_STOCK_THRESHOLD,
  LowStockItem,
  NotificationsService,
} from '../notifications/notifications.service.js';

interface OrderWriteInput {
  userId: string;
  coupon?: string;
  itemSnapshots: Array<{
    product: string;
    variant?: string;
    productName: string;
    variantName?: string;
    image: string;
    price: number;
    costPrice?: number;
    quantity: number;
  }>;
  stockChecks: Array<{
    productId: string;
    variantId?: string;
    quantity: number;
  }>;
  shippingAddress: {
    fullName: string;
    phone: string;
    province: string;
    district: string;
    ward: string;
    detail: string;
  };
  subtotal: number;
  discount: number;
  shippingFee: number;
  total: number;
  paymentMethod: PaymentMethod;
  note?: string;
}

/** Những gì writeOrder đã ghi, để hoàn tác khi không có transaction */
interface AppliedOrderWrites {
  stockChanges: Array<{
    productId: string;
    variantId?: string;
    quantity: number;
  }>;
  couponApplied: boolean;
  orderId?: string;
}

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;

// Thời gian chờ thêm sau expiresAt của payment VNPay trước khi tự huỷ đơn,
// bằng thời hạn mặc định của một link thanh toán VNPay
export const PAYMENT_EXPIRY_GRACE_MS = 15 * 60 * 1000;
// Số đơn tối đa huỷ trong một lần chạy, phần còn lại để lần chạy sau
const EXPIRY_BATCH_SIZE = 200;

// Chỉ cho phép chuyển trạng thái theo chiều tiến.
// Huỷ đơn đi qua cancel(), hoàn tiền đi qua refund service.
const ORDER_STATUS_TRANSITIONS: Partial<Record<OrderStatus, OrderStatus[]>> = {
  [OrderStatus.PENDING]: [OrderStatus.CONFIRMED],
  [OrderStatus.CONFIRMED]: [OrderStatus.SHIPPING],
  [OrderStatus.SHIPPING]: [OrderStatus.DELIVERED],
};

// Đơn ở các trạng thái này không được cập nhật nữa
const CLOSED_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.CANCELLED,
  OrderStatus.DELIVERY_FAILED,
  OrderStatus.REFUNDED,
];

// Đơn ở các trạng thái này không tính vào doanh thu
const NON_REVENUE_STATUSES: OrderStatus[] = [
  OrderStatus.CANCELLED,
  OrderStatus.DELIVERY_FAILED,
  OrderStatus.REFUNDED,
];

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(Coupon.name)
    private readonly couponModel: Model<CouponDocument>,
    @InjectModel(Payment.name)
    private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(ProductVariant.name)
    private readonly productVariantModel: Model<ProductVariantDocument>,
    @InjectModel(Cart.name)
    private readonly cartModel: Model<CartDocument>,
    private readonly addressesService: AddressesService,
    private readonly paymentsService: PaymentsService,
    private readonly notificationsService: NotificationsService,
    @InjectConnection() private readonly connection?: Connection,
  ) {}

  // Transaction chỉ chạy trên replica set hoặc sharded cluster
  private transactionsSupported = false;

  async onModuleInit() {
    if (!this.connection?.db) return;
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
    if (!this.transactionsSupported) {
      this.logger.warn(
        'MongoDB không phải replica set: các thao tác nhiều bước (đơn hàng, thanh toán, hoàn tiền) dùng hoàn tác thủ công thay cho transaction',
      );
    }
  }

  private assertAdmin(userRole: UserRole) {
    if (userRole !== UserRole.ADMIN) {
      throw new ForbiddenException('Bạn không có quyền thực hiện thao tác này');
    }
  }

  /**
   * Admin truy cập được mọi đơn; user thường chỉ truy cập được đơn của mình.
   */
  private async findAccessibleOrThrow(
    _id: string,
    userId: string,
    userRole: UserRole,
  ): Promise<OrderDocument> {
    validateObjectIdHelper(_id);

    const order = await this.orderModel.findById(_id);
    if (!order) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }

    if (userRole !== UserRole.ADMIN && order.user.toString() !== userId) {
      throw new ForbiddenException('Bạn không có quyền truy cập đơn hàng này');
    }

    return order;
  }

  /**
   * Chạy `work` trong transaction nếu MongoDB hỗ trợ, ngược lại chạy thẳng.
   * Transaction có thể chạy lại `work` khi gặp xung đột ghi, nên `work` chỉ
   * được ghi vào database (qua session) và không gửi thông báo hay gọi dịch vụ
   * ngoài; việc đó làm sau khi hàm này trả về.
   */
  private runInTransaction<T>(
    work: (session?: ClientSession) => Promise<T>,
  ): Promise<T> {
    return runInTransaction(this.connection, this.transactionsSupported, work);
  }

  /**
   * Hoàn kho + hoàn lượt dùng coupon.
   * - Không có session: không throw để không che lỗi gốc của caller; lỗi hoàn
   *   tác chỉ được log lại để xử lý thủ công.
   * - Có session: để lỗi nổi lên, vì transaction phải huỷ toàn bộ chứ không
   *   được commit khi mới hoàn kho được một phần.
   */
  private async restoreStockAndCoupon(
    stockChanges: Array<{
      productId: string;
      variantId?: string;
      quantity: number;
    }>,
    couponId?: string,
    session?: ClientSession,
  ) {
    for (const { productId, variantId, quantity } of stockChanges) {
      try {
        await restockItem(
          this.productModel,
          this.productVariantModel,
          productId,
          variantId,
          quantity,
          session,
        );
      } catch (error) {
        if (session) throw error;
        this.logger.error(
          `Không hoàn được kho cho sản phẩm ${productId} (+${quantity})`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    if (couponId) {
      try {
        await this.couponModel.findByIdAndUpdate(
          couponId,
          { $inc: { usedCount: -1 } },
          ...sessionArgs(session),
        );
      } catch (error) {
        if (session) throw error;
        this.logger.error(
          `Không hoàn được lượt dùng coupon ${couponId}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
  }

  private async paginate(
    baseFilter: Record<string, unknown>,
    query: Record<string, any>,
    current: number,
    pageSize: number,
  ) {
    // Khoảng ngày tạo là tham số riêng (thời điểm ISO, cận trên không tính)
    const createdFrom = readQueryDate(query, 'createdFrom');
    const createdTo = readQueryDate(query, 'createdTo');
    if (createdFrom && createdTo && createdFrom >= createdTo) {
      throw new BadRequestException('Khoảng ngày lọc không hợp lệ');
    }
    // Tìm theo mã đơn: escape ở server, không nhận regex do client tự viết
    const search = readQueryString(query, 'search');
    const rest = { ...query };
    delete rest.search;
    delete rest.createdFrom;
    delete rest.createdTo;

    const { filter, sort } = aqp(rest);
    delete filter.current;
    delete filter.pageSize;
    sanitizeQueryFilter(filter);
    // Giá trị enum/boolean sai trả 400 thay vì danh sách rỗng hoặc CastError
    validateFilterValues(filter, {
      status: Object.values(OrderStatus),
      paymentStatus: Object.values(PaymentStatus),
      paymentMethod: Object.values(PaymentMethod),
    });
    // Khách không được dò giá nhập bằng cách lọc/sắp xếp đơn của mình theo nó
    removeQueryField(filter, sort, 'items.costPrice');

    if (search) {
      filter.orderCode = { $regex: escapeRegex(search), $options: 'i' };
    }
    if (createdFrom || createdTo) {
      filter.createdAt = {
        ...(createdFrom && { $gte: createdFrom }),
        ...(createdTo && { $lt: createdTo }),
      };
    }

    // Gán SAU khi parse query để client không ghi đè được filter bắt buộc
    Object.assign(filter, baseFilter);

    const page = Number.isInteger(current) && current > 0 ? current : 1;
    const size =
      Number.isInteger(pageSize) && pageSize > 0
        ? Math.min(pageSize, MAX_PAGE_SIZE)
        : DEFAULT_PAGE_SIZE;

    // Sort mặc định để phân trang ổn định
    const sortOption =
      sort && Object.keys(sort).length > 0 ? sort : { createdAt: -1 };

    const [totalItems, results] = await Promise.all([
      this.orderModel.countDocuments(filter),
      this.orderModel
        .find(filter)
        .sort(sortOption as any)
        .skip((page - 1) * size)
        .limit(size)
        .populate('user', 'name email'),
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

  async create(userId: string, createOrderDto: CreateOrderDto) {
    const { items, addressId, shippingAddress, coupon, note, paymentMethod } =
      createOrderDto;

    validateObjectIdHelper(userId);

    if (!items || items.length === 0) {
      throw new BadRequestException('items không được rỗng');
    }

    if (addressId && shippingAddress) {
      throw new BadRequestException(
        'Chỉ được chọn 1 trong 2: addressId hoặc shippingAddress',
      );
    }

    if (!addressId && !shippingAddress) {
      throw new BadRequestException(
        'Phải cung cấp addressId hoặc shippingAddress',
      );
    }

    let snapshotShippingAddress: {
      fullName: string;
      phone: string;
      province: string;
      district: string;
      ward: string;
      detail: string;
    };

    if (addressId) {
      const address = await this.addressesService.findOne(addressId, userId);
      snapshotShippingAddress = {
        fullName: address.fullName,
        phone: address.phone,
        province: address.province,
        district: address.district,
        ward: address.ward,
        detail: address.detail,
      };
    } else {
      if (!shippingAddress) {
        throw new BadRequestException(
          'Phải cung cấp addressId hoặc shippingAddress',
        );
      }

      snapshotShippingAddress = {
        fullName: shippingAddress.fullName,
        phone: shippingAddress.phone,
        province: shippingAddress.province,
        district: shippingAddress.district,
        ward: shippingAddress.ward,
        detail: shippingAddress.detail,
      };
    }

    const itemSnapshots: Array<{
      product: string;
      variant?: string;
      productName: string;
      variantName?: string;
      image: string;
      price: number;
      costPrice?: number;
      quantity: number;
    }> = [];
    const stockChecks = new Map<
      string,
      { productId: string; variantId?: string; quantity: number }
    >();

    let subtotal = 0;

    for (const item of items) {
      validateObjectIdHelper(item.product);
      if (!Number.isInteger(item.quantity) || item.quantity < 1) {
        throw new BadRequestException(
          'quantity của từng item phải là số nguyên lớn hơn 0',
        );
      }

      // Lấy kèm giá nhập (mặc định bị ẩn) để lưu snapshot giá vốn vào đơn
      const product = await this.productModel.findById(
        item.product,
        '+costPrice',
      );
      if (!product) {
        throw new NotFoundException(`Không tìm thấy sản phẩm ${item.product}`);
      }
      if (!product.isActive) {
        throw new BadRequestException(`Sản phẩm ${product.name} đã ngừng bán`);
      }

      let variant: ProductVariantDocument | null = null;
      if (item.variant) {
        variant = await this.productVariantModel.findOne(
          {
            _id: item.variant,
            product: item.product,
            isActive: true,
          },
          '+costPrice',
        );
        if (!variant) {
          throw new NotFoundException(
            `Không tìm thấy biến thể sản phẩm ${item.variant}`,
          );
        }
        if (variant.stock < item.quantity) {
          throw new BadRequestException(
            `Biến thể ${variant.name} không đủ tồn kho. Còn ${variant.stock}, cần ${item.quantity}`,
          );
        }
      } else if (
        await this.productVariantModel.exists({ product: item.product })
      ) {
        // Tồn kho sản phẩm có biến thể chỉ là tổng hiển thị, phải trừ ở biến thể
        throw new BadRequestException(
          `Vui lòng chọn phân loại cho sản phẩm ${product.name}`,
        );
      } else if (product.stock < item.quantity) {
        throw new BadRequestException(
          `Sản phẩm ${product.name} không đủ tồn kho. Còn ${product.stock}, cần ${item.quantity}`,
        );
      }

      const productId = item.product.toString();
      const variantId = item.variant?.toString();
      const stockKey = variantId ?? productId;
      const stockCheck = stockChecks.get(stockKey);
      if (stockCheck) {
        stockCheck.quantity += item.quantity;
      } else {
        stockChecks.set(stockKey, {
          productId,
          variantId,
          quantity: item.quantity,
        });
      }

      const itemPrice = variant?.price ?? product.basePrice;
      subtotal += itemPrice * item.quantity;
      // Biến thể chưa nhập giá vốn thì dùng giá vốn của sản phẩm
      const itemCost = variant?.costPrice ?? product.costPrice;

      itemSnapshots.push({
        product: productId,
        ...(variantId && { variant: variantId }),
        productName: product.name,
        ...(variant && { variantName: variant.name }),
        image: variant?.images?.[0] ?? product.images?.[0] ?? '',
        price: itemPrice,
        ...(itemCost != null && { costPrice: itemCost }),
        quantity: item.quantity,
      });
    }

    let discount = 0;
    // TODO: tính shippingFee dựa trên snapshotShippingAddress/tổng khối lượng đơn — hiện đang hardcode 0
    const shippingFee = 0;

    if (coupon) {
      validateObjectIdHelper(coupon);

      const currentTime = new Date();
      const couponDoc = await this.couponModel.findOne({
        _id: coupon,
        isActive: true,
        startDate: { $lte: currentTime },
        endDate: { $gte: currentTime },
        $expr: { $lt: ['$usedCount', '$usageLimit'] },
      });

      if (!couponDoc) {
        throw new BadRequestException(
          'Mã giảm giá không hợp lệ hoặc đã hết lượt sử dụng',
        );
      }

      if (couponDoc.minOrderValue && subtotal < couponDoc.minOrderValue) {
        throw new BadRequestException(
          `Đơn hàng tối thiểu phải từ ${couponDoc.minOrderValue} để áp dụng mã này`,
        );
      }

      if (couponDoc.discountType === DiscountType.PERCENT) {
        discount = Math.min(
          subtotal * (couponDoc.discountValue / 100),
          couponDoc.maxDiscount ?? subtotal,
        );
      } else {
        discount = Math.min(
          couponDoc.discountValue,
          couponDoc.maxDiscount ?? couponDoc.discountValue,
        );
      }
    }

    // VND không có phần lẻ; số tiền lưu phải khớp với số tiền gửi sang cổng thanh toán
    discount = Math.round(discount);
    const total = Math.max(Math.round(subtotal - discount + shippingFee), 0);

    const writeInput: OrderWriteInput = {
      userId,
      coupon,
      itemSnapshots,
      stockChecks: [...stockChecks.values()],
      shippingAddress: snapshotShippingAddress,
      subtotal,
      discount,
      shippingFee,
      total,
      paymentMethod,
      note,
    };
    // Có transaction: lỗi ở bất kỳ bước nào thì MongoDB huỷ toàn bộ, kể cả khi
    // process chết giữa chừng. Không có: tự hoàn tác những bước đã ghi
    const { order, payment, lowStockItems } =
      this.connection && this.transactionsSupported
        ? await this.connection.transaction((session) =>
            this.writeOrder(writeInput, session),
          )
        : await this.writeOrderWithCompensation(writeInput);

    // Các bước dưới chạy sau khi đơn đã lưu chắc chắn; lỗi ở đây không huỷ đơn
    try {
      const itemFilters = items.map((item) => {
        if (item.variant) {
          return { product: item.product, variant: item.variant };
        }
        return { product: item.product, variant: { $exists: false } };
      });
      await this.cartModel.updateOne(
        { user: userId },
        { $pull: { items: { $or: itemFilters } } },
      );
    } catch (cartError) {
      this.logger.error(
        `Không thể dọn dẹp giỏ hàng cho user ${userId} sau khi đặt đơn:`,
        cartError instanceof Error ? cartError.stack : String(cartError),
      );
    }

    // Thông báo chạy nền, không chờ: chúng chiếm 5/13 lệnh DB của một đơn và
    // phải chờ ghi journal, trong khi đơn đã lưu xong. Các hàm notify tự bắt lỗi;
    // catch thêm để chắc chắn không có unhandled rejection làm sập process
    void Promise.all([
      this.notificationsService.notifyOrderStatus(order),
      this.notificationsService.notifyAdminsNewOrder(order),
      this.notificationsService.notifyAdminsLowStock(lowStockItems),
    ]).catch((error) =>
      this.logger.error(
        `Không gửi được thông báo cho đơn ${order.orderCode}`,
        error instanceof Error ? error.stack : String(error),
      ),
    );

    return {
      message: 'Tạo đơn hàng thành công',
      order: hideItemCosts(order),
      payment,
    };
  }

  /**
   * Ghi đơn: trừ kho, tăng lượt dùng coupon, tạo order và payment.
   * Có session thì mọi lệnh chạy trong transaction; transaction có thể chạy lại
   * hàm này khi gặp xung đột ghi, nên mọi trạng thái phải tạo mới trong hàm.
   * `applied` ghi lại những gì đã ghi để hoàn tác khi không có transaction.
   */
  private async writeOrder(
    input: OrderWriteInput,
    session?: ClientSession,
    applied?: AppliedOrderWrites,
  ) {
    const { userId, coupon, itemSnapshots } = input;
    // Mặt hàng mà đơn này làm tồn kho rơi xuống ngưỡng thấp (mỗi lần trừ kho là
    // atomic nên chỉ đúng một đơn vượt ngưỡng, admin không bị báo trùng)
    const lowStockItems: LowStockItem[] = [];
    const productNameOf = (productId: string) =>
      itemSnapshots.find((item) => item.product === productId)?.productName ??
      productId;
    const crossedLowStock = (stock: number, quantity: number) =>
      stock <= LOW_STOCK_THRESHOLD && stock + quantity > LOW_STOCK_THRESHOLD;

    const orderCode = `ORD-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;

    const reserveStock = async () => {
      for (const { productId, variantId, quantity } of input.stockChecks) {
        if (variantId) {
          const updatedVariant =
            await this.productVariantModel.findOneAndUpdate(
              { _id: variantId, product: productId, stock: { $gte: quantity } },
              { $inc: { stock: -quantity } },
              { returnDocument: 'after', session },
            );
          if (!updatedVariant) {
            throw new BadRequestException(
              'Có biến thể sản phẩm không còn đủ hàng để đặt đơn',
            );
          }
          if (crossedLowStock(updatedVariant.stock, quantity)) {
            lowStockItems.push({
              productName: productNameOf(productId),
              variantName: updatedVariant.name,
              stock: updatedVariant.stock,
            });
          }
          // Tồn kho sản phẩm có biến thể là tổng các biến thể nên trừ theo.
          // Dùng $inc để các đơn chạy cùng lúc không ghi đè lẫn nhau
          await this.productModel.findByIdAndUpdate(
            productId,
            { $inc: { soldCount: quantity, stock: -quantity } },
            { session },
          );
        } else {
          // Trừ kho và tăng soldCount trong cùng một lệnh: bớt một lần ghi và
          // transaction giữ document sản phẩm ngắn hơn, ít xung đột hơn
          const updatedProduct = await this.productModel.findOneAndUpdate(
            { _id: productId, stock: { $gte: quantity } },
            { $inc: { stock: -quantity, soldCount: quantity } },
            { returnDocument: 'after', session },
          );
          if (!updatedProduct) {
            throw new BadRequestException(
              'Có sản phẩm không còn đủ hàng để đặt đơn',
            );
          }
          if (crossedLowStock(updatedProduct.stock, quantity)) {
            lowStockItems.push({
              productName: updatedProduct.name,
              stock: updatedProduct.stock,
            });
          }
        }
        applied?.stockChanges.push({ productId, variantId, quantity });
      }
    };

    const applyCoupon = async () => {
      if (coupon) {
        const currentTime = new Date();
        const updatedCoupon = await this.couponModel.findOneAndUpdate(
          {
            _id: coupon,
            isActive: true,
            startDate: { $lte: currentTime },
            endDate: { $gte: currentTime },
            $expr: { $lt: ['$usedCount', '$usageLimit'] },
          },
          { $inc: { usedCount: 1 } },
          { returnDocument: 'after', session },
        );

        if (!updatedCoupon) {
          throw new BadRequestException('Mã giảm giá đã hết lượt sử dụng');
        }
        if (applied) applied.couponApplied = true;
      }
    };

    const createOrderAndPayment = async () => {
      const [order] = await this.orderModel.create(
        [
          {
            orderCode,
            user: userId,
            items: itemSnapshots,
            shippingAddress: input.shippingAddress,
            coupon: coupon ?? undefined,
            subtotal: input.subtotal,
            discount: input.discount,
            shippingFee: input.shippingFee,
            total: input.total,
            status: OrderStatus.PENDING,
            paymentStatus: PaymentStatus.UNPAID,
            paymentMethod: input.paymentMethod,
            note: input.note,
          },
        ],
        { session },
      );
      if (applied) applied.orderId = order._id.toString();

      const payment = await this.paymentsService.createForOrder(
        userId,
        order._id.toString(),
        order.orderCode,
        order.total,
        input.paymentMethod,
        session,
      );
      return { order, payment };
    };

    // Trừ kho trước: hết hàng thì dừng ngay, chưa tạo gì phải huỷ hay xoá.
    // Trong transaction, nhiều đơn cùng mua một sản phẩm sẽ gặp WriteConflict
    // ngay ở lệnh đầu tiên nên lần chạy lại rẻ (đã đo: trừ kho sau cùng chậm hơn)
    await reserveStock();
    await applyCoupon();
    return { ...(await createOrderAndPayment()), lowStockItems };
  }

  /**
   * Dùng khi MongoDB không hỗ trợ transaction (không phải replica set):
   * lỗi giữa chừng thì hoàn lại những gì đã ghi. Process chết giữa chừng thì
   * không hoàn tác được, đây là lý do nên chạy replica set.
   */
  private async writeOrderWithCompensation(input: OrderWriteInput) {
    const applied: AppliedOrderWrites = {
      stockChanges: [],
      couponApplied: false,
    };
    try {
      return await this.writeOrder(input, undefined, applied);
    } catch (err) {
      // Xoá order trước để không để lại đơn "mồ côi" không có payment
      if (applied.orderId) {
        try {
          await this.orderModel.findByIdAndDelete(applied.orderId);
        } catch (error) {
          this.logger.error(
            `Không xoá được đơn mồ côi ${applied.orderId}`,
            error instanceof Error ? error.stack : String(error),
          );
        }
      }
      await this.restoreStockAndCoupon(
        applied.stockChanges,
        applied.couponApplied ? input.coupon : undefined,
      );
      throw err;
    }
  }

  /** Đơn hàng của chính user đang đăng nhập */
  async findAll(
    userId: string,
    query: Record<string, any>,
    current: number,
    pageSize: number,
  ) {
    return this.paginate({ user: userId }, query, current, pageSize);
  }

  /** Toàn bộ đơn hàng — chỉ admin */
  async findAllForAdmin(
    userRole: UserRole,
    query: Record<string, any>,
    current: number,
    pageSize: number,
  ) {
    this.assertAdmin(userRole);
    return this.paginate({}, query, current, pageSize);
  }

  async findOne(userId: string, userRole: UserRole, _id: string) {
    return this.findAccessibleOrThrow(_id, userId, userRole);
  }

  async findByOrderCode(userId: string, userRole: UserRole, orderCode: string) {
    const normalizedOrderCode = orderCode?.trim();
    if (!normalizedOrderCode) {
      throw new BadRequestException('orderCode không được để trống');
    }

    const filter =
      userRole === UserRole.ADMIN
        ? { orderCode: normalizedOrderCode }
        : { orderCode: normalizedOrderCode, user: userId };

    const order = await this.orderModel.findOne(filter);
    if (!order) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }

    return order;
  }

  async update(
    userId: string,
    userRole: UserRole,
    updateOrderDto: UpdateOrderDto,
  ) {
    const { _id, ...updateData } = updateOrderDto;
    const isAdmin = userRole === UserRole.ADMIN;

    const order = await this.findAccessibleOrThrow(_id, userId, userRole);

    if (
      updateData.status === OrderStatus.REFUNDED ||
      updateData.paymentStatus === PaymentStatus.REFUNDED
    ) {
      throw new BadRequestException(
        'Trạng thái hoàn tiền phải được xử lý qua refund service',
      );
    }

    if (updateData.status === OrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Huỷ đơn hàng phải thực hiện qua route huỷ đơn (PATCH /orders/cancel/:id)',
      );
    }

    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
      throw new BadRequestException('Đơn hàng đã kết thúc, không thể cập nhật');
    }

    if (!isAdmin) {
      if (updateData.status || updateData.paymentStatus) {
        throw new ForbiddenException(
          'Bạn không có quyền cập nhật trạng thái đơn hàng',
        );
      }

      if (order.status !== OrderStatus.PENDING) {
        throw new BadRequestException(
          'Chỉ có thể cập nhật địa chỉ giao hàng hoặc ghi chú khi đơn hàng đang chờ xử lý',
        );
      }
    }

    if (updateData.status !== undefined && updateData.status !== order.status) {
      const allowed = ORDER_STATUS_TRANSITIONS[order.status] ?? [];
      if (!allowed.includes(updateData.status)) {
        throw new BadRequestException(
          `Không thể chuyển trạng thái đơn hàng từ ${order.status} sang ${updateData.status}`,
        );
      }
    }

    let payment: PaymentDocument | null = null;
    if (updateData.paymentStatus !== undefined) {
      payment = await this.paymentModel.findOne(paymentOrderFilter(order._id));
      if (!payment) {
        throw new NotFoundException('Không tìm thấy payment của đơn hàng');
      }

      if (payment.paymentMethod !== PaymentMethod.COD) {
        throw new BadRequestException(
          'Chỉ được cập nhật paymentStatus thủ công cho đơn hàng COD',
        );
      }
    }

    // Whitelist field cho cả user lẫn admin
    const allowedUpdateData: Record<string, unknown> = {};
    if (updateData.shippingAddress) {
      allowedUpdateData.shippingAddress = updateData.shippingAddress;
    }
    if (updateData.note !== undefined) {
      allowedUpdateData.note = updateData.note;
    }
    if (isAdmin) {
      if (updateData.status !== undefined) {
        allowedUpdateData.status = updateData.status;
      }
      if (updateData.paymentStatus !== undefined) {
        allowedUpdateData.paymentStatus = updateData.paymentStatus;
      }
    }

    if (Object.keys(allowedUpdateData).length === 0) {
      throw new BadRequestException('Không có thông tin hợp lệ để cập nhật');
    }

    const updated = await this.orderModel.findByIdAndUpdate(
      _id,
      allowedUpdateData,
      { returnDocument: 'after', runValidators: true },
    );

    if (!updated) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }

    // Đồng bộ trạng thái sang Payment để 2 collection không bị lệch nhau
    if (payment && updateData.paymentStatus !== undefined) {
      const isPaid = updateData.paymentStatus === PaymentStatus.PAID;
      await this.paymentModel.updateOne(
        { _id: payment._id },
        isPaid
          ? { status: PaymentTransactionStatus.SUCCESS, paidAt: new Date() }
          : {
              status: PaymentTransactionStatus.PENDING,
              $unset: { paidAt: 1 },
            },
      );
    }

    if (
      allowedUpdateData.status !== undefined &&
      order.status !== updated.status
    ) {
      await this.notificationsService.notifyOrderStatus(updated);
    }
    if (
      allowedUpdateData.paymentStatus !== undefined &&
      order.paymentStatus !== updated.paymentStatus
    ) {
      await this.notificationsService.notifyPaymentStatus(
        updated,
        updated.paymentStatus,
      );
    }

    return { message: 'Cập nhật đơn hàng thành công', order: updated };
  }

  /**
   * Huỷ đơn: hoàn kho + hoàn lượt dùng coupon.
   * - User: chỉ huỷ được đơn PENDING của mình.
   * - Admin: huỷ được đơn PENDING hoặc CONFIRMED.
   * - Đơn đã thanh toán phải đi qua refund service.
   */
  async cancel(userId: string, userRole: UserRole, _id: string) {
    const order = await this.findAccessibleOrThrow(_id, userId, userRole);

    if (order.paymentStatus !== PaymentStatus.UNPAID) {
      throw new BadRequestException(
        'Đơn hàng đã thanh toán, vui lòng xử lý qua refund service',
      );
    }

    const cancellableStatuses =
      userRole === UserRole.ADMIN
        ? [OrderStatus.PENDING, OrderStatus.CONFIRMED]
        : [OrderStatus.PENDING];

    if (!cancellableStatuses.includes(order.status)) {
      throw new BadRequestException(
        'Đơn hàng ở trạng thái hiện tại không thể huỷ',
      );
    }

    const cancelled = await this.cancelUnpaidOrder({
      _id,
      status: { $in: cancellableStatuses },
    });

    if (!cancelled) {
      throw new BadRequestException(
        'Đơn hàng vừa được cập nhật, không thể huỷ. Vui lòng tải lại',
      );
    }

    return { message: 'Huỷ đơn hàng thành công', order: cancelled };
  }

  /**
   * Huỷ đơn chưa thanh toán khớp filter, rồi mới hoàn kho, coupon và báo khách.
   * Chuyển trạng thái nguyên tử: 2 request huỷ cùng lúc (hoặc huỷ cùng lúc với
   * IPN ghi PAID) thì chỉ 1 request thắng, tránh hoàn kho 2 lần.
   * Trả null khi đơn không còn khớp điều kiện.
   *
   * Có transaction thì đổi trạng thái, vô hiệu hoá payment và hoàn kho/coupon
   * thành một khối: process chết giữa chừng không để lại đơn đã huỷ mà kho
   * chưa hoàn. Thông báo gửi sau khi commit. `claim` chạy đầu khối, trả false
   * thì dừng và không đụng đến đơn.
   */
  private async cancelUnpaidOrder(
    filter: Record<string, unknown>,
    claim?: (session?: ClientSession) => Promise<boolean>,
  ) {
    const cancelled = await this.runInTransaction(async (session) => {
      if (claim && !(await claim(session))) return null;

      const order = await this.orderModel.findOneAndUpdate(
        { ...filter, paymentStatus: PaymentStatus.UNPAID },
        { status: OrderStatus.CANCELLED },
        { returnDocument: 'after', session },
      );
      if (!order) return null;

      // Vô hiệu hoá giao dịch đang chờ để không cấp thêm link thanh toán cho đơn đã huỷ
      await this.paymentModel.updateOne(
        {
          ...paymentOrderFilter(order._id),
          status: {
            $in: [
              PaymentTransactionStatus.PENDING,
              PaymentTransactionStatus.FAILED,
            ],
          },
        },
        { status: PaymentTransactionStatus.EXPIRED },
        ...sessionArgs(session),
      );

      await this.restoreStockAndCoupon(
        order.items.map((item) => ({
          productId: item.product.toString(),
          variantId: item.variant?.toString(),
          quantity: item.quantity,
        })),
        order.coupon?.toString(),
        session,
      );
      return order;
    });
    if (!cancelled) return null;

    await this.notificationsService.notifyOrderStatus(cancelled);
    return cancelled;
  }

  /**
   * Huỷ đơn VNPay quá hạn thanh toán để trả hàng về kho. Gọi định kỳ từ
   * OrderExpiryScheduler.
   * - Chỉ huỷ đơn còn PENDING: đơn admin đã xác nhận thì để admin xử lý.
   * - Chờ thêm PAYMENT_EXPIRY_GRACE_MS sau expiresAt để khách đang thanh toán
   *   dở trên VNPay kịp hoàn tất. Tiền về sau khi đã huỷ vẫn được IPN ghi nhận
   *   và gắn requiresManualRefund như mọi đơn đã đóng.
   * - Chạy song song trên nhiều instance vẫn an toàn: mỗi đơn chỉ một lần huỷ.
   * Trả về số đơn đã huỷ.
   */
  async cancelExpiredUnpaidOrders(now = new Date()) {
    const cutoff = new Date(now.getTime() - PAYMENT_EXPIRY_GRACE_MS);
    const expiredFilter = {
      paymentMethod: PaymentMethod.VNPAY,
      status: {
        $in: [
          PaymentTransactionStatus.PENDING,
          PaymentTransactionStatus.FAILED,
        ],
      },
      expiresAt: { $lt: cutoff },
    };

    // Lọc sẵn đơn còn PENDING ngay trong query để payment của đơn admin đã
    // xác nhận không chiếm chỗ trong mỗi lô
    const candidates = await this.paymentModel.aggregate<{
      _id: Types.ObjectId;
      orderId: Types.ObjectId;
    }>([
      { $match: expiredFilter },
      { $sort: { expiresAt: 1 } },
      {
        $lookup: {
          from: this.orderModel.collection.name,
          localField: 'orderId',
          foreignField: '_id',
          pipeline: [
            {
              $match: {
                status: OrderStatus.PENDING,
                paymentStatus: PaymentStatus.UNPAID,
              },
            },
            { $project: { _id: 1 } },
          ],
          as: 'openOrder',
        },
      },
      { $match: { 'openOrder.0': { $exists: true } } },
      { $limit: EXPIRY_BATCH_SIZE },
      { $project: { orderId: 1 } },
    ]);

    let cancelledCount = 0;
    for (const { _id, orderId } of candidates) {
      try {
        // Khoá payment trước: khách vừa bấm thanh toán lại (retry gia hạn
        // expiresAt) thì điều kiện không còn khớp và đơn được giữ nguyên.
        // Khoá và huỷ nằm cùng một transaction nên không còn tình trạng
        // payment đã EXPIRED mà đơn vẫn mở và không được quét lại
        const cancelled = await this.cancelUnpaidOrder(
          { _id: orderId, status: OrderStatus.PENDING },
          async (session) => {
            const claimed = await this.paymentModel.updateOne(
              { _id, ...expiredFilter },
              { status: PaymentTransactionStatus.EXPIRED },
              ...sessionArgs(session),
            );
            return claimed.modifiedCount > 0;
          },
        );
        if (cancelled) cancelledCount++;
      } catch (error) {
        // Một đơn lỗi không chặn các đơn còn lại; lần chạy sau sẽ thử lại
        this.logger.error(
          `Không huỷ được đơn quá hạn thanh toán ${String(orderId)}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
    return cancelledCount;
  }

  /**
   * Giao thất bại (khách không nhận hàng) — chỉ admin, chỉ với đơn đang giao.
   * Hoàn kho và lượt coupon ngay. Đơn đã thanh toán không tự hoàn tiền:
   * gắn cờ trên payment và báo admin hoàn thủ công.
   */
  async markDeliveryFailed(userRole: UserRole, _id: string) {
    this.assertAdmin(userRole);
    validateObjectIdHelper(_id);

    // Chuyển trạng thái nguyên tử: 2 request cùng lúc chỉ 1 request thắng,
    // tránh hoàn kho 2 lần. IPN chỉ ghi PAID khi đơn chưa đóng, nên paymentStatus
    // đọc được ở đây là trạng thái cuối cùng của đơn.
    // Có transaction thì đổi trạng thái, cập nhật payment và hoàn kho/coupon
    // là một khối; thông báo gửi sau khi commit
    const { failed, refundTransactionId } = await this.runInTransaction(
      async (session) => {
        const order = await this.orderModel.findOneAndUpdate(
          { _id, status: OrderStatus.SHIPPING },
          { status: OrderStatus.DELIVERY_FAILED },
          { returnDocument: 'after', session },
        );

        if (!order) {
          const exists = await this.orderModel.exists({ _id });
          if (!exists) {
            throw new NotFoundException('Không tìm thấy đơn hàng');
          }
          throw new BadRequestException(
            'Chỉ đánh dấu giao thất bại cho đơn đang giao. Vui lòng tải lại',
          );
        }

        let transactionId: string | undefined;
        if (order.paymentStatus === PaymentStatus.PAID) {
          const payment = await this.paymentModel.findOneAndUpdate(
            paymentOrderFilter(order._id),
            { requiresManualRefund: true },
            { returnDocument: 'after', session },
          );
          transactionId = payment?.transactionId;
        } else {
          // Vô hiệu hoá giao dịch đang chờ để không cấp thêm link thanh toán
          await this.paymentModel.updateOne(
            {
              ...paymentOrderFilter(order._id),
              status: {
                $in: [
                  PaymentTransactionStatus.PENDING,
                  PaymentTransactionStatus.FAILED,
                ],
              },
            },
            { status: PaymentTransactionStatus.EXPIRED },
            ...sessionArgs(session),
          );
        }

        await this.restoreStockAndCoupon(
          order.items.map((item) => ({
            productId: item.product.toString(),
            variantId: item.variant?.toString(),
            quantity: item.quantity,
          })),
          order.coupon?.toString(),
          session,
        );
        return { failed: order, refundTransactionId: transactionId };
      },
    );

    if (failed.paymentStatus === PaymentStatus.PAID) {
      await this.notificationsService.notifyAdminsDeliveryFailedRefund(
        failed.orderCode,
        failed.total,
        refundTransactionId,
      );
    }
    await this.notificationsService.notifyOrderStatus(failed);

    return { message: 'Đã đánh dấu đơn giao không thành công', order: failed };
  }

  /** Xoá cứng — chỉ admin, và chỉ với đơn đã huỷ (dọn dữ liệu) */
  async remove(userRole: UserRole, _id: string) {
    this.assertAdmin(userRole);
    validateObjectIdHelper(_id);

    const order = await this.orderModel.findById(_id);
    if (!order) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }

    if (order.status !== OrderStatus.CANCELLED) {
      throw new BadRequestException('Chỉ được xoá đơn hàng đã huỷ');
    }

    await this.paymentModel.deleteMany(paymentOrderFilter(order._id));
    await this.orderModel.findByIdAndDelete(_id);

    return { message: 'Xoá đơn hàng thành công' };
  }

  async getStats() {
    const now = new Date();
    const startOfToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const [byStatus, today, revenue] = await Promise.all([
      this.orderModel.aggregate<{ _id: OrderStatus; count: number }>([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.orderModel.countDocuments({ createdAt: { $gte: startOfToday } }),
      // Doanh thu tính giống trang dashboard: đơn đã giao hoặc đã thanh toán,
      // trừ đơn đã hủy, giao thất bại hoặc hoàn tiền
      this.orderModel.aggregate<{ sum: number }>([
        {
          $match: {
            status: { $nin: NON_REVENUE_STATUSES },
            $or: [
              { status: OrderStatus.DELIVERED },
              { paymentStatus: PaymentStatus.PAID },
            ],
          },
        },
        { $group: { _id: null, sum: { $sum: '$total' } } },
      ]),
    ]);
    const count = (...statuses: OrderStatus[]) =>
      byStatus
        .filter((row) => statuses.includes(row._id))
        .reduce((sum, row) => sum + row.count, 0);
    return {
      total: count(...Object.values(OrderStatus)),
      today,
      pending: count(OrderStatus.PENDING),
      processing: count(OrderStatus.CONFIRMED, OrderStatus.SHIPPING),
      delivered: count(OrderStatus.DELIVERED),
      cancelled: count(OrderStatus.CANCELLED),
      deliveryFailed: count(OrderStatus.DELIVERY_FAILED),
      returns: count(
        OrderStatus.RETURN_REQUESTED,
        OrderStatus.RETURN_APPROVED,
        OrderStatus.RETURN_RECEIVED,
        OrderStatus.RETURN_REJECTED,
        OrderStatus.REFUNDED,
      ),
      revenue: revenue[0]?.sum ?? 0,
    };
  }
}
