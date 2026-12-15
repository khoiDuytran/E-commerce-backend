import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types, Schema as MongooseSchema } from 'mongoose';
import { PaymentTransactionStatus } from '../../../common/enums/payment-transaction-status.enum.js';
import { PaymentMethod } from '../../../common/enums/payment-method.enum.js';

export type PaymentDocument = HydratedDocument<Payment>;

@Schema({ timestamps: true })
export class Payment {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Order', required: true })
  orderId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  orderCode: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  @Prop({
    type: String,
    enum: Object.values(PaymentMethod),
    required: true,
  })
  paymentMethod: PaymentMethod;

  @Prop({ required: true, min: 0 })
  amount: number;

  @Prop({
    type: String,
    enum: Object.values(PaymentTransactionStatus),
    default: PaymentTransactionStatus.PENDING,
  })
  status: PaymentTransactionStatus;

  @Prop()
  transactionId?: string; // mã giao dịch từ cổng thanh toán

  // vnp_CreateDate (yyyyMMddHHmmss, GMT+7) của lượt thanh toán hiện tại.
  // API hoàn tiền của VNPay bắt buộc gửi lại đúng giá trị này.
  @Prop()
  vnpCreateDate?: string;

  @Prop()
  paidAt?: Date;

  @Prop()
  expiresAt?: Date;

  @Prop({ type: Object })
  gatewayResponse?: Record<string, any>; // raw response để đối soát khi cần

  @Prop({ default: false })
  requiresManualRefund: boolean; // khách đã trả tiền nhưng đơn đã đóng
}

export const PaymentSchema = SchemaFactory.createForClass(Payment);

// orderId là ObjectId, Mongoose tự ép kiểu khi orderId truyền vào là chuỗi.
// Dữ liệu cũ lưu dạng chuỗi phải được chuyển bằng scripts/migrate-objectid-refs.mjs.
export const paymentOrderFilter = (orderId: Types.ObjectId | string) => ({
  orderId: orderId as Types.ObjectId,
});

PaymentSchema.index({ orderId: 1 }, { unique: true });
PaymentSchema.index({ userId: 1, createdAt: -1 });
// Job huỷ đơn VNPay quá hạn thanh toán lọc theo status và expiresAt
PaymentSchema.index({ status: 1, expiresAt: 1 });
