import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { RolesGuard } from '../../auth/passport/roles.guard.js';
import { UserRole } from '../../common/enums/user-role.enum.js';
import { Public, Roles } from '../../decorator/customize.js';
import { UpdateShippingSettingDto } from './dto/update-shipping-setting.dto.js';
import { ShippingService } from './shipping.service.js';

@Controller('shipping')
export class ShippingController {
  constructor(private readonly shippingService: ShippingService) {}

  // Biểu phí là thông tin công khai của cửa hàng
  @Public()
  @Get('config')
  getConfig() {
    return this.shippingService.getConfig();
  }

  @Put('config')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  updateConfig(@Body() dto: UpdateShippingSettingDto) {
    return this.shippingService.updateConfig(dto);
  }
}
