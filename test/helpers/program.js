import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

/**
 * Writes a program for a test that a flow then starts by its path (`call: bin:`, `pipeline:`),
 * and returns that path. On POSIX it is a script with a `#!` line. Windows starts no such file, so
 * there it is compiled to `<name>.exe`; a `.cmd` would bring the quoting rules of cmd.exe with it.
 */
export function writeProgram(dir, name, body) {
  fs.mkdirSync(dir, { recursive: true });
  if (!IS_WIN) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { encoding: 'utf8', mode: 0o755 });
    return file;
  }
  const source = path.join(dir, `${name}.mjs`);
  const file = path.join(dir, `${name}.exe`);
  fs.writeFileSync(source, body, 'utf8');
  const built = spawnSync(process.execPath, ['build', '--compile', source, '--outfile', file], { cwd: dir, encoding: 'utf8' });
  if (built.status !== 0) throw new Error(`${name} did not compile:\n${built.stdout}\n${built.stderr}`);
  return file;
}
