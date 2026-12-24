import { Model, Types } from 'mongoose';
import { ProductVariantDocument } from './schemas/product-variant.schema.js';

/** Phần của biến thể mà thẻ sản phẩm cần: nút màu, size còn hàng và ảnh theo màu */
export interface VariantSummary {
  color?: string;
  size?: string;
  inStock: boolean;
  // Ảnh chính và ảnh khi rê chuột
  images: string[];
}

const IMAGES_PER_VARIANT = 2;

/** Một truy vấn cho cả trang sản phẩm, chỉ gồm biến thể đang bán */
export async function loadVariantSummaries(
  variantModel: Model<ProductVariantDocument>,
  productIds: Types.ObjectId[],
): Promise<Map<string, VariantSummary[]>> {
  const summaries = new Map<string, VariantSummary[]>();
  if (productIds.length === 0) return summaries;

  const variants = await variantModel
    .find({ product: { $in: productIds }, isActive: true })
    .select('product attributes stock images')
    .sort({ _id: 1 })
    .lean();

  for (const variant of variants) {
    const key = String(variant.product);
    const list = summaries.get(key) ?? [];
    list.push({
      color: variant.attributes?.color,
      size: variant.attributes?.size,
      inStock: variant.stock > 0,
      images: (variant.images ?? []).slice(0, IMAGES_PER_VARIANT),
    });
    summaries.set(key, list);
  }
  return summaries;
}
