import { NotificationsService } from '../notifications/notifications.service.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { syncProductStockFromVariants } from '../../helpers/product-stock.js';
import {
  BOOLEAN_VALUES,
  assertOriginalPrice,
  isDuplicateKeyErrorHelper,
  nullFieldsToUnset,
  resolvePriceUpdate,
  validateObjectIdHelper,
} from '../../helpers/utils.js';
import { parseListQuery } from '../../helpers/list-query.js';
import { CloudinaryService } from '../cloudinary/cloudinary.service.js';
import { Order, OrderDocument } from '../orders/schemas/order.schema.js';
import {
  Product,
  ProductDocument,
} from '../products/schemas/product.schema.js';
import { CreateProductVariantDto } from './dto/create-product-variant.dto.js';
import { UpdateProductVariantDto } from './dto/update-product-variant.dto.js';
import {
  ProductVariant,
  ProductVariantDocument,
} from './schemas/product-variant.schema.js';

@Injectable()
export class ProductVariantsService {
  constructor(
    private readonly notificationsService: NotificationsService,
    @InjectModel(ProductVariant.name)
    private readonly productVariantModel: Model<ProductVariantDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    private readonly cloudinaryService: CloudinaryService,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
  ) {}

  private syncProductStock(productId: Types.ObjectId) {
    return syncProductStockFromVariants(
      this.productModel,
      this.productVariantModel,
      productId,
    );
  }

  private async ensureProductExists(productId: string) {
    validateObjectIdHelper(productId);
    const exists = await this.productModel.exists({ _id: productId });
    if (!exists) {
      throw new BadRequestException('Sản phẩm không tồn tại');
    }
  }

  async create(dto: CreateProductVariantDto) {
    assertOriginalPrice(dto.price, dto.originalPrice);
    await this.ensureProductExists(dto.product);

    try {
      const variant = await this.productVariantModel.create(dto);
      await this.syncProductStock(variant.product);
      return { message: 'Tạo biến thể sản phẩm thành công', variant };
    } catch (error) {
      if (isDuplicateKeyErrorHelper(error)) {
        throw new ConflictException('SKU hoặc tên biến thể đã tồn tại');
      }
      throw error;
    }
  }

  /**
   * forAdmin: endpoint admin. Chỉ admin thấy giá nhập và biến thể đang ẩn;
   * API public luôn ép isActive: true, kể cả sản phẩm cha.
   */
  async findAll(
    query: Record<string, unknown>,
    current: number,
    pageSize: number,
    forAdmin = false,
  ) {
    const { filter, sort, page, size, skip } = parseListQuery(
      query,
      current,
      pageSize,
      {
        allowedValues: { isActive: BOOLEAN_VALUES },
        hiddenFields: forAdmin ? [] : ['costPrice'],
        idFields: ['product'],
      },
    );

    // API public chỉ trả biến thể đang bán của sản phẩm đang bán
    if (!forAdmin) {
      filter.isActive = true;
      const activeProductIds = await this.productModel
        .find({ isActive: true })
        .distinct('_id');
      // Ghép bằng $and để vẫn giữ điều kiện product client gửi (như id một sản phẩm)
      filter.$and = [
        ...(Array.isArray(filter.$and) ? filter.$and : []),
        { product: { $in: activeProductIds } },
      ];
    }

    const [totalItems, results] = await Promise.all([
      this.productVariantModel.countDocuments(filter),
      this.productVariantModel
        .find(filter)
        .select(forAdmin ? '+costPrice' : '')
        .limit(size)
        .skip(skip)
        .sort(sort as any)
        .populate('product'),
    ]);

    return {
      meta: {
        current: page,
        pageSize: size,
        pages: Math.ceil(totalItems / size),
        total: totalItems,
      },
      results,
    };
  }

  /** onlyActive: API public không trả biến thể ẩn hoặc thuộc sản phẩm ẩn */
  async findOne(id: string, onlyActive = false) {
    validateObjectIdHelper(id);
    const variant = await this.productVariantModel
      .findOne({ _id: id, ...(onlyActive && { isActive: true }) })
      .populate('product');
    const product = variant?.product as unknown as { isActive?: boolean };
    if (!variant || (onlyActive && !product?.isActive)) {
      throw new NotFoundException('Không tìm thấy biến thể sản phẩm');
    }
    return variant;
  }

