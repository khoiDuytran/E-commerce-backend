export interface ShippingConfig {
  defaultFee: number;
  freeShippingThreshold: number | null;
  provinceRates: Array<{ province: string; fee: number }>;
}

/**
 * Đưa tên tỉnh/thành về một dạng để so khớp: địa chỉ cũ do khách tự gõ nên có
 * thể là "TP. Hà Nội", "Thành phố Hà Nội" hay "ha noi".
 */
export const normalizeProvince = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/^(tinh|thanh pho|tp)(\.\s*|\s+)/, '')
    .replace(/[^a-z0-9]/g, '');

/**
 * Phí vận chuyển của đơn. `goodsTotal` là tiền hàng sau giảm giá.
 * Trang thanh toán hiển thị trước bằng getShippingFee ở frontend
 * (src/utils/store.ts); sửa quy tắc thì phải sửa cả hai nơi.
 */
export const calculateShippingFee = (
  config: ShippingConfig,
  province: string,
  goodsTotal: number,
) => {
  const { freeShippingThreshold, provinceRates, defaultFee } = config;
  if (freeShippingThreshold !== null && goodsTotal >= freeShippingThreshold) {
    return 0;
  }
  const target = normalizeProvince(province);
  const rate = provinceRates.find(
    (item) => normalizeProvince(item.province) === target,
  );
  return rate?.fee ?? defaultFee;
};
