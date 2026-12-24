import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewsService } from './reviews.service.js';

const USER_ID = '507f1f77bcf86cd799439011';
const PRODUCT_ID = '507f1f77bcf86cd799439012';
const REVIEW_ID = '507f1f77bcf86cd799439013';

/** Chuỗi truy vấn Mongoose: mọi bước trả về chính nó, lean() trả kết quả */
const chain = (result: unknown) => {
  const query: any = { lean: vi.fn().mockResolvedValue(result) };
  for (const step of ['sort', 'skip', 'limit', 'select', 'populate']) {
    query[step] = vi.fn().mockReturnValue(query);
  }
  return query;
};

describe('ReviewsService', () => {
  let reviewModel: any;
  let orderModel: any;
  let productModel: any;
  let service: ReviewsService;

  beforeEach(() => {
    const review = {
      _id: REVIEW_ID,
      product: new Types.ObjectId(PRODUCT_ID),
    };
    reviewModel = {
      aggregate: vi.fn().mockResolvedValue([
        { _id: 5, count: 2 },
        { _id: 4, count: 1 },
      ]),
      create: vi.fn().mockResolvedValue(review),
      find: vi.fn().mockReturnValue(chain([])),
      findOneAndUpdate: vi.fn().mockResolvedValue(review),
      findByIdAndUpdate: vi.fn().mockResolvedValue(review),
      countDocuments: vi.fn().mockResolvedValue(0),
    };
    orderModel = {
      findOne: vi.fn().mockReturnValue(
        chain({
          _id: 'order-1',
          items: [
            { product: new Types.ObjectId(PRODUCT_ID), variantName: 'Đen / M' },
          ],
        }),
      ),
    };
    productModel = {
      exists: vi.fn().mockResolvedValue({ _id: PRODUCT_ID }),
      updateOne: vi.fn(),
      distinct: vi.fn().mockResolvedValue(['p1']),
    };
    service = new ReviewsService(reviewModel, orderModel, productModel);
  });

  const expectRatingSynced = () =>
    expect(productModel.updateOne).toHaveBeenCalledWith(
      { _id: new Types.ObjectId(PRODUCT_ID) },
      { ratingAverage: 4.7, ratingCount: 3 },
      { timestamps: false },
    );

  describe('create', () => {
    const dto = { product: PRODUCT_ID, rating: 5, comment: 'Đẹp' };

    it('lưu đánh giá kèm phân loại đã mua và cập nhật điểm sản phẩm', async () => {
      await service.create(USER_ID, dto);
      expect(reviewModel.create).toHaveBeenCalledWith({
        product: PRODUCT_ID,
        user: USER_ID,
        order: 'order-1',
        variantName: 'Đen / M',
        rating: 5,
        comment: 'Đẹp',
      });
      expectRatingSynced();
    });

    it('chỉ tính đơn của chính khách và đã giao tới', async () => {
      await service.create(USER_ID, dto);
      const filter = orderModel.findOne.mock.calls[0][0];
      expect(filter.user).toBe(USER_ID);
      expect(filter['items.product']).toBe(PRODUCT_ID);
      expect(filter.status.$in).toContain('DELIVERED');
      for (const status of [
        'PENDING',
        'CONFIRMED',
        'SHIPPING',
        'CANCELLED',
        'DELIVERY_FAILED',
      ]) {
        expect(filter.status.$in).not.toContain(status);
      }
    });

    it('chưa nhận hàng thì không được đánh giá', async () => {
      orderModel.findOne.mockReturnValue(chain(null));
      await expect(service.create(USER_ID, dto)).rejects.toThrow(
        ForbiddenException,
      );
      expect(reviewModel.create).not.toHaveBeenCalled();
    });

    it('gửi trùng (kể cả cùng lúc) thì báo đã đánh giá', async () => {
      reviewModel.create.mockRejectedValue({ code: 11000 });
      await expect(service.create(USER_ID, dto)).rejects.toThrow(
        ConflictException,
      );
      expect(productModel.updateOne).not.toHaveBeenCalled();
    });
  });

  it('khách chỉ sửa được đánh giá của mình, không tự bỏ ẩn', async () => {
    await service.update(USER_ID, { _id: REVIEW_ID, rating: 3 });
    expect(reviewModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: REVIEW_ID, user: USER_ID },
      { rating: 3, comment: '' },
      expect.anything(),
    );
    expectRatingSynced();

    reviewModel.findOneAndUpdate.mockResolvedValue(null);
    await expect(
      service.update(USER_ID, { _id: REVIEW_ID, rating: 3 }),
    ).rejects.toThrow(NotFoundException);
  });

  it('admin ẩn đánh giá thì tính lại điểm, chỉ từ đánh giá đang hiện', async () => {
    await service.setVisibility(REVIEW_ID, true);
    expect(reviewModel.aggregate.mock.calls[0][0][0]).toEqual({
      $match: { product: new Types.ObjectId(PRODUCT_ID), isHidden: false },
    });
    expectRatingSynced();
  });

  it('không còn đánh giá nào đang hiện thì điểm về 0', async () => {
    reviewModel.aggregate.mockResolvedValue([]);
    await service.setVisibility(REVIEW_ID, true);
    expect(productModel.updateOne.mock.calls[0][1]).toEqual({
      ratingAverage: 0,
      ratingCount: 0,
    });
  });

  describe('findByProduct', () => {
    it('chỉ trả đánh giá đang hiện, không lộ id hay email', async () => {
      const createdAt = new Date();
      const base = { rating: 5, comment: '', order: 'o', isHidden: false };
      reviewModel.find.mockReturnValue(
        chain([
          { ...base, _id: 'r1', user: { _id: 'u1', name: 'An' }, createdAt },
          { ...base, _id: 'r2', user: { name: 'an@mail.com' }, createdAt },
          { ...base, _id: 'r3', user: null, createdAt },
        ]),
      );

      const res = await service.findByProduct(PRODUCT_ID, 1, 5);

      expect(reviewModel.find).toHaveBeenCalledWith({
        product: PRODUCT_ID,
        isHidden: false,
      });
      expect(res.results.map((item) => item.authorName)).toEqual([
        'An',
        'Khách hàng',
        'Khách hàng',
      ]);
      expect(JSON.stringify(res.results)).not.toMatch(/u1|mail\.com|"order"/);
      expect(res.summary).toEqual({
        average: 4.7,
        count: 3,
        distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 2 },
      });
    });

    it('sản phẩm đang ẩn thì báo không tìm thấy', async () => {
      productModel.exists.mockResolvedValue(null);
      await expect(service.findByProduct(PRODUCT_ID, 1, 5)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  it('findMine chỉ nhận id hợp lệ và giới hạn số lượng', async () => {
    await service.findMine(USER_ID, { products: PRODUCT_ID });
    expect(reviewModel.find).toHaveBeenCalledWith({
      user: USER_ID,
      product: { $in: [PRODUCT_ID] },
    });
    await expect(
      service.findMine(USER_ID, { products: 'abc' }),
    ).rejects.toThrow(BadRequestException);
    const many = Array.from({ length: 101 }, () => String(new Types.ObjectId()));
    await expect(
      service.findMine(USER_ID, { products: many.join(',') }),
    ).rejects.toThrow(BadRequestException);
  });

  it('admin lọc theo sao, trạng thái và tên sản phẩm; giá trị sai trả 400', async () => {
    await service.findAllForAdmin(
      { rating: '1', isHidden: 'false', search: 'áo (đen' },
      1,
      10,
    );
    expect(productModel.distinct).toHaveBeenCalledWith('_id', {
      name: /áo \(đen/i,
    });
    expect(reviewModel.find).toHaveBeenCalledWith({
      rating: 1,
      isHidden: false,
      product: { $in: ['p1'] },
    });
    await expect(
      service.findAllForAdmin({ rating: '9' }, 1, 10),
    ).rejects.toThrow(BadRequestException);
  });
});
