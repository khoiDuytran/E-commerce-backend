import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types, Schema as MongooseSchema } from 'mongoose';
import { OrderStatus } from '../../../common/enums/order-status.enum.js';
import { PaymentStatus } from '../../../common/enums/payment-status.enum.js';
import { PaymentMethod } from '../../../common/enums/payment-method.enum.js';

export type OrderDocument = HydratedDocument<Order>;

@Schema({ _id: false })
export class OrderItem {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', required: true })
  product: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'ProductVariant' })
  variant?: Types.ObjectId;

  @Prop({ required: true, trim: true })
  productName: string; // snapshot tên — tránh bị ảnh hưởng nếu Product đổi tên sau này

  @Prop({ trim: true })
  variantName?: string;

  // Sản phẩm không bắt buộc có ảnh, nên ảnh trong đơn cũng không bắt buộc
  @Prop({ default: '' })
  image: string;

  @Prop({ required: true, min: 0 })
  price: number; // snapshot giá tại thời điểm đặt

  // Snapshot giá nhập lúc đặt để lợi nhuận đơn cũ không đổi khi giá nhập thay đổi.
  // Chỉ admin được thấy; trống khi sản phẩm chưa nhập giá vốn
  @Prop({ min: 0, select: false })
  costPrice?: number;

  @Prop({ required: true, min: 1 })
  quantity: number;
}

export const OrderItemSchema = SchemaFactory.createForClass(OrderItem);

@Schema({ _id: false })
export class ShippingAddress {
  @Prop({ required: true, trim: true })
  fullName: string;

  @Prop({ required: true, trim: true })
  phone: string;

  @Prop({ required: true, trim: true })
  province: string;

  // Danh mục 2 cấp từ 01/07/2025 không còn quận/huyện; chỉ địa chỉ cũ mới có
  @Prop({ trim: true })
  district?: string;

  @Prop({ required: true, trim: true })
  ward: string;

  @Prop({ required: true, trim: true })
  detail: string;
}

export const ShippingAddressSchema =
  SchemaFactory.createForClass(ShippingAddress);

@Schema({ timestamps: true })
export class Order {
  @Prop({ required: true, trim: true })
  orderCode: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  @Prop({ type: [OrderItemSchema], required: true })
  items: OrderItem[];

  @Prop({ type: ShippingAddressSchema, required: true })
  shippingAddress: ShippingAddress;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Address' })
  addressId?: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Coupon' })
  coupon?: Types.ObjectId;

  @Prop({ required: true, min: 0 })
  subtotal: number;

  @Prop({ default: 0, min: 0 })
  discount: number;

  @Prop({ required: true, min: 0 })
  shippingFee: number;

  @Prop({ required: true, min: 0 })
  total: number;

  @Prop({
    type: String,
    enum: Object.values(OrderStatus),
    default: OrderStatus.PENDING,
  })
  status: OrderStatus;

  @Prop({
    type: String,
    enum: Object.values(PaymentStatus),
    default: PaymentStatus.UNPAID,
  })
  paymentStatus: PaymentStatus;

  // Sao chép từ Payment lúc tạo đơn để danh sách đơn hiển thị và lọc được.
  // Không bắt buộc vì đơn cũ chỉ có sau khi chạy scripts/backfill-order-payment-method.mjs
  @Prop({ type: String, enum: Object.values(PaymentMethod) })
  paymentMethod?: PaymentMethod;

  @Prop({ trim: true })
  note?: string;
}

export const OrderSchema = SchemaFactory.createForClass(Order);

OrderSchema.index({ user: 1, createdAt: -1 });
// Cho dashboard và trang admin: lọc theo trạng thái rồi lấy đơn mới nhất,
// lọc đơn tính doanh thu ($or status/paymentStatus) và lọc theo khoảng thời gian.
// Không có các index này thì mọi truy vấn thống kê quét toàn bộ collection
OrderSchema.index({ status: 1, createdAt: -1 });
OrderSchema.index({ paymentStatus: 1, createdAt: -1 });
OrderSchema.index({ createdAt: -1 });
OrderSchema.index(
  { orderCode: 1 },
  { unique: true, partialFilterExpression: { orderCode: { $exists: true } } },
);
