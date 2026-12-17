import { NotificationsService } from '../notifications/notifications.service.js';
import { DiscountType } from '../../common/enums/discount-type.enum.js';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import aqp from 'api-query-params';
import { Model } from 'mongoose';
import { CreateCouponDto } from './dto/create-coupon.dto.js';
import { UpdateCouponDto } from './dto/update-coupon.dto.js';
import { Coupon, CouponDocument } from './schemas/coupon.schema.js';
import { assertCouponPeriod, toCouponBoundary } from './coupon-dates.js';
import {
  escapeRegex,
  isDuplicateKeyErrorHelper,
  MAX_PAGE_SIZE,
  readQueryString,
  sanitizeQueryFilter,
  validateObjectIdHelper,
  BOOLEAN_VALUES,
  validateFilterValues,
} from '../../helpers/utils.js';

const COUPON_STATUSES = ['running', 'upcoming', 'ended', 'disabled'] as const;
type CouponStatus = (typeof COUPON_STATUSES)[number];

const isCouponStatus = (value: string): value is CouponStatus =>
  (COUPON_STATUSES as readonly string[]).includes(value);

/** Điều kiện lọc theo trạng thái, cùng định nghĩa với getStats */
const couponStatusFilter = (
  status: CouponStatus,
  now: Date,
): Record<string, unknown> => {
  switch (status) {
    case 'running':
      return {
        isActive: true,
        startDate: { $lte: now },
        endDate: { $gt: now },
        $expr: { $lt: ['$usedCount', '$usageLimit'] },
      };
    case 'upcoming':
      return { isActive: true, startDate: { $gt: now } };
    case 'ended':
      return {
        $or: [
          { endDate: { $lte: now } },
          { $expr: { $gte: ['$usedCount', '$usageLimit'] } },
        ],
      };
    case 'disabled':
      return { isActive: false };
  }
};

@Injectable()
export class CouponService {
  constructor(
    private readonly notificationsService: NotificationsService,
    @InjectModel(Coupon.name)
    private readonly couponModel: Model<CouponDocument>,
  ) {}

  async create(createCouponDto: CreateCouponDto) {
    const startDate = toCouponBoundary(createCouponDto.startDate, 'start');
    const endDate = toCouponBoundary(createCouponDto.endDate, 'end');
    assertCouponPeriod(startDate, endDate);
    try {
      const coupon = await this.couponModel.create({
        ...createCouponDto,
        startDate,
        endDate,
      });
      // Gửi cho mọi khách có thể lâu: chạy nền, notifyNewCoupon tự bắt lỗi
      void this.notificationsService.notifyNewCoupon(coupon);
      return { message: 'Tạo mã giảm giá thành công', coupon };
    } catch (error) {
      if (isDuplicateKeyErrorHelper(error)) {
        throw new ConflictException('Mã giảm giá đã tồn tại');
      }
      throw error;
    }
  }

  async findAll(
    query: Record<string, unknown>,
    current: number,
    pageSize: number,
  ) {
    // search và status là tham số riêng, không đi qua aqp
    const search = readQueryString(query, 'search');
    const status = readQueryString(query, 'status');
    if (status !== undefined && !isCouponStatus(status)) {
      throw new BadRequestException('Trạng thái lọc không hợp lệ');
    }
    const rest = { ...query };
    delete rest.search;
    delete rest.status;

    const { filter, sort } = aqp(rest as Record<string, string>);
    delete filter.current;
    delete filter.pageSize;
    sanitizeQueryFilter(filter);
    // Giá trị enum/boolean sai trả 400 thay vì danh sách rỗng hoặc CastError
    validateFilterValues(filter, {
      isActive: BOOLEAN_VALUES,
      discountType: Object.values(DiscountType),
    });

    // Gán sau sanitizeQueryFilter: điều kiện trạng thái dùng $expr do server tạo
    if (status) Object.assign(filter, couponStatusFilter(status, new Date()));
    if (search) filter.code = new RegExp(escapeRegex(search), 'i');

    current = Number.isInteger(current) && current > 0 ? current : 1;
    pageSize =
      Number.isInteger(pageSize) && pageSize > 0
        ? Math.min(pageSize, MAX_PAGE_SIZE)
        : 10;
    // Sort mặc định để phân trang ổn định
    const sortOption =
      sort && Object.keys(sort).length > 0 ? sort : { createdAt: -1 };

    const totalItems = await this.couponModel.countDocuments(filter);
    const totalPages = Math.ceil(totalItems / pageSize);
    const skip = (current - 1) * pageSize;
    const results = await this.couponModel
      .find(filter)
      .limit(pageSize)
      .skip(skip)
      .sort(sortOption as any);

    return {
      meta: { current, pageSize, pages: totalPages, total: totalItems },
      results,
    };
  }

