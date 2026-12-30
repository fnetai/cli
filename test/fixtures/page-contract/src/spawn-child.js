import { spawn as nodeSpawn } from 'node:child_process';

export default async ({ mark, ignoreTerm = false, detached = false } = {}) => {
  const script = ignoreTerm
    ? `trap '' TERM; echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60`
    : `echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60`;
  if (detached) {
    const child = nodeSpawn('sh', ['-c', script, 'sh', String(mark || '')], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    await new Promise((r) => setTimeout(r, 1500));
    return { detached: true, pid: child.pid };
  }
  const proc = Bun.spawn(['sh', '-c', script, 'sh', String(mark || '')], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const code = await proc.exited;
  return { code };
};
