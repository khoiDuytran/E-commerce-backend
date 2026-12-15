import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MongooseSchema, Types } from 'mongoose';
import { NotificationType } from '../../../common/enums/notification-type.enum.js';

export type NotificationDocument = HydratedDocument<Notification>;

// Thông báo cũ hơn 90 ngày được MongoDB tự xoá
export const NOTIFICATION_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Ghi thông báo không chờ MongoDB fsync journal xuống đĩa: mỗi đơn hàng tạo
 * nhiều thông báo, và chờ journal là nút cổ chai khi tải cao (đã đo). Journal
 * vẫn được flush định kỳ (~100ms); mongod sập trong khoảng đó thì có thể mất
 * vài thông báo vừa tạo, chấp nhận được vì đây không phải dữ liệu nghiệp vụ.
 */
export const NOTIFICATION_WRITE_CONCERN = { w: 1, j: false } as const;

// writeConcern ở schema áp dụng cho update/delete. Mongoose 9 KHÔNG áp dụng nó
// cho insertMany (đã kiểm tra), nên insertMany phải truyền option riêng
@Schema({ timestamps: true, writeConcern: NOTIFICATION_WRITE_CONCERN })
export class Notification {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  @Prop({
    type: String,
    enum: Object.values(NotificationType),
    required: true,
  })
  type: NotificationType;

  @Prop({ required: true, trim: true })
  title: string;

  @Prop({ required: true, trim: true })
  message: string;

  // Đường dẫn tương đối trên frontend để mở khi bấm vào thông báo
  @Prop({ trim: true })
  link?: string;

  // Dữ liệu kèm theo, ví dụ { orderId, orderCode, status }
  @Prop({ type: Object, default: {} })
  data: Record<string, unknown>;

  @Prop({ default: false })
  isRead: boolean;

  @Prop()
  readAt?: Date;
}

export const NotificationSchema = SchemaFactory.createForClass(Notification);

NotificationSchema.index({ user: 1, createdAt: -1 });
NotificationSchema.index({ user: 1, isRead: 1 });
NotificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: NOTIFICATION_TTL_SECONDS },
);
