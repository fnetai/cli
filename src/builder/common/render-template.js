import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { registerJsEscapeFilters } from './js-escape.js';

/**
 * Renders a compiled nunjucks template and gives back its text, or throws the error of the
 * template where it happened (fnetai/cli#128).
 *
 * A synchronous render() of a template that includes a broken one gives null and throws the
 * error later, outside the build: the build went on with an empty file and ended without a
 * word. The callback of render() gets the error.
 * @param {Object} template - A template from nunjucks.compile.
 * @param {Object} context - What the template reads.
 * @param {string} name - The template, as the error names it.
 */
export function renderTemplate(template, context, name) {
  return new Promise((resolve, reject) => {
    // The callback can come more than once: an include inside an if first gives what was
    // rendered without it, then its error, both before the next timer. So every answer is
    // kept, and the first timer decides: an error if there was one, else the last text.
    let error;
    let text;
    template.render(context, (failed, rendered) => {
      if (failed) error = error || failed;
      else text = rendered;
    });
    setTimeout(() => {
      // nunjucks starts the message with "(unknown path)" for a template compiled without one;
      // the template is named here already.
      if (error) reject(new Error(`The template ${name} cannot be rendered: ${String(error.message).replace(/^\(unknown path\)\s*/, '')}`, { cause: error }));
      else if (typeof text !== 'string') reject(new Error(`The template ${name} rendered nothing.`));
      else resolve(text);
    }, 0);
  });
}

/**
 * Nunjucks FileSystemLoader that drops one trailing newline from loaded partial files
 * (matching Jinja2) so `{%- include "./rel/part.njk" %}` does not inject an extra blank line.
 * Note: `getSource` also runs for `import` and `extends` — harmless for macro files, but an
 * `extends` base template loaded through this loader will lose its trailing newline.
 */
class PartialLoader extends nunjucks.FileSystemLoader {
  getSource(name) {
    const source = super.getSource(name);
    if (source) {
      if (source.src.endsWith('\r\n')) source.src = source.src.slice(0, -2);
      else if (source.src.endsWith('\n')) source.src = source.src.slice(0, -1);
    }
    return source;
  }
}

/**
 * Creates a Nunjucks environment backed by `PartialLoader` for runtime templates that
 * compose via relative `{%- include "./..." %}` partials.
 * @param {string} dir - Template root directory.
 * @param {Object} [opts] - Optional Nunjucks Environment options.
 */
export function createPartialEnv(dir, opts = {}) {
  return registerJsEscapeFilters(new nunjucks.Environment(new PartialLoader(dir, { watch: false }), opts));
}

/**
 * Compiles and renders a template file with its own filesystem path so relative includes
 * (`./`, `../`) resolve from the template's directory rather than the environment root.
 * Uses `new nunjucks.Template(...)` directly so global Nunjucks state is never touched.
 * @param {string} templatePath - Absolute path to the template file.
 * @param {Object} env - Nunjucks environment (from `createPartialEnv`).
 * @param {Object} context - What the template reads.
 * @param {string} [name] - Display name for error messages (defaults to `templatePath`).
 */
export async function renderPartialFile(templatePath, env, context, name = templatePath) {
  const template = new nunjucks.Template(fs.readFileSync(templatePath, 'utf8'), env, templatePath);
  return renderTemplate(template, context, name);
}

/**
 * Renders the templates of a folder that match the patterns into a folder of the same layout,
 * each file without its .njk, as @fnet/render-templates-dir does, with the errors of
 * renderTemplate.
 * @param {Object} options
 * @param {string[]} options.pattern - Files to render, relative to dir (no globs: names).
 * @param {string} options.dir - The folder of the templates.
 * @param {string} options.outDir - Where the rendered files go.
 * @param {Object} options.context - What the templates read.
 */
export async function renderTemplatesDir({ pattern, dir, outDir, context }) {
  const env = registerJsEscapeFilters(nunjucks.configure(dir, { watch: false }));
  const files = [];
  for (const file of pattern) {
    const from = path.resolve(dir, file);
    // Compiled without its path, as the library did: an include is found from dir.
    const template = nunjucks.compile(fs.readFileSync(from, 'utf8'), env);
    const text = await renderTemplate(template, context, from);
    const to = path.resolve(outDir, file.replace(/\.njk$/, ''));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text);
    files.push({ from, to });
  }
  return { files };
}
