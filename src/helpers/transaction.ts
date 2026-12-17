import type { ClientSession, Connection } from 'mongoose';

/** MongoDB chỉ hỗ trợ transaction trên replica set hoặc sharded cluster */
export async function detectTransactionSupport(
  connection?: Connection,
): Promise<boolean> {
  if (!connection?.db) return false;
  const hello = await connection.db.admin().command({ hello: 1 });
  return Boolean(hello.setName) || hello.msg === 'isdbgrid';
}

/**
 * Chạy `work` trong transaction khi được hỗ trợ, ngược lại chạy thẳng không có
 * session. Transaction có thể chạy lại `work` khi gặp xung đột ghi, nên `work`
 * chỉ được ghi vào database (qua session) và không gửi thông báo hay gọi dịch
 * vụ ngoài; việc đó làm sau khi hàm này trả về.
 */
export function runInTransaction<T>(
  connection: Connection | undefined,
  enabled: boolean,
  work: (session?: ClientSession) => Promise<T>,
): Promise<T> {
  return connection && enabled
    ? connection.transaction((session) => work(session))
    : work();
}

/** Tuỳ chọn session; không có thì không thêm đối số để lời gọi giữ nguyên như cũ */
export const sessionArgs = (
  session?: ClientSession,
): [{ session: ClientSession }] | [] => (session ? [{ session }] : []);
