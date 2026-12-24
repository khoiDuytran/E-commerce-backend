import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types, Schema as MongooseSchema } from 'mongoose';
import { RefundStatus } from '../../../common/enums/refund-status.enum.js';

export type RefundDocument = HydratedDocument<Refund>;

@Schema({ timestamps: true })
export class Refund {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Order', required: true })
  orderId: Types.ObjectId;

  @Prop({ required: true, trim: true })
  orderCode: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  userId: Types.ObjectId;

  @Prop({ required: true, trim: true, maxlength: 500 })
  reason: string;

  @Prop({ trim: true, maxlength: 2000 })
  description?: string;

  @Prop({
    type: String,
    enum: Object.values(RefundStatus),
    default: RefundStatus.REQUESTED,
  })
  status: RefundStatus;

  @Prop({ required: true, min: 0 })
  refundAmount: number;

  // Lỗi do cửa hàng (giao sai, hàng hỏng) nên refundAmount gồm cả phí vận chuyển
  @Prop({ default: false })
  refundShippingFee: boolean;

  @Prop({ trim: true, maxlength: 500 })
  adminNote?: string;

  @Prop()
  refundedAt?: Date;

  @Prop({ type: Object })
  gatewayResponse?: Record<string, any>; // response hoàn tiền của cổng thanh toán

  // Lần gần nhất gọi hoàn tiền VNPay mà chưa có kết luận (timeout, server sập...).
  // Còn giá trị này thì phải hỏi VNPay trước, không được gửi hoàn tiền ngay
  @Prop()
  gatewayPendingAt?: Date;
}

export const RefundSchema = SchemaFactory.createForClass(Refund);

RefundSchema.index({ orderId: 1 }, { unique: true });
RefundSchema.index({ userId: 1, createdAt: -1 });
