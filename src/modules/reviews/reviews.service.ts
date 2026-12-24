import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { OrderStatus } from '../../common/enums/order-status.enum.js';
import { parseListQuery } from '../../helpers/list-query.js';
import {
  BOOLEAN_VALUES,
  escapeRegex,
  isDuplicateKeyErrorHelper,
  readQueryString,
  validateObjectIdHelper,
} from '../../helpers/utils.js';
import { Order, OrderDocument } from '../orders/schemas/order.schema.js';
import {
  Product,
  ProductDocument,
} from '../products/schemas/product.schema.js';
import { CreateReviewDto } from './dto/create-review.dto.js';
import { UpdateReviewDto } from './dto/update-review.dto.js';
import { Review, ReviewDocument } from './schemas/review.schema.js';

export const RATING_VALUES = [1, 2, 3, 4, 5] as const;

// Khách đã cầm hàng trên tay, kể cả khi sau đó trả lại
const RECEIVED_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.DELIVERED,
  OrderStatus.RETURN_REQUESTED,
  OrderStatus.RETURN_APPROVED,
  OrderStatus.RETURN_RECEIVED,
  OrderStatus.RETURN_REJECTED,
  OrderStatus.REFUNDED,
];

// Đủ cho một trang đơn hàng của khách
const MAX_PRODUCTS_PER_LOOKUP = 100;

export interface RatingSummary {
  average: number;
  count: number;
  // Số đánh giá theo từng mức sao
  distribution: Record<number, number>;
}

// Không để lộ email khi khách nhập email vào ô tên; tài khoản đã xoá thì không còn tên
const toAuthorName = (user?: { name?: string } | null) => {
  const name = user?.name?.trim();
  return name && !name.includes('@') ? name : 'Khách hàng';
};

@Injectable()
export class ReviewsService {
  constructor(
    @InjectModel(Review.name)
    private readonly reviewModel: Model<ReviewDocument>,
    @InjectModel(Order.name)
    private readonly orderModel: Model<OrderDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
  ) {}

