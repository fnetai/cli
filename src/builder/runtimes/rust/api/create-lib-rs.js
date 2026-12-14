import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { renderTemplate } from '../../../common/render-template.js';

export default async function createLibRs({ atom, context, njEnv, setProgress }) {
  await setProgress({ message: 'Creating src/lib.rs.' });

  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'src', 'lib.rs.njk');
  const template = nunjucks.compile(fs.readFileSync(templatePath, 'utf8'), njEnv);
  const rendered = await renderTemplate(template, { atom }, 'src/lib.rs.njk');

  const outPath = path.resolve(context.projectDir, 'src', 'lib.rs');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rendered, 'utf8');
}