  async update(dto: UpdateProductVariantDto) {
    const { _id, originalPrice, ...rest } = dto;
    validateObjectIdHelper(_id);
    const updateData: Record<string, unknown> = { ...rest };

    // Đổi một trong hai giá thì so với giá còn lại đang lưu
    let priceUpdate: { $unset?: Record<string, 1> } = {};
    if (rest.price !== undefined || originalPrice !== undefined) {
      const current = await this.productVariantModel
        .findById(_id)
        .select('price originalPrice')
        .lean();
      if (!current) {
        throw new NotFoundException('Không tìm thấy biến thể sản phẩm');
      }
      priceUpdate = resolvePriceUpdate(
        { salePrice: current.price, originalPrice: current.originalPrice },
        { salePrice: rest.price, originalPrice },
      );
      if (originalPrice != null) updateData.originalPrice = originalPrice;
    }

    try {
      const unset = {
        ...priceUpdate.$unset,
        ...nullFieldsToUnset(updateData, ['costPrice']),
      };
      const previous = await this.productVariantModel.findByIdAndUpdate(
        _id,
        {
          ...updateData,
          ...(Object.keys(unset).length > 0 && { $unset: unset }),
        },
        { returnDocument: 'before', runValidators: true },
      );
      if (!previous) {
        throw new NotFoundException('Không tìm thấy biến thể sản phẩm');
      }
      const updated = await this.productVariantModel.findById(_id);
      // Đổi tồn kho hoặc bật/tắt biến thể đều làm thay đổi tổng tồn của sản phẩm
      await this.syncProductStock(previous.product);
      if (dto.images) {
        await this.cloudinaryService.deleteUnusedImages(
          previous.images.filter((url) => !dto.images?.includes(url)),
        );
      }
      if (updated) await this.notifyWishlist(previous, updated);
      return {
        message: 'Cập nhật biến thể sản phẩm thành công',
        variant: updated,
      };
    } catch (error) {
      if (isDuplicateKeyErrorHelper(error)) {
        throw new ConflictException('SKU hoặc tên biến thể đã tồn tại');
      }
      throw error;
    }
  }

  /** Báo cho khách có sản phẩm trong wishlist khi biến thể có hàng lại hoặc giảm giá */
  private async notifyWishlist(
    previous: ProductVariantDocument,
    updated: ProductVariantDocument,
  ) {
    const restocked = previous.stock <= 0 && updated.stock > 0;
    const priceDropped = updated.price < previous.price;
    if (!updated.isActive || (!restocked && !priceDropped)) return;

    const product = await this.productModel
      .findOne({ _id: updated.product, isActive: true })
      .select('name slug');
    if (!product) return;

    if (restocked) {
      await this.notificationsService.notifyWishlistRestock(
        product,
        updated.name,
      );
    }
    await this.notificationsService.notifyWishlistPriceDrop(
      product,
      previous.price,
      updated.price,
      updated.name,
    );
  }

  /**
   * Biến thể đã có đơn hàng phải ẩn (isActive=false) thay vì xoá: hủy đơn và nhận
   * hàng hoàn cộng lại kho vào biến thể, xoá đi thì số hàng đó mất mà không báo lỗi.
   */
  async remove(id: string) {
    validateObjectIdHelper(id);
    const orderCount = await this.orderModel.countDocuments({
      'items.variant': id,
    });
    if (orderCount > 0) {
      throw new ConflictException(
        `Biến thể đã có trong ${orderCount} đơn hàng nên không thể xoá. Hãy ẩn biến thể để ngừng bán mà vẫn giữ lịch sử đơn hàng.`,
      );
    }
    const deleted = await this.productVariantModel.findByIdAndDelete(id);
    if (!deleted) {
      throw new NotFoundException('Không tìm thấy biến thể sản phẩm');
    }
    // Xoá biến thể cuối cùng thì giữ nguyên số đang có, admin tự nhập lại tồn kho
    await this.syncProductStock(deleted.product);
    await this.cloudinaryService.deleteUnusedImages(deleted.images);
    return { message: 'Xoá biến thể sản phẩm thành công' };
  }
}
