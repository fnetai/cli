import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { registerJsEscapeFilters } from './js-escape.js';

const PROXY_PASSTHROUGH = new Set([
  'toJSON',
  'then',
  '__keywords',
  'constructor',
  'prototype',
  'valueOf',
  'toString',
  'inspect',
]);

const STRICT_ARRAY = Symbol('fnet.strictArray');

/**
 * Marks a closed view array so `sealStrictViews` wraps each item in a strict Proxy
 * (throwing on unknown property reads, e.g. `stepView.modules[0].typo`).
 * Arrays without this marker stay unwrapped for legacy views with optional item keys.
 */
export function markStrictArray(arr) {
  if (Array.isArray(arr)) {
    Object.defineProperty(arr, STRICT_ARRAY, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return arr;
}

function wrapStrictView(obj, viewPath, templateName) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return obj;
  const cache = new Map();
  return new Proxy(obj, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || PROXY_PASSTHROUGH.has(prop)) {
        return Reflect.get(target, prop, receiver);
      }
      if (!Object.prototype.hasOwnProperty.call(target, prop)) {
        throw new Error(`Unknown key "${String(prop)}" on ${viewPath} in template ${templateName}`);
      }
      const val = target[prop];
      if (val && typeof val === 'object') {
        if (Array.isArray(val)) {
          if (val[STRICT_ARRAY]) {
            if (!cache.has(prop)) {
              cache.set(prop, val.map((item, i) => wrapStrictView(item, `${viewPath}.${String(prop)}[${i}]`, templateName)));
            }
            return cache.get(prop);
          }
          return val;
        }
        if (!cache.has(prop)) {
          cache.set(prop, wrapStrictView(val, `${viewPath}.${String(prop)}`, templateName));
        }
        return cache.get(prop);
      }
      return val;
    },
  });
}

/**
 * Wraps every top-level context key ending in `View` (and its nested plain objects) in a
 * closed Proxy that throws on unknown property reads, naming the view, key, and template.
 * Arrays are left unwrapped so loop items with optional keys and array methods work normally.
 *
 * Caveats when writing templates against sealed `*View` objects:
 * 1. `{% for k in view.obj %}` with 1 loop variable over a plain object: use 2 variables
 *    (`{% for k, v in view.obj %}`) for plain objects.
 * 2. `view.obj.length` on a plain object throws `Unknown key "length"` unless `length` is an own key.
 * 3. Identity comparisons (`view.x == sameObject` / `===`) against an unwrapped reference to
 *    the same object evaluate to `false` because `view.x` is wrapped in a Proxy.
 * 4. `view.missing | default(...)` throws `Unknown key "missing"` before Nunjucks's `default`
 *    filter runs.
 */
