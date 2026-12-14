import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { renderTemplate } from '../../../common/render-template.js';

export default async function createPackageJsonRust({ atom, context, njEnv, setProgress }) {
  await setProgress({ message: 'Creating package.json.' });

  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'package.json.njk');
  const template = nunjucks.compile(fs.readFileSync(templatePath, 'utf8'), njEnv);
  const exeExt = process.platform === 'win32' ? '.exe' : '';
  const rendered = await renderTemplate(template, { atom, exeExt }, 'package.json.njk');

  const outPath = path.resolve(context.projectDir, 'package.json');
  fs.writeFileSync(outPath, rendered, 'utf8');
}
