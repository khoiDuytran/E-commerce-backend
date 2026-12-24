import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { ShippingModule } from '../shipping/shipping.module.js';
import { AddressesModule } from '../addresses/addresses.module.js';
import { Coupon, CouponSchema } from '../coupons/schemas/coupon.schema.js';
import { Product, ProductSchema } from '../products/schemas/product.schema.js';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';
import { OrderExpiryScheduler } from './order-expiry.scheduler.js';
import { Order, OrderSchema } from './schemas/order.schema.js';
import { Payment, PaymentSchema } from '../payments/schemas/payment.schema.js';
import { PaymentsModule } from '../payments/payments.module.js';
import {
  ProductVariant,
  ProductVariantSchema,
} from '../product-variants/schemas/product-variant.schema.js';
import { Cart, CartSchema } from '../carts/schemas/cart.schema.js';

@Module({
  imports: [
    NotificationsModule,
    PaymentsModule,
    AddressesModule,
    ShippingModule,
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: ProductVariant.name, schema: ProductVariantSchema },
      { name: Product.name, schema: ProductSchema },
      { name: Coupon.name, schema: CouponSchema },
      { name: Cart.name, schema: CartSchema },
    ]),
  ],
  controllers: [OrdersController],
  providers: [OrdersService, OrderExpiryScheduler],
  exports: [OrdersService],
})
export class OrdersModule {}
