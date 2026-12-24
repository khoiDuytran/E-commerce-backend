import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calculateShippingFee, normalizeProvince } from './shipping-fee.js';
import { ShippingService } from './shipping.service.js';

const config = {
  defaultFee: 35000,
  freeShippingThreshold: 500000,
  provinceRates: [
    { province: 'Hà Nội', fee: 20000 },
    { province: 'Đà Nẵng', fee: 0 },
  ],
};

describe('calculateShippingFee', () => {
  it('lấy phí riêng của tỉnh, kể cả khi phí là 0, còn lại dùng phí mặc định', () => {
    expect(calculateShippingFee(config, 'Hà Nội', 100000)).toBe(20000);
    expect(calculateShippingFee(config, 'Đà Nẵng', 100000)).toBe(0);
    expect(calculateShippingFee(config, 'Cà Mau', 100000)).toBe(35000);
  });

  it('khớp địa chỉ cũ do khách tự gõ', () => {
    for (const name of ['TP. Hà Nội', 'thành phố hà nội', ' ha noi ']) {
      expect(calculateShippingFee(config, name, 0)).toBe(20000);
    }
    expect(normalizeProvince('Thanh Hóa')).toBe('thanhhoa');
  });

  it('địa chỉ ghi tỉnh đã sáp nhập dùng phí của tỉnh mới', () => {
    const rates = {
      ...config,
      provinceRates: [
        { province: 'Ninh Bình', fee: 25000 },
        { province: 'Hồ Chí Minh', fee: 30000 },
        { province: 'Huế', fee: 28000 },
      ],
    };
    for (const [province, fee] of [
      ['Hà Nam', 25000],
      ['Ha Nam', 25000],
      ['Tỉnh Nam Định', 25000],
      ['Bà Rịa - Vũng Tàu', 30000],
      ['Thừa Thiên - Huế', 28000],
      // Tỉnh mới chưa có phí riêng thì vẫn dùng phí mặc định
      ['Quảng Nam', 35000],
    ] as const) {
      expect(calculateShippingFee(rates, province, 0)).toBe(fee);
    }
  });

  it('miễn phí từ đúng mức cấu hình, null thì không miễn phí', () => {
    expect(calculateShippingFee(config, 'Hà Nội', 499999)).toBe(20000);
    expect(calculateShippingFee(config, 'Hà Nội', 500000)).toBe(0);
    expect(
      calculateShippingFee(
        { ...config, freeShippingThreshold: null },
        'Hà Nội',
        9e9,
      ),
    ).toBe(20000);
  });
});

describe('ShippingService', () => {
  let model: any;
  let service: ShippingService;

  beforeEach(() => {
    model = {
      findOne: vi.fn().mockResolvedValue(null),
      findOneAndUpdate: vi.fn().mockResolvedValue(config),
    };
    service = new ShippingService(model);
  });

  it('chưa cấu hình thì không thu phí', async () => {
    expect(await service.calculateFee('Hà Nội', 100000)).toBe(0);
  });

  it('lưu cấu hình bằng upsert', async () => {
    const res = await service.updateConfig(config);
    expect(res.setting).toEqual(config);
    expect(model.findOneAndUpdate).toHaveBeenCalledWith(
      { key: 'default' },
      { $set: config },
      expect.objectContaining({ upsert: true }),
    );
  });

  it('từ chối tỉnh bị trùng dù viết khác nhau, và tên không có chữ', async () => {
    for (const provinceRates of [
      [
        { province: 'Hà Nội', fee: 1 },
        { province: 'TP. Hà Nội', fee: 2 },
      ],
      [
        { province: 'Ninh Bình', fee: 1 },
        { province: 'Hà Nam', fee: 2 },
      ],
      [{ province: '---', fee: 1 }],
    ]) {
      await expect(
        service.updateConfig({ ...config, provinceRates }),
      ).rejects.toThrow(BadRequestException);
    }
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
