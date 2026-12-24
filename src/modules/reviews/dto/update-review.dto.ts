import { OmitType } from '@nestjs/mapped-types';
import { IsBoolean, IsMongoId } from 'class-validator';
import { CreateReviewDto } from './create-review.dto.js';

// Khách luôn gửi đủ số sao và nhận xét; không đổi được sản phẩm
export class UpdateReviewDto extends OmitType(CreateReviewDto, [
  'product',
] as const) {
  @IsMongoId({ message: '_id không hợp lệ' })
  _id: string;
}

export class UpdateReviewVisibilityDto {
  @IsBoolean({ message: 'isHidden phải là true hoặc false' })
  isHidden: boolean;
}
