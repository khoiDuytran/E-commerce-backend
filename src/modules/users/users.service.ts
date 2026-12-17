import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create-user.dto.js';
import {
  UpdateUserDto,
  UpdateUserRoleDto,
  UpdateUserStatusDto,
} from './dto/update-user.dto.js';
import aqp from 'api-query-params';
import { InjectModel } from '@nestjs/mongoose';
import { User, UserDocument } from './schemas/user.schema.js';
import { Model } from 'mongoose';
import {
  escapeRegex,
  hashPasswordHelper,
  isDuplicateKeyErrorHelper,
  MAX_PAGE_SIZE,
  readQueryString,
  removeQueryField,
  sanitizeQueryFilter,
  validateObjectIdHelper,
  BOOLEAN_VALUES,
  validateFilterValues,
} from '../../helpers/utils.js';
import { v4 as uuidv4 } from 'uuid';
import dayjs from 'dayjs';
import { CreateAuthDto } from '../../auth/dto/create-auth.dto.js';
import { MailQueueService } from '../../mail/mail-queue.service.js';
import { CodeAuthDto } from '../../auth/dto/code-auth.dto.js';
import { ChangePasswordAuthDto } from '../../auth/dto/change-password.dto.js';
import { UserRole } from '../../common/enums/user-role.enum.js';
import { RefreshTokensService } from '../refresh-tokens/refresh-tokens.service.js';

// Field không trả về và không cho lọc trong danh sách người dùng
const HIDDEN_USER_FIELDS = ['password', 'codeId', 'codeExpired'];

