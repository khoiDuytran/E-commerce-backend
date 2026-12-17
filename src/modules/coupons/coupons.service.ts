import { NotificationsService } from '../notifications/notifications.service.js';
import { DiscountType } from '../../common/enums/discount-type.enum.js';
import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CreateCouponDto } from './dto/create-coupon.dto.js';
import { UpdateCouponDto } from './dto/update-coupon.dto.js';
import { Coupon, CouponDocument } from './schemas/coupon.schema.js';
import { assertCouponPeriod, toCouponBoundary } from './coupon-dates.js';
import {
  COUPON_STATUSES,
  CouponStatus,
  couponStatusFilter,
  couponUsableFilter,
} from './coupon-status.js';
import {
  BOOLEAN_VALUES,
  isDuplicateKeyErrorHelper,
  validateObjectIdHelper,
} from '../../helpers/utils.js';
import { parseListQuery } from '../../helpers/list-query.js';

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
    const { filter, sort, searchRegex, params, page, size, skip } =
      parseListQuery(query, current, pageSize, {
        allowedValues: {
          isActive: BOOLEAN_VALUES,
          discountType: Object.values(DiscountType),
        },
        params: { status: COUPON_STATUSES },
        // Sort mặc định để phân trang ổn định
        defaultSort: { createdAt: -1 },
      });

    // Gán sau parseListQuery: điều kiện trạng thái dùng $expr do server tạo
    if (params.status) {
      Object.assign(
        filter,
        couponStatusFilter(params.status as CouponStatus, new Date()),
      );
    }
    if (searchRegex) filter.code = searchRegex;

    const [totalItems, results] = await Promise.all([
      this.couponModel.countDocuments(filter),
      this.couponModel
        .find(filter)
        .limit(size)
        .skip(skip)
        .sort(sort as any),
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

  async lookup(rawCode: string) {
    // Cùng điều kiện với lúc tạo đơn trong orders.service
    const coupon = await this.couponModel.findOne({
      code: rawCode.trim().toUpperCase(),
      ...couponUsableFilter(new Date()),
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
    // Cùng định nghĩa trạng thái với bộ lọc của danh sách
    const countStatus = (status: CouponStatus) =>
      this.couponModel.countDocuments(couponStatusFilter(status, now));
    const [total, running, upcoming, ended, usage] = await Promise.all([
      this.couponModel.countDocuments(),
      countStatus('running'),
      countStatus('upcoming'),
      countStatus('ended'),
      this.couponModel.aggregate<{ used: number }>([
        { $group: { _id: null, used: { $sum: '$usedCount' } } },
      ]),
    ]);
    return { total, running, upcoming, ended, used: usage[0]?.used ?? 0 };
  }
}
