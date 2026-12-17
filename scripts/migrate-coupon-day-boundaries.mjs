/**
 * Chuyển ngày của coupon cũ sang mốc theo giờ Việt Nam.
 *
 * Trước đây ngày admin nhập (YYYY-MM-DD) được lưu là 00:00 UTC, tức 07:00 sáng giờ
 * Việt Nam: mã bắt đầu muộn 7 tiếng và hết hạn ngay 07:00 sáng ngày cuối. Code mới
 * lưu ngày bắt đầu là 00:00 và ngày kết thúc là 23:59:59.999 giờ Việt Nam.
 *
 * Script chỉ đổi giá trị đúng 00:00:00.000 UTC (dấu hiệu của dữ liệu cũ), nên chạy
 * lại nhiều lần cũng không đổi thêm:
 *   startDate D 00:00Z -> D 00:00+07:00          (= D-1 17:00Z)
 *   endDate   D 00:00Z -> D 23:59:59.999+07:00   (= D 16:59:59.999Z)
 *
 * Mặc định chỉ thống kê (dry run). Thêm --apply để ghi. Sao lưu database trước khi chạy.
 *
 *   node --env-file=.env scripts/migrate-coupon-day-boundaries.mjs --db <tên database>
 *   node --env-file=.env scripts/migrate-coupon-day-boundaries.mjs --db <tên database> --apply
 */
import mongoose from 'mongoose';

const HOUR = 60 * 60 * 1000;
const STORE_OFFSET = 7 * HOUR;

function parseArgs() {
  const args = process.argv.slice(2);
  const dbIndex = args.indexOf('--db');
  return {
    dbName: dbIndex >= 0 ? args[dbIndex + 1] : undefined,
    apply: args.includes('--apply'),
  };
}

const isUtcMidnight = (value) =>
  value instanceof Date &&
  value.getUTCHours() === 0 &&
  value.getUTCMinutes() === 0 &&
  value.getUTCSeconds() === 0 &&
  value.getUTCMilliseconds() === 0;

const fmt = (value) => value.toISOString();

async function main() {
  const { dbName, apply } = parseArgs();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('Thiếu biến môi trường MONGODB_URI');
  if (!dbName) throw new Error('Thiếu tham số --db <tên database>');

  await mongoose.connect(uri, { dbName });
  const db = mongoose.connection.db;
  try {
    const coupons = await db
      .collection('coupons')
      .find({}, { projection: { code: 1, startDate: 1, endDate: 1 } })
      .toArray();

    const updates = [];
    for (const coupon of coupons) {
      const set = {};
      if (isUtcMidnight(coupon.startDate)) {
        set.startDate = new Date(coupon.startDate.getTime() - STORE_OFFSET);
      }
      if (isUtcMidnight(coupon.endDate)) {
        set.endDate = new Date(
          coupon.endDate.getTime() + 24 * HOUR - STORE_OFFSET - 1,
        );
      }
      if (Object.keys(set).length === 0) continue;

      console.log(
        `- ${coupon.code}: ` +
          [
            set.startDate && `startDate ${fmt(coupon.startDate)} -> ${fmt(set.startDate)}`,
            set.endDate && `endDate ${fmt(coupon.endDate)} -> ${fmt(set.endDate)}`,
          ]
            .filter(Boolean)
            .join(', '),
      );
      // Điều kiện giá trị cũ để không ghi đè nếu coupon vừa được sửa
      updates.push({
        updateOne: {
          filter: {
            _id: coupon._id,
            ...(set.startDate && { startDate: coupon.startDate }),
            ...(set.endDate && { endDate: coupon.endDate }),
          },
          update: { $set: set },
        },
      });
    }

    console.log(`${coupons.length} coupon, ${updates.length} cần chuyển.`);
    if (apply && updates.length > 0) {
      const result = await db.collection('coupons').bulkWrite(updates);
      console.log(`Đã ghi ${result.modifiedCount} coupon.`);
    } else {
      console.log(
        apply ? 'Không có gì để ghi.' : 'Dry run: chưa ghi gì. Thêm --apply để ghi.',
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
