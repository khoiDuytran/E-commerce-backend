import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { UpdateShippingSettingDto } from './dto/update-shipping-setting.dto.js';
import {
  SHIPPING_SETTING_KEY,
  ShippingSetting,
  ShippingSettingDocument,
} from './schemas/shipping-setting.schema.js';
import {
  calculateShippingFee,
  normalizeProvince,
  type ShippingConfig,
} from './shipping-fee.js';

const toConfig = (setting: ShippingConfig): ShippingConfig => ({
  defaultFee: setting.defaultFee,
  freeShippingThreshold: setting.freeShippingThreshold ?? null,
  provinceRates: setting.provinceRates.map(({ province, fee }) => ({
    province,
    fee,
  })),
});

@Injectable()
export class ShippingService {
  constructor(
    @InjectModel(ShippingSetting.name)
    private readonly settingModel: Model<ShippingSettingDocument>,
  ) {}

  /** Admin chưa cấu hình thì không thu phí */
  async getConfig(): Promise<ShippingConfig> {
    const setting = await this.settingModel.findOne({
      key: SHIPPING_SETTING_KEY,
    });
    return setting
      ? toConfig(setting)
      : { defaultFee: 0, freeShippingThreshold: null, provinceRates: [] };
  }

  async updateConfig(dto: UpdateShippingSettingDto) {
    const seen = new Set<string>();
    for (const { province } of dto.provinceRates) {
      const name = normalizeProvince(province);
      if (!name) {
        throw new BadRequestException(`Tỉnh/thành "${province}" không hợp lệ`);
      }
      if (seen.has(name)) {
        throw new BadRequestException(`Tỉnh/thành ${province} bị trùng`);
      }
      seen.add(name);
    }

    const setting = await this.settingModel.findOneAndUpdate(
      { key: SHIPPING_SETTING_KEY },
      {
        $set: {
          defaultFee: dto.defaultFee,
          freeShippingThreshold: dto.freeShippingThreshold,
          provinceRates: dto.provinceRates,
        },
      },
      { upsert: true, returnDocument: 'after', runValidators: true },
    );

    return {
      message: 'Cập nhật phí vận chuyển thành công',
      setting: toConfig(setting),
    };
  }

  async calculateFee(province: string, goodsTotal: number) {
    return calculateShippingFee(await this.getConfig(), province, goodsTotal);
  }
}
