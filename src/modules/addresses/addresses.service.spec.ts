import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressesService } from './addresses.service.js';

const USER_ID = '507f1f77bcf86cd799439011';
const ADDRESS_ID = '507f1f77bcf86cd799439012';

describe('AddressesService.update', () => {
  let addressModel: any;
  let service: AddressesService;
  const address = {
    fullName: 'A',
    phone: '0912345678',
    province: 'Hà Nội',
    ward: 'Phường Ba Đình',
    detail: '1 Đường A',
  };

  beforeEach(() => {
    addressModel = {
      findById: vi.fn().mockResolvedValue({ user: USER_ID }),
      findByIdAndUpdate: vi.fn().mockResolvedValue({}),
    };
    service = new AddressesService(addressModel);
  });

  it('chuyển sang địa chỉ 2 cấp thì xoá quận/huyện cũ', async () => {
    await service.update(USER_ID, { _id: ADDRESS_ID, ...address });

    expect(addressModel.findByIdAndUpdate.mock.calls[0][1]).toEqual({
      ...address,
      $unset: { district: 1 },
    });
  });

  it('client cũ còn gửi quận/huyện thì vẫn lưu', async () => {
    const legacy = { ...address, district: 'Quận Ba Đình' };
    await service.update(USER_ID, { _id: ADDRESS_ID, ...legacy });

    expect(addressModel.findByIdAndUpdate.mock.calls[0][1]).toEqual(legacy);
  });
});
