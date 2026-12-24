import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { RefundStatus } from '../../../common/enums/refund-status.enum.js';

export class UpdateRefundDto {
  @IsEnum(RefundStatus)
  status: RefundStatus;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  adminNote?: string;

  // true khi lỗi do cửa hàng. Chỉ gửi khi duyệt hoặc nhận hàng; bỏ trống là giữ nguyên
  @ValidateIf((_o, value) => value !== undefined)
  @IsBoolean({ message: 'refundShippingFee phải là true hoặc false' })
  refundShippingFee?: boolean;
}