// Trạng thái lọc trên trang admin, khớp cách hiển thị tag trạng thái ở frontend
const USER_STATUS_FILTERS: Record<string, Record<string, unknown>> = {
  active: { isActive: true, isDisabled: { $ne: true } },
  inactive: { isActive: { $ne: true }, isDisabled: { $ne: true } },
  disabled: { isDisabled: true },
};

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User.name)
    private userModel: Model<User>,
    private readonly mailService: MailQueueService,
    private readonly refreshTokensService: RefreshTokensService,
  ) { }

  async isEmailExist(email: string): Promise<boolean> {
    return !!(await this.userModel.exists({ email }));
  }

  private emailExistsError(email: string) {
    return new BadRequestException(
      `Email đã tồn tại: ${email}. Vui lòng sử dụng email khác.`,
    );
  }

  // Bước exists chỉ để báo lỗi sớm; unique index mới là chốt chặn khi hai request chạy song song
  private async createUserDoc(email: string, data: Partial<User>) {
    try {
      return await this.userModel.create({ ...data, email });
    } catch (error) {
      if (isDuplicateKeyErrorHelper(error)) throw this.emailExistsError(email);
      throw error;
    }
  }

  async create(createUserDto: CreateUserDto) {
    const { name, email, password, role } = createUserDto;

    //check email
    const isExist = await this.isEmailExist(email);
    if (isExist) throw this.emailExistsError(email);

    const hashPassword = await hashPasswordHelper(password);
    const user = await this.createUserDoc(email, {
      name,
      password: hashPassword,
      role: role ?? UserRole.USER,
    });
    return {
      message: 'Tạo user thành công',
      user,
    };
  }

  async register(registerDto: CreateAuthDto) {
    const { email, name, password } = registerDto;

    //check mail
    const isExist = await this.isEmailExist(email);
    if (isExist) throw this.emailExistsError(email);

    //hashPassword
    const hashPassword = await hashPasswordHelper(password);
    const codeId = uuidv4();
    const user = await this.createUserDoc(email, {
      name,
      password: hashPassword,
      role: UserRole.USER,
      isActive: false,
      codeId: codeId,
      codeExpired: dayjs().add(5, 'minutes').toDate(),
    });

    //send mail
    // Tài khoản đã tạo xong: lỗi gửi mail không làm hỏng đăng ký, user có thể gửi lại qua retry-active
    try {
      await this.mailService.sendMail({
        to: user.email,
        subject: 'Activate your account at E-Commerce',
        template: 'register',
        context: {
          name: user?.name ?? user.email,
          activationCode: codeId,
        },
      });
    } catch (error) {
      console.error(`Gửi mail thất bại tới ${user.email}:`, error);
    }

    return {
      _id: user._id,
    };
  }

  async handleActive(codeAuthDto: CodeAuthDto) {
    const user = await this.userModel.findOne({
      _id: codeAuthDto._id,
      codeId: codeAuthDto.code,
    });
    if (!user) {
      throw new NotFoundException('Mã code không hợp lệ hoặc đã hết hạn');
    }

    //check expire code
    const isBeforeCheck = dayjs().isBefore(user.codeExpired);

    if (isBeforeCheck) {
      //valid => update user
      await user.updateOne({
        isActive: true,
      });

      return { isBeforeCheck };
    } else {
      throw new BadRequestException('Mã code không hợp lệ hoặc đã hết hạn');
    }
  }

  async retryActive(email: string) {
    //check mail
    const user = await this.userModel.findOne({ email });
    if (!user) {
      throw new NotFoundException('Tài khoản không tồn tại');
    }
    if (user.isActive) {
      throw new BadRequestException('Tài khoản đã được kích hoạt');
    }

    //send email
    const codeId = uuidv4();
    //update user
    await user.updateOne({
      codeId: codeId,
      codeExpired: dayjs().add(5, 'minutes').toDate(),
    });

    //send email
    try {
      await this.mailService.sendMail({
        to: user.email,
        subject: 'Activate your account at E-commerce',
        template: 'register',
        context: {
          name: user?.name ?? user.email,
          activationCode: codeId,
        },
      });
    } catch (error) {
      console.error(`Gửi mail thất bại tới ${user.email}:`, error);
      throw new BadRequestException(
        'Không thể gửi email xác thực lúc này. Vui lòng thử lại sau.',
      );
    }

    return { _id: user._id };
  }

  // Quên mật khẩu chỉ gửi mã tới email đã đăng ký tài khoản
  async retryPassword(email: string) {
    const user = await this.userModel.findOne({ email: email.trim() });
    if (!user) {
      throw new NotFoundException('Email không hợp lệ');
    }

    await this.sendAccountCode(
      user,
      'Đặt lại mật khẩu tài khoản E-commerce',
      'Đặt lại mật khẩu',
      'Bạn đã yêu cầu đặt lại mật khẩu.',
    );
    return { _id: user._id, email: user.email };
  }

  private async findResetPasswordUser(email: string, code: string) {
    const user = await this.userModel.findOne({ email: email.trim() });
    if (!user || !this.isValidCode(user, code)) {
      throw new BadRequestException('Mã code không hợp lệ hoặc đã hết hạn');
    }
    return user;
  }

  // Bước 2 quên mật khẩu: chỉ kiểm tra mã, chưa xóa mã để bước đổi mật khẩu dùng tiếp
  async checkResetPasswordCode(email: string, code: string) {
    await this.findResetPasswordUser(email, code);
    return { isValid: true };
  }

  async changePassword(data: ChangePasswordAuthDto) {
    if (data.confirmPassword !== data.password) {
      throw new BadRequestException(
        'Mật khẩu và xác nhận mật khẩu không chính xác.',
      );
    }

    // Kiểm tra lại mã vì client có thể gọi thẳng API mà không qua bước nhập mã
    const user = await this.findResetPasswordUser(data.email, data.code);

    const newPassword = await hashPasswordHelper(data.password);
    // Xóa mã sau khi dùng để không dùng lại được
    await user.updateOne({
      password: newPassword,
      codeId: null,
      codeExpired: null,
    });

    // Mật khẩu đã đổi xong: lỗi gửi mail thông báo không làm hỏng việc đổi mật khẩu
    try {
      await this.mailService.sendMail({
        to: user.email,
        subject: 'Mật khẩu tài khoản E-commerce đã được thay đổi',
        template: 'password-changed',
        context: {
          name: user.name ?? user.email,
          changedAt: dayjs().format('HH:mm DD/MM/YYYY'),
        },
      });
    } catch (error) {
      console.error(`Gửi mail thất bại tới ${user.email}:`, error);
    }

    return { isBeforeCheck: true, userId: user._id.toString() };
  }

  async findAll(
    query: Record<string, unknown>,
    current: number,
    pageSize: number,
  ) {
    // search và status là tham số riêng, không đi qua aqp
    const rest = { ...query };
    delete rest.search;
    delete rest.status;
    const search = readQueryString(query, 'search');
    const status = readQueryString(query, 'status');
    if (status !== undefined && !Object.hasOwn(USER_STATUS_FILTERS, status)) {
      throw new BadRequestException('Trạng thái lọc không hợp lệ');
    }

    const { filter, sort } = aqp(rest as Record<string, string>);
    delete filter.current;
    delete filter.pageSize;
    sanitizeQueryFilter(filter);
    // Giá trị enum/boolean sai trả 400 thay vì danh sách rỗng hoặc CastError
    validateFilterValues(filter, {
      role: Object.values(UserRole),
      isActive: BOOLEAN_VALUES,
      isDisabled: BOOLEAN_VALUES,
    });
    // Không cho lọc/sắp xếp theo field bí mật để dò giá trị (như hash mật khẩu)
    for (const field of HIDDEN_USER_FIELDS) {
      removeQueryField(filter, sort, field);
    }

    // Gán sau aqp để ghi đè giá trị client gửi cùng tên
    if (status) Object.assign(filter, USER_STATUS_FILTERS[status]);
    if (search) {
      const pattern = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: pattern }, { email: pattern }];
    }

    current = Number.isInteger(current) && current > 0 ? current : 1;
    pageSize =
      Number.isInteger(pageSize) && pageSize > 0
        ? Math.min(pageSize, MAX_PAGE_SIZE)
        : 10;
    // Sort mặc định để phân trang ổn định
    const sortOption =
      sort && Object.keys(sort).length > 0 ? sort : { createdAt: -1 };

    const totalItems = await this.userModel.countDocuments(filter);
    const totalPages = Math.ceil(totalItems / pageSize);

    const skip = (current - 1) * pageSize;

    const results = await this.userModel
      .find(filter)
      .limit(pageSize)
      .skip(skip)
      .select(HIDDEN_USER_FIELDS.map((field) => `-${field}`).join(' '))
      .sort(sortOption as any);

    return {
      meta: {
        current: current, //trang hiện tại
        pageSize: pageSize, //số lượng bản ghi đã lấy
        pages: totalPages, //tổng số trang với điều kiện query
        total: totalItems, // tổng số phần tử (số bản ghi)
      },
      results, //kết quả query
    };
  }

  async findByEmail(email: string) {
    return await this.userModel.findOne({ email });
  }

  async findById(id: string) {
    validateObjectIdHelper(id);

    const user = await this.userModel.findById(id).select('-password');
    if (!user) {
      throw new NotFoundException('Không tìm thấy user');
    }
    return user;
  }

  // Chỉ lấy field hiển thị được cho chính user: không trả mật khẩu và mã xác thực
  async findProfile(id: string) {
    validateObjectIdHelper(id);

    const user = await this.userModel
      .findById(id)
      .select('name email phone address image role');
    if (!user) {
      throw new NotFoundException('Không tìm thấy user');
    }
    return user;
  }

  async updateRole(updateUserRoleDto: UpdateUserRoleDto, requesterId: string) {
    const { _id, role } = updateUserRoleDto;
    // Chặn hạ quyền admin: nếu không, admin có thể hạ quyền rồi xóa/khóa admin khác
    await this.findModeratableUser(_id, requesterId);

    const updated = await this.userModel
      .findByIdAndUpdate(
        _id,
        { role },
        {
          returnDocument: 'after',
          runValidators: true,
        },
      )
      .select('-password');

    if (!updated) {
      throw new NotFoundException('Không tìm thấy user');
    }

    return { message: 'Cập nhật user-role thành công', user: updated };
  }

  async update(
    updateUserDto: UpdateUserDto,
    requesterId: string,
    isAdmin: boolean,
  ) {
    const targetId = isAdmin ? updateUserDto._id : requesterId;
    const { _id: _ignoredId, ...updateData } = updateUserDto;
    validateObjectIdHelper(targetId);

    const forbiddenFields = [
      'password',
      'codeId',
      'codeExpired',
      'isActive',
      'isDisabled',
      'email',
    ];
    for (const field of forbiddenFields) {
      if (field in updateData) {
        delete updateData[field];
      }
    }

    const updated = await this.userModel
      .findByIdAndUpdate(
        targetId,
        { ...updateData },
        { returnDocument: 'after', runValidators: true },
      )
      .select('-password');

    if (!updated) {
      throw new NotFoundException('Không tìm thấy user');
    }

    return { message: 'Cập nhật user thành công', user: updated };
  }

  // Admin khóa hoặc mở khóa tài khoản người khác
  async updateStatus(dto: UpdateUserStatusDto, requesterId: string) {
    const { _id, isDisabled } = dto;
    validateObjectIdHelper(_id);
    // Mở khóa không nguy hiểm nên chỉ kiểm tra khi khóa
    if (isDisabled) {
      await this.findModeratableUser(_id, requesterId);
    }

    const updated = await this.userModel
      .findByIdAndUpdate(
        _id,
        { isDisabled, disabledBy: isDisabled ? 'ADMIN' : null },
        { returnDocument: 'after' },
      )
      .select('-password');
    if (!updated) {
      throw new NotFoundException('Không tìm thấy user');
    }
    if (isDisabled) {
      // Thu hồi refresh token để phiên hiện tại không làm mới được nữa
      await this.refreshTokensService.revokeAllForUser(_id);
    }

    return {
      message: isDisabled
        ? 'Vô hiệu hóa tài khoản thành công'
        : 'Mở khóa tài khoản thành công',
      user: updated,
    };
  }

  // Tạo mã mới cho user và gửi qua email; lỗi gửi mail thì báo để user thử lại
  private async sendAccountCode(
    user: UserDocument,
    subject: string,
    title: string,
    intro: string,
  ) {
    const code = uuidv4();
    await user.updateOne({
      codeId: code,
      codeExpired: dayjs().add(5, 'minutes').toDate(),
    });
    try {
      await this.mailService.sendMail({
        to: user.email,
        subject,
        template: 'account-code',
        context: { name: user.name ?? user.email, title, intro, code },
      });
    } catch (error) {
      console.error(`Gửi mail thất bại tới ${user.email}:`, error);
      throw new BadRequestException(
        'Không thể gửi email xác nhận lúc này. Vui lòng thử lại sau.',
      );
    }
  }

  private isValidCode(user: UserDocument, code: string) {
    return (
      !!user.codeId &&
      user.codeId === code.trim() &&
      dayjs().isBefore(user.codeExpired)
    );
  }

  // Chặn admin tự khóa để hệ thống không rơi vào cảnh không còn ai quản trị
  private async findSelfDisableUser(userId: string) {
    validateObjectIdHelper(userId);
    const user = await this.userModel.findById(userId);
    if (!user) {
      throw new NotFoundException('Không tìm thấy user');
    }
    if (user.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Tài khoản quản trị viên không thể tự vô hiệu hóa.',
      );
    }
    return user;
  }

  // Bước 1 tự khóa: user phải nhập đúng email đăng ký của tài khoản đang đăng nhập
  async requestDisableCode(userId: string, email: string) {
    const user = await this.findSelfDisableUser(userId);
    if (user.email.toLowerCase() !== email.trim().toLowerCase()) {
      throw new BadRequestException(
        'Email không khớp với email đăng ký của tài khoản.',
      );
    }

    await this.sendAccountCode(
      user,
      'Xác nhận vô hiệu hóa tài khoản E-commerce',
      'Vô hiệu hóa tài khoản',
      'Bạn đã yêu cầu vô hiệu hóa tài khoản.',
    );
    return { email: user.email };
  }

  // Bước 2 tự khóa: đúng mã thì khóa và đăng xuất mọi phiên
  async disableSelf(userId: string, code: string) {
    const user = await this.findSelfDisableUser(userId);
    if (!this.isValidCode(user, code)) {
      throw new BadRequestException('Mã code không hợp lệ hoặc đã hết hạn');
    }

    // Xóa mã sau khi dùng để không dùng lại được
    await user.updateOne({
      isDisabled: true,
      disabledBy: 'SELF',
      codeId: null,
      codeExpired: null,
    });
    await this.refreshTokensService.revokeAllForUser(userId);
    return { message: 'Vô hiệu hóa tài khoản thành công' };
  }

  // Chỉ tài khoản tự khóa mới được tự khôi phục; bị admin khóa thì phải nhờ admin
  private async findRestorableUser(email: string) {
    const user = await this.userModel.findOne({ email: email.trim() });
    if (!user) {
      throw new NotFoundException('Tài khoản không tồn tại');
    }
    if (!user.isDisabled) {
      throw new BadRequestException('Tài khoản đang hoạt động bình thường');
    }
    if (user.disabledBy !== 'SELF') {
      throw new ForbiddenException(
        'Tài khoản đã bị quản trị viên vô hiệu hóa. Vui lòng liên hệ quản trị viên.',
      );
    }
    return user;
  }

  async requestRestoreCode(email: string) {
    const user = await this.findRestorableUser(email);
    await this.sendAccountCode(
      user,
      'Xác nhận khôi phục tài khoản E-commerce',
      'Khôi phục tài khoản',
      'Bạn đã yêu cầu khôi phục tài khoản.',
    );
    return { email: user.email };
  }

  async restoreAccount(email: string, code: string) {
    const user = await this.findRestorableUser(email);
    if (!this.isValidCode(user, code)) {
      throw new BadRequestException('Mã code không hợp lệ hoặc đã hết hạn');
    }
    await user.updateOne({
      isDisabled: false,
      disabledBy: null,
      codeId: null,
      codeExpired: null,
    });
    return { message: 'Khôi phục tài khoản thành công' };
  }

  // Admin không được xóa/khóa/đổi vai trò của chính mình hoặc admin khác. Admin thực
  // hiện thao tác luôn còn hoạt động nên hệ thống không bao giờ mất hết admin
  private async findModeratableUser(targetId: string, requesterId: string) {
    validateObjectIdHelper(targetId);
    if (targetId === String(requesterId)) {
      throw new BadRequestException(
        'Không thể thực hiện trên tài khoản của chính bạn.',
      );
    }
    const target = await this.userModel.findById(targetId).select('role');
    if (!target) {
      throw new NotFoundException('Không tìm thấy user');
    }
    if (target.role === UserRole.ADMIN) {
      throw new ForbiddenException(
        'Không thể thực hiện trên tài khoản quản trị viên khác.',
      );
    }
    return target;
  }

  async getStats() {
    const startOfMonth = dayjs().startOf('month').toDate();
    const [total, admins, active, unverified, disabled, newThisMonth] =
      await Promise.all([
        this.userModel.countDocuments(),
        this.userModel.countDocuments({ role: UserRole.ADMIN }),
        this.userModel.countDocuments({
          isActive: true,
          isDisabled: { $ne: true },
        }),
        this.userModel.countDocuments({
          isActive: { $ne: true },
          isDisabled: { $ne: true },
        }),
        this.userModel.countDocuments({ isDisabled: true }),
        this.userModel.countDocuments({ createdAt: { $gte: startOfMonth } }),
      ]);
    return { total, admins, active, unverified, disabled, newThisMonth };
  }

  async remove(_id: string, requesterId: string) {
    await this.findModeratableUser(_id, requesterId);
    await this.userModel.deleteOne({ _id });
    // Xóa user thì phiên đăng nhập của user đó cũng phải mất hiệu lực
    await this.refreshTokensService.revokeAllForUser(_id);
    return { message: 'Xóa user thành công' };
  }
}
