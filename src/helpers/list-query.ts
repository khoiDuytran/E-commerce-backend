import { BadRequestException } from '@nestjs/common';
import aqp from 'api-query-params';
import {
  MAX_PAGE_SIZE,
  escapeRegex,
  readQueryDate,
  readQueryString,
  removeQueryField,
  sanitizeQueryFilter,
  validateFilterValues,
  validateIdFilter,
} from './utils.js';

export const DEFAULT_PAGE_SIZE = 10;

export interface ListQueryOptions<P extends string = never> {
  /** Field enum/boolean client được lọc qua aqp và các giá trị hợp lệ */
  allowedValues?: Record<string, readonly unknown[]>;
  /** Field client không được lọc hay sắp xếp (giá nhập, mật khẩu...) */
  hiddenFields?: readonly string[];
  /** Field tham chiếu cần kiểm tra định dạng ObjectId (sai thì 400 thay vì CastError) */
  idFields?: readonly string[];
  /**
   * Tham số riêng do service tự xử lý và giá trị hợp lệ của từng tham số.
   * Không đi qua aqp; giá trị sai trả 400.
   */
  params?: Record<P, readonly string[]>;
  /** Đọc createdFrom/createdTo (ISO, cận trên không tính) thành filter createdAt */
  createdAtRange?: boolean;
  /** Sort khi client không gửi sort */
  defaultSort?: Record<string, 1 | -1>;
}

export interface ParsedListQuery<P extends string = never> {
  /** Filter đã làm sạch. Service gán filter do server tạo và filter bắt buộc SAU bước này */
  filter: Record<string, any>;
  sort: Record<string, any>;
  /** Regex tìm kiếm từ tham số `search`, đã escape */
  searchRegex?: RegExp;
  /** Giá trị các tham số riêng đã kiểm tra */
  params: Partial<Record<P, string>>;
  page: number;
  size: number;
  skip: number;
}

/** Tham số luôn do server tự xử lý, không bao giờ đưa vào aqp */
const RESERVED_PARAMS = ['search', 'createdFrom', 'createdTo'];

/**
 * Parse query của API list theo một thứ tự cố định để service mới không quên bước nào:
 * đọc tham số riêng → aqp → bỏ toán tử nguy hiểm, chặn regex → kiểm tra enum/boolean, id
 * → bỏ field ẩn → khoảng ngày → phân trang, sort mặc định.
 */
export function parseListQuery<P extends string = never>(
  query: Record<string, unknown>,
  current: number | undefined,
  pageSize: number | undefined,
  options: ListQueryOptions<P> = {},
): ParsedListQuery<P> {
  const search = readQueryString(query, 'search');

  const params: Partial<Record<P, string>> = {};
  const allowedParams = (options.params ?? {}) as Record<P, readonly string[]>;
  for (const key of Object.keys(allowedParams) as P[]) {
    const value = readQueryString(query, key);
    if (value === undefined) continue;
    if (!allowedParams[key].includes(value)) {
      throw new BadRequestException(`Giá trị lọc ${key} không hợp lệ`);
    }
    params[key] = value;
  }

  let createdFrom: Date | undefined;
  let createdTo: Date | undefined;
  if (options.createdAtRange) {
    createdFrom = readQueryDate(query, 'createdFrom');
    createdTo = readQueryDate(query, 'createdTo');
    if (createdFrom && createdTo && createdFrom >= createdTo) {
      throw new BadRequestException('Khoảng ngày lọc không hợp lệ');
    }
  }

  const rest = { ...query };
  for (const key of [...RESERVED_PARAMS, ...Object.keys(allowedParams)]) {
    delete rest[key];
  }

  const { filter, sort } = aqp(rest as Record<string, string>);
  delete filter.current;
  delete filter.pageSize;
  sanitizeQueryFilter(filter);
  validateFilterValues(filter, options.allowedValues ?? {});
  for (const field of options.idFields ?? []) validateIdFilter(filter, field);
  for (const field of options.hiddenFields ?? []) {
    removeQueryField(filter, sort, field);
  }

  if (createdFrom || createdTo) {
    filter.createdAt = {
      ...(createdFrom && { $gte: createdFrom }),
      ...(createdTo && { $lt: createdTo }),
    };
  }

  const page = Number.isInteger(current) && current! > 0 ? current! : 1;
  const size =
    Number.isInteger(pageSize) && pageSize! > 0
      ? Math.min(pageSize!, MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;

  const clientSort = (sort ?? {}) as Record<string, any>;
  return {
    filter,
    sort:
      Object.keys(clientSort).length > 0
        ? clientSort
        : { ...options.defaultSort },
    searchRegex: search ? new RegExp(escapeRegex(search), 'i') : undefined,
    params,
    page,
    size,
    skip: (page - 1) * size,
  };
}
