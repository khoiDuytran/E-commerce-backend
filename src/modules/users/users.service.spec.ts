import { BadRequestException, NotFoundException } from '@nestjs/common';
import dayjs from 'dayjs';
import { describe, expect, it, vi } from 'vitest';
import { UsersService } from './users.service.js';

const makeUser = (overrides: Record<string, unknown> = {}) => ({
  _id: { toString: () => 'user-1' },
  email: 'a@example.com',
  name: 'A',
  codeId: 'abc',
  codeExpired: dayjs().add(5, 'minutes').toDate(),
  updateOne: vi.fn().mockResolvedValue({}),
  ...overrides,
});

const setup = (user: unknown) => {
  const userModel = { findOne: vi.fn().mockResolvedValue(user) };
  const mailer = { sendMail: vi.fn().mockResolvedValue({}) };
  const service = new UsersService(
    userModel as any,
    mailer as any,
    {} as any,
  );
  return { service, userModel, mailer };
};

describe('UsersService.findAll', () => {
  const setupList = () => {
    const chain = {
      limit: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockResolvedValue([]),
    };
    const userModel = {
      countDocuments: vi.fn().mockResolvedValue(0),
      find: vi.fn().mockReturnValue(chain),
    };
    const service = new UsersService(userModel as any, {} as any, {} as any);
    return { service, userModel, chain };
  };

  it('tìm theo tên hoặc email, escape ký tự đặc biệt', async () => {
    const { service, userModel } = setupList();
    await service.findAll({ search: ' a.b( ' }, 1, 10);
    const filter = userModel.find.mock.calls[0][0];
    expect(filter.$or).toEqual([{ name: /a\.b\(/i }, { email: /a\.b\(/i }]);
    expect(filter.search).toBeUndefined();
  });

  it('lọc theo trạng thái và vai trò', async () => {
    const { service, userModel } = setupList();
    await service.findAll({ status: 'inactive', role: 'ADMIN' }, 1, 10);
    expect(userModel.find.mock.calls[0][0]).toEqual({
      role: 'ADMIN',
      isActive: { $ne: true },
      isDisabled: { $ne: true },
    });
  });

  it('báo 400 khi trạng thái hoặc search sai kiểu', async () => {
    const { service } = setupList();
    await expect(service.findAll({ status: 'xyz' }, 1, 10)).rejects.toThrow(
      BadRequestException,
    );
    await expect(
      service.findAll({ search: ['a', 'b'] }, 1, 10),
    ).rejects.toThrow(BadRequestException);
  });

  it('bỏ toán tử nguy hiểm và field bí mật, giới hạn pageSize', async () => {
    const { service, userModel, chain } = setupList();
    await service.findAll(
      { $where: 'sleep(1000)', password: '>$2b', codeId: 'abc' },
      1,
      100000,
    );
    expect(userModel.find.mock.calls[0][0]).toEqual({});
    expect(chain.limit).toHaveBeenCalledWith(100);
    expect(chain.select).toHaveBeenCalledWith('-password -codeId -codeExpired');
    expect(chain.sort).toHaveBeenCalledWith({ createdAt: -1 });
  });

  it('báo 400 khi client gửi regex, kể cả trên field bí mật', async () => {
    const { service, userModel } = setupList();
    await expect(
      service.findAll({ password: '/^\\$2b/' }, 1, 10),
    ).rejects.toThrow(BadRequestException);
    await expect(service.findAll({ name: '/(a+)+$/' }, 1, 10)).rejects.toThrow(
      BadRequestException,
    );
    expect(userModel.find).not.toHaveBeenCalled();
  });

  it('báo 400 khi role hoặc boolean sai, nhận giá trị đúng', async () => {
    const { service, userModel } = setupList();
    for (const query of [{ role: 'ROOT' }, { isDisabled: 'maybe' }]) {
      await expect(service.findAll(query, 1, 10)).rejects.toThrow(
        BadRequestException,
      );
    }
    await service.findAll({ role: 'ADMIN', isActive: 'false' }, 1, 10);
    expect(userModel.find.mock.calls[0][0]).toEqual({
      role: 'ADMIN',
      isActive: false,
    });
  });
});

describe('UsersService quên mật khẩu', () => {
  it('báo lỗi khi email chưa đăng ký và không gửi mail', async () => {
    const { service, mailer } = setup(null);
    await expect(service.retryPassword('x@example.com')).rejects.toThrow(
      NotFoundException,
    );
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('bỏ khoảng trắng của email trước khi tìm', async () => {
    const user = makeUser();
    const { service, userModel, mailer } = setup(user);
    await service.retryPassword('  a@example.com ');
    expect(userModel.findOne).toHaveBeenCalledWith({ email: 'a@example.com' });
    expect(mailer.sendMail).toHaveBeenCalledOnce();
  });

  it('kiểm tra mã đúng mà không xóa mã', async () => {
    const user = makeUser();
    const { service } = setup(user);
    expect(
      await service.checkResetPasswordCode('a@example.com', 'abc'),
    ).toEqual({ isValid: true });
    expect(user.updateOne).not.toHaveBeenCalled();
  });

  it('từ chối mã sai hoặc hết hạn', async () => {
    const { service } = setup(makeUser());
    await expect(
      service.checkResetPasswordCode('a@example.com', 'sai'),
    ).rejects.toThrow(BadRequestException);

    const expired = setup(
      makeUser({ codeExpired: dayjs().subtract(1, 'minute').toDate() }),
    );
    await expect(
      expired.service.checkResetPasswordCode('a@example.com', 'abc'),
    ).rejects.toThrow(BadRequestException);
  });

  it('từ chối khi tài khoản chưa có mã', async () => {
    const { service } = setup(makeUser({ codeId: null }));
    await expect(
      service.checkResetPasswordCode('a@example.com', 'abc'),
    ).rejects.toThrow(BadRequestException);
  });

  it('đổi mật khẩu với mã đúng và xóa mã', async () => {
    const user = makeUser();
    const { service } = setup(user);
    const result = await service.changePassword({
      email: 'a@example.com',
      code: 'abc',
      password: 'moi123',
      confirmPassword: 'moi123',
    });
    expect(result).toEqual({ isBeforeCheck: true, userId: 'user-1' });
    expect(user.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ codeId: null, codeExpired: null }),
    );
  });

  it('không đổi mật khẩu khi mã sai', async () => {
    const user = makeUser();
    const { service } = setup(user);
    await expect(
      service.changePassword({
        email: 'a@example.com',
        code: 'sai',
        password: 'moi123',
        confirmPassword: 'moi123',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(user.updateOne).not.toHaveBeenCalled();
  });
});
