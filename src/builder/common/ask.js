// receive: { ask } answered without an Atom (fnetai/cli#221): writes src/default/ask.js
// (from template/common/ask.js.njk) only when a flow of the project has a receive: step with
// ask:. Projects without receive: { ask } get no such file and stay byte-identical.

import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';

import resolveTemplatePath from '../../utils/resolve-template-path.js';
import { renderTemplate } from './render-template.js';

/**
 * Writes src/default/ask.js for a project that has at least one receive: { ask } step.
 * Nothing is written when receive_ask_enabled is not true.
 * @param {Object} options
 * @param {Object} options.atom - The project.
 * @param {string} options.projectDir - The workspace.
 */
export async function createAsk({ atom, projectDir }) {
  if (atom.doc.features?.receive_ask_enabled !== true) return;
  const from = resolveTemplatePath('./template/common/ask.js.njk');
  const template = nunjucks.compile(
    fs.readFileSync(from, 'utf8'),
    new nunjucks.Environment(new nunjucks.FileSystemLoader(path.dirname(from)))
  );
  const text = await renderTemplate(
    template,
    { playEnabled: atom.doc.features?.play?.enabled === true },
    'template/common/ask.js.njk'
  );
  const to = path.resolve(projectDir, 'src', 'default', 'ask.js');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, text, 'utf8');
}