  private async getSummary(
    productId: string | Types.ObjectId,
  ): Promise<RatingSummary> {
    // aggregate không tự ép kiểu nên phải đổi sang ObjectId
    const rows = await this.reviewModel.aggregate<{
      _id: number;
      count: number;
    }>([
      {
        $match: { product: new Types.ObjectId(productId), isHidden: false },
      },
      { $group: { _id: '$rating', count: { $sum: 1 } } },
    ]);
    const distribution: Record<number, number> = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
    };
    let count = 0;
    let sum = 0;
    for (const row of rows) {
      distribution[row._id] = row.count;
      count += row.count;
      sum += row._id * row.count;
    }
    return {
      // Một chữ số thập phân
      average: count > 0 ? Math.round((sum / count) * 10) / 10 : 0,
      count,
      distribution,
    };
  }

  /**
   * Lưu điểm vào sản phẩm để danh sách sản phẩm không phải tính lại. Luôn tính từ
   * toàn bộ đánh giá thay vì cộng dồn, nên nếu có sai lệch thì lần sau tự đúng lại.
   */
  private async syncProductRating(productId: Types.ObjectId) {
    const { average, count } = await this.getSummary(productId);
    await this.productModel.updateOne(
      { _id: productId },
      { ratingAverage: average, ratingCount: count },
      // Có người đánh giá không phải là admin sửa sản phẩm
      { timestamps: false },
    );
  }

  /** Đánh giá đang hiện của một sản phẩm đang bán, cho cửa hàng */
  async findByProduct(productId: string, current: number, pageSize: number) {
    validateObjectIdHelper(productId);
    const isOnSale = await this.productModel.exists({
      _id: productId,
      isActive: true,
    });
    if (!isOnSale) throw new NotFoundException('Không tìm thấy sản phẩm');

    const { page, size, skip } = parseListQuery({}, current, pageSize);
    const [summary, reviews] = await Promise.all([
      this.getSummary(productId),
      this.reviewModel
        .find({ product: productId, isHidden: false })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(size)
        .populate<{ user: { name?: string } | null }>('user', 'name')
        .lean(),
    ]);

    return {
      meta: {
        current: page,
        pageSize: size,
        pages: Math.ceil(summary.count / size),
        total: summary.count,
      },
      summary,
      // Chỉ trả field cần hiển thị: không lộ id người dùng và đơn hàng
      results: reviews.map((review) => ({
        _id: review._id,
        authorName: toAuthorName(review.user),
        variantName: review.variantName,
        rating: review.rating,
        comment: review.comment,
        createdAt: (review as unknown as { createdAt: Date }).createdAt,
      })),
    };
  }

  /** Đánh giá của chính khách cho các sản phẩm đang hiển thị, `products` là id cách nhau dấu phẩy */
  async findMine(userId: string, query: Record<string, unknown>) {
    const products = [
      ...new Set((readQueryString(query, 'products') ?? '').split(',')),
    ].filter(Boolean);
    if (products.length === 0) return { results: [] };
    if (products.length > MAX_PRODUCTS_PER_LOOKUP) {
      throw new BadRequestException(
        `Chỉ tra được tối đa ${MAX_PRODUCTS_PER_LOOKUP} sản phẩm mỗi lần`,
      );
    }
    products.forEach((id) => validateObjectIdHelper(id));

    const results = await this.reviewModel
      .find({ user: userId, product: { $in: products } })
      .select('product rating comment isHidden')
      .lean();
    return { results };
  }

  async create(userId: string, dto: CreateReviewDto) {
    const order = await this.orderModel
      .findOne({
        user: userId,
        status: { $in: RECEIVED_ORDER_STATUSES },
        'items.product': dto.product,
      })
      .sort({ createdAt: -1 })
      .select('items')
      .lean();
    if (!order) {
      throw new ForbiddenException(
        'Chỉ khách đã nhận sản phẩm này mới được đánh giá',
      );
    }
    const item = order.items.find(
      ({ product }) => String(product) === dto.product.toLowerCase(),
    );

    try {
      const review = await this.reviewModel.create({
        product: dto.product,
        user: userId,
        order: order._id,
        variantName: item?.variantName,
        rating: dto.rating,
        comment: dto.comment ?? '',
      });
      await this.syncProductRating(review.product);
      return { message: 'Cảm ơn bạn đã đánh giá sản phẩm', review };
    } catch (error) {
      if (isDuplicateKeyErrorHelper(error)) {
        throw new ConflictException('Bạn đã đánh giá sản phẩm này');
      }
      throw error;
    }
  }

  async update(userId: string, dto: UpdateReviewDto) {
    // Lọc theo user nên không sửa được đánh giá của người khác.
    // Không đụng tới isHidden: sửa lại nội dung không làm đánh giá bị ẩn hiện ra
    const review = await this.reviewModel.findOneAndUpdate(
      { _id: dto._id, user: userId },
      { rating: dto.rating, comment: dto.comment ?? '' },
      { returnDocument: 'after', runValidators: true },
    );
    if (!review) throw new NotFoundException('Không tìm thấy đánh giá');
    await this.syncProductRating(review.product);
    return { message: 'Cập nhật đánh giá thành công', review };
  }

  async findAllForAdmin(
    query: Record<string, unknown>,
    current: number,
    pageSize: number,
  ) {
    const { filter, sort, page, size, skip } = parseListQuery(
      query,
      current,
      pageSize,
      {
        allowedValues: { rating: RATING_VALUES, isHidden: BOOLEAN_VALUES },
        idFields: ['product', 'user'],
        createdAtRange: true,
        defaultSort: { createdAt: -1 },
      },
    );

    // Tìm theo tên sản phẩm, tên nằm ở collection khác
    const search = readQueryString(query, 'search');
    if (search) {
      filter.product = {
        $in: await this.productModel.distinct('_id', {
          name: new RegExp(escapeRegex(search), 'i'),
        }),
      };
    }

    const [total, results] = await Promise.all([
      this.reviewModel.countDocuments(filter),
      this.reviewModel
        .find(filter)
        .sort(sort as any)
        .skip(skip)
        .limit(size)
        .populate('product', 'name slug images')
        .populate('user', 'name email')
        .populate('order', 'orderCode')
        .lean(),
    ]);
    return {
      meta: {
        current: page,
        pageSize: size,
        pages: Math.ceil(total / size),
        total,
      },
      results,
    };
  }

  async setVisibility(id: string, isHidden: boolean) {
    validateObjectIdHelper(id);
    const review = await this.reviewModel.findByIdAndUpdate(
      id,
      { isHidden },
      { returnDocument: 'after' },
    );
    if (!review) throw new NotFoundException('Không tìm thấy đánh giá');
    await this.syncProductRating(review.product);
    return {
      message: isHidden ? 'Đã ẩn đánh giá' : 'Đã hiện đánh giá',
      review,
    };
  }
}
