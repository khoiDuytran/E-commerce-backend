import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductService } from './products.service.js';

const PRODUCT_ID = '507f1f77bcf86cd799439011';
const PRODUCT_IMAGE =
  'https://res.cloudinary.com/demo/image/upload/v1/e-commerce/p.jpg';
const VARIANT_IMAGE =
  'https://res.cloudinary.com/demo/image/upload/v1/e-commerce/v.jpg';

describe('ProductService.findAll', () => {
  const setupList = () => {
    const chain = {
      select: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      populate: vi.fn().mockReturnThis(),
      lean: vi.fn().mockResolvedValue([]),
    };
    const productModel = {
      countDocuments: vi.fn().mockResolvedValue(0),
      find: vi.fn().mockReturnValue(chain),
    };
    const variantModel = { aggregate: vi.fn().mockResolvedValue([]) };
    const service = new ProductService(
      {} as any,
      productModel as any,
      {} as any,
      variantModel as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, productModel };
  };

  it('tìm theo tên có escape và lọc tình trạng kho', async () => {
    const { service, productModel } = setupList();
    await service.findAll(
      { search: 'áo (mới)', stockStatus: 'low', isActive: 'true' },
      1,
      10,
      true,
    );
    expect(productModel.find).toHaveBeenCalledWith({
      isActive: true,
      name: /áo \(mới\)/i,
      stock: { $gt: 0, $lte: 5 },
    });
  });

  it('API public luôn chỉ trả sản phẩm đang bán', async () => {
    const { service, productModel } = setupList();
    await service.findAll({ isActive: 'false' }, 1, 10);
    expect(productModel.find).toHaveBeenCalledWith({ isActive: true });
  });

  it('findOne public không trả sản phẩm đang ẩn', async () => {
    const productModel = {
      findOne: vi.fn().mockReturnValue({
        populate: vi.fn().mockResolvedValue(null),
      }),
    };
    const service = new ProductService(
      {} as any,
      productModel as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(service.findOne(PRODUCT_ID, true)).rejects.toThrow(
      NotFoundException,
    );
    expect(productModel.findOne).toHaveBeenCalledWith({
      _id: PRODUCT_ID,
      isActive: true,
    });
  });

  it('stockStatus ghi đè điều kiện stock client tự gửi', async () => {
    const { service, productModel } = setupList();
    await service.findAll({ stock: '>100', stockStatus: 'out' }, 1, 10, true);
    expect(productModel.find).toHaveBeenCalledWith({ stock: { $lte: 0 } });
  });

  it('báo 400 khi isActive không phải boolean, thay vì CastError 500', async () => {
    const { service, productModel } = setupList();
    await expect(
      service.findAll({ isActive: 'abc' }, 1, 10, true),
    ).rejects.toThrow(BadRequestException);
    expect(productModel.find).not.toHaveBeenCalled();
  });

  it('báo 400 khi tình trạng kho sai', async () => {
    const { service, productModel } = setupList();
    await expect(
      service.findAll({ stockStatus: 'abc' }, 1, 10),
    ).rejects.toThrow(BadRequestException);
    expect(productModel.find).not.toHaveBeenCalled();
  });
});

describe('ProductService.remove', () => {
  let productModel: any;
  let variantModel: any;
  let orderModel: any;
  let wishlistModel: any;
  let cloudinaryService: any;
  let service: ProductService;

  beforeEach(() => {
    productModel = { findByIdAndDelete: vi.fn() };
    variantModel = {
      find: vi.fn().mockReturnValue({
        select: () => ({
          lean: () => Promise.resolve([{ images: [VARIANT_IMAGE] }]),
        }),
      }),
      deleteMany: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    };
    orderModel = { countDocuments: vi.fn().mockResolvedValue(0) };
    wishlistModel = { updateMany: vi.fn().mockResolvedValue({}) };
    cloudinaryService = {
      deleteUnusedImages: vi.fn().mockResolvedValue({ deleted: [] }),
    };
    service = new ProductService(
      {} as any,
      productModel,
      {} as any,
      variantModel,
      cloudinaryService,
      orderModel,
      wishlistModel,
    );
  });

  it('chặn xoá sản phẩm đã có đơn hàng và không đụng tới dữ liệu khác', async () => {
    orderModel.countDocuments.mockResolvedValue(2);

    const error = await service.remove(PRODUCT_ID).catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toContain('2 đơn hàng');
    expect(orderModel.countDocuments).toHaveBeenCalledWith({
      'items.product': PRODUCT_ID,
    });
    expect(productModel.findByIdAndDelete).not.toHaveBeenCalled();
    expect(variantModel.deleteMany).not.toHaveBeenCalled();
    expect(wishlistModel.updateMany).not.toHaveBeenCalled();
    expect(cloudinaryService.deleteUnusedImages).not.toHaveBeenCalled();
  });

  it('xoá sản phẩm chưa có đơn kèm biến thể, gỡ khỏi wishlist và dọn ảnh', async () => {
    productModel.findByIdAndDelete.mockResolvedValue({
      _id: PRODUCT_ID,
      images: [PRODUCT_IMAGE],
    });

    const result = await service.remove(PRODUCT_ID);

    expect(result.message).toBe('Xoá sản phẩm thành công');
    expect(variantModel.deleteMany).toHaveBeenCalledWith({
      product: PRODUCT_ID,
    });
    expect(wishlistModel.updateMany).toHaveBeenCalledWith(
      { products: PRODUCT_ID },
      { $pull: { products: PRODUCT_ID } },
    );
    expect(cloudinaryService.deleteUnusedImages).toHaveBeenCalledWith([
      PRODUCT_IMAGE,
      VARIANT_IMAGE,
    ]);
  });

  it('báo không tìm thấy và không xoá biến thể khi sản phẩm không tồn tại', async () => {
    productModel.findByIdAndDelete.mockResolvedValue(null);

    await expect(service.remove(PRODUCT_ID)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(variantModel.deleteMany).not.toHaveBeenCalled();
  });
});
