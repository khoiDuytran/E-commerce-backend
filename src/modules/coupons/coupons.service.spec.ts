import { BadRequestException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CouponService } from './coupons.service.js';

const NOW = new Date('2026-12-17T05:00:00Z');

describe('CouponService ngày hiệu lực', () => {
  const dto = {
    code: 'X',
    discountType: 'PERCENT',
    discountValue: 10,
    usageLimit: 5,
    startDate: '2026-12-01',
    endDate: '2026-12-31',
  } as any;

  it('tạo coupon lưu mốc đầu/cuối ngày giờ Việt Nam', async () => {
    const couponModel = { create: vi.fn(async (doc) => doc) };
    const notifications = { notifyNewCoupon: vi.fn().mockResolvedValue(undefined) };
    const service = new CouponService(notifications as any, couponModel as any);
    await service.create(dto);
    expect(couponModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        startDate: new Date('2026-11-30T17:00:00.000Z'),
        endDate: new Date('2026-12-31T16:59:59.999Z'),
      }),
    );
  });

  it('từ chối tạo khi kết thúc trước bắt đầu', async () => {
    const couponModel = { create: vi.fn() };
    const service = new CouponService({} as any, couponModel as any);
    await expect(
      service.create({ ...dto, startDate: '2026-12-31', endDate: '2026-12-01' }),
    ).rejects.toThrow(BadRequestException);
    expect(couponModel.create).not.toHaveBeenCalled();
  });

  it('sửa chỉ ngày kết thúc: so với ngày bắt đầu đang lưu', async () => {
    const couponModel = {
      findById: vi.fn().mockReturnValue({
        select: vi.fn().mockResolvedValue({
          startDate: new Date('2026-11-30T17:00:00.000Z'),
          endDate: new Date('2026-12-31T16:59:59.999Z'),
        }),
      }),
      findByIdAndUpdate: vi.fn().mockResolvedValue({}),
    };
    const service = new CouponService({} as any, couponModel as any);
    const id = '507f1f77bcf86cd799439011';

    await service.update({ _id: id, endDate: '2027-01-15' } as any);
    expect(couponModel.findByIdAndUpdate).toHaveBeenCalledWith(
      id,
      { endDate: new Date('2027-01-15T16:59:59.999Z') },
      expect.anything(),
    );

    await expect(
      service.update({ _id: id, endDate: '2026-11-20' } as any),
    ).rejects.toThrow(BadRequestException);
    expect(couponModel.findByIdAndUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('CouponService.findAll', () => {
  let couponModel: any;
  let chain: any;
  let service: CouponService;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    chain = {
      limit: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      sort: vi.fn().mockResolvedValue([]),
    };
    couponModel = {
      countDocuments: vi.fn().mockResolvedValue(0),
      find: vi.fn().mockReturnValue(chain),
    };
    service = new CouponService({} as any, couponModel);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tìm gần đúng theo mã, escape ký tự đặc biệt', async () => {
    await service.findAll({ search: 'sale.10' }, 1, 10);
    const filter = couponModel.find.mock.calls[0][0];
    expect(filter.code).toEqual(/sale\.10/i);
    expect(filter.code.test('SALE.10-VIP')).toBe(true);
    expect(filter.code.test('SALEX10')).toBe(false);
  });

  it('lọc đang chạy: bật, trong hạn và còn lượt', async () => {
    await service.findAll({ status: 'running', discountType: 'PERCENT' }, 1, 10);
    expect(couponModel.find).toHaveBeenCalledWith({
      discountType: 'PERCENT',
      isActive: true,
      startDate: { $lte: NOW },
      endDate: { $gte: NOW },
      $expr: { $lt: ['$usedCount', '$usageLimit'] },
    });
  });

  it('lọc hết hạn hoặc hết lượt', async () => {
    await service.findAll({ status: 'ended' }, 1, 10);
    expect(couponModel.find).toHaveBeenCalledWith({
      $or: [
        { endDate: { $lt: NOW } },
        { $expr: { $gte: ['$usedCount', '$usageLimit'] } },
      ],
    });
  });

  it('bỏ $expr client gửi nhưng giữ $expr của bộ lọc trạng thái', async () => {
    await service.findAll(
      { $where: 'sleep(1000)', $expr: '{"$gt":[1,0]}', status: 'disabled' },
      1,
      10,
    );
    expect(couponModel.find).toHaveBeenCalledWith({ isActive: false });
  });

  it('báo 400 khi trạng thái sai, giới hạn pageSize, sort mặc định', async () => {
    await expect(service.findAll({ status: 'xyz' }, 1, 10)).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      service.findAll({ discountType: 'HALF' }, 1, 10),
    ).rejects.toThrow(BadRequestException);
    await expect(service.findAll({ isActive: 'yes' }, 1, 10)).rejects.toThrow(
      BadRequestException,
    );
    await service.findAll({}, 1, 5000);
    expect(chain.limit).toHaveBeenCalledWith(100);
    expect(chain.sort).toHaveBeenCalledWith({ createdAt: -1 });
  });

  it('thống kê đếm theo đúng điều kiện của bộ lọc trạng thái', async () => {
    couponModel.aggregate = vi.fn().mockResolvedValue([{ used: 3 }]);
    await service.getStats();
    for (const status of ['running', 'upcoming', 'ended']) {
      await service.findAll({ status }, 1, 10);
    }
    const statsFilters = couponModel.countDocuments.mock.calls
      .slice(1, 4)
      .map((call: unknown[]) => call[0]);
    const listFilters = couponModel.find.mock.calls.map(
      (call: unknown[]) => call[0],
    );
    expect(statsFilters).toEqual(listFilters);
  });

  it('lookup dùng cùng điều kiện "đang chạy"', async () => {
    couponModel.findOne = vi.fn().mockResolvedValue(null);
    await expect(service.lookup(' sale10 ')).rejects.toThrow();
    await service.findAll({ status: 'running' }, 1, 10);
    expect(couponModel.findOne).toHaveBeenCalledWith({
      code: 'SALE10',
      ...couponModel.find.mock.calls[0][0],
    });
  });
});
