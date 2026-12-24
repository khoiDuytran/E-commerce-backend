import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

// Chặn nhập nhầm thừa số 0
const MAX_FEE = 10_000_000;

export class ProvinceRateDto {
  @IsString({ message: 'Tỉnh/thành không hợp lệ' })
  @IsNotEmpty({ message: 'Tỉnh/thành không được để trống' })
  @MaxLength(100, { message: 'Tên tỉnh/thành quá dài' })
  province: string;

  @IsInt({ message: 'Phí vận chuyển phải là số nguyên' })
  @Min(0, { message: 'Phí vận chuyển không được âm' })
  @Max(MAX_FEE, { message: 'Phí vận chuyển quá lớn' })
  fee: number;
}

// Luôn gửi đủ cấu hình (PUT), nên mọi field đều bắt buộc
export class UpdateShippingSettingDto {
  @IsInt({ message: 'Phí mặc định phải là số nguyên' })
  @Min(0, { message: 'Phí mặc định không được âm' })
  @Max(MAX_FEE, { message: 'Phí mặc định quá lớn' })
  defaultFee: number;

  // null để tắt miễn phí vận chuyển
  @ValidateIf((_o, value) => value !== null)
  @IsInt({ message: 'Mức miễn phí vận chuyển phải là số nguyên' })
  @Min(1, { message: 'Mức miễn phí vận chuyển phải lớn hơn 0' })
  @Max(Number.MAX_SAFE_INTEGER, {
    message: 'Mức miễn phí vận chuyển quá lớn',
  })
  freeShippingThreshold: number | null;

  @IsArray({ message: 'Danh sách phí theo tỉnh/thành không hợp lệ' })
  @ArrayMaxSize(100, { message: 'Tối đa 100 tỉnh/thành' })
  @ValidateNested({ each: true })
  @Type(() => ProvinceRateDto)
  provinceRates: ProvinceRateDto[];
}
