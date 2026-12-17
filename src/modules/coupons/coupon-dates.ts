import { BadRequestException } from '@nestjs/common';

// Cửa hàng hoạt động ở Việt Nam: ngày của coupon tính theo giờ Việt Nam
const STORE_UTC_OFFSET = '+07:00';
const DATE_ONLY = /^(\d{4})[-/](\d{2})[-/](\d{2})$/;

/**
 * Đổi ngày admin nhập sang thời điểm lưu. Ngày không kèm giờ nghĩa là cả ngày đó:
 * ngày bắt đầu lấy 00:00, ngày kết thúc lấy 23:59:59.999 theo giờ Việt Nam.
 * Trước đây lưu 00:00 UTC nên mã hết hạn lúc 07:00 sáng ngày cuối.
 * Chuỗi có kèm giờ được giữ nguyên thời điểm.
 */
export function toCouponBoundary(
  value: Date | string,
  boundary: 'start' | 'end',
): Date {
  if (value instanceof Date) return value;
  const match = DATE_ONLY.exec(value.trim());
  const date = match
    ? new Date(
        `${match[1]}-${match[2]}-${match[3]}T${boundary === 'start' ? '00:00:00.000' : '23:59:59.999'}${STORE_UTC_OFFSET}`,
      )
    : new Date(value);
  // Regex của DTO cho qua cả ngày không có thật như 2026-02-31
  if (
    Number.isNaN(date.getTime()) ||
    (match && !isRealDate(+match[1], +match[2], +match[3]))
  ) {
    throw new BadRequestException(`Ngày ${value} không hợp lệ`);
  }
  return date;
}

function isRealDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function assertCouponPeriod(startDate: Date, endDate: Date): void {
  if (endDate < startDate) {
    throw new BadRequestException(
      'Ngày kết thúc phải từ ngày bắt đầu trở đi',
    );
  }
}
