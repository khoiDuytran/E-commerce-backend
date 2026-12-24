import {
  BadGatewayException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import { RefundStatus } from '../../common/enums/refund-status.enum.js';
import { VnpayRefundRejectedError } from '../../integrations/vnpay/vnpay.service.js';
import { GATEWAY_LOCK_MS, RefundsService } from './refunds.service.js';

const USER_ID = '507f1f77bcf86cd799439011';
const REFUND_ID = '507f1f77bcf86cd799439012';

describe('RefundsService', () => {
  let refundModel: any;
  let orderModel: any;
  let paymentModel: any;
  let productModel: any;
  let variantModel: any;
  let vnpayService: any;
  let service: RefundsService;

  const mockRefund = (status: RefundStatus) => {
    refundModel.findById.mockResolvedValue({
      _id: REFUND_ID,
      orderId: 'order-1',
      refundAmount: 100000,
      status,
    });
    refundModel.findOneAndUpdate.mockResolvedValue({
      _id: REFUND_ID,
      orderId: 'order-1',
      refundAmount: 100000,
      save: vi.fn(),
    });
  };

  let notificationsService: any;

  beforeEach(() => {
    notificationsService = {
      notifyOrderStatus: vi.fn().mockResolvedValue(undefined),
      notifyPaymentStatus: vi.fn().mockResolvedValue(undefined),
      notifyAdminsNewOrder: vi.fn().mockResolvedValue(undefined),
      notifyAdminsLowStock: vi.fn().mockResolvedValue(undefined),
      notifyAdminsRefundRequested: vi.fn().mockResolvedValue(undefined),
      notifyAdminsManualRefund: vi.fn().mockResolvedValue(undefined),
    };
    refundModel = {
      findOne: vi.fn(),
      findById: vi.fn(),
      findOneAndUpdate: vi.fn(),
      updateOne: vi.fn(),
      create: vi.fn().mockResolvedValue({}),
    };
    orderModel = { findOne: vi.fn(), findByIdAndUpdate: vi.fn() };
    paymentModel = { findOne: vi.fn(), findOneAndUpdate: vi.fn() };
    productModel = { findByIdAndUpdate: vi.fn() };
    variantModel = { findByIdAndUpdate: vi.fn() };
    vnpayService = {
      refund: vi.fn().mockResolvedValue({ vnp_ResponseCode: '00' }),
      queryRefund: vi.fn(),
    };
    service = new RefundsService(
      refundModel,
      orderModel,
      paymentModel,
      productModel,
      variantModel,
      vnpayService,
      notificationsService,
    );
  });

  it('rejects a refund request for an unpaid delivered order', async () => {
    orderModel.findOne.mockResolvedValue({
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.UNPAID,
    });

    await expect(
      service.create(USER_ID, { orderCode: 'ORD-1', reason: 'x' } as any),
    ).rejects.toThrow(BadRequestException);
    expect(refundModel.create).not.toHaveBeenCalled();
  });

  it('notifies the customer with the new order status', async () => {
    mockRefund(RefundStatus.REQUESTED);
    orderModel.findByIdAndUpdate.mockResolvedValue({
      _id: 'order-1',
      user: 'user-1',
      orderCode: 'ORD-1',
      status: OrderStatus.RETURN_REQUESTED,
    });

    await service.update(REFUND_ID, { status: RefundStatus.REJECTED });

    expect(notificationsService.notifyOrderStatus).toHaveBeenCalledWith({
      _id: 'order-1',
      user: 'user-1',
      orderCode: 'ORD-1',
      status: OrderStatus.RETURN_REJECTED,
    });
  });

  it('restocks once when returned goods are received', async () => {
    mockRefund(RefundStatus.APPROVED);
    orderModel.findByIdAndUpdate.mockResolvedValue({
      items: [
        { product: 'p1', quantity: 2 },
        { product: 'p2', variant: 'v2', quantity: 1 },
      ],
    });

    variantModel.findByIdAndUpdate.mockResolvedValue({ isActive: true });

    await service.update(REFUND_ID, { status: RefundStatus.RECEIVED });

    expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith('p1', {
      $inc: { stock: 2, soldCount: -2 },
    });
    expect(variantModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'v2',
      { $inc: { stock: 1 } },
      { returnDocument: 'after' },
    );
    // Tồn kho sản phẩm có biến thể là tổng các biến thể nên cộng theo
    expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith('p2', {
      $inc: { stock: 1, soldCount: -1 },
    });
  });

  it('does not add an inactive variant back to the product total', async () => {
    mockRefund(RefundStatus.APPROVED);
    orderModel.findByIdAndUpdate.mockResolvedValue({
      items: [{ product: 'p2', variant: 'v2', quantity: 1 }],
    });
    variantModel.findByIdAndUpdate.mockResolvedValue({ isActive: false });

    await service.update(REFUND_ID, { status: RefundStatus.RECEIVED });

    expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith('p2', {
      $inc: { soldCount: -1 },
    });
  });

  it('does nothing when it loses a concurrent status change', async () => {
    mockRefund(RefundStatus.APPROVED);
    refundModel.findOneAndUpdate.mockResolvedValue(null);

    await expect(
      service.update(REFUND_ID, { status: RefundStatus.RECEIVED }),
    ).rejects.toThrow(BadRequestException);

    expect(orderModel.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(productModel.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
  });

  const vnpayPayment = (overrides = {}) => ({
    orderCode: 'ORD-1',
    amount: 100000,
    paymentMethod: PaymentMethod.VNPAY,
    status: PaymentTransactionStatus.SUCCESS,
    transactionId: 'TXN-1',
    vnpCreateDate: '20260101115500',
    gatewayResponse: { vnp_PayDate: '20260101120000' },
    ...overrides,
  });

  it('calls VNPay before marking a VNPay order as refunded', async () => {
    mockRefund(RefundStatus.RECEIVED);
    paymentModel.findOne.mockResolvedValue(vnpayPayment());

    await service.update(REFUND_ID, { status: RefundStatus.REFUNDED });

    // vnp_TransactionDate là vnp_CreateDate của request pay, không phải vnp_PayDate
    expect(vnpayService.refund).toHaveBeenCalledWith({
      orderCode: 'ORD-1',
      amount: 100000,
      isPartial: false,
      transactionNo: 'TXN-1',
      transactionDate: '20260101115500',
      createdBy: 'admin',
    });
    expect(orderModel.findByIdAndUpdate).toHaveBeenCalledWith('order-1', {
      status: OrderStatus.REFUNDED,
      paymentStatus: PaymentStatus.REFUNDED,
    });
  });

  it('đơn có phí vận chuyển: chỉ hoàn một phần qua VNPay', async () => {
    mockRefund(RefundStatus.RECEIVED);
    paymentModel.findOne.mockResolvedValue(vnpayPayment({ amount: 130000 }));

    await service.update(REFUND_ID, { status: RefundStatus.REFUNDED });

    expect(vnpayService.refund).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 100000, isPartial: true }),
    );
  });

  it('không còn tiền hàng để hoàn thì không gọi VNPay, vẫn đóng yêu cầu', async () => {
    const doc = {
      _id: REFUND_ID,
      orderId: 'order-1',
      refundAmount: 0,
      status: RefundStatus.RECEIVED,
    };
    refundModel.findById.mockResolvedValue(doc);
    refundModel.findOneAndUpdate.mockResolvedValue(doc);
    paymentModel.findOne.mockResolvedValue(vnpayPayment({ amount: 20000 }));

    await service.update(REFUND_ID, { status: RefundStatus.REFUNDED });

    expect(vnpayService.refund).not.toHaveBeenCalled();
    expect(orderModel.findByIdAndUpdate).toHaveBeenCalledWith('order-1', {
      status: OrderStatus.REFUNDED,
      paymentStatus: PaymentStatus.REFUNDED,
    });
  });

  it('tạo yêu cầu hoàn không gồm phí vận chuyển', async () => {
    orderModel.findOne.mockResolvedValue({
      _id: 'order-1',
      orderCode: 'ORD-1',
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      shippingFee: 30000,
      total: 130000,
    });
    orderModel.findOneAndUpdate = vi.fn().mockResolvedValue({});
    refundModel.create.mockImplementation(async (docs: unknown[]) => docs);

    const refund = await service.create(USER_ID, {
      orderCode: 'ORD-1',
      reason: 'x',
    } as any);

    expect(refund.refundAmount).toBe(100000);
  });

  describe('hoàn phí vận chuyển khi lỗi do cửa hàng', () => {
    beforeEach(() => {
      orderModel.findById = vi
        .fn()
        .mockResolvedValue({ total: 130000, shippingFee: 30000 });
      orderModel.findByIdAndUpdate.mockResolvedValue({ items: [] });
    });

    it.each([
      [RefundStatus.REQUESTED, RefundStatus.APPROVED, true, 130000],
      [RefundStatus.REQUESTED, RefundStatus.APPROVED, false, 100000],
      // Kiểm hàng xong mới biết lỗi thuộc ai nên sửa lại được khi nhận hàng
      [RefundStatus.APPROVED, RefundStatus.RECEIVED, true, 130000],
      [RefundStatus.APPROVED, RefundStatus.RECEIVED, false, 100000],
    ])(
      '%s -> %s, chọn %s: hoàn %s',
      async (from, status, refundShippingFee, refundAmount) => {
        mockRefund(from);
        await service.update(REFUND_ID, { status, refundShippingFee });
        expect(refundModel.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: REFUND_ID, status: from },
          { status, refundShippingFee, refundAmount },
          expect.anything(),
        );
      },
    );

    it('không chọn thì giữ nguyên số tiền', async () => {
      mockRefund(RefundStatus.APPROVED);
      await service.update(REFUND_ID, { status: RefundStatus.RECEIVED });
      expect(refundModel.findOneAndUpdate.mock.calls[0][1]).toEqual({
        status: RefundStatus.RECEIVED,
      });
    });

    it.each([
      [RefundStatus.REQUESTED, RefundStatus.REJECTED],
      [RefundStatus.RECEIVED, RefundStatus.REFUNDED],
    ])('%s -> %s: không cho đổi số tiền', async (from, status) => {
      mockRefund(from);
      await expect(
        service.update(REFUND_ID, { status, refundShippingFee: true }),
      ).rejects.toThrow(BadRequestException);
      expect(refundModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(vnpayService.refund).not.toHaveBeenCalled();
    });
  });

  it('VNPay từ chối rõ ràng: bỏ đánh dấu chờ, refund giữ RECEIVED để thử lại', async () => {
    mockRefund(RefundStatus.RECEIVED);
    paymentModel.findOne.mockResolvedValue(vnpayPayment());
    vnpayService.refund.mockRejectedValue(new VnpayRefundRejectedError('95'));

    await expect(
      service.update(REFUND_ID, { status: RefundStatus.REFUNDED }),
    ).rejects.toThrow(BadGatewayException);

    const lock = refundModel.findOneAndUpdate.mock.calls[0][1].gatewayPendingAt;
    expect(refundModel.updateOne).toHaveBeenCalledExactlyOnceWith(
      { _id: REFUND_ID, gatewayPendingAt: lock },
      { $unset: { gatewayPendingAt: 1 } },
    );
    expect(orderModel.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
  });

  describe('chưa rõ kết quả hoàn tiền VNPay', () => {
    const mockPending = (age: number, extra = {}) => {
      const gatewayPendingAt = new Date(Date.now() - age);
      const doc = {
        _id: REFUND_ID,
        orderId: 'order-1',
        refundAmount: 100000,
        status: RefundStatus.RECEIVED,
        gatewayPendingAt,
        ...extra,
      };
      refundModel.findById.mockResolvedValue(doc);
      refundModel.findOneAndUpdate.mockResolvedValue(doc);
      paymentModel.findOne.mockResolvedValue(vnpayPayment());
      return gatewayPendingAt;
    };
    const refundAgain = () =>
      service.update(REFUND_ID, { status: RefundStatus.REFUNDED });

    it('timeout: giữ đánh dấu chờ, không báo đã hoàn, không đụng đến đơn', async () => {
      mockRefund(RefundStatus.RECEIVED);
      paymentModel.findOne.mockResolvedValue(vnpayPayment());
      vnpayService.refund.mockRejectedValue(new Error('timeout'));

      await expect(refundAgain()).rejects.toThrow(BadGatewayException);

      expect(refundModel.findOneAndUpdate).toHaveBeenCalledExactlyOnceWith(
        {
          _id: REFUND_ID,
          status: RefundStatus.RECEIVED,
          gatewayPendingAt: null,
        },
        { gatewayPendingAt: expect.any(Date) },
        { returnDocument: 'after' },
      );
      expect(refundModel.updateOne).not.toHaveBeenCalled();
      expect(orderModel.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('hoàn một phần: truy vấn kèm số tiền để đối chiếu', async () => {
      mockPending(GATEWAY_LOCK_MS + 1000);
      paymentModel.findOne.mockResolvedValue(vnpayPayment({ amount: 130000 }));
      vnpayService.queryRefund.mockResolvedValue({
        state: 'REFUNDED',
        response: {},
      });

      await refundAgain();

      expect(vnpayService.queryRefund).toHaveBeenCalledWith(
        'ORD-1',
        '20260101115500',
        { refundAmount: 100000, paidAmount: 130000 },
      );
      expect(vnpayService.refund).not.toHaveBeenCalled();
    });

    it('bấm lại, VNPay báo đã hoàn: chỉ cập nhật đơn, không gửi hoàn lần hai', async () => {
      const pendingAt = mockPending(GATEWAY_LOCK_MS + 1000);
      const response = { vnp_TransactionType: '02' };
      vnpayService.queryRefund.mockResolvedValue({
        state: 'REFUNDED',
        response,
      });

      await refundAgain();

      expect(refundModel.findOneAndUpdate.mock.calls[0][0]).toEqual({
        _id: REFUND_ID,
        status: RefundStatus.RECEIVED,
        gatewayPendingAt: pendingAt,
      });
      expect(vnpayService.queryRefund).toHaveBeenCalledWith(
        'ORD-1',
        '20260101115500',
        undefined,
      );
      expect(vnpayService.refund).not.toHaveBeenCalled();
      expect(orderModel.findByIdAndUpdate).toHaveBeenCalledWith('order-1', {
        status: OrderStatus.REFUNDED,
        paymentStatus: PaymentStatus.REFUNDED,
      });
      expect(refundModel.findOneAndUpdate.mock.lastCall![1]).toEqual({
        status: RefundStatus.REFUNDED,
        refundedAt: expect.any(Date),
        $unset: { gatewayPendingAt: 1 },
      });
    });

    it('bấm lại, VNPay báo chưa hoàn: gửi hoàn đúng một lần', async () => {
      mockPending(GATEWAY_LOCK_MS + 1000);
      vnpayService.queryRefund.mockResolvedValue({
        state: 'NOT_REFUNDED',
        response: {},
      });

      await refundAgain();

      expect(vnpayService.refund).toHaveBeenCalledOnce();
      expect(orderModel.findByIdAndUpdate).toHaveBeenCalled();
    });

    it.each([
      ['không rõ', () => Promise.resolve({ state: 'UNKNOWN', response: {} })],
      ['bị lỗi mạng', () => Promise.reject(new Error('timeout'))],
    ])('truy vấn %s: dừng, không gửi hoàn', async (_name, query) => {
      mockPending(GATEWAY_LOCK_MS + 1000);
      vnpayService.queryRefund.mockImplementation(query);

      await expect(refundAgain()).rejects.toThrow(BadGatewayException);

      expect(vnpayService.refund).not.toHaveBeenCalled();
      expect(refundModel.updateOne).not.toHaveBeenCalled();
      expect(orderModel.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('lần trước còn đang gọi VNPay thì từ chối ngay', async () => {
      mockPending(1000);

      await expect(refundAgain()).rejects.toThrow(BadRequestException);

      expect(refundModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(vnpayService.queryRefund).not.toHaveBeenCalled();
      expect(vnpayService.refund).not.toHaveBeenCalled();
    });

    it('thua request bấm cùng lúc thì không gọi VNPay', async () => {
      mockPending(GATEWAY_LOCK_MS + 1000);
      refundModel.findOneAndUpdate.mockResolvedValue(null);

      await expect(refundAgain()).rejects.toThrow(BadRequestException);

      expect(vnpayService.queryRefund).not.toHaveBeenCalled();
      expect(vnpayService.refund).not.toHaveBeenCalled();
    });

    it('đã lưu phản hồi thành công từ lần trước: không gọi VNPay nữa', async () => {
      mockPending(GATEWAY_LOCK_MS + 1000, {
        gatewayResponse: { vnp_ResponseCode: '00' },
      });

      await refundAgain();

      expect(vnpayService.queryRefund).not.toHaveBeenCalled();
      expect(vnpayService.refund).not.toHaveBeenCalled();
      expect(orderModel.findByIdAndUpdate).toHaveBeenCalled();
    });
  });

  it.each([
    ['vnpCreateDate', { vnpCreateDate: undefined }],
    ['transactionId', { transactionId: undefined }],
  ])(
    'rejects before changing status when the VNPay payment has no %s',
    async (_field, overrides) => {
      mockRefund(RefundStatus.RECEIVED);
      paymentModel.findOne.mockResolvedValue(vnpayPayment(overrides));

      await expect(
        service.update(REFUND_ID, { status: RefundStatus.REFUNDED }),
      ).rejects.toThrow(BadRequestException);

      expect(refundModel.findOneAndUpdate).not.toHaveBeenCalled();
      expect(vnpayService.refund).not.toHaveBeenCalled();
      expect(orderModel.findByIdAndUpdate).not.toHaveBeenCalled();
    },
  );

  describe('danh sách có bộ lọc', () => {
    const mockList = (payments: unknown[] = []) => {
      // Query của Mongoose vừa gọi nối tiếp được vừa await được: dùng Promise thật
      const chain = Object.assign(Promise.resolve([]), {
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
      });
      refundModel.find = vi.fn().mockReturnValue(chain);
      refundModel.countDocuments = vi.fn().mockResolvedValue(0);
      refundModel.distinct = vi.fn().mockResolvedValue(['o1', 'o2', 'o3']);
      paymentModel.find = vi.fn().mockReturnValue({
        select: () => ({ lean: () => Promise.resolve(payments) }),
      });
    };

    it('tìm mã đơn có escape và lọc khoảng ngày', async () => {
      mockList();
      await service.findAllForAdmin(
        {
          search: 'ORD-(1',
          createdFrom: '2026-12-01T00:00:00+07:00',
          createdTo: '2026-12-08T00:00:00+07:00',
          status: 'REQUESTED',
        },
        1,
        10,
      );
      expect(refundModel.find).toHaveBeenCalledWith({
        status: 'REQUESTED',
        orderCode: /ORD-\(1/i,
        createdAt: {
          $gte: new Date('2026-11-30T17:00:00Z'),
          $lt: new Date('2026-12-07T17:00:00Z'),
        },
      });
    });

    it('lọc theo phương thức thanh toán qua Payment của các đơn có refund', async () => {
      mockList([{ orderId: 'o2' }]);
      await service.findAllForAdmin({ paymentMethod: 'VNPAY' }, 1, 10);
      expect(paymentModel.find).toHaveBeenCalledWith({
        orderId: { $in: ['o1', 'o2', 'o3'] },
        paymentMethod: 'VNPAY',
      });
      expect(refundModel.find).toHaveBeenCalledWith({
        orderId: { $in: ['o2'] },
      });
    });

    it('báo 400 khi phương thức hoặc khoảng ngày sai', async () => {
      mockList();
      await expect(
        service.findAllForAdmin({ paymentMethod: 'CASH' }, 1, 10),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.findAllForAdmin({ status: 'DONE' }, 1, 10),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.findAllForAdmin(
          { createdFrom: '2026-12-08', createdTo: '2026-12-01' },
          1,
          10,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(refundModel.find).not.toHaveBeenCalled();
    });

    it('khách lọc ngày vẫn chỉ trong refund của mình', async () => {
      mockList();
      await service.findAllForUser(
        'user-1',
        { userId: 'user-khac', createdFrom: '2026-12-01' },
        1,
        10,
      );
      expect(refundModel.find).toHaveBeenCalledWith({
        userId: 'user-1',
        createdAt: { $gte: new Date('2026-12-01T00:00:00Z') },
      });
    });

    it('báo 400 khi khách hoặc admin gửi regex qua query', async () => {
      mockList();
      await expect(
        service.findAllForUser('user-1', { orderCode: '/(a+)+$/' }, 1, 10),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.findAllForAdmin(
          { filter: '{"reason":{"$regex":"(a+)+$"}}' },
          1,
          10,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(refundModel.find).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    const deliveredOrder = {
      _id: 'order-1',
      user: USER_ID,
      orderCode: 'ORD-1',
      total: 100000,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
    };
    const dto = { orderCode: 'ORD-1', reason: 'Lỗi', description: 'x' } as any;

    beforeEach(() => {
      orderModel.findOne.mockResolvedValue(deliveredOrder);
      orderModel.findOneAndUpdate = vi.fn().mockResolvedValue(deliveredOrder);
      orderModel.updateOne = vi
        .fn()
        .mockReturnValue({ catch: vi.fn().mockResolvedValue({}) });
      refundModel.findOne.mockResolvedValue(null);
      refundModel.create.mockImplementation(async (docs: unknown[]) =>
        docs.map((doc) => ({ ...(doc as object), _id: REFUND_ID })),
      );
    });

    it('chuyển đơn có điều kiện sang RETURN_REQUESTED rồi tạo yêu cầu hoàn', async () => {
      const refund = await service.create(USER_ID, dto);

      expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
        {
          _id: 'order-1',
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
        },
        { status: OrderStatus.RETURN_REQUESTED },
        {},
      );
      expect(refund).toEqual(
        expect.objectContaining({ orderId: 'order-1', refundAmount: 100000 }),
      );
      expect(notificationsService.notifyAdminsRefundRequested).toHaveBeenCalled();
    });

    it('thua request khác (đơn vừa đổi trạng thái) thì không tạo yêu cầu hoàn', async () => {
      orderModel.findOneAndUpdate.mockResolvedValue(null);

      await expect(service.create(USER_ID, dto)).rejects.toThrow(
        BadRequestException,
      );

      expect(refundModel.create).not.toHaveBeenCalled();
      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
    });

    it('trùng yêu cầu (index unique) thì trả đơn về DELIVERED và báo lỗi rõ', async () => {
      refundModel.create.mockRejectedValue(
        Object.assign(new Error('E11000'), { code: 11000 }),
      );

      await expect(service.create(USER_ID, dto)).rejects.toThrow(
        'Đơn hàng đã có yêu cầu hoàn',
      );

      expect(orderModel.updateOne).toHaveBeenCalledWith(
        { _id: 'order-1', status: OrderStatus.RETURN_REQUESTED },
        { status: OrderStatus.DELIVERED },
      );
      expect(notificationsService.notifyOrderStatus).not.toHaveBeenCalled();
    });
  });

  describe('với transaction (replica set)', () => {
    const SESSION = { id: 'session' };
    let connection: any;
    let txService: RefundsService;
    let events: string[];

    beforeEach(async () => {
      events = [];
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
      notificationsService.notifyOrderStatus.mockImplementation(async () => {
        events.push('notify');
      });
      vnpayService.refund.mockImplementation(async () => {
        events.push('vnpay');
        return { vnp_ResponseCode: '00' };
      });
      txService = new RefundsService(
        refundModel,
        orderModel,
        paymentModel,
        productModel,
        variantModel,
        vnpayService,
        notificationsService,
        connection,
      );
      await txService.onModuleInit();
    });

    it('nhận hàng trả: đổi trạng thái refund, đơn và cộng kho trong cùng một session', async () => {
      mockRefund(RefundStatus.APPROVED);
      orderModel.findByIdAndUpdate.mockResolvedValue({
        _id: 'order-1',
        items: [{ product: 'p1', quantity: 2 }],
      });

      await txService.update(REFUND_ID, { status: RefundStatus.RECEIVED });

      expect(connection.transaction).toHaveBeenCalledOnce();
      expect(refundModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: REFUND_ID, status: RefundStatus.APPROVED },
        expect.anything(),
        { returnDocument: 'after', session: SESSION },
      );
      expect(orderModel.findByIdAndUpdate).toHaveBeenCalledWith(
        'order-1',
        { status: OrderStatus.RETURN_RECEIVED },
        { session: SESSION },
      );
      expect(productModel.findByIdAndUpdate).toHaveBeenCalledWith(
        'p1',
        { $inc: { stock: 2, soldCount: -2 } },
        { session: SESSION },
      );
      expect(events).toEqual(['begin', 'commit', 'notify']);
    });

    it('cộng kho lỗi thì để transaction huỷ, không báo khách', async () => {
      mockRefund(RefundStatus.APPROVED);
      orderModel.findByIdAndUpdate.mockResolvedValue({
        items: [{ product: 'p1', quantity: 2 }],
      });
      productModel.findByIdAndUpdate.mockRejectedValue(new Error('db down'));

      await expect(
        txService.update(REFUND_ID, { status: RefundStatus.RECEIVED }),
      ).rejects.toThrow('db down');

      expect(events).not.toContain('commit');
      expect(events).not.toContain('notify');
    });

    it('hoàn tiền COD: refund, đơn và payment trong cùng một session', async () => {
      mockRefund(RefundStatus.RECEIVED);
      paymentModel.findOne.mockResolvedValue({
        paymentMethod: PaymentMethod.COD,
        status: PaymentTransactionStatus.SUCCESS,
      });

      await txService.update(REFUND_ID, { status: RefundStatus.REFUNDED });

      expect(connection.transaction).toHaveBeenCalledOnce();
      expect(orderModel.findByIdAndUpdate).toHaveBeenCalledWith(
        'order-1',
        { status: OrderStatus.REFUNDED, paymentStatus: PaymentStatus.REFUNDED },
        { session: SESSION },
      );
      expect(paymentModel.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        { status: PaymentTransactionStatus.REFUNDED },
        { session: SESSION },
      );
    });

    it('hoàn tiền VNPay: giành trạng thái trước, gọi VNPay ngoài transaction, rồi ghi đơn trong transaction', async () => {
      mockRefund(RefundStatus.RECEIVED);
      paymentModel.findOne.mockResolvedValue(vnpayPayment());
      orderModel.findByIdAndUpdate.mockResolvedValue({
        _id: 'order-1',
        user: USER_ID,
        orderCode: 'ORD-1',
      });

      await txService.update(REFUND_ID, { status: RefundStatus.REFUNDED });

      // Giành trạng thái không dùng session: phải commit trước khi gọi VNPay
      expect(refundModel.findOneAndUpdate.mock.calls[0][2]).toEqual({
        returnDocument: 'after',
      });
      // VNPay không bao giờ nằm trong transaction (có thể bị chạy lại)
      expect(events).toEqual(['vnpay', 'begin', 'commit', 'notify']);
      // Lưu phản hồi ngay, ngoài transaction, để còn lại khi cập nhật đơn lỗi
      expect(refundModel.updateOne).toHaveBeenCalledWith(
        { _id: REFUND_ID },
        { gatewayResponse: { vnp_ResponseCode: '00' } },
      );
      expect(refundModel.findOneAndUpdate.mock.lastCall![2]).toEqual({
        returnDocument: 'after',
        session: SESSION,
      });
      expect(orderModel.findByIdAndUpdate).toHaveBeenCalledWith(
        'order-1',
        { status: OrderStatus.REFUNDED, paymentStatus: PaymentStatus.REFUNDED },
        { session: SESSION },
      );
    });

    it('VNPay đã hoàn tiền mà ghi đơn lỗi: giữ phản hồi và đánh dấu chờ (tránh hoàn 2 lần), báo lỗi rõ', async () => {
      mockRefund(RefundStatus.RECEIVED);
      paymentModel.findOne.mockResolvedValue(vnpayPayment());
      orderModel.findByIdAndUpdate.mockRejectedValue(new Error('db down'));

      await expect(
        txService.update(REFUND_ID, { status: RefundStatus.REFUNDED }),
      ).rejects.toThrow(InternalServerErrorException);

      // updateOne chỉ được gọi để lưu gatewayResponse, không bỏ đánh dấu chờ
      expect(refundModel.updateOne).toHaveBeenCalledExactlyOnceWith(
        { _id: REFUND_ID },
        { gatewayResponse: { vnp_ResponseCode: '00' } },
      );
      expect(events).not.toContain('notify');
    });

    it('VNPay từ chối thì bỏ đánh dấu chờ, không mở transaction ghi đơn', async () => {
      mockRefund(RefundStatus.RECEIVED);
      paymentModel.findOne.mockResolvedValue(vnpayPayment());
      vnpayService.refund.mockRejectedValue(new VnpayRefundRejectedError('95'));

      await expect(
        txService.update(REFUND_ID, { status: RefundStatus.REFUNDED }),
      ).rejects.toThrow(BadGatewayException);

      expect(connection.transaction).not.toHaveBeenCalled();
      expect(refundModel.updateOne).toHaveBeenCalledWith(
        { _id: REFUND_ID, gatewayPendingAt: expect.any(Date) },
        { $unset: { gatewayPendingAt: 1 } },
      );
    });

    it('tạo yêu cầu hoàn: chuyển đơn và tạo refund trong cùng một session', async () => {
      const order = {
        _id: 'order-1',
        user: USER_ID,
        orderCode: 'ORD-1',
        total: 100000,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
      };
      orderModel.findOne.mockResolvedValue(order);
      orderModel.findOneAndUpdate = vi.fn().mockResolvedValue(order);
      orderModel.updateOne = vi.fn();
      refundModel.findOne.mockResolvedValue(null);
      refundModel.create.mockImplementation(async (docs: unknown[]) => docs);

      await txService.create(USER_ID, {
        orderCode: 'ORD-1',
        reason: 'Lỗi',
      } as any);

      expect(orderModel.findOneAndUpdate.mock.calls[0][2]).toEqual({
        session: SESSION,
      });
      expect(refundModel.create.mock.calls[0][1]).toEqual({ session: SESSION });
      // Có transaction thì không tự hoàn tác bằng tay
      expect(orderModel.updateOne).not.toHaveBeenCalled();
      expect(events).toEqual(['begin', 'commit', 'notify']);
    });
  });

  it('does not call VNPay for a COD refund', async () => {
    mockRefund(RefundStatus.RECEIVED);
    paymentModel.findOne.mockResolvedValue({
      paymentMethod: PaymentMethod.COD,
      status: PaymentTransactionStatus.SUCCESS,
    });

    await service.update(REFUND_ID, { status: RefundStatus.REFUNDED });

    expect(vnpayService.refund).not.toHaveBeenCalled();
    expect(paymentModel.findOneAndUpdate).toHaveBeenCalled();
  });
});
