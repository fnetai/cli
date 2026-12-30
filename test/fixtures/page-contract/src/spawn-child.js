export default async ({ mark, ignoreTerm = false } = {}) => {
  const script = ignoreTerm
    ? `trap '' TERM; echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60`
    : `echo $$ > "$1.tmp" && mv "$1.tmp" "$1"; exec sleep 60`;
  const proc = Bun.spawn(['sh', '-c', script, 'sh', String(mark || '')], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const code = await proc.exited;
  return { code };
};
