# syntax=docker/dockerfile:1
# Dùng Debian slim (glibc) giống CI để bcrypt có sẵn bản build
FROM node:24-bookworm-slim AS base
WORKDIR /app

# Dependency lúc chạy, tách khỏi devDependencies để image cuối gọn hơn
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

FROM base AS build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM base AS runner
ENV NODE_ENV=production PORT=8088
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 8088
# Route gốc trả 401 khi không có token, vẫn chứng tỏ server đang phục vụ
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT).then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"]
# Gọi node trực tiếp (không qua npm) để nhận SIGTERM và tắt gọn
CMD ["node", "dist/main.js"]
