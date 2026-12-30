import crypto from 'node:crypto';
import fs from 'node:fs';

export default async ({ file, mark, then }) => {
  if (mark) fs.writeFileSync(mark, file.path);
  if (then === 'fail') throw new Error('the file is not liked');
  if (then === 'wait') await new Promise((resolve) => setTimeout(resolve, 20_000));
  const exists = fs.existsSync(file.path);
  const sha256 = exists ? crypto.createHash('sha256').update(fs.readFileSync(file.path)).digest('hex') : null;
  return { file, exists, sha256 };
};
