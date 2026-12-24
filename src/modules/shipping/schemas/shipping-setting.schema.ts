import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type ShippingSettingDocument = HydratedDocument<ShippingSetting>;

// Cả cửa hàng chỉ có một cấu hình phí vận chuyển
export const SHIPPING_SETTING_KEY = 'default';

@Schema({ _id: false })
export class ProvinceRate {
  @Prop({ required: true, trim: true })
  province: string;

  @Prop({ required: true, min: 0 })
  fee: number;
}

export const ProvinceRateSchema = SchemaFactory.createForClass(ProvinceRate);

@Schema({ timestamps: true })
export class ShippingSetting {
  // Unique để hai admin lưu lần đầu cùng lúc không tạo ra hai cấu hình
  @Prop({ required: true, unique: true, default: SHIPPING_SETTING_KEY })
  key: string;

  // Áp dụng cho tỉnh/thành không có trong provinceRates
  @Prop({ required: true, min: 0 })
  defaultFee: number;

  // Miễn phí khi tiền hàng sau giảm giá đạt mức này; null là không miễn phí
  @Prop({ type: Number, default: null, min: 1 })
  freeShippingThreshold: number | null;

  @Prop({ type: [ProvinceRateSchema], default: [] })
  provinceRates: ProvinceRate[];
}

export const ShippingSettingSchema =
  SchemaFactory.createForClass(ShippingSetting);
