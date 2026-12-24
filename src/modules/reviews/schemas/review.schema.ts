import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types, Schema as MongooseSchema } from 'mongoose';

export type ReviewDocument = HydratedDocument<Review>;

@Schema({ timestamps: true })
export class Review {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Product', required: true })
  product: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  // Đơn chứng minh khách đã nhận sản phẩm này
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Order', required: true })
  order: Types.ObjectId;

  // Snapshot phân loại đã mua, để người xem biết khách đánh giá size/màu nào
  @Prop({ trim: true })
  variantName?: string;

  @Prop({ required: true, min: 1, max: 5 })
  rating: number;

  @Prop({ trim: true, maxlength: 1000, default: '' })
  comment: string;

  // Admin ẩn: không hiện ở cửa hàng và không tính vào điểm trung bình
  @Prop({ default: false })
  isHidden: boolean;
}

export const ReviewSchema = SchemaFactory.createForClass(Review);

// Mỗi khách một đánh giá cho một sản phẩm, kể cả khi hai request gửi cùng lúc
ReviewSchema.index({ user: 1, product: 1 }, { unique: true });
// Trang sản phẩm: đánh giá đang hiện, mới nhất trước
ReviewSchema.index({ product: 1, isHidden: 1, createdAt: -1 });
// Trang admin: danh sách mới nhất trước
ReviewSchema.index({ createdAt: -1 });
