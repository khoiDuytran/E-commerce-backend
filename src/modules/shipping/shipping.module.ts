import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  ShippingSetting,
  ShippingSettingSchema,
} from './schemas/shipping-setting.schema.js';
import { ShippingController } from './shipping.controller.js';
import { ShippingService } from './shipping.service.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ShippingSetting.name, schema: ShippingSettingSchema },
    ]),
  ],
  controllers: [ShippingController],
  providers: [ShippingService],
  exports: [ShippingService],
})
export class ShippingModule {}