  async lookup(rawCode: string) {
    const now = new Date();
    // Cùng điều kiện với lúc tạo đơn trong orders.service
    const coupon = await this.couponModel.findOne({
      code: rawCode.trim().toUpperCase(),
      isActive: true,
      startDate: { $lte: now },
      endDate: { $gte: now },
      $expr: { $lt: ['$usedCount', '$usageLimit'] },
    });
    if (!coupon) {
      throw new NotFoundException(
        'Mã giảm giá không hợp lệ hoặc đã hết lượt sử dụng',
      );
    }

    return {
      _id: coupon._id,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      minOrderValue: coupon.minOrderValue,
      maxDiscount: coupon.maxDiscount,
    };
  }

  async findOne(_id: string) {
    validateObjectIdHelper(_id);

    const coupon = await this.couponModel.findById(_id);
    if (!coupon) {
      throw new NotFoundException('Không tìm thấy mã giảm giá');
    }

    return coupon;
  }

  async update(updateCouponDto: UpdateCouponDto) {
    const { _id, ...updateData } = updateCouponDto as any;
    validateObjectIdHelper(_id);

    if (updateData.startDate !== undefined || updateData.endDate !== undefined) {
      const current = await this.couponModel
        .findById(_id)
        .select('startDate endDate');
      if (!current) {
        throw new NotFoundException('Không tìm thấy mã giảm giá');
      }
      // Ngày không gửi lên thì so với giá trị đang lưu
      const startDate =
        updateData.startDate !== undefined
          ? toCouponBoundary(updateData.startDate, 'start')
          : current.startDate;
      const endDate =
        updateData.endDate !== undefined
          ? toCouponBoundary(updateData.endDate, 'end')
          : current.endDate;
      assertCouponPeriod(startDate, endDate);
      if (updateData.startDate !== undefined) updateData.startDate = startDate;
      if (updateData.endDate !== undefined) updateData.endDate = endDate;
    }

    try {
      const updated = await this.couponModel.findByIdAndUpdate(
        _id,
        { ...updateData },
        { returnDocument: 'after', runValidators: true },
      );

      if (!updated) {
        throw new NotFoundException('Không tìm thấy mã giảm giá');
      }

      return { message: 'Cập nhật mã giảm giá thành công', coupon: updated };
    } catch (error) {
      if (isDuplicateKeyErrorHelper(error)) {
        throw new ConflictException('Mã giảm giá đã tồn tại');
      }
      throw error;
    }
  }

  async remove(_id: string) {
    validateObjectIdHelper(_id);

    const deleted = await this.couponModel.findByIdAndDelete(_id);
    if (!deleted) {
      throw new NotFoundException('Không tìm thấy mã giảm giá');
    }

    return { message: 'Xoá mã giảm giá thành công' };
  }

  async getStats() {
    const now = new Date();
    // Mã đang chạy phải bật, trong thời gian hiệu lực và còn lượt dùng
    const usable = { $expr: { $lt: ['$usedCount', '$usageLimit'] } };
    const [total, running, upcoming, ended, usage] = await Promise.all([
      this.couponModel.countDocuments(),
      this.couponModel.countDocuments({
        isActive: true,
        startDate: { $lte: now },
        endDate: { $gt: now },
        ...usable,
      }),
      this.couponModel.countDocuments({
        isActive: true,
        startDate: { $gt: now },
      }),
      this.couponModel.countDocuments({
        $or: [
          { endDate: { $lte: now } },
          { $expr: { $gte: ['$usedCount', '$usageLimit'] } },
        ],
      }),
      this.couponModel.aggregate<{ used: number }>([
        { $group: { _id: null, used: { $sum: '$usedCount' } } },
      ]),
    ]);
    return { total, running, upcoming, ended, used: usage[0]?.used ?? 0 };
  }
}
