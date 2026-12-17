// Một định nghĩa trạng thái coupon cho bộ lọc, thống kê, tra mã và lúc tạo đơn.
// endDate lưu 23:59:59.999 giờ VN của ngày cuối (toCouponBoundary), nên mã còn
// hiệu lực đến hết mili-giây đó: dùng endDate >= now, hết hạn khi endDate < now.

export const COUPON_STATUSES = [
  'running',
  'upcoming',
  'ended',
  'disabled',
] as const;
export type CouponStatus = (typeof COUPON_STATUSES)[number];

const hasUsesLeft = { $expr: { $lt: ['$usedCount', '$usageLimit'] } };

/** Mã dùng được tại thời điểm now: đang bật, trong thời gian hiệu lực và còn lượt */
export const couponUsableFilter = (now: Date) => ({
  isActive: true,
  startDate: { $lte: now },
  endDate: { $gte: now },
  ...hasUsesLeft,
});

/** Điều kiện lọc theo trạng thái hiển thị trên trang admin */
export const couponStatusFilter = (
  status: CouponStatus,
  now: Date,
): Record<string, unknown> => {
  switch (status) {
    case 'running':
      return couponUsableFilter(now);
    case 'upcoming':
      return { isActive: true, startDate: { $gt: now } };
    case 'ended':
      // Hết hạn hoặc hết lượt, kể cả mã đang tắt
      return {
        $or: [
          { endDate: { $lt: now } },
          { $expr: { $gte: ['$usedCount', '$usageLimit'] } },
        ],
      };
    case 'disabled':
      return { isActive: false };
  }
};
