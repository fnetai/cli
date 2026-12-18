import fs from 'node:fs';
import path from 'node:path';
import { renderPartialFile } from '../../../common/render-template.js';
import { buildRustTemplateContext } from './template-context.js';

export default async function createCargoToml({ atom, context, njEnv, setProgress }) {
  await setProgress({ message: 'Creating Cargo.toml.' });

  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'Cargo.toml.njk');
  const rendered = await renderPartialFile(
    templatePath,
    njEnv,
    buildRustTemplateContext(atom),
    'Cargo.toml.njk'
  );

  const outPath = path.resolve(context.projectDir, 'Cargo.toml');
  fs.writeFileSync(outPath, rendered, 'utf8');
}
