import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsPhoneNumber,
  IsString,
  MaxLength,
} from 'class-validator';

export class CreateAddressDto {
  @IsNotEmpty()
  @MaxLength(100)
  fullName: string;

  @IsNotEmpty()
  @IsPhoneNumber('VN', { message: 'Số điện thoại không hợp lệ' })
  phone: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  province: string;

  // Danh mục 2 cấp từ 01/07/2025 không còn quận/huyện; chỉ địa chỉ cũ mới có
  @IsOptional()
  @IsString()
  @MaxLength(100)
  district?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  ward: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  detail: string;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}
