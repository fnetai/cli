import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPartialEnv,
  renderPartialFile,
  renderTemplateFiles,
  renderTemplatesDir,
} from '../src/builder/common/render-template.js';

const TMP_DIRS = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('createPartialEnv & renderPartialFile (#356 Step 1)', () => {
  test('drops at most one trailing newline from included partials (LF, CRLF, empty, newline-only, no-newline) and never double-trims on cache hit', async () => {
    const root = makeTempDir('fnet-partial-nl-');
    const sub = path.join(root, 'src', 'bin');
    fs.mkdirSync(path.join(sub, 'cli'), { recursive: true });

    fs.writeFileSync(path.join(sub, 'cli', 'lf.njk'), '{# single LF #}\nfn lf() {}\n', 'utf8');
    fs.writeFileSync(path.join(sub, 'cli', 'crlf.njk'), '{# CRLF #}\nfn crlf() {}\r\n', 'utf8');
    fs.writeFileSync(path.join(sub, 'cli', 'double-lf.njk'), '{# intentional blank line #}\nfn double_lf() {}\n\n', 'utf8');
    fs.writeFileSync(path.join(sub, 'cli', 'no-nl.njk'), '{# no trailing newline #}\nfn no_nl() {}', 'utf8');
    fs.writeFileSync(path.join(sub, 'cli', 'empty.njk'), '', 'utf8');
    fs.writeFileSync(path.join(sub, 'cli', 'only-nl.njk'), '\n', 'utf8');
    fs.writeFileSync(
      path.join(sub, 'root.njk'),
      [
        'header',
        '{%- if true %}',
        '{%- include "./cli/lf.njk" %}',
        '{%- include "./cli/crlf.njk" %}',
        '{%- include "./cli/double-lf.njk" %}',
        '{%- include "./cli/double-lf.njk" %}',
        '{%- include "./cli/no-nl.njk" %}',
        '{%- include "./cli/empty.njk" %}',
        '{%- include "./cli/only-nl.njk" %}',
        '{%- endif %}',
        'footer',
        '',
      ].join('\n'),
      'utf8'
    );

    const env = createPartialEnv(root);
    const expected = [
      'header',
      'fn lf() {}',
      'fn crlf() {}',
      'fn double_lf() {}',
      '',
      'fn double_lf() {}',
      '',
      'fn no_nl() {}',
      'footer',
      '',
    ].join('\n');

    // Render twice on the same env to prove cached templates are not double-trimmed.
    expect(await renderPartialFile(path.join(sub, 'root.njk'), env, {}, 'src/bin/root.njk')).toBe(expected);
    expect(await renderPartialFile(path.join(sub, 'root.njk'), env, {}, 'src/bin/root.njk')).toBe(expected);
  });

  test('resolves relative ./ and ../ includes from the compiled template directory and blocks ../ escaping the env root', async () => {
    const outer = makeTempDir('fnet-partial-rel-');
    const root = path.join(outer, 'templates');
    const nested = path.join(root, 'src', 'bin');
    fs.mkdirSync(path.join(nested, 'cli', 'modes'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src', 'shared'), { recursive: true });

    fs.writeFileSync(path.join(outer, 'secret.njk'), 'OUTSIDE\n', 'utf8');
    fs.writeFileSync(path.join(root, 'src', 'shared', 'helper.njk'), '{# shared #}\nhelper({{ x }})\n', 'utf8');
    fs.writeFileSync(
      path.join(nested, 'cli', 'modes', 'mode.njk'),
      '{# mode #}\nmode_start\n{%- include "../../../shared/helper.njk" %}\nmode_end\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(nested, 'cli.rs.njk'),
      'top\n{%- include "./cli/modes/mode.njk" %}\nbottom\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(nested, 'escape.rs.njk'),
      'top\n{%- include "../../../secret.njk" %}\nbottom\n',
      'utf8'
    );

    const env = createPartialEnv(root);
    const out = await renderPartialFile(path.join(nested, 'cli.rs.njk'), env, { x: 42 }, 'src/bin/cli.rs.njk');
    expect(out).toBe('top\nmode_start\nhelper(42)\nmode_end\nbottom\n');

    await expect(
      renderPartialFile(path.join(nested, 'escape.rs.njk'), env, {}, 'src/bin/escape.rs.njk')
    ).rejects.toThrow(/The template src\/bin\/escape\.rs\.njk cannot be rendered:.*secret\.njk/s);
  });

  test('surfaces parse, missing, and runtime include errors inside {% if %} with failing partial name (#128)', async () => {
    const root = makeTempDir('fnet-partial-err-');
    const nested = path.join(root, 'src', 'cli');
    fs.mkdirSync(path.join(nested, 'modes'), { recursive: true });

    fs.writeFileSync(path.join(nested, 'modes', 'broken.njk'), '{# broken #}\n{% if %}\n', 'utf8');
    fs.writeFileSync(path.join(nested, 'modes', 'runtime-err.njk'), '{# runtime #}\n{{ boom() }}\n', 'utf8');
    fs.writeFileSync(
      path.join(nested, 'index.py.njk'),
      'before\n{%- if enabled %}\n{%- include "./modes/broken.njk" %}\n{%- endif %}\nafter\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(nested, 'missing.py.njk'),
      'before\n{%- if enabled %}\n{%- include "./modes/does-not-exist.njk" %}\n{%- endif %}\nafter\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(nested, 'rt.py.njk'),
      'before\n{%- if enabled %}\n{%- include "./modes/runtime-err.njk" %}\n{%- endif %}\nafter\n',
      'utf8'
    );

    const env = createPartialEnv(root);
    await expect(
      renderPartialFile(path.join(nested, 'index.py.njk'), env, { enabled: true }, 'src/cli/index.py.njk')
    ).rejects.toThrow(/The template src\/cli\/index\.py\.njk cannot be rendered:.*broken\.njk/s);

    await expect(
      renderPartialFile(path.join(nested, 'missing.py.njk'), env, { enabled: true }, 'src/cli/missing.py.njk')
    ).rejects.toThrow(/The template src\/cli\/missing\.py\.njk cannot be rendered:.*does-not-exist\.njk/s);

    await expect(
      renderPartialFile(
        path.join(nested, 'rt.py.njk'),
        env,
        { enabled: true, boom: () => { throw new Error('kaboom'); } },
        'src/cli/rt.py.njk'
      )
    ).rejects.toThrow(/The template src\/cli\/rt\.py\.njk cannot be rendered:.*kaboom/s);
  });

  test('renderTemplatesDir respects stripPartialNewline and renderTemplateFiles renders explicit file lists', async () => {
    const dir = makeTempDir('fnet-bun-dir-');
    const outDirLenient = makeTempDir('fnet-bun-dir-lenient-');
    const outDirDefault = makeTempDir('fnet-bun-dir-default-');
    const outDirFiles = makeTempDir('fnet-bun-files-');
    fs.writeFileSync(path.join(dir, 'part.njk'), '{# part #}\ninside\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'index.js.njk'), 'a\n{%- include "part.njk" %}\nb\n', 'utf8');

    // Explicit opt-out keeps standard Nunjucks behavior (trailing \n retained -> blank line before `b`).
    await renderTemplatesDir({ dir, outDir: outDirLenient, context: {}, stripPartialNewline: false });
    expect(fs.readFileSync(path.join(outDirLenient, 'index.js'), 'utf8')).toBe('a\ninside\n\nb\n');

    // Default strips one trailing newline from included partials (matching Jinja2).
    await renderTemplatesDir({ dir, outDir: outDirDefault, context: {} });
    expect(fs.readFileSync(path.join(outDirDefault, 'index.js'), 'utf8')).toBe('a\ninside\nb\n');

    // Explicit file lists use renderTemplateFiles (not renderTemplatesDir pattern arrays).
    await renderTemplateFiles({ dir, files: ['index.js.njk'], outDir: outDirFiles, context: {} });
    expect(fs.readFileSync(path.join(outDirFiles, 'index.js'), 'utf8')).toBe('a\ninside\nb\n');
  });

  test('strictUndefined rejects undefined on bare prints, dump, safe, and js* filters while allowing null; opt-out stays lenient', async () => {
    const dir = makeTempDir('fnet-strict-undef-');
    const jsFilters = [
      'jsComment',
      'jsSingleString',
      'jsScriptSingleString',
      'jsDoubleString',
      'jsTemplatePart',
      'jsTemplateString',
    ];
    const strictCases = [
      ['bare', '{{ missing }}'],
      ['dump', '{{ missing | dump }}'],
      ['dump-safe', '{{ missing | dump | safe }}'],
      ['safe', '{{ missing | safe }}'],
      ...jsFilters.map((f) => [f, `{{ missing | ${f} }}`]),
    ];

    const strictEnv = createPartialEnv(dir);
    for (const [label, tpl] of strictCases) {
      const file = path.join(dir, `strict-${label}.njk`);
      fs.writeFileSync(file, tpl, 'utf8');
      await expect(renderPartialFile(file, strictEnv, {}, label)).rejects.toThrow();
    }

    // null remains allowed across dump, safe, and all js* filters
    const nullCases = [
      ['dump-safe', '{{ val | dump | safe }}', 'null'],
      ['safe', '{{ val | safe }}', ''],
      ['jsComment', '{{ val | jsComment }}', ''],
      ['jsSingleString', '{{ val | jsSingleString }}', "''"],
      ['jsScriptSingleString', '{{ val | jsScriptSingleString }}', "''"],
      ['jsDoubleString', '{{ val | jsDoubleString }}', '""'],
      ['jsTemplatePart', '{{ val | jsTemplatePart }}', ''],
      ['jsTemplateString', '{{ val | jsTemplateString }}', '``'],
    ];
    for (const [label, tpl, expected] of nullCases) {
      const file = path.join(dir, `null-${label}.njk`);
      fs.writeFileSync(file, tpl, 'utf8');
      expect(await renderPartialFile(file, strictEnv, { val: null }, label)).toBe(expected);
    }

    // renderTemplatesDir and renderTemplateFiles default to strictUndefined: true and honor opt-out
    const singleDir = makeTempDir('fnet-strict-dir-');
    fs.writeFileSync(path.join(singleDir, 'u.js.njk'), 'const x = {{ missing | dump | safe }};\n', 'utf8');
    await expect(renderTemplatesDir({ dir: singleDir, outDir: makeTempDir('fnet-strict-dir-out1-'), context: {} })).rejects.toThrow(/dump filter received undefined/);
    await expect(renderTemplateFiles({ dir: singleDir, files: ['u.js.njk'], outDir: makeTempDir('fnet-strict-dir-out2-'), context: {} })).rejects.toThrow(/dump filter received undefined/);

    const lenientDirOut = makeTempDir('fnet-lenient-dir-out-');
    await renderTemplatesDir({ dir: singleDir, outDir: lenientDirOut, context: {}, strictUndefined: false });
    expect(fs.readFileSync(path.join(lenientDirOut, 'u.js'), 'utf8')).toBe('const x = ;\n');

    const lenientEnv = createPartialEnv(dir, { strictUndefined: false });
    for (const [label, tpl] of strictCases) {
      const file = path.join(dir, `lenient-${label}.njk`);
      fs.writeFileSync(file, tpl, 'utf8');
      expect(typeof (await renderPartialFile(file, lenientEnv, {}, label))).toBe('string');
    }
  });
});
