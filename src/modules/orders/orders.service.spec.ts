import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscountType } from '../../common/enums/discount-type.enum.js';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import { UserRole } from '../../common/enums/user-role.enum.js';
import { paymentOrderFilter } from '../payments/schemas/payment.schema.js';
import { OrdersService, PAYMENT_EXPIRY_GRACE_MS } from './orders.service.js';

const USER_ID = '507f1f77bcf86cd799439011';
const ORDER_ID = '507f1f77bcf86cd799439012';
const PRODUCT_ID = '507f1f77bcf86cd799439013';
const COUPON_ID = '507f1f77bcf86cd799439014';
const VARIANT_ID = '507f1f77bcf86cd799439015';

const shippingAddress = {
  fullName: 'A',
  phone: '0900000000',
  province: 'P',
  district: 'D',
  ward: 'W',
  detail: 'X',
};

describe('OrdersService', () => {
  let orderModel: any;
  let productModel: any;
  let couponModel: any;
  let paymentModel: any;
  let variantModel: any;
  let cartModel: any;
  let paymentsService: any;
  let service: OrdersService;

  let notificationsService: any;
  let shippingService: any;

  beforeEach(() => {
    notificationsService = {
      notifyOrderStatus: vi.fn().mockResolvedValue(undefined),
      notifyPaymentStatus: vi.fn().mockResolvedValue(undefined),
      notifyAdminsNewOrder: vi.fn().mockResolvedValue(undefined),
      notifyAdminsLowStock: vi.fn().mockResolvedValue(undefined),
      notifyAdminsRefundRequested: vi.fn().mockResolvedValue(undefined),
      notifyAdminsManualRefund: vi.fn().mockResolvedValue(undefined),
    };
    shippingService = { calculateFee: vi.fn().mockResolvedValue(0) };
    orderModel = {
      findById: vi.fn(),
      findOneAndUpdate: vi.fn(),
      findByIdAndDelete: vi.fn(),
      // Giả lập document: toObject không liệt kê để so sánh bằng nhau như object thường.
      // Service gọi create([doc], { session }) nên nhận và trả về mảng
      create: vi.fn(async (docs: Record<string, unknown>[]) =>
        docs.map((data) => {
          const doc = { ...data, _id: ORDER_ID };
          Object.defineProperty(doc, 'toObject', {
            value: () => ({ ...doc }),
          });
          return doc;
        }),
      ),
    };
    productModel = {
      findById: vi.fn().mockResolvedValue({
        name: 'P',
        basePrice: 99999,
        stock: 10,
        images: [],
        isActive: true,
      }),
      findOneAndUpdate: vi.fn().mockResolvedValue({}),
      findByIdAndUpdate: vi.fn().mockResolvedValue({}),
    };
    couponModel = {
      findOne: vi.fn(),
      findOneAndUpdate: vi.fn().mockResolvedValue({}),
      findByIdAndUpdate: vi.fn().mockResolvedValue({}),
    };
    paymentModel = { findOne: vi.fn(), updateOne: vi.fn() };
    variantModel = {
      findOne: vi.fn(),
      findByIdAndUpdate: vi.fn(),
      exists: vi.fn().mockResolvedValue(null),
    };
    cartModel = { updateOne: vi.fn() };
    paymentsService = {
      createForOrder: vi.fn().mockResolvedValue({ payment: {} }),
    };
    service = new OrdersService(
      orderModel,
      productModel,
      couponModel,
      paymentModel,
      variantModel,
      cartModel,
      {} as any,
      paymentsService,
      notificationsService,
      shippingService,
    );
  });

  const createDto = (extra = {}) =>
    ({
      items: [{ product: PRODUCT_ID, quantity: 1 }],
      shippingAddress,
      paymentMethod: PaymentMethod.VNPAY,
      ...extra,
    }) as any;

  describe('danh sách đơn', () => {
    const mockList = () => {
      const chain = {
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        populate: vi.fn().mockResolvedValue([]),
      };
      orderModel.countDocuments = vi.fn().mockResolvedValue(0);
      orderModel.find = vi.fn().mockReturnValue(chain);
      return chain;
    };

    it('lọc khoảng ngày tạo, cận trên không tính', async () => {
      mockList();
      await service.findAllForAdmin(
        UserRole.ADMIN,
        {
          createdFrom: '2026-12-01T00:00:00+07:00',
          createdTo: '2026-12-08T00:00:00+07:00',
          status: 'PENDING',
        },
        1,
        10,
      );
      expect(orderModel.find).toHaveBeenCalledWith({
        status: 'PENDING',
        createdAt: {
          $gte: new Date('2026-11-30T17:00:00Z'),
          $lt: new Date('2026-12-07T17:00:00Z'),
        },
      });
    });

    it('báo 400 khi ngày sai định dạng hoặc khoảng ngược', async () => {
      mockList();
      await expect(
        service.findAllForAdmin(UserRole.ADMIN, { createdFrom: '1' }, 1, 10),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.findAllForAdmin(
          UserRole.ADMIN,
          { createdFrom: '2026-12-08', createdTo: '2026-12-01' },
          1,
          10,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(orderModel.find).not.toHaveBeenCalled();
    });

    it('bỏ toán tử nguy hiểm và giá vốn, giữ filter theo user', async () => {
      mockList();
      await service.findAll(
        USER_ID,
        {
          $where: 'sleep(1000)',
          'items.costPrice': '>0',
          user: 'người-khác',
          sort: '-items.costPrice',
        },
        1,
        10,
      );
      expect(orderModel.find).toHaveBeenCalledWith({ user: USER_ID });
    });

    it('search tìm mã đơn theo nguyên văn, ký tự đặc biệt được escape', async () => {
      mockList();
      await service.findAll(USER_ID, { search: ' ORD-(a+)+$ ' }, 1, 10);
      expect(orderModel.find).toHaveBeenCalledWith({
        orderCode: /ORD-\(a\+\)\+\$/i,
        user: USER_ID,
      });
    });

    it('báo 400 khi client gửi regex qua query', async () => {
      mockList();
      await expect(
        service.findAll(USER_ID, { orderCode: '/(a+)+$/' }, 1, 10),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.findAllForAdmin(
          UserRole.ADMIN,
          { filter: '{"orderCode":{"$regex":"(a+)+$"}}' },
          1,
          10,
        ),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.findAll(USER_ID, { search: ['a', 'b'] }, 1, 10),
      ).rejects.toThrow(BadRequestException);
      expect(orderModel.find).not.toHaveBeenCalled();
    });

    it('lọc nhiều trạng thái hợp lệ, báo 400 khi enum sai', async () => {
      mockList();
      await service.findAll(USER_ID, { status: 'PENDING,SHIPPING' }, 1, 10);
      expect(orderModel.find).toHaveBeenCalledWith({
        status: { $in: ['PENDING', 'SHIPPING'] },
        user: USER_ID,
      });
      for (const query of [
        { status: 'XYZ' },
        { paymentStatus: 'PAID_TWICE' },
        { paymentMethod: 'CASH' },
      ]) {
        await expect(
          service.findAllForAdmin(UserRole.ADMIN, query, 1, 10),
        ).rejects.toThrow(BadRequestException);
      }
    });

    it('vẫn lọc đúng mã đơn chính xác không dùng regex', async () => {
      mockList();
      await service.findAllForAdmin(
        UserRole.ADMIN,
        { orderCode: 'ORD-ABC' },
        1,
        10,
      );
      expect(orderModel.find).toHaveBeenCalledWith({ orderCode: 'ORD-ABC' });
    });
  });

  describe('create', () => {
    it('rounds percent discounts to whole VND', async () => {
      couponModel.findOne.mockResolvedValue({
        discountType: DiscountType.PERCENT,
        discountValue: 15,
      });

      const { order } = await service.create(
        USER_ID,
        createDto({ coupon: COUPON_ID }),
      );

      expect(order.discount).toBe(15000);
      expect(order.total).toBe(84999);
      expect(Number.isInteger(order.total)).toBe(true);
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith(
        order,
      );
    });

    it('tính phí vận chuyển theo tỉnh và tiền hàng sau giảm giá', async () => {
      shippingService.calculateFee.mockResolvedValue(30000);
      couponModel.findOne.mockResolvedValue({
        discountType: DiscountType.PERCENT,
        discountValue: 15,
      });

      const { order } = await service.create(
        USER_ID,
        createDto({ coupon: COUPON_ID }),
      );

      expect(shippingService.calculateFee).toHaveBeenCalledWith('P', 84999);
      expect(order.shippingFee).toBe(30000);
      expect(order.total).toBe(114999);
    });

    it('mã giảm lớn hơn tiền hàng không trừ vào phí vận chuyển', async () => {
      shippingService.calculateFee.mockResolvedValue(30000);
      couponModel.findOne.mockResolvedValue({
        discountType: DiscountType.FIXED,
        discountValue: 500000,
      });

      const { order } = await service.create(
        USER_ID,
        createDto({ coupon: COUPON_ID }),
      );

      expect(order.discount).toBe(99999);
      expect(order.total).toBe(30000);
    });

    it('không đọc được phí vận chuyển thì không ghi gì', async () => {
      shippingService.calculateFee.mockRejectedValue(new Error('db'));
      await expect(service.create(USER_ID, createDto())).rejects.toThrow('db');
      expect(productModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(orderModel.create).not.toHaveBeenCalled();
    });

    it('stores the payment method on the order', async () => {
      const { order } = await service.create(
        USER_ID,
        createDto({ paymentMethod: PaymentMethod.COD }),
      );
      expect(order.paymentMethod).toBe(PaymentMethod.COD);
      expect(paymentsService.createForOrder).toHaveBeenCalledWith(
        USER_ID,
        ORDER_ID,
        order.orderCode,
        order.total,
        PaymentMethod.COD,
        undefined,
      );
    });

    it('trả response không chờ thông báo, thông báo lỗi không làm hỏng đơn', async () => {
      // Thông báo treo mãi và một thông báo lỗi: đơn vẫn tạo xong
      notificationsService.notifyOrderStatus.mockReturnValue(
        new Promise(() => {}),
      );
      notificationsService.notifyAdminsNewOrder.mockRejectedValue(
        new Error('socket down'),
      );

      const result = await service.create(USER_ID, createDto());

      expect(result.message).toBe('Tạo đơn hàng thành công');
      expect(orderModel.findByIdAndDelete).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledOnce();
    });

    it('notifies admins about the new order', async () => {
      const { order } = await service.create(USER_ID, createDto());
      expect(notificationsService.notifyAdminsNewOrder).toHaveBeenCalledWith(
        order,
      );
      expect(notificationsService.notifyAdminsLowStock).toHaveBeenCalledWith(
        [],
      );
    });

    it('reports low stock only for the order that crosses the threshold', async () => {
      // Còn 6 trừ 2 = 4: vượt ngưỡng 5
      productModel.findOneAndUpdate.mockResolvedValueOnce({
        name: 'P',
        stock: 4,
      });
      await service.create(
        USER_ID,
        createDto({ items: [{ product: PRODUCT_ID, quantity: 2 }] }),
      );
      expect(
        notificationsService.notifyAdminsLowStock,
      ).toHaveBeenLastCalledWith([{ productName: 'P', stock: 4 }]);

      // Còn 4 trừ 1 = 3: đã dưới ngưỡng từ trước, không báo lại
      productModel.findOneAndUpdate.mockResolvedValueOnce({
        name: 'P',
        stock: 3,
      });
      await service.create(USER_ID, createDto());
      expect(
        notificationsService.notifyAdminsLowStock,
      ).toHaveBeenLastCalledWith([]);
    });

    it('rolls back stock and coupon when payment creation fails', async () => {
      couponModel.findOne.mockResolvedValue({
        discountType: DiscountType.PERCENT,
        discountValue: 15,
      });
      paymentsService.createForOrder.mockRejectedValue(new Error('boom'));

      await expect(
        service.create(USER_ID, createDto({ coupon: COUPON_ID })),
      ).rejects.toThrow('boom');

      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
      expect(notificationsService.notifyAdminsNewOrder).not.toHaveBeenCalled();
      expect(notificationsService.notifyAdminsLowStock).not.toHaveBeenCalled();
      expect(orderModel.findByIdAndDelete).toHaveBeenCalledWith(ORDER_ID);
      expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(PRODUCT_ID, {
        $inc: { stock: 1, soldCount: -1 },
      });
      expect(couponModel.findByIdAndUpdate).toHaveBeenCalledWith(COUPON_ID, {
        $inc: { usedCount: -1 },
      });
    });

    describe('with a variant', () => {
      const variantDto = (quantity = 2) =>
        createDto({
          items: [{ product: PRODUCT_ID, variant: VARIANT_ID, quantity }],
        });

      beforeEach(() => {
        variantModel.findOne.mockResolvedValue({
          name: 'Đỏ / M',
          price: 50000,
          stock: 10,
          images: [],
          isActive: true,
        });
        variantModel.findOneAndUpdate = vi
          .fn()
          .mockResolvedValue({ name: 'Đỏ / M', stock: 8 });
      });

      it('reserves stock on the variant and keeps the product total in sync', async () => {
        await service.create(USER_ID, variantDto());

        expect(variantModel.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: VARIANT_ID, product: PRODUCT_ID, stock: { $gte: 2 } },
          { $inc: { stock: -2 } },
          { returnDocument: 'after', session: undefined },
        );
        // Không trừ có điều kiện ở sản phẩm: kho thật nằm ở biến thể
        expect(productModel.findOneAndUpdate).not.toHaveBeenCalled();
        expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(
          PRODUCT_ID,
          {
            $inc: { soldCount: 2, stock: -2 },
          },
          { session: undefined },
        );
      });

      it('does not touch the product total when the variant is sold out', async () => {
        variantModel.findOneAndUpdate.mockResolvedValue(null);

        await expect(service.create(USER_ID, variantDto())).rejects.toThrow(
          BadRequestException,
        );
        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
        expect(orderModel.create).not.toHaveBeenCalled();
      });

      it('rolls back the variant and the product total when payment fails', async () => {
        paymentsService.createForOrder.mockRejectedValue(new Error('boom'));
        variantModel.findByIdAndUpdate.mockResolvedValue({ isActive: true });

        await expect(service.create(USER_ID, variantDto())).rejects.toThrow(
          'boom',
        );

        expect(variantModel.findByIdAndUpdate).toHaveBeenCalledWith(
          VARIANT_ID,
          { $inc: { stock: 2 } },
          { returnDocument: 'after' },
        );
        expect(productModel.findByIdAndUpdate).toHaveBeenLastCalledWith(
          PRODUCT_ID,
          { $inc: { stock: 2, soldCount: -2 } },
        );
      });
    });

    describe('với transaction (replica set)', () => {
      const SESSION = { id: 'session' };
      let connection: any;

      const serviceWith = async (hello: Record<string, unknown>) => {
        connection = {
          db: { admin: () => ({ command: vi.fn().mockResolvedValue(hello) }) },
          // Giả lập Connection.transaction: chạy callback với session
          transaction: vi.fn(async (fn: (session: unknown) => unknown) =>
            fn(SESSION),
          ),
        };
        const txService = new OrdersService(
          orderModel,
          productModel,
          couponModel,
          paymentModel,
          variantModel,
          cartModel,
          {} as any,
          paymentsService,
          notificationsService,
          shippingService,
          connection,
        );
        await txService.onModuleInit();
        return txService;
      };

      it('ghi kho, coupon, order và payment trong cùng một session', async () => {
        couponModel.findOne.mockResolvedValue({
          discountType: DiscountType.FIXED,
          discountValue: 1000,
        });
        const txService = await serviceWith({ setName: 'rs0' });

        await txService.create(USER_ID, createDto({ coupon: COUPON_ID }));

        expect(connection.transaction).toHaveBeenCalledOnce();
        // Sản phẩm không có biến thể: trừ kho và tăng soldCount trong một lệnh
        expect(productModel.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: PRODUCT_ID, stock: { $gte: 1 } },
          { $inc: { stock: -1, soldCount: 1 } },
          { returnDocument: 'after', session: SESSION },
        );
        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
        expect(couponModel.findOneAndUpdate).toHaveBeenCalledWith(
          expect.objectContaining({ _id: COUPON_ID }),
          { $inc: { usedCount: 1 } },
          { returnDocument: 'after', session: SESSION },
        );
        expect(orderModel.create).toHaveBeenCalledWith(expect.any(Array), {
          session: SESSION,
        });
        expect(paymentsService.createForOrder).toHaveBeenCalledWith(
          USER_ID,
          ORDER_ID,
          expect.any(String),
          expect.any(Number),
          PaymentMethod.VNPAY,
          SESSION,
        );
      });

      it('hết hàng thì dừng trước khi tạo order, không tự hoàn kho hay coupon', async () => {
        productModel.findOneAndUpdate.mockResolvedValue(null);
        const txService = await serviceWith({ setName: 'rs0' });

        await expect(txService.create(USER_ID, createDto())).rejects.toThrow(
          BadRequestException,
        );

        expect(orderModel.create).not.toHaveBeenCalled();
        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
        expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
      });

      it('payment lỗi thì để transaction huỷ, không tự xoá đơn hay hoàn kho (tránh cộng kho 2 lần)', async () => {
        paymentsService.createForOrder.mockRejectedValue(new Error('boom'));
        const txService = await serviceWith({ setName: 'rs0' });

        await expect(txService.create(USER_ID, createDto())).rejects.toThrow(
          'boom',
        );

        expect(orderModel.findByIdAndDelete).not.toHaveBeenCalled();
        // Không có lần cộng kho lại thủ công
        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
        expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
      });

      it('trừ kho trước khi tạo đơn để hết hàng thì dừng ngay', async () => {
        const txService = await serviceWith({ setName: 'rs0' });

        await txService.create(USER_ID, createDto());

        expect(
          productModel.findOneAndUpdate.mock.invocationCallOrder[0],
        ).toBeLessThan(orderModel.create.mock.invocationCallOrder[0]);
      });

      it('chỉ gửi thông báo sau khi transaction xong', async () => {
        const txService = await serviceWith({ setName: 'rs0' });
        connection.transaction.mockImplementation(
          async (fn: (session: unknown) => unknown) => {
            const result = await fn(SESSION);
            expect(
              notificationsService.notifyOrderStatus,
            ).not.toHaveBeenCalled();
            return result;
          },
        );

        await txService.create(USER_ID, createDto());

        expect(notificationsService.notifyOrderStatus).toHaveBeenCalledOnce();
      });

      it('MongoDB standalone thì không dùng transaction, vẫn hoàn tác thủ công', async () => {
        paymentsService.createForOrder.mockRejectedValue(new Error('boom'));
        const txService = await serviceWith({ isWritablePrimary: true });

        await expect(txService.create(USER_ID, createDto())).rejects.toThrow(
          'boom',
        );

        expect(connection.transaction).not.toHaveBeenCalled();
        expect(orderModel.findByIdAndDelete).toHaveBeenCalledWith(ORDER_ID);
        expect(productModel.findByIdAndUpdate).toHaveBeenLastCalledWith(
          PRODUCT_ID,
          { $inc: { stock: 1, soldCount: -1 } },
        );
      });
    });

    describe('cost snapshot', () => {
      const savedItems = () => orderModel.create.mock.calls[0][0][0].items;

      it('stores the product cost and hides it from the response', async () => {
        productModel.findById.mockResolvedValue({
          name: 'P',
          basePrice: 99999,
          costPrice: 60000,
          stock: 10,
          images: [],
          isActive: true,
        });

        const { order } = await service.create(USER_ID, createDto());

        expect(productModel.findById).toHaveBeenCalledWith(
          PRODUCT_ID,
          '+costPrice',
        );
        expect(savedItems()[0].costPrice).toBe(60000);
        // Khách nhận lại đơn vừa tạo: không được thấy giá vốn
        expect(order.items[0]).not.toHaveProperty('costPrice');
      });

      it('prefers the variant cost and falls back to the product cost', async () => {
        productModel.findById.mockResolvedValue({
          name: 'P',
          basePrice: 99999,
          costPrice: 60000,
          images: [],
          isActive: true,
        });
        variantModel.findOne
          .mockResolvedValueOnce({
            name: 'A',
            price: 50000,
            costPrice: 30000,
            stock: 5,
            isActive: true,
          })
          .mockResolvedValueOnce({
            name: 'B',
            price: 50000,
            stock: 5,
            isActive: true,
          });
        variantModel.findOneAndUpdate = vi
          .fn()
          .mockResolvedValue({ name: 'A', stock: 4 });

        await service.create(
          USER_ID,
          createDto({
            items: [
              { product: PRODUCT_ID, variant: VARIANT_ID, quantity: 1 },
              {
                product: PRODUCT_ID,
                variant: '507f1f77bcf86cd799439016',
                quantity: 1,
              },
            ],
          }),
        );

        expect(savedItems().map((item: any) => item.costPrice)).toEqual([
          30000, 60000,
        ]);
      });

      it('leaves the cost empty when no cost price was entered', async () => {
        await service.create(USER_ID, createDto());
        expect(savedItems()[0]).not.toHaveProperty('costPrice');
      });
    });

    it('requires a variant when the product has variants', async () => {
      variantModel.exists.mockResolvedValue({ _id: VARIANT_ID });
      await expect(service.create(USER_ID, createDto())).rejects.toThrow(
        'Vui lòng chọn phân loại',
      );
      // Không được trừ thẳng vào tồn kho tổng của sản phẩm
      expect(productModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(orderModel.create).not.toHaveBeenCalled();
    });

    it('rejects a product that is no longer on sale', async () => {
      productModel.findById.mockResolvedValue({
        name: 'P',
        basePrice: 99999,
        stock: 10,
        isActive: false,
      });
      await expect(service.create(USER_ID, createDto())).rejects.toThrow(
        BadRequestException,
      );
      expect(productModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects when stock was taken between check and reservation', async () => {
      productModel.findOneAndUpdate.mockResolvedValue(null);
      await expect(service.create(USER_ID, createDto())).rejects.toThrow(
        BadRequestException,
      );
      expect(orderModel.create).not.toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    const openOrder = {
      _id: ORDER_ID,
      user: USER_ID,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      items: [{ product: PRODUCT_ID, quantity: 2 }],
    };

    it('expires the pending payment and restores stock', async () => {
      orderModel.findById.mockResolvedValue(openOrder);
      orderModel.findOneAndUpdate.mockResolvedValue({
        ...openOrder,
        status: OrderStatus.CANCELLED,
      });

      await service.cancel(USER_ID, UserRole.USER, ORDER_ID);

      expect(paymentModel.updateOne).toHaveBeenCalledWith(
        {
          ...paymentOrderFilter(ORDER_ID),
          status: {
            $in: [
              PaymentTransactionStatus.PENDING,
              PaymentTransactionStatus.FAILED,
            ],
          },
        },
        { status: PaymentTransactionStatus.EXPIRED },
      );
      expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(PRODUCT_ID, {
        $inc: { stock: 2, soldCount: -2 },
      });
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: OrderStatus.CANCELLED }),
      );
    });

    it('restores a variant order to the variant and the product total', async () => {
      const variantOrder = {
        ...openOrder,
        items: [{ product: PRODUCT_ID, variant: VARIANT_ID, quantity: 2 }],
      };
      orderModel.findById.mockResolvedValue(variantOrder);
      orderModel.findOneAndUpdate.mockResolvedValue({
        ...variantOrder,
        status: OrderStatus.CANCELLED,
      });
      variantModel.findByIdAndUpdate.mockResolvedValue({ isActive: true });

      await service.cancel(USER_ID, UserRole.USER, ORDER_ID);

      expect(variantModel.findByIdAndUpdate).toHaveBeenCalledWith(
        VARIANT_ID,
        { $inc: { stock: 2 } },
        { returnDocument: 'after' },
      );
      expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(PRODUCT_ID, {
        $inc: { stock: 2, soldCount: -2 },
      });
    });

    it('does not restore stock twice when it loses a concurrent cancel', async () => {
      orderModel.findById.mockResolvedValue(openOrder);
      orderModel.findOneAndUpdate.mockResolvedValue(null);

      await expect(
        service.cancel(USER_ID, UserRole.USER, ORDER_ID),
      ).rejects.toThrow(BadRequestException);

      expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
    });

    it('refuses to cancel a paid order', async () => {
      orderModel.findById.mockResolvedValue({
        ...openOrder,
        paymentStatus: PaymentStatus.PAID,
      });
      await expect(
        service.cancel(USER_ID, UserRole.USER, ORDER_ID),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('cancelExpiredUnpaidOrders', () => {
    const PAYMENT_ID = '507f1f77bcf86cd799439016';
    const OTHER_ORDER_ID = '507f1f77bcf86cd799439017';
    const now = new Date('2026-12-07T10:00:00.000Z');
    const cancelledOrder = (id = ORDER_ID) => ({
      _id: id,
      user: USER_ID,
      status: OrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.UNPAID,
      items: [{ product: PRODUCT_ID, quantity: 2 }],
      coupon: COUPON_ID,
    });

    beforeEach(() => {
      orderModel.collection = { name: 'orders' };
      paymentModel.aggregate = vi
        .fn()
        .mockResolvedValue([{ _id: PAYMENT_ID, orderId: ORDER_ID }]);
      paymentModel.updateOne.mockResolvedValue({ modifiedCount: 1 });
    });

    it('chỉ lấy payment VNPay quá hạn cộng thời gian chờ, của đơn còn PENDING', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(cancelledOrder());

      await service.cancelExpiredUnpaidOrders(now);

      const pipeline = paymentModel.aggregate.mock.calls[0][0];
      expect(pipeline[0].$match).toEqual({
        paymentMethod: PaymentMethod.VNPAY,
        status: {
          $in: [
            PaymentTransactionStatus.PENDING,
            PaymentTransactionStatus.FAILED,
          ],
        },
        expiresAt: {
          $lt: new Date(now.getTime() - PAYMENT_EXPIRY_GRACE_MS),
        },
      });
      expect(pipeline[2].$lookup.pipeline[0].$match).toEqual({
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.UNPAID,
      });
    });

    it('huỷ đơn quá hạn, hoàn kho và coupon, báo khách', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(cancelledOrder());

      const count = await service.cancelExpiredUnpaidOrders(now);

      expect(count).toBe(1);
      expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          _id: ORDER_ID,
          status: OrderStatus.PENDING,
          paymentStatus: PaymentStatus.UNPAID,
        },
        { status: OrderStatus.CANCELLED },
        { returnDocument: 'after' },
      );
      expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(PRODUCT_ID, {
        $inc: { stock: 2, soldCount: -2 },
      });
      expect(couponModel.findByIdAndUpdate).toHaveBeenCalledWith(COUPON_ID, {
        $inc: { usedCount: -1 },
      });
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: OrderStatus.CANCELLED }),
      );
    });

    it('giữ đơn khi khách vừa thanh toán lại (payment không còn quá hạn)', async () => {
      paymentModel.updateOne.mockResolvedValue({ modifiedCount: 0 });

      const count = await service.cancelExpiredUnpaidOrders(now);

      expect(count).toBe(0);
      expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('không hoàn kho khi thua request khác (IPN ghi PAID hoặc khách tự huỷ)', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(null);

      const count = await service.cancelExpiredUnpaidOrders(now);

      expect(count).toBe(0);
      expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(couponModel.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
    });

    it('một đơn lỗi không chặn các đơn còn lại', async () => {
      paymentModel.aggregate.mockResolvedValue([
        { _id: PAYMENT_ID, orderId: ORDER_ID },
        { _id: PAYMENT_ID, orderId: OTHER_ORDER_ID },
      ]);
      orderModel.findOneAndUpdate
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce(cancelledOrder(OTHER_ORDER_ID));

      const count = await service.cancelExpiredUnpaidOrders(now);

      expect(count).toBe(1);
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledTimes(1);
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith(
        expect.objectContaining({ _id: OTHER_ORDER_ID }),
      );
    });
  });

  describe('markDeliveryFailed', () => {
    const shippingOrder = {
      _id: ORDER_ID,
      orderCode: 'ORD-1',
      user: USER_ID,
      status: OrderStatus.DELIVERY_FAILED,
      paymentStatus: PaymentStatus.UNPAID,
      total: 120000,
      coupon: COUPON_ID,
      items: [{ product: PRODUCT_ID, quantity: 2 }],
    };

    beforeEach(() => {
      orderModel.exists = vi.fn();
      paymentModel.findOneAndUpdate = vi.fn();
      notificationsService.notifyAdminsDeliveryFailedRefund = vi
        .fn()
        .mockResolvedValue(undefined);
    });

    it('only moves an order that is still shipping', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(shippingOrder);

      await service.markDeliveryFailed(UserRole.ADMIN, ORDER_ID);

      expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: ORDER_ID, status: OrderStatus.SHIPPING },
        { status: OrderStatus.DELIVERY_FAILED },
        { returnDocument: 'after' },
      );
    });

    it('restores stock and coupon, and expires an unpaid payment', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(shippingOrder);

      await service.markDeliveryFailed(UserRole.ADMIN, ORDER_ID);

      expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(PRODUCT_ID, {
        $inc: { stock: 2, soldCount: -2 },
      });
      expect(couponModel.findByIdAndUpdate).toHaveBeenCalledWith(COUPON_ID, {
        $inc: { usedCount: -1 },
      });
      expect(paymentModel.updateOne).toHaveBeenCalledWith(
        {
          ...paymentOrderFilter(ORDER_ID),
          status: {
            $in: [
              PaymentTransactionStatus.PENDING,
              PaymentTransactionStatus.FAILED,
            ],
          },
        },
        { status: PaymentTransactionStatus.EXPIRED },
      );
      expect(
        notificationsService.notifyAdminsDeliveryFailedRefund,
      ).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith(
        expect.objectContaining({ status: OrderStatus.DELIVERY_FAILED }),
      );
    });

    it('flags a paid order for manual refund instead of refunding', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue({
        ...shippingOrder,
        paymentStatus: PaymentStatus.PAID,
      });
      paymentModel.findOneAndUpdate.mockResolvedValue({
        transactionId: 'TXN-1',
      });

      await service.markDeliveryFailed(UserRole.ADMIN, ORDER_ID);

      expect(paymentModel.findOneAndUpdate).toHaveBeenCalledWith(
        paymentOrderFilter(ORDER_ID),
        { requiresManualRefund: true },
        { returnDocument: 'after' },
      );
      expect(
        notificationsService.notifyAdminsDeliveryFailedRefund,
      ).toHaveBeenCalledWith('ORD-1', 120000, 'TXN-1');
      expect(paymentModel.updateOne).not.toHaveBeenCalled();
      expect(productModel.findByIdAndUpdate).toHaveBeenCalled();
    });

    it('does not restore stock twice when it loses a concurrent request', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(null);
      orderModel.exists.mockResolvedValue({ _id: ORDER_ID });

      await expect(
        service.markDeliveryFailed(UserRole.ADMIN, ORDER_ID),
      ).rejects.toThrow(BadRequestException);

      expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(couponModel.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
    });

    it('rejects non-admin callers', async () => {
      await expect(
        service.markDeliveryFailed(UserRole.USER, ORDER_ID),
      ).rejects.toThrow(ForbiddenException);
      expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('huỷ đơn và giao thất bại với transaction (replica set)', () => {
    const SESSION = { id: 'session' };
    const openOrder = {
      _id: ORDER_ID,
      user: USER_ID,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      items: [{ product: PRODUCT_ID, quantity: 2 }],
      coupon: COUPON_ID,
    };
    let connection: any;
    let txService: OrdersService;
    // Thứ tự các sự kiện để kiểm tra thông báo chỉ gửi sau khi transaction xong
    let events: string[];

    beforeEach(async () => {
      events = [];
      orderModel.exists = vi.fn();
      orderModel.collection = { name: 'orders' };
      paymentModel.findOneAndUpdate = vi.fn();
      paymentModel.aggregate = vi
        .fn()
        .mockResolvedValue([{ _id: 'pay-1', orderId: ORDER_ID }]);
      paymentModel.updateOne.mockResolvedValue({ modifiedCount: 1 });
      notificationsService.notifyAdminsDeliveryFailedRefund = vi
        .fn()
        .mockResolvedValue(undefined);
      notificationsService.notifyOrderStatus.mockImplementation(async () => {
        events.push('notify');
      });

      connection = {
        db: {
          admin: () => ({
            command: vi.fn().mockResolvedValue({ setName: 'rs0' }),
          }),
        },
        transaction: vi.fn(async (fn: (session: unknown) => unknown) => {
          events.push('begin');
          const result = await fn(SESSION);
          events.push('commit');
          return result;
        }),
      };
      txService = new OrdersService(
        orderModel,
        productModel,
        couponModel,
        paymentModel,
        variantModel,
        cartModel,
        {} as any,
        paymentsService,
        notificationsService,
        shippingService,
        connection,
      );
      await txService.onModuleInit();
    });

    describe('cancel', () => {
      beforeEach(() => {
        orderModel.findById.mockResolvedValue(openOrder);
        orderModel.findOneAndUpdate.mockResolvedValue({
          ...openOrder,
          status: OrderStatus.CANCELLED,
        });
      });

      it('đổi trạng thái, vô hiệu hoá payment, hoàn kho và coupon trong cùng một session', async () => {
        await txService.cancel(USER_ID, UserRole.USER, ORDER_ID);

        expect(connection.transaction).toHaveBeenCalledOnce();
        expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
          expect.anything(),
          { status: OrderStatus.CANCELLED },
          { returnDocument: 'after', session: SESSION },
        );
        expect(paymentModel.updateOne).toHaveBeenCalledWith(
          expect.anything(),
          { status: PaymentTransactionStatus.EXPIRED },
          { session: SESSION },
        );
        expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(
          PRODUCT_ID,
          { $inc: { stock: 2, soldCount: -2 } },
          { session: SESSION },
        );
        expect(couponModel.findByIdAndUpdate).toHaveBeenCalledWith(
          COUPON_ID,
          { $inc: { usedCount: -1 } },
          { session: SESSION },
        );
      });

      it('chỉ báo khách sau khi transaction đã commit', async () => {
        await txService.cancel(USER_ID, UserRole.USER, ORDER_ID);

        expect(events).toEqual(['begin', 'commit', 'notify']);
      });

      it('hoàn kho lỗi thì để lỗi nổi lên để transaction huỷ, không báo khách', async () => {
        productModel.findByIdAndUpdate.mockRejectedValue(new Error('db down'));

        await expect(
          txService.cancel(USER_ID, UserRole.USER, ORDER_ID),
        ).rejects.toThrow('db down');

        expect(events).not.toContain('commit');
        expect(events).not.toContain('notify');
        // Không nuốt lỗi rồi đi tiếp sang coupon
        expect(couponModel.findByIdAndUpdate).not.toHaveBeenCalled();
      });

      it('hoàn coupon lỗi thì cũng để transaction huỷ', async () => {
        couponModel.findByIdAndUpdate.mockRejectedValue(new Error('db down'));

        await expect(
          txService.cancel(USER_ID, UserRole.USER, ORDER_ID),
        ).rejects.toThrow('db down');

        expect(events).not.toContain('commit');
        expect(events).not.toContain('notify');
      });

      it('thua request khác thì không hoàn kho và không báo khách', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue(null);

        await expect(
          txService.cancel(USER_ID, UserRole.USER, ORDER_ID),
        ).rejects.toThrow(BadRequestException);

        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
        expect(events).not.toContain('notify');
      });
    });

    describe('cancelExpiredUnpaidOrders', () => {
      const now = new Date('2026-12-07T10:00:00.000Z');

      it('khoá payment và huỷ đơn trong cùng một transaction', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue({
          ...openOrder,
          status: OrderStatus.CANCELLED,
        });

        const count = await txService.cancelExpiredUnpaidOrders(now);

        expect(count).toBe(1);
        expect(connection.transaction).toHaveBeenCalledOnce();
        // Lần đầu là khoá payment, lần sau là vô hiệu hoá payment khi huỷ
        expect(paymentModel.updateOne.mock.calls[0][2]).toEqual({
          session: SESSION,
        });
        expect(events).toEqual(['begin', 'commit', 'notify']);
      });

      it('khách vừa thanh toán lại thì giữ đơn, không đụng đến đơn hay kho', async () => {
        paymentModel.updateOne.mockResolvedValue({ modifiedCount: 0 });

        const count = await txService.cancelExpiredUnpaidOrders(now);

        expect(count).toBe(0);
        expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
      });

      it('hoàn kho lỗi thì payment không bị đánh dấu EXPIRED (transaction huỷ) và đơn được quét lại', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue({
          ...openOrder,
          status: OrderStatus.CANCELLED,
        });
        productModel.findByIdAndUpdate.mockRejectedValue(new Error('db down'));

        const count = await txService.cancelExpiredUnpaidOrders(now);

        expect(count).toBe(0);
        expect(events).not.toContain('commit');
        expect(events).not.toContain('notify');
      });
    });

    describe('markDeliveryFailed', () => {
      const failedOrder = {
        ...openOrder,
        orderCode: 'ORD-1',
        status: OrderStatus.DELIVERY_FAILED,
        total: 120000,
      };

      it('đổi trạng thái, vô hiệu hoá payment, hoàn kho và coupon trong cùng một session', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue(failedOrder);

        await txService.markDeliveryFailed(UserRole.ADMIN, ORDER_ID);

        expect(connection.transaction).toHaveBeenCalledOnce();
        expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: ORDER_ID, status: OrderStatus.SHIPPING },
          { status: OrderStatus.DELIVERY_FAILED },
          { returnDocument: 'after', session: SESSION },
        );
        expect(paymentModel.updateOne).toHaveBeenCalledWith(
          expect.anything(),
          { status: PaymentTransactionStatus.EXPIRED },
          { session: SESSION },
        );
        expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(
          PRODUCT_ID,
          { $inc: { stock: 2, soldCount: -2 } },
          { session: SESSION },
        );
        expect(couponModel.findByIdAndUpdate).toHaveBeenCalledWith(
          COUPON_ID,
          { $inc: { usedCount: -1 } },
          { session: SESSION },
        );
        expect(events).toEqual(['begin', 'commit', 'notify']);
      });

      it('đơn đã thanh toán: gắn cờ hoàn tiền thủ công trong session, báo admin sau commit', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue({
          ...failedOrder,
          paymentStatus: PaymentStatus.PAID,
        });
        paymentModel.findOneAndUpdate.mockResolvedValue({
          transactionId: 'TXN-1',
        });

        await txService.markDeliveryFailed(UserRole.ADMIN, ORDER_ID);

        expect(paymentModel.findOneAndUpdate).toHaveBeenCalledWith(
          paymentOrderFilter(ORDER_ID),
          { requiresManualRefund: true },
          { returnDocument: 'after', session: SESSION },
        );
        expect(
          notificationsService.notifyAdminsDeliveryFailedRefund,
        ).toHaveBeenCalledWith('ORD-1', 120000, 'TXN-1');
        expect(events).toEqual(['begin', 'commit', 'notify']);
      });

      it('hoàn kho lỗi thì để transaction huỷ, không báo ai', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue(failedOrder);
        productModel.findByIdAndUpdate.mockRejectedValue(new Error('db down'));

        await expect(
          txService.markDeliveryFailed(UserRole.ADMIN, ORDER_ID),
        ).rejects.toThrow('db down');

        expect(events).not.toContain('commit');
        expect(events).not.toContain('notify');
      });

      it('đơn không còn đang giao thì ném lỗi và không hoàn kho', async () => {
        orderModel.findOneAndUpdate.mockResolvedValue(null);
        orderModel.exists.mockResolvedValue({ _id: ORDER_ID });

        await expect(
          txService.markDeliveryFailed(UserRole.ADMIN, ORDER_ID),
        ).rejects.toThrow(BadRequestException);

        expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
        expect(events).not.toContain('notify');
      });
    });
  });

  describe('update paymentStatus (COD)', () => {
    beforeEach(() => {
      orderModel.findById.mockResolvedValue({
        _id: ORDER_ID,
        user: USER_ID,
        status: OrderStatus.DELIVERED,
      });
      orderModel.findOneAndUpdate.mockResolvedValue({ _id: ORDER_ID });
      paymentModel.findOne.mockResolvedValue({
        _id: 'payment-1',
        paymentMethod: PaymentMethod.COD,
      });
    });

    it('stores a valid transaction status when marked as paid', async () => {
      await service.update(USER_ID, UserRole.ADMIN, {
        _id: ORDER_ID,
        paymentStatus: PaymentStatus.PAID,
      });

      const [, update] = paymentModel.updateOne.mock.calls[0];
      expect(update.status).toBe(PaymentTransactionStatus.SUCCESS);
      expect(update.paidAt).toBeInstanceOf(Date);
    });

    it('resets the transaction when marked as unpaid', async () => {
      await service.update(USER_ID, UserRole.ADMIN, {
        _id: ORDER_ID,
        paymentStatus: PaymentStatus.UNPAID,
      });

      expect(paymentModel.updateOne.mock.calls[0][1]).toEqual({
        status: PaymentTransactionStatus.PENDING,
        $unset: { paidAt: 1 },
      });
    });
  });

  describe('update khi đơn vừa bị request khác đổi trạng thái', () => {
    it('chỉ ghi khi đơn còn ở trạng thái đã kiểm tra', async () => {
      const pending = {
        _id: ORDER_ID,
        user: USER_ID,
        status: OrderStatus.PENDING,
      };
      orderModel.findById.mockResolvedValue(pending);
      orderModel.findOneAndUpdate.mockResolvedValue({
        ...pending,
        status: OrderStatus.CONFIRMED,
      });

      await service.update(USER_ID, UserRole.ADMIN, {
        _id: ORDER_ID,
        status: OrderStatus.CONFIRMED,
      });

      expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: ORDER_ID, status: OrderStatus.PENDING },
        { status: OrderStatus.CONFIRMED },
        expect.objectContaining({ returnDocument: 'after' }),
      );
    });

    it('đơn vừa bị huỷ thì báo lỗi, không ghi payment và không báo khách', async () => {
      orderModel.findById.mockResolvedValue({
        _id: ORDER_ID,
        user: USER_ID,
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.UNPAID,
      });
      paymentModel.findOne.mockResolvedValue({
        _id: 'payment-1',
        paymentMethod: PaymentMethod.COD,
      });
      orderModel.findOneAndUpdate.mockResolvedValue(null);

      await expect(
        service.update(USER_ID, UserRole.ADMIN, {
          _id: ORDER_ID,
          status: OrderStatus.CONFIRMED,
          paymentStatus: PaymentStatus.PAID,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(paymentModel.updateOne).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
      expect(notificationsService.notifyPaymentStatus).not.toHaveBeenCalled();
    });
  });

  describe('update status notifications', () => {
    const confirmed = {
      _id: ORDER_ID,
      user: USER_ID,
      orderCode: 'ORD-1',
      status: OrderStatus.CONFIRMED,
      paymentStatus: PaymentStatus.UNPAID,
    };

    it('notifies the customer when admin moves the order forward', async () => {
      orderModel.findById.mockResolvedValue(confirmed);
      const shipping = { ...confirmed, status: OrderStatus.SHIPPING };
      orderModel.findOneAndUpdate.mockResolvedValue(shipping);

      await service.update(USER_ID, UserRole.ADMIN, {
        _id: ORDER_ID,
        status: OrderStatus.SHIPPING,
      });

      expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith(
        shipping,
      );
      expect(notificationsService.notifyPaymentStatus).not.toHaveBeenCalled();
    });

    it('does not notify when only the note changes', async () => {
      orderModel.findById.mockResolvedValue({
        ...confirmed,
        status: OrderStatus.PENDING,
      });
      orderModel.findOneAndUpdate.mockResolvedValue({
        ...confirmed,
        status: OrderStatus.PENDING,
      });

      await service.update(USER_ID, UserRole.ADMIN, {
        _id: ORDER_ID,
        note: 'Giao giờ hành chính',
      });

      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
    });

    it('notifies when a COD order is marked as paid', async () => {
      orderModel.findById.mockResolvedValue(confirmed);
      const paid = { ...confirmed, paymentStatus: PaymentStatus.PAID };
      orderModel.findOneAndUpdate.mockResolvedValue(paid);
      paymentModel.findOne.mockResolvedValue({
        _id: 'payment-1',
        paymentMethod: PaymentMethod.COD,
      });

      await service.update(USER_ID, UserRole.ADMIN, {
        _id: ORDER_ID,
        paymentStatus: PaymentStatus.PAID,
      });

      expect(notificationsService.notifyPaymentStatus).toHaveBeenCalledWith(
        paid,
        PaymentStatus.PAID,
      );
    });
  });
});
