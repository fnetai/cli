import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { renderTemplate } from '../../../common/render-template.js';

export default async function createCliRs({ atom, context, njEnv, setProgress }) {
  if (atom.doc.features?.cli?.enabled !== true) return;

  await setProgress({ message: 'Creating src/bin/cli.rs.' });

  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'src', 'bin', 'cli.rs.njk');
  const template = nunjucks.compile(fs.readFileSync(templatePath, 'utf8'), njEnv);
  const rendered = await renderTemplate(template, { atom }, 'src/bin/cli.rs.njk');

  const outPath = path.resolve(context.projectDir, 'src', 'bin', 'cli.rs');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rendered, 'utf8');
}
