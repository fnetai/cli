import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { renderTemplate } from '../../../common/render-template.js';

export default async function createCargoToml({ atom, context, njEnv, setProgress }) {
  await setProgress({ message: 'Creating Cargo.toml.' });

  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'Cargo.toml.njk');
  const template = nunjucks.compile(fs.readFileSync(templatePath, 'utf8'), njEnv);
  const rendered = await renderTemplate(template, { atom }, 'Cargo.toml.njk');

  const outPath = path.resolve(context.projectDir, 'Cargo.toml');
  fs.writeFileSync(outPath, rendered, 'utf8');
}
