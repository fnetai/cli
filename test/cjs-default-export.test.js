import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const FNODE_BIN = process.env.FNODE_BIN || path.join(REPO_ROOT, 'bin', 'fnode');

function buildProject(dir, { fnodeYml, srcFile, srcCode }) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fnode.yml'), fnodeYml);
  fs.writeFileSync(path.join(dir, 'src', srcFile), srcCode);
  execFileSync('bun', [FNODE_BIN, 'build'], { cwd: dir, stdio: 'pipe' });
  return path.join(dir, '.workspace', 'bun');
}

function inspectIn(runtime, wsDir, kind) {
  const code = kind === 'cjs'
    ? `
      const m = require(${JSON.stringify(path.join(wsDir, 'dist/default/cjs/index.cjs'))});
      const out = {
        typeofMod: typeof m,
        typeofDefault: m && typeof m.default,
        defaultIsSelf: m === m?.default,
        esModule: m?.__esModule,
        ownKeys: m && (typeof m === 'object' || typeof m === 'function') ? Object.keys(m).sort() : [],
        defaultEnum: m && Object.getOwnPropertyDescriptor(m, 'default')?.enumerable,
        esModEnum: m && Object.getOwnPropertyDescriptor(m, '__esModule')?.enumerable,
        named: m?.named,
        a: m?.default?.a ?? m?.a,
        ownDefault: m?.default?.default,
      };
      if (typeof m === 'function' && !/^class\\s/.test(Function.prototype.toString.call(m))) {
        try { out.callResult = m('x'); } catch (e) { out.callErr = e.message; }
      }
      if (m && typeof m.default === 'function' && !/^class\\s/.test(Function.prototype.toString.call(m.default))) {
        try { out.defCallResult = m.default('x'); } catch (e) { out.defCallErr = e.message; }
      }
      Promise.resolve(out.callResult).then((cr) =>
        Promise.resolve(out.defCallResult).then((dcr) => {
          out.callResult = cr;
          out.defCallResult = dcr;
          if (typeof m === 'function' && /^class\\s/.test(Function.prototype.toString.call(m))) {
            out.ctorVal = new m('x').v;
          }
          if (m && typeof m.default === 'function' && /^class\\s/.test(Function.prototype.toString.call(m.default))) {
            out.defCtorVal = new m.default('x').v;
          }
          console.log(JSON.stringify(out));
        })
      );
    `
    : `
      import(${JSON.stringify(path.join(wsDir, 'dist/default/esm/index.js'))}).then((m) => {
        console.log(JSON.stringify({
          typeofDefault: typeof m.default,
          named: m.named,
          keys: Object.keys(m).sort(),
        }));
      });
    `;
  const out = execFileSync(runtime, ['-e', code], { cwd: wsDir, encoding: 'utf8' }).trim();
  return JSON.parse(out);
}

