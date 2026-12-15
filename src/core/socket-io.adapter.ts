import { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

/**
 * Cho WebSocket dùng cùng danh sách origin với CORS của HTTP.
 * Có Redis thì gắn Redis adapter: emit tới room và fetchSockets đi qua mọi
 * instance. Client chỉ dùng transport websocket nên không cần sticky session.
 */
export class SocketIoAdapter extends IoAdapter {
  private readonly pubSub?: { pub: Redis; sub: Redis };

  constructor(
    app: INestApplicationContext,
    private readonly origins: string[],
    redis?: Redis | null,
  ) {
    super(app);
    // Redis adapter cần 2 kết nối riêng: kết nối subscribe không chạy được lệnh khác
    if (redis) {
      this.pubSub = { pub: redis.duplicate(), sub: redis.duplicate() };
    }
  }

  createIOServer(port: number, options?: ServerOptions) {
    // socket.io tự điền giá trị mặc định cho các option không truyền
    const server: Server = super.createIOServer(port, {
      ...options,
      cors: { origin: this.origins, credentials: true },
    } as ServerOptions);
    if (this.pubSub) {
      server.adapter(createAdapter(this.pubSub.pub, this.pubSub.sub));
    }
    return server;
  }

  async dispose() {
    await super.dispose();
    if (this.pubSub) {
      await Promise.all([this.pubSub.pub.quit(), this.pubSub.sub.quit()]);
    }
  }
}
