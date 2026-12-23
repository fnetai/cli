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
 * @param {Object} template - A template from `compilePartialFile` / `new nunjucks.Template`.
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
 * Nunjucks FileSystemLoader supporting a single directory or an ordered array of overlay
 * directories (e.g. `[flowDir, nodeDir]`). Optionally drops one trailing newline from loaded
 * partial files (matching Jinja2) so `{%- include "./rel/part.njk" %}` does not inject an
 * extra blank line.
 */
class PartialLoader extends nunjucks.FileSystemLoader {
  constructor(dirs, { watch = false, stripPartialNewline = true } = {}) {
    super(dirs, { watch });
    this._stripPartialNewline = stripPartialNewline;
  }

  getSource(name) {
    const source = super.getSource(name);
    if (source && this._stripPartialNewline) {
      if (source.src.endsWith('\r\n')) source.src = source.src.slice(0, -2);
      else if (source.src.endsWith('\n')) source.src = source.src.slice(0, -1);
    }
    return source;
  }
}

/**
 * Creates a Nunjucks environment backed by `PartialLoader`.
 * @param {string | string[]} dirs - Template root directory or ordered overlay directories.
 * @param {Object} [opts] - Optional Nunjucks Environment options plus `stripPartialNewline` (default: true).
 */
export function createPartialEnv(dirs, opts = {}) {
  const { stripPartialNewline = true, ...envOpts } = opts;
  return registerJsEscapeFilters(
    new nunjucks.Environment(new PartialLoader(dirs, { watch: false, stripPartialNewline }), envOpts)
  );
}

/**
 * Compiles a template file with its own filesystem path so relative includes (`./`, `../`)
 * resolve from the template's directory rather than the environment root.
 * Uses `new nunjucks.Template(...)` directly so global Nunjucks state is never touched.
 * @param {string} templatePath - Absolute path to the template file.
 * @param {Object} env - Nunjucks environment (from `createPartialEnv`).
 */
export function compilePartialFile(templatePath, env) {
  return new nunjucks.Template(fs.readFileSync(templatePath, 'utf8'), env, templatePath);
}

/**
 * Compiles and renders a template file with its own filesystem path.
 * @param {string} templatePath - Absolute path to the template file.
 * @param {Object} env - Nunjucks environment (from `createPartialEnv`).
 * @param {Object} context - What the template reads.
 * @param {string} [name] - Display name for error messages (defaults to `templatePath`).
 */
export async function renderPartialFile(templatePath, env, context, name = templatePath) {
  return renderTemplate(compilePartialFile(templatePath, env), context, name);
}

function shouldIgnoreRel(relPosix, ignore = []) {
  for (const pat of ignore) {
    if (pat.endsWith('/**')) {
      const prefix = pat.slice(0, -3);
      if (relPosix === prefix || relPosix.startsWith(prefix + '/')) return true;
    } else if (relPosix === pat) {
      return true;
    }
  }
  return false;
}

/**
 * Renders templates from a directory (or explicit `pattern` list) into `outDir`, stripping
 * trailing `.njk` suffixes and optionally copying non-`.njk` files verbatim.
 * Replaces both legacy `renderTemplatesDir` and `@fnet/render-templates-dir` through the
 * single `createPartialEnv` + `renderPartialFile` door.
 */
export async function renderDirWithPartialEnv({
  pattern,
  dir,
  outDir,
  context,
  copyUnmatchedAlso = false,
  overwriteExisting = true,
  ignore = [],
  stripPartialNewline = false,
}) {
  const dirs = Array.isArray(dir) ? dir : [dir];
  const env = createPartialEnv(dirs, { stripPartialNewline });
  const files = [];

  if (Array.isArray(pattern)) {
    for (const file of pattern) {
      const from = path.resolve(dirs[0], file);
      const text = await renderPartialFile(from, env, context, from);
      const to = path.resolve(outDir, file.replace(/\.njk$/, ''));
      if (!overwriteExisting && fs.existsSync(to)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, text);
      files.push({ from, to });
    }
    return { files };
  }

  const rootDir = dirs[0];
  const walk = async (cur) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const from = path.join(cur, entry.name);
      const relPosix = path.relative(rootDir, from).split(path.sep).join('/');
      if (shouldIgnoreRel(relPosix, ignore)) continue;
      if (entry.isDirectory()) {
        await walk(from);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.njk')) {
          const to = path.resolve(outDir, relPosix.replace(/\.njk$/, ''));
          if (!overwriteExisting && fs.existsSync(to)) continue;
          const text = await renderPartialFile(from, env, context, from);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.writeFileSync(to, text);
          files.push({ from, to });
        } else if (copyUnmatchedAlso) {
          const to = path.resolve(outDir, relPosix);
          if (!overwriteExisting && fs.existsSync(to)) continue;
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.copyFileSync(from, to);
          files.push({ from, to });
        }
      }
    }
  };
  await walk(rootDir);
  return { files };
}

export { renderDirWithPartialEnv as renderTemplatesDir };