const ROWS = [
  {
    name: 'function',
    fnodeYml: 'name: t-fn\nfeatures:\n  app: false\n  cli: false\n  cjs: true\n',
    srcFile: 'index.js',
    srcCode: 'export default function greet(x) { return "hi " + x; }\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('function');
      expect(r.defaultIsSelf).toBe(true);
      expect(r.esModule).toBe(true);
      expect(r.defaultEnum).toBe(false);
      expect(r.esModEnum).toBe(false);
      expect(r.ownKeys).toEqual([]);
      expect(r.callResult).toBe('hi x');
      expect(r.defCallResult).toBe('hi x');
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('function');
      expect(r.keys).toEqual(['default']);
    },
  },
  {
    name: 'async function',
    fnodeYml: 'name: t-async\nfeatures:\n  app: false\n  cli: false\n  cjs: true\n',
    srcFile: 'index.js',
    srcCode: 'export default async function greet(x) { return "async " + x; }\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('function');
      expect(r.defaultIsSelf).toBe(true);
      expect(r.esModule).toBe(true);
      expect(r.defaultEnum).toBe(false);
      expect(r.esModEnum).toBe(false);
      expect(r.callResult).toBe('async x');
      expect(r.defCallResult).toBe('async x');
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('function');
      expect(r.keys).toEqual(['default']);
    },
  },
  {
    name: 'class',
    fnodeYml: 'name: t-cls\nfeatures:\n  app: false\n  cli: false\n  cjs: true\n',
    srcFile: 'index.js',
    srcCode: 'export default class Box { constructor(v) { this.v = "box:" + v; } }\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('function');
      expect(r.defaultIsSelf).toBe(true);
      expect(r.esModule).toBe(true);
      expect(r.defaultEnum).toBe(false);
      expect(r.esModEnum).toBe(false);
      expect(r.ctorVal).toBe('box:x');
      expect(r.defCtorVal).toBe('box:x');
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('function');
      expect(r.keys).toEqual(['default']);
    },
  },
  {
    name: 'default + named',
    fnodeYml: 'name: t-def-named\nfeatures:\n  app: false\n  cli: false\n  cjs: true\n',
    srcFile: 'index.js',
    srcCode: 'export const named = 42;\nexport default function greet(x) { return "dn " + x; }\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('object');
      expect(r.typeofDefault).toBe('function');
      expect(r.named).toBe(42);
      expect(r.defCallResult).toBe('dn x');
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('function');
      expect(r.named).toBe(42);
      expect(r.keys).toEqual(['default', 'named']);
    },
  },
  {
    name: 'object default',
    fnodeYml: 'name: t-obj\nfeatures:\n  app: false\n  cli: false\n  cjs: true\n',
    srcFile: 'index.js',
    srcCode: 'export default { a: 7 };\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('object');
      expect(r.typeofDefault).toBe('object');
      expect(r.a).toBe(7);
      expect(r.esModule).toBe(true);
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('object');
      expect(r.keys).toEqual(['default']);
    },
  },
  {
    name: 'named only',
    directBunBuild: true,
    srcFile: 'index.js',
    srcCode: 'export const named = 99;\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('object');
      expect(r.typeofDefault).toBe('undefined');
      expect(r.named).toBe(99);
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('undefined');
      expect(r.named).toBe(99);
      expect(r.keys).toEqual(['named']);
    },
  },
  {
    name: 'function with own default',
    fnodeYml: 'name: t-own-def\nfeatures:\n  app: false\n  cli: false\n  cjs: true\n',
    srcFile: 'index.js',
    srcCode: 'function greet(x) { return "own " + x; }\ngreet.default = "kept";\nexport default greet;\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('object');
      expect(r.typeofDefault).toBe('function');
      expect(r.ownDefault).toBe('kept');
      expect(r.defCallResult).toBe('own x');
    },
    checkEsm(r) {
      expect(r.typeofDefault).toBe('function');
      expect(r.keys).toEqual(['default']);
    },
  },
  {
    name: 'CommonJS source',
    fnodeYml: 'name: t-cjs-src\nfeatures:\n  app: false\n  cli: false\n  project:\n    format: cjs\n',
    srcFile: 'index.js',
    srcCode: 'module.exports = function greet(x) { return "cjs " + x; };\n',
    checkCjs(r) {
      expect(r.typeofMod).toBe('function');
      expect(r.defaultIsSelf).toBe(true);
      expect(r.esModule).toBe(true);
      expect(r.defaultEnum).toBe(false);
      expect(r.esModEnum).toBe(false);
      expect(r.callResult).toBe('cjs x');
      expect(r.defCallResult).toBe('cjs x');
    },
    checkEsm(r) {
      // engine.js wraps CJS module.exports in { default: fn }; ESM is untouched by the CJS footer
      expect(r.typeofDefault).toBe('object');
      expect(r.keys).toEqual(['default']);
    },
  },
];

describe('defaultCjs default-only function export unwrap', () => {
  for (const row of ROWS) {
    test(`row "${row.name}" matches expected require() and import shapes on node and bun`, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-cjs-shape-'));
      try {
        let wsDir;
        if (row.directBunBuild) {
          // fnode always re-exports `default`, so verify the footer leaves named-only exports untouched directly.
          const footerSrc = fs.readFileSync(path.join(REPO_ROOT, 'template/fnode/bun/build/cjs-default-export.js.njk'), 'utf8');
          const footer = new Function(`${footerSrc.replace(/^\{#[\s\S]*?-#\}/, '')}\nreturn DEFAULT_CJS_FOOTER;`)();
          const entry = path.join(tmp, 'src', row.srcFile);
          fs.mkdirSync(path.dirname(entry), { recursive: true });
          fs.writeFileSync(entry, row.srcCode);
          await Bun.build({ entrypoints: [entry], outdir: path.join(tmp, 'dist/default/esm'), format: 'esm', sourcemap: 'external' });
          await Bun.build({ entrypoints: [entry], outdir: path.join(tmp, 'dist/default/cjs'), format: 'cjs', sourcemap: 'external', naming: '[dir]/[name].cjs', footer });
          wsDir = tmp;
        } else {
          wsDir = buildProject(tmp, row);
        }
        for (const rt of ['node', 'bun']) {
          row.checkCjs(inspectIn(rt, wsDir, 'cjs'));
          row.checkEsm(inspectIn(rt, wsDir, 'esm'));
        }
        const cjsText = fs.readFileSync(path.join(wsDir, 'dist/default/cjs/index.cjs'), 'utf8');
        const footerIdx = cjsText.indexOf('var e=module.exports');
        const debugIdx = cjsText.indexOf('//# debugId=');
        if (footerIdx !== -1 && debugIdx !== -1) {
          expect(footerIdx).toBeLessThan(debugIdx);
        }
        expect(fs.existsSync(path.join(wsDir, 'dist/default/cjs/index.cjs.map'))).toBe(true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }, 30_000);
  }
});
