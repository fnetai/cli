import fs from 'node:fs';

export default async ({ ms = 0, mark }) => {
  await new Promise((resolve) => setTimeout(resolve, ms));
  if (mark) fs.writeFileSync(mark, 'x');
};
