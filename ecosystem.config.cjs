// Chạy backend nhiều worker bằng PM2 cluster mode: npm run start:cluster
// Các worker dùng chung cổng PORT; bắt buộc có REDIS_URL để rate limit,
// Socket.IO và hàng đợi mail dùng chung giữa các worker.
//
// WEB_CONCURRENCY: số worker. Mặc định 'max' (bằng số core). Nếu MongoDB hoặc
// Redis chạy cùng máy thì nên đặt thấp hơn để chừa CPU cho chúng.
module.exports = {
  apps: [
    {
      name: 'e-commerce-backend',
      script: 'dist/main.js',
      exec_mode: 'cluster',
      instances: process.env.WEB_CONCURRENCY || 'max',
      // Chờ worker đóng kết nối và xử lý xong job mail đang chạy trước khi kill
      kill_timeout: 10_000,
      // Worker mới phải listen được trong thời gian này thì reload mới tiếp tục
      listen_timeout: 15_000,
      // Worker chết liên tục ngay khi khởi động (thiếu cấu hình...) thì dừng thử lại
      min_uptime: 10_000,
      max_restarts: 10,
      env: { NODE_ENV: 'production' },
    },
  ],
};
