import { Types } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import { loadVariantSummaries } from './variant-summary.js';

const A = new Types.ObjectId();
const B = new Types.ObjectId();

const setup = (rows: unknown[]) => {
  const chain = {
    select: vi.fn().mockReturnThis(),
    sort: vi.fn().mockReturnThis(),
    lean: vi.fn().mockResolvedValue(rows),
  };
  return { find: vi.fn().mockReturnValue(chain) };
};

describe('loadVariantSummaries', () => {
  it('gom theo sản phẩm, chỉ lấy biến thể đang bán và 2 ảnh đầu', async () => {
    const model = setup([
      {
        product: A,
        attributes: { color: 'Đen', size: 'S' },
        stock: 3,
        images: ['1', '2', '3'],
      },
      { product: A, attributes: { color: 'Đen', size: 'M' }, stock: 0 },
      { product: B, stock: 1, images: [] },
    ]);
    const result = await loadVariantSummaries(model as any, [A, B]);

    expect(model.find).toHaveBeenCalledWith({
      product: { $in: [A, B] },
      isActive: true,
    });
    expect(result.get(String(A))).toEqual([
      { color: 'Đen', size: 'S', inStock: true, images: ['1', '2'] },
      { color: 'Đen', size: 'M', inStock: false, images: [] },
    ]);
    expect(result.get(String(B))).toEqual([
      { color: undefined, size: undefined, inStock: true, images: [] },
    ]);
  });

  it('không có sản phẩm thì không truy vấn', async () => {
    const model = setup([]);
    await loadVariantSummaries(model as any, []);
    expect(model.find).not.toHaveBeenCalled();
  });
});
