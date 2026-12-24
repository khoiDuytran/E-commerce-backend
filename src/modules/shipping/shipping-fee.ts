export interface ShippingConfig {
  defaultFee: number;
  freeShippingThreshold: number | null;
  provinceRates: Array<{ province: string; fee: number }>;
}

// Tỉnh cũ → tỉnh/thành mới sau sáp nhập 01/07/2025, ở dạng tên đã chuẩn hóa.
// Địa chỉ lưu trước đó còn tên cũ; chỉ quy đổi khi so khớp, không sửa dữ liệu
const MERGED_PROVINCES = new Map([
  ['hagiang', 'tuyenquang'],
  ['yenbai', 'laocai'],
  ['backan', 'thainguyen'],
  ['vinhphuc', 'phutho'],
  ['hoabinh', 'phutho'],
  ['bacgiang', 'bacninh'],
  ['thaibinh', 'hungyen'],
  ['haiduong', 'haiphong'],
  ['hanam', 'ninhbinh'],
  ['namdinh', 'ninhbinh'],
  ['quangbinh', 'quangtri'],
  ['quangnam', 'danang'],
  ['kontum', 'quangngai'],
  ['binhdinh', 'gialai'],
  ['ninhthuan', 'khanhhoa'],
  ['daknong', 'lamdong'],
  ['binhthuan', 'lamdong'],
  ['phuyen', 'daklak'],
  ['binhduong', 'hochiminh'],
  ['bariavungtau', 'hochiminh'],
  ['binhphuoc', 'dongnai'],
  ['longan', 'tayninh'],
  ['soctrang', 'cantho'],
  ['haugiang', 'cantho'],
  ['bentre', 'vinhlong'],
  ['travinh', 'vinhlong'],
  ['tiengiang', 'dongthap'],
  ['baclieu', 'camau'],
  ['kiengiang', 'angiang'],
  // Đổi tên, không sáp nhập
  ['thuathienhue', 'hue'],
]);

/**
 * Đưa tên tỉnh/thành về một dạng để so khớp: địa chỉ cũ do khách tự gõ nên có
 * thể là "TP. Hà Nội", "Thành phố Hà Nội" hay "ha noi". Tỉnh đã sáp nhập được
 * quy về tỉnh mới. Bảng này và hàm này có bản giống hệt ở frontend
 * (src/utils/store.ts); sửa thì phải sửa cả hai nơi.
 */
export const normalizeProvince = (name: string) => {
  const normalized = name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/^(tinh|thanh pho|tp)(\.\s*|\s+)/, '')
    .replace(/[^a-z0-9]/g, '');
  return MERGED_PROVINCES.get(normalized) ?? normalized;
};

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
