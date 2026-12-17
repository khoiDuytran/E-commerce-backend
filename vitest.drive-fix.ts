import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

const upperDrive = (path: string) =>
  path.replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase());

/**
 * Trên Windows, chạy vitest từ thư mục có ký tự ổ đĩa viết thường (d:\...)
 * thì vitest nạp chính nó theo "d:/" còn import 'vitest' trong spec được Node
 * phân giải ra "D:/". Hai bản runner khác nhau nên mọi test báo
 * "Cannot read properties of undefined (reading 'config')". Root, alias hay
 * preserveSymlinks đều không sửa được vì vitest đã nạp trước khi đọc config.
 *
 * Hàm này chạy lại CLI với cwd đã viết hoa ổ đĩa rồi thoát với cùng exit code.
 * Chỉ áp dụng khi tiến trình là CLI vitest, không đụng tới tiến trình khác nạp
 * config (ví dụ extension của editor).
 */
export function relaunchWithUpperCaseDrive(): void {
  const cwd = process.cwd();
  const script = process.argv[1] ?? '';
  if (
    process.platform !== 'win32' ||
    upperDrive(cwd) === cwd ||
    basename(script) !== 'vitest.mjs' ||
    process.env.VITEST_DRIVE_RELAUNCHED
  ) {
    return;
  }

  const result = spawnSync(
    process.execPath,
    [...process.execArgv, upperDrive(script), ...process.argv.slice(2)],
    {
      cwd: upperDrive(cwd),
      stdio: 'inherit',
      env: { ...process.env, VITEST_DRIVE_RELAUNCHED: '1' },
    },
  );
  process.exit(result.status ?? 1);
}