export function sealStrictViews(context, templateName = '<template>') {
  if (!context || typeof context !== 'object') return context;
  let sealed = null;
  for (const key of Object.keys(context)) {
    if (!key.endsWith('View')) continue;
    const val = context[key];
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    if (sealed === null) sealed = { ...context };
    sealed[key] = wrapStrictView(val, key, templateName);
  }
  return sealed || context;
}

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
  const effectiveContext = template?.env?._strictUndefined
    ? sealStrictViews(context, name)
    : context;
  return new Promise((resolve, reject) => {
    // The callback can come more than once: an include inside an if first gives what was
    // rendered without it, then its error, both before the next timer. So every answer is
    // kept, and the first timer decides: an error if there was one, else the last text.
    let error;
    let text;
    template.render(effectiveContext, (failed, rendered) => {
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

function isAbsAnyPlatform(p) {
  return path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p);
}

/**
 * Nunjucks FileSystemLoader supporting a single directory or an ordered array of overlay
 * directories (e.g. `[flowDir, nodeDir]`).
 *
 * Key behaviors:
 * - `resolve(from, to)` returns a root-relative POSIX name so overlays search ALL `searchPaths`
 *   in order for `./` and `../` includes/imports (even when the parent came from a lower layer).
 * - Optionally drops one trailing newline from loaded partial files (matching Jinja2) so
 *   `{%- include "./rel/part.njk" %}` does not inject an extra blank line.
 * - Optional `fallbackToRoot` (used only for user `additional_template_dir` in docker deploy)
 *   falls back to root-relative lookup when a `./` or `../` include is absent beside its parent.
 */
class PartialLoader extends nunjucks.FileSystemLoader {
  constructor(dirs, { watch = false, stripPartialNewline = true, fallbackToRoot = false } = {}) {
    super(dirs, { watch });
    this._stripPartialNewline = stripPartialNewline;
    this._fallbackToRoot = fallbackToRoot;
  }

  findFile(name) {
    for (let i = 0; i < this.searchPaths.length; i++) {
      const basePath = path.resolve(this.searchPaths[i]);
      const p = path.resolve(this.searchPaths[i], name);
      if ((p === basePath || p.startsWith(basePath + path.sep)) && fs.existsSync(p) && fs.statSync(p).isFile()) {
        return p;
      }
    }
    return null;
  }

  resolve(from, to) {
    const normTo = String(to).replace(/\\/g, '/');
    let resolved;
    if (!isAbsAnyPlatform(from)) {
      const normFrom = String(from).replace(/\\/g, '/');
      const joined = path.posix.normalize(path.posix.join(path.posix.dirname(normFrom), normTo));
      resolved = (!joined.startsWith('../') && joined !== '..') ? joined : path.resolve(path.dirname(from), to);
    } else if (/^[a-zA-Z]:[\\/]/.test(from)) {
      const abs = path.win32.resolve(path.win32.dirname(from), to).replace(/\\/g, '/');
      const roots = this.searchPaths
        .map((p) => String(p).replace(/\\/g, '/').replace(/\/+$/, ''))
        .sort((a, b) => b.length - a.length);
      const root = roots.find((r) => abs.toLowerCase() === r.toLowerCase() || abs.toLowerCase().startsWith(r.toLowerCase() + '/'));
      resolved = root ? abs.slice(root.length + 1) : abs;
    } else {
      const abs = path.resolve(path.dirname(from), to);
      const roots = this.searchPaths.map((p) => path.resolve(p)).sort((a, b) => b.length - a.length);
      const root = roots.find((r) => abs === r || abs.startsWith(r + path.sep));
      resolved = root ? path.relative(root, abs).split(path.sep).join('/') : abs;
    }
    if (this._fallbackToRoot && (normTo.startsWith('./') || normTo.startsWith('../')) && !this.findFile(resolved)) {
      const fromRoot = normTo.replace(/^\.\//, '');
      if (this.findFile(fromRoot)) return fromRoot;
    }
    return resolved;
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
 * @param {Object} [opts] - Optional Nunjucks Environment options plus `stripPartialNewline`
 *   (default: true), `fallbackToRoot` (default: false), and `strictUndefined` (default: true).
 */
export function createPartialEnv(dirs, opts = {}) {
  const { stripPartialNewline = true, fallbackToRoot = false, strictUndefined = true, ...envOpts } = opts;
  const env = new nunjucks.Environment(
    new PartialLoader(dirs, { watch: false, stripPartialNewline, fallbackToRoot }),
    { ...envOpts, throwOnUndefined: envOpts.throwOnUndefined ?? strictUndefined }
  );
  env._strictUndefined = Boolean(strictUndefined);
  if (strictUndefined) {
    env.addFilter('dump', (obj, spaces) => {
      if (obj === undefined) throw new Error('dump filter received undefined value');
      return JSON.stringify(obj, null, spaces);
    });
    env.addFilter('safe', (val) => {
      if (val === undefined) throw new Error('safe filter received undefined value');
      if (val instanceof nunjucks.runtime.SafeString) return val;
      return nunjucks.runtime.markSafe(val === null ? '' : val.toString());
    });
  }
  return registerJsEscapeFilters(env, { strictUndefined });
}

/**
 * Compiles a template file with its own filesystem path so relative includes (`./`, `../`)
 * resolve from the template's directory through `PartialLoader` overlays.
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

/**
 * Resolves a single template file across an ordered overlay directory list and renders it
 * through `createPartialEnv` + `renderPartialFile`.
 */
export async function renderFromOverlay({ dirs, file, context = {}, name = file, envOpts = {} }) {
  const env = createPartialEnv(dirs, envOpts);
  const full = env.loaders[0].findFile(file);
  if (!full) {
    const searched = (Array.isArray(dirs) ? dirs : [dirs]).join(', ');
    throw new Error(`Template not found: ${file} (searched: ${searched})`);
  }
  return renderPartialFile(full, env, context, name);
}

function assertDirsExist(dir) {
  const dirs = Array.isArray(dir) ? dir : [dir];
  for (const d of dirs) {
    if (!d || !fs.existsSync(d)) {
      throw new Error(`Templates directory does not exist: ${d}`);
    }
  }
  return dirs;
}

const GLOB_META_RE = /[*?[\]{}]/;

function compileExactIgnoreMatchers(ignore) {
  if (ignore === undefined || ignore === null) return [];
  const list = Array.isArray(ignore) ? ignore : [ignore];
  const matchers = [];
  for (const raw of list) {
    if (raw === undefined || raw === null || raw === '') continue;
    const pat = String(raw).split(path.sep).join('/');
    if (pat.endsWith('/**')) {
      const prefix = pat.slice(0, -3);
      if (!prefix || GLOB_META_RE.test(prefix)) {
        throw new Error(`Unsupported ignore pattern: ${raw}`);
      }
      matchers.push((rel) => rel === prefix || rel.startsWith(prefix + '/'));
    } else if (!GLOB_META_RE.test(pat)) {
      matchers.push((rel) => rel === pat);
    } else {
      throw new Error(`Unsupported ignore pattern: ${raw}`);
    }
  }
  return matchers;
}

function isIgnored(relPosix, matchers) {
  for (const fn of matchers) {
    if (fn(relPosix)) return true;
  }
  return false;
}

/**
 * Renders an explicit list of template file names resolved through an ordered overlay
 * (`dir: string | string[]`) into `outDir`, stripping trailing `.njk` suffixes.
 * Throws on glob characters or parent-traversal names.
 */
export async function renderTemplateFiles({
  dir,
  files,
  outDir,
  context = {},
  overwriteExisting = true,
  stripPartialNewline = true,
  strictUndefined = true,
} = {}) {
  const dirs = assertDirsExist(dir);
  if (!Array.isArray(files)) {
    throw new Error('renderTemplateFiles requires an array of template file names.');
  }

  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const env = createPartialEnv(dirs, { stripPartialNewline, strictUndefined });
  const loader = env.loaders[0];
  const renderedFiles = [];

  for (const file of files) {
    const norm = String(file).split(path.sep).join('/');
    if (GLOB_META_RE.test(norm)) {
      throw new Error(`renderTemplateFiles does not accept glob patterns: ${file}`);
    }
    const clean = path.posix.normalize(norm);
    if (path.isAbsolute(file) || clean.startsWith('../') || clean === '..') {
      throw new Error(`Template path escapes template root: ${file}`);
    }

    const from = loader.findFile(clean);
    if (!from) {
      throw new Error(`Template not found: ${file}`);
    }

    const outRel = clean.replace(/\.njk$/, '');
    const to = path.resolve(outDir, outRel);
    if (!overwriteExisting && fs.existsSync(to)) {
      continue;
    }

    const text = await renderPartialFile(from, env, context, from);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text);
    renderedFiles.push({ from: clean, to: outRel });
  }

  return { files: renderedFiles };
}

/**
 * Walks a template directory (default `overwriteExisting = false`, matching
 * `@fnet/render-templates-dir`), renders all `.njk` files, and optionally copies
 * unmatched files (including symlinks to files) and empty directories.
 *
 * Unsupported `pattern` / `ignore` globs throw rather than silently doing something else.
 */
export async function renderTemplatesDir({
  dir,
  pattern,
  outDir,
  context = {},
  copyUnmatchedAlso = false,
  overwriteExisting = false,
  ignore = [],
  stripPartialNewline = true,
  fallbackToRoot = false,
  strictUndefined = true,
} = {}) {
  if (typeof dir !== 'string' || !dir) {
    throw new Error(`renderTemplatesDir requires a single directory path string (got ${Array.isArray(dir) ? 'array' : typeof dir}).`);
  }

  if (pattern !== undefined && pattern !== '**/*.njk') {
    throw new Error(
      `renderTemplatesDir only renders '**/*.njk' (got pattern: ${JSON.stringify(pattern)}); use renderTemplateFiles for explicit file lists.`
    );
  }

  const ignoreMatchers = compileExactIgnoreMatchers(ignore);
  if (!fs.existsSync(dir)) {
    throw new Error(`Templates directory does not exist: ${dir}`);
  }
  const rootDir = dir;

  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const env = createPartialEnv(rootDir, { stripPartialNewline, fallbackToRoot, strictUndefined });

  const templateFiles = [];
  const staticFiles = [];
  const dirEntries = [];

  const walk = (cur) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const relPosix = path.relative(rootDir, full).split(path.sep).join('/');
      if (isIgnored(relPosix, ignoreMatchers)) continue;

      const isSymlink = entry.isSymbolicLink();
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        // Dangling symlink
        continue;
      }

      if (stat.isDirectory()) {
        dirEntries.push(relPosix);
        if (!isSymlink) {
          walk(full);
        }
      } else if (stat.isFile()) {
        if (entry.name.endsWith('.njk')) {
          templateFiles.push(relPosix);
        } else {
          staticFiles.push(relPosix);
        }
      }
    }
  };
  walk(rootDir);

  const renderedFiles = [];
  for (const templateFile of templateFiles) {
    const templateFileOut = templateFile.replace(/\.njk$/, '');
    const to = path.resolve(outDir, templateFileOut);

    if (!overwriteExisting && fs.existsSync(to)) {
      continue;
    }

    const from = path.resolve(rootDir, templateFile);
    const rendered = await renderPartialFile(from, env, context, from);

    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, rendered);

    renderedFiles.push({ from: templateFile, to: templateFileOut });
  }

  const unmatchedFiles = [];
  if (copyUnmatchedAlso) {
    for (const rel of dirEntries) {
      const destPath = path.resolve(outDir, rel);
      if (!overwriteExisting && fs.existsSync(destPath)) {
        continue;
      }
      fs.mkdirSync(destPath, { recursive: true });
      unmatchedFiles.push({ from: rel, to: rel });
    }

    // Copy static files after rendering `.njk` files so a static `Foo` wins over `Foo.njk`,
    // matching @fnet/render-templates-dir precedence.
    for (const rel of staticFiles) {
      const sourcePath = path.resolve(rootDir, rel);
      const destPath = path.resolve(outDir, rel);
      if (!overwriteExisting && fs.existsSync(destPath)) {
        continue;
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(sourcePath, destPath);
      unmatchedFiles.push({ from: rel, to: rel });
    }
  }

  return {
    files: renderedFiles,
    unmatched: unmatchedFiles,
  };
}
