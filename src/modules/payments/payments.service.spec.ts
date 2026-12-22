import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { PaymentMethod } from '../../common/enums/payment-method.enum.js';
import { PaymentStatus } from '../../common/enums/payment-status.enum.js';
import { PaymentTransactionStatus } from '../../common/enums/payment-transaction-status.enum.js';
import { PaymentsService } from './payments.service.js';

const USER_ID = '507f1f77bcf86cd799439011';
const PAYMENT_ID = '507f1f77bcf86cd799439012';

const makePayment = (overrides = {}) => ({
  _id: PAYMENT_ID,
  orderId: 'order-1',
  orderCode: 'ORD-1',
  userId: USER_ID,
  amount: 84999,
  paymentMethod: PaymentMethod.VNPAY,
  status: PaymentTransactionStatus.PENDING,
  save: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

const successQuery = {
  vnp_TxnRef: 'ORD-1',
  vnp_Amount: '8499900',
  vnp_ResponseCode: '00',
  vnp_TransactionStatus: '00',
  vnp_TransactionNo: 'TXN-1',
};

describe('PaymentsService', () => {
  let paymentModel: any;
  let orderModel: any;
  let vnpayService: any;
  let service: PaymentsService;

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
    paymentModel = { findOne: vi.fn(), findById: vi.fn() };
    orderModel = { findOneAndUpdate: vi.fn(), findById: vi.fn() };
    vnpayService = {
      verifyResponse: vi.fn().mockReturnValue(true),
      getPaymentInfo: vi.fn().mockReturnValue({ checkoutUrl: 'https://pay' }),
      newCreateDate: vi.fn().mockReturnValue('20260101120000'),
    };
    service = new PaymentsService(
      paymentModel,
      orderModel,
      vnpayService,
      notificationsService,
    );
  });

  describe('create', () => {
    const ORDER_ID = '507f1f77bcf86cd799439013';
    const makeOrder = (overrides = {}) => ({
      _id: ORDER_ID,
      orderCode: 'ORD-1',
      total: 84999,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.UNPAID,
      ...overrides,
    });

    beforeEach(() => {
      orderModel.findOne = vi.fn();
      orderModel.updateOne = vi.fn().mockResolvedValue({});
      paymentModel.findOneAndUpdate = vi
        .fn()
        .mockResolvedValue(makePayment({ paymentMethod: PaymentMethod.COD }));
    });

    it('fills the payment method on a legacy order without one', async () => {
      orderModel.findOne.mockResolvedValue(makeOrder());

      await service.create(USER_ID, {
        orderId: ORDER_ID,
        paymentMethod: PaymentMethod.COD,
      } as any);

      expect(orderModel.updateOne).toHaveBeenCalledWith(
        { _id: ORDER_ID, paymentMethod: { $exists: false } },
        { $set: { paymentMethod: PaymentMethod.COD } },
      );
    });

    it('leaves the order alone when it already has a payment method', async () => {
      orderModel.findOne.mockResolvedValue(
        makeOrder({ paymentMethod: PaymentMethod.COD }),
      );

      await service.create(USER_ID, {
        orderId: ORDER_ID,
        paymentMethod: PaymentMethod.VNPAY,
      } as any);

      expect(orderModel.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('VNPay IPN', () => {
    const CLOSED = {
      $nin: [
        OrderStatus.CANCELLED,
        OrderStatus.DELIVERY_FAILED,
        OrderStatus.REFUNDED,
      ],
    };
    // Điều kiện ghi payment: chưa có kết quả cuối
    const NOT_FINAL = {
      $nin: [
        PaymentTransactionStatus.SUCCESS,
        PaymentTransactionStatus.REFUNDED,
      ],
    };

    beforeEach(() => {
      paymentModel.updateOne = vi
        .fn()
        .mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    });

    it('rejects an invalid signature without touching data', async () => {
      vnpayService.verifyResponse.mockReturnValue(false);
      const result = await service.handleVnpayIpn(successQuery);
      expect(result.RspCode).toBe('97');
      expect(paymentModel.findOne).not.toHaveBeenCalled();
    });

    it('rejects a mismatched amount', async () => {
      paymentModel.findOne.mockResolvedValue(makePayment());
      const result = await service.handleVnpayIpn({
        ...successQuery,
        vnp_Amount: '100',
      });
      expect(result.RspCode).toBe('04');
      expect(paymentModel.updateOne).not.toHaveBeenCalled();
    });

    it('accepts legacy fractional amounts without float mismatch', async () => {
      paymentModel.findOne.mockResolvedValue(
        makePayment({ amount: 84999.15000000001 }),
      );
      orderModel.findOneAndUpdate.mockResolvedValue({ _id: 'order-1' });
      const result = await service.handleVnpayIpn({
        ...successQuery,
        vnp_Amount: '8499915',
      });
      expect(result.RspCode).toBe('00');
    });

    it('marks an open order as paid', async () => {
      paymentModel.findOne.mockResolvedValue(makePayment());
      const before = { _id: 'order-1', paymentStatus: PaymentStatus.UNPAID };
      orderModel.findOneAndUpdate.mockResolvedValue(before);

      const result = await service.handleVnpayIpn(successQuery);

      expect(result.RspCode).toBe('00');
      expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: 'order-1', status: CLOSED },
        { paymentStatus: PaymentStatus.PAID },
        { returnDocument: 'before' },
      );
      expect(paymentModel.updateOne).toHaveBeenCalledWith(
        { _id: PAYMENT_ID, status: NOT_FINAL },
        expect.objectContaining({
          status: PaymentTransactionStatus.SUCCESS,
          transactionId: 'TXN-1',
          paidAt: expect.any(Date),
          gatewayResponse: successQuery,
        }),
      );
      expect(paymentModel.updateOne.mock.calls[0][1]).not.toHaveProperty(
        'requiresManualRefund',
      );
      expect(notificationsService.notifyPaymentStatus).toHaveBeenCalledWith(
        before,
        PaymentStatus.PAID,
      );
    });

    it('does not notify again when a concurrent IPN already marked the order paid', async () => {
      paymentModel.findOne.mockResolvedValue(makePayment());
      orderModel.findOneAndUpdate.mockResolvedValue({
        _id: 'order-1',
        paymentStatus: PaymentStatus.PAID,
      });

      const result = await service.handleVnpayIpn(successQuery);

      expect(result.RspCode).toBe('00');
      expect(notificationsService.notifyPaymentStatus).not.toHaveBeenCalled();
    });

    it('flags manual refund when money arrives for a closed order', async () => {
      const payment = makePayment({ status: PaymentTransactionStatus.EXPIRED });
      paymentModel.findOne.mockResolvedValue(payment);
      orderModel.findOneAndUpdate.mockResolvedValue(null);

      const result = await service.handleVnpayIpn(successQuery);

      expect(result.RspCode).toBe('00');
      // Đơn giao thất bại cũng là đơn đã đóng: tiền về muộn không mở lại đơn
      expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: payment.orderId, status: CLOSED },
        { paymentStatus: PaymentStatus.PAID },
        { returnDocument: 'before' },
      );
      expect(paymentModel.updateOne).toHaveBeenCalledWith(
        { _id: PAYMENT_ID, status: NOT_FINAL },
        expect.objectContaining({
          status: PaymentTransactionStatus.SUCCESS,
          requiresManualRefund: true,
        }),
      );
      expect(notificationsService.notifyPaymentStatus).not.toHaveBeenCalled();
      expect(
        notificationsService.notifyAdminsManualRefund,
      ).toHaveBeenCalledWith(payment.orderCode, payment.amount, 'TXN-1');
    });

    it('does not alert admins twice when a concurrent IPN already recorded money for a closed order', async () => {
      paymentModel.findOne.mockResolvedValue(
        makePayment({ status: PaymentTransactionStatus.EXPIRED }),
      );
      orderModel.findOneAndUpdate.mockResolvedValue(null);
      // Request kia vừa ghi SUCCESS: điều kiện "chưa kết thúc" không còn khớp
      paymentModel.updateOne.mockResolvedValue({
        matchedCount: 0,
        modifiedCount: 0,
      });

      const result = await service.handleVnpayIpn(successQuery);

      expect(result.RspCode).toBe('00');
      expect(
        notificationsService.notifyAdminsManualRefund,
      ).not.toHaveBeenCalled();
    });

    it('is idempotent for an already successful payment', async () => {
      paymentModel.findOne.mockResolvedValue(
        makePayment({ status: PaymentTransactionStatus.SUCCESS }),
      );

      const result = await service.handleVnpayIpn(successQuery);

      expect(result.RspCode).toBe('00');
      expect(paymentModel.updateOne).not.toHaveBeenCalled();
      expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('records a failed payment without paying the order', async () => {
      paymentModel.findOne.mockResolvedValue(makePayment());

      await service.handleVnpayIpn({ ...successQuery, vnp_ResponseCode: '24' });

      expect(paymentModel.updateOne).toHaveBeenCalledWith(
        { _id: PAYMENT_ID, status: NOT_FINAL },
        expect.objectContaining({
          status: PaymentTransactionStatus.FAILED,
          $unset: { paidAt: 1 },
        }),
      );
      expect(orderModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('a late failed IPN cannot overwrite a payment that just succeeded', async () => {
      // Đọc lúc payment còn PENDING, nhưng IPN thành công vừa ghi SUCCESS
      paymentModel.findOne.mockResolvedValue(makePayment());

      await service.handleVnpayIpn({ ...successQuery, vnp_ResponseCode: '24' });

      // Chỉ ghi khi payment chưa SUCCESS/REFUNDED: lệnh ghi này không khớp gì
      expect(paymentModel.updateOne.mock.calls[0][0]).toEqual({
        _id: PAYMENT_ID,
        status: NOT_FINAL,
      });
    });

    describe('với transaction (replica set)', () => {
      const SESSION = { id: 'session' };
      let connection: any;
      let txService: PaymentsService;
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
        notificationsService.notifyPaymentStatus.mockImplementation(
          async () => {
            events.push('notify');
          },
        );
        txService = new PaymentsService(
          paymentModel,
          orderModel,
          vnpayService,
          notificationsService,
          connection,
        );
        await txService.onModuleInit();
      });

      it('đọc payment, đánh dấu đơn PAID và ghi payment trong cùng một session', async () => {
        paymentModel.findOne.mockResolvedValue(makePayment());
        orderModel.findOneAndUpdate.mockResolvedValue({
          _id: 'order-1',
          paymentStatus: PaymentStatus.UNPAID,
        });

        await txService.handleVnpayIpn(successQuery);

        expect(connection.transaction).toHaveBeenCalledOnce();
        expect(paymentModel.findOne).toHaveBeenCalledWith(
          { orderCode: 'ORD-1' },
          null,
          { session: SESSION },
        );
        expect(orderModel.findOneAndUpdate).toHaveBeenCalledWith(
          expect.anything(),
          { paymentStatus: PaymentStatus.PAID },
          { returnDocument: 'before', session: SESSION },
        );
        expect(paymentModel.updateOne.mock.calls[0][2]).toEqual({
          session: SESSION,
        });
      });

      it('chỉ báo khách sau khi transaction đã commit', async () => {
        paymentModel.findOne.mockResolvedValue(makePayment());
        orderModel.findOneAndUpdate.mockResolvedValue({
          _id: 'order-1',
          paymentStatus: PaymentStatus.UNPAID,
        });

        await txService.handleVnpayIpn(successQuery);

        expect(events).toEqual(['begin', 'commit', 'notify']);
      });

      it('ghi payment lỗi thì transaction huỷ, không báo ai và VNPay nhận lỗi để gọi lại', async () => {
        paymentModel.findOne.mockResolvedValue(makePayment());
        orderModel.findOneAndUpdate.mockResolvedValue({
          _id: 'order-1',
          paymentStatus: PaymentStatus.UNPAID,
        });
        paymentModel.updateOne.mockRejectedValue(new Error('db down'));

        await expect(txService.handleVnpayIpn(successQuery)).rejects.toThrow(
          'db down',
        );

        expect(events).not.toContain('commit');
        expect(notificationsService.notifyPaymentStatus).not.toHaveBeenCalled();
      });

      it('MongoDB standalone thì không dùng transaction', async () => {
        connection.db.admin = () => ({
          command: vi.fn().mockResolvedValue({}),
        });
        const standalone = new PaymentsService(
          paymentModel,
          orderModel,
          vnpayService,
          notificationsService,
          connection,
        );
        await standalone.onModuleInit();
        paymentModel.findOne.mockResolvedValue(makePayment());
        orderModel.findOneAndUpdate.mockResolvedValue(null);

        await standalone.handleVnpayIpn(successQuery);

        expect(connection.transaction).not.toHaveBeenCalled();
      });
    });
  });

  describe('retry', () => {
    it.each([OrderStatus.CANCELLED, OrderStatus.REFUNDED])(
      'rejects retry for a %s order',
      async (status) => {
        const payment = makePayment({
          status: PaymentTransactionStatus.EXPIRED,
        });
        paymentModel.findById.mockResolvedValue(payment);
        orderModel.findById.mockResolvedValue({
          status,
          paymentStatus: PaymentStatus.UNPAID,
        });

        await expect(service.retry(PAYMENT_ID, USER_ID)).rejects.toThrow(
          BadRequestException,
        );
        expect(payment.save).not.toHaveBeenCalled();
      },
    );

    it('issues a new checkout link for an open unpaid order', async () => {
      const payment = makePayment({ status: PaymentTransactionStatus.FAILED });
      paymentModel.findById.mockResolvedValue(payment);
      orderModel.findById.mockResolvedValue({
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.UNPAID,
      });

      const result: any = await service.retry(PAYMENT_ID, USER_ID);

      expect(payment.status).toBe(PaymentTransactionStatus.PENDING);
      expect(result.paymentInfo.checkoutUrl).toBe('https://pay');
      // Lượt mới có vnp_CreateDate mới, link dùng đúng giá trị đã lưu
      expect((payment as any).vnpCreateDate).toBe('20260101120000');
      expect(vnpayService.getPaymentInfo).toHaveBeenCalledWith(
        'ORD-1',
        84999,
        '20260101120000',
        // Link hết hạn đúng lúc với hạn mới của payment
        (payment as any).expiresAt,
      );
      expect((payment as any).expiresAt.getTime()).toBeGreaterThan(Date.now());
    });
  });

  it('reuses the stored vnp_CreateDate for every checkout link', async () => {
    paymentModel.findById.mockResolvedValue(
      makePayment({ vnpCreateDate: '20251231235959' }),
    );
    await service.findOne(PAYMENT_ID, USER_ID);
    expect(vnpayService.newCreateDate).not.toHaveBeenCalled();
    expect(vnpayService.getPaymentInfo).toHaveBeenCalledWith(
      'ORD-1',
      84999,
      '20251231235959',
      undefined,
    );
  });

  it('stores a vnp_CreateDate once for a legacy pending payment', async () => {
    paymentModel.findById
      .mockResolvedValueOnce(makePayment())
      .mockResolvedValueOnce({ vnpCreateDate: '20251231000000' });
    // Request khác đã gán trước nên điều kiện $exists không khớp
    paymentModel.findOneAndUpdate = vi.fn().mockResolvedValue(null);

    await service.findOne(PAYMENT_ID, USER_ID);

    expect(paymentModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: PAYMENT_ID, vnpCreateDate: { $exists: false } },
      { $set: { vnpCreateDate: '20260101120000' } },
      { returnDocument: 'after' },
    );
    expect(vnpayService.getPaymentInfo).toHaveBeenCalledWith(
      'ORD-1',
      84999,
      '20251231000000',
      undefined,
    );
  });

  it('cấp link kèm hạn thanh toán khi payment còn hạn, không cấp khi đã quá hạn', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    paymentModel.findById.mockResolvedValue(
      makePayment({ vnpCreateDate: '20251231235959', expiresAt }),
    );
    const open: any = await service.findOne(PAYMENT_ID, USER_ID);
    expect(open.paymentInfo.checkoutUrl).toBe('https://pay');
    expect(vnpayService.getPaymentInfo.mock.calls[0][3]).toBe(expiresAt);

    paymentModel.findById.mockResolvedValue(
      makePayment({
        vnpCreateDate: '20251231235959',
        expiresAt: new Date(Date.now() - 1000),
      }),
    );
    const expired: any = await service.findOne(PAYMENT_ID, USER_ID);
    expect(expired.paymentInfo).toBeUndefined();
  });

  it('does not expose a checkout link once the payment is no longer pending', async () => {
    paymentModel.findById.mockResolvedValue(
      makePayment({ status: PaymentTransactionStatus.EXPIRED }),
    );
    const result: any = await service.findOne(PAYMENT_ID, USER_ID);
    expect(result.paymentInfo).toBeUndefined();
  });
});
