import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nunjucks from 'nunjucks';
import {
  jsComment,
  jsSingleString,
  jsScriptSingleString,
  jsDoubleString,
  jsTemplatePart,
  jsTemplateString,
  registerJsEscapeFilters,
} from '../src/builder/common/js-escape.js';
import { normalizeCliServes } from '../src/builder/common/cli-serves.js';

const CLI_ROOT = path.resolve(import.meta.dir, '..');
const FNET_CLI = path.join(CLI_ROOT, 'src', 'fnet-cli', 'index.js');

const HAZARD_STRINGS = [
  '',
  'plain-key',
  '/main/step_1',
  'a\nfn evil() {}',
  'a\r\nthrow new Error("pwn")',
  "it's\\",
  'a{b}"c',
  'x{y}"z',
  'back`tick',
  'interp ${process.exit(1)} end',
  '{process.exit(1)}',
  '{leading-brace',
  'escaped \\${1+1} and \\` and \\" and \\\'',
  'double\\\\backslash\\\\"quote\\\\\'single',
  'line\u2028sep\u2029para',
  'ctrl\x00\x07\x08\x0b\x0c\x1b\x1f',
  'html <tag attr="v" & \'q\'> </script>',
  'emoji 😀 and unicode üğşçöı日本語',
  'lone surrogate \uD800 and \uDFFF',
  "'''\"\"\"```\\\\\\$$${{{}}}",
];

const NO_RAW_LINE_TERMINATORS = /[\r\n\u2028\u2029]/;

describe('src/builder/common/js-escape.js (#377)', () => {
  test('jsComment keeps all line terminators inside a single-line // comment', () => {
    for (const s of HAZARD_STRINGS) {
      const escaped = jsComment(s);
      expect(NO_RAW_LINE_TERMINATORS.test(escaped)).toBe(false);
      // Must parse cleanly as a single-line comment with zero code breakout
      const fn = new Function(`// ${escaped}\nreturn 42;`);
      expect(fn()).toBe(42);
    }
    expect(jsComment(null)).toBe('');
    expect(jsComment(undefined)).toBe('');
    expect(jsComment('a\nb\rc\u2028d\u2029e')).toBe('a\\nb\\rc\\u2028d\\u2029e');
  });

  test('jsSingleString / jsDoubleString / jsTemplateString round-trip via eval across hazard strings and randomized fuzz', () => {
    const alphabet = [
      'a', '1', '/', '_', '-', ' ',
      "'", '"', '`', '\\', '$', '{', '}',
      '\n', '\r', '\t', '\b', '\f', '\0', '\x1f',
      '\u2028', '\u2029', '&', '<', '>', '😀',
    ];
    // Deterministic PRNG (LCG) for reproducible fuzzing
    let seed = 0x5eed1234;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const corpus = [...HAZARD_STRINGS];
    for (let i = 0; i < 200; i++) {
      const len = (next() % 24) + 1;
      let s = '';
      for (let j = 0; j < len; j++) {
        s += alphabet[next() % alphabet.length];
      }
      corpus.push(s);
    }

    for (const s of corpus) {
      const single = jsSingleString(s);
      const dbl = jsDoubleString(s);
      const tmpl = jsTemplateString(s);

      expect(single.startsWith("'") && single.endsWith("'")).toBe(true);
      expect(dbl.startsWith('"') && dbl.endsWith('"')).toBe(true);
      expect(tmpl.startsWith('`') && tmpl.endsWith('`')).toBe(true);

      expect(NO_RAW_LINE_TERMINATORS.test(single)).toBe(false);
      expect(NO_RAW_LINE_TERMINATORS.test(dbl)).toBe(false);
      expect(NO_RAW_LINE_TERMINATORS.test(tmpl)).toBe(false);

      expect(eval(single)).toBe(s);
      expect(eval(dbl)).toBe(s);
      expect(eval(tmpl)).toBe(s);
      expect(eval('`pre ' + jsTemplatePart(s) + ' post`')).toBe('pre ' + s + ' post');
      // N1: even when surrounding template text ends with `$`, a leading `{` cannot form `${`
      expect(eval('`$' + jsTemplatePart(s) + '`')).toBe('$' + s);
    }

    // Normal keys stay byte-identical to raw single/double/backtick quotes
    expect(jsSingleString('/main/hello_1')).toBe("'/main/hello_1'");
    expect(jsDoubleString('GET')).toBe('"GET"');
    expect(jsTemplateString("Scheduled task '/main/hello' failed:")).toBe(
      "`Scheduled task '/main/hello' failed:`"
    );

    // Nullish values coerce cleanly to empty string literal
    expect(jsSingleString(undefined)).toBe("''");
    expect(jsDoubleString(undefined)).toBe('""');
    expect(jsTemplateString(undefined)).toBe('``');
  });

  test('registerJsEscapeFilters prevents autoescape HTML corruption in Nunjucks', () => {
    const env = registerJsEscapeFilters(new nunjucks.Environment(null, { autoescape: true }));
    const ctx = {
      key: `a\nfn evil() {} "it's\\" <tag>& \${1+1}`,
    };
    const rendered = env.renderString(
      [
        '// {{ key | jsComment }}',
        'const a = {{ key | jsSingleString }};',
        'const b = {{ key | jsDoubleString }};',
        'const c = {{ key | jsTemplateString }};',
        'const d = `x {{ key | jsTemplatePart }} y`;',
        'return [a, b, c, d];',
      ].join('\n'),
      ctx
    );
    expect(rendered).not.toContain('&quot;');
    expect(rendered).not.toContain('&#39;');
    expect(rendered).not.toContain('&amp;');
    expect(rendered).not.toContain('&lt;');
    const out = new Function(rendered)();
    expect(out).toEqual([ctx.key, ctx.key, ctx.key, `x ${ctx.key} y`]);
  });

  test('Bun flow build, JS parse, and step-key round-trip across hazard keys (#377)', async () => {
    const hazardCases = [
      { label: 'newline-injection', key: 'a\nfn evil() {}' },
      { label: 'single-quote-backslash', key: "it's\\" },
      { label: 'braces-and-double-quote', key: 'a{b}"c' },
      { label: 'backtick-and-template-interp', key: 'x`y${1+1}z' },
      { label: 'cr-ls-ps', key: 'cr\rls\u2028ps\u2029end' },
    ];

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-377-fuzz-'));
    try {
      for (const hc of hazardCases) {
        const dir = path.join(root, hc.label);
        fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'fnet.yml'),
          `name: hazard-${hc.label}\nfeatures:\n  runtime:\n    type: bun\n  print_steps: false\n`
        );

        const flowsDoc = {
          main: {
            params: {
              [hc.key]: { default: 'ok' },
            },
            steps: [
              {
                [hc.key]: {
                  try: {
                    steps: [
                      {
                        [hc.key + '_inner']: {
                          assign: [
                            { out: 'e::"ran:" + v.$params[' + JSON.stringify(hc.key) + ']' },
                          ],
                          return: 'v::out',
                        },
                      },
                    ],
                  },
                  except: {
                    return: 'err',
                  },
                },
              },
            ],
          },
        };
        fs.writeFileSync(path.join(dir, 'fnet', 'flows.yaml'), Bun.YAML.stringify(flowsDoc));

        const build = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
          cwd: dir,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if (build.exitCode !== 0) {
          throw new Error(
            `fnet build failed for ${hc.label}:\nSTDOUT:\n${build.stdout.toString()}\nSTDERR:\n${build.stderr.toString()}`
          );
        }

        // Verify every generated JS file under .workspace/src/ parses cleanly via Bun.Transpiler
        const srcDir = path.join(dir, '.workspace', 'src');
        const jsFiles = [];
        const walk = (d) => {
          for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) jsFiles.push(full);
          }
        };
        walk(srcDir);
        expect(jsFiles.length).toBeGreaterThan(0);

        const transpiler = new Bun.Transpiler({ loader: 'js' });
        for (const jf of jsFiles) {
          const code = fs.readFileSync(jf, 'utf8');
          // Throws SyntaxError if any comment breakout or broken string literal exists
          transpiler.transformSync(code);
        }

        // Link CLI_ROOT/node_modules so .workspace/src/core/object.js resolves dot-prop offline
        fs.symlinkSync(
          path.join(CLI_ROOT, 'node_modules'),
          path.join(dir, '.workspace', 'node_modules'),
          'junction'
        );

        // Dynamically import generated Engine, run flow, and verify step key + param round-trip
        const { default: Engine } = await import(
          path.join(srcDir, 'default', 'index.js') + `?t=${Date.now()}-${hc.label}`
        );
        const seenSteps = [];
        const engine = new Engine({ step: (k) => seenSteps.push(k) });
        const res = await engine.run({ [hc.key]: 'hello' });
        expect(res).toBe('ran:hello');
        expect(seenSteps).toContain(`/main/${hc.key}`);
        expect(seenSteps).toContain(`/main/${hc.key}/try/${hc.key}_inner`);
      }

      // Exercise schedule:, modules:, wait:/signal:, and MCP CLI tool description/name/path escaping
      const richDir = path.join(root, 'rich-templates');
      fs.mkdirSync(path.join(richDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(richDir, 'fnet.yml'),
        Bun.YAML.stringify({
          name: 'hazard-rich',
          title: "Bob's `Flow` ${1+1}\nLine2",
          description: "Desc with `backticks`, ${process.exit(1)}, 'single', \"double\" and \\backslash\nline2",
          features: {
            runtime: { type: 'bun' },
            cli: {
              enabled: true,
              http: { enabled: true, path: "my'path\\x" },
              mcp: {
                enabled: true,
                path: "mcp'path\\x",
                tool: {
                  name: 'tool"name\\x',
                  description: 'Tool `desc` ${1+1} "q" \'s\' \n line2',
                },
              },
            },
          },
        })
      );
      fs.writeFileSync(
        path.join(richDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            steps: [
              {
                "wait'step\\1": {
                  wait: 'go',
                  signal: 'go',
                },
              },
              {
                "sched`step${1+1}'\\": {
                  schedule: {
                    cron: '0 0 1 1 *',
                    enabled: false,
                  },
                  steps: [
                    {
                      "child\nfn evil() {}": {
                        assign: [{ ok: true }],
                      },
                    },
                  ],
                },
              },
              {
                "host'step": {
                  steps: [
                    {
                      "mod'name\\": {
                        module: true,
                        return: 'from-mod',
                      },
                    },
                  ],
                },
              },
              {
                done: { return: 'ok' },
              },
            ],
          },
        })
      );

      const richBuild = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
        cwd: richDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (richBuild.exitCode !== 0) {
        throw new Error(
          `rich fnet build failed:\nSTDOUT:\n${richBuild.stdout.toString()}\nSTDERR:\n${richBuild.stderr.toString()}`
        );
      }

      const richSrcDir = path.join(richDir, '.workspace', 'src');
      const richJsFiles = [];
      const walkRich = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walkRich(full);
          else if (entry.name.endsWith('.js')) richJsFiles.push(full);
        }
      };
      walkRich(richSrcDir);
      expect(richJsFiles.length).toBeGreaterThan(0);

      const transpiler = new Bun.Transpiler({ loader: 'js' });
      for (const jf of richJsFiles) {
        const code = fs.readFileSync(jf, 'utf8');
        transpiler.transformSync(code);
        expect(code).not.toMatch(/^fn evil\(/m);
      }
      // Also parse generated .workspace/build.js
      transpiler.transformSync(fs.readFileSync(path.join(richDir, '.workspace', 'build.js'), 'utf8'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('#380: jsScriptSingleString blocks </script> breakout and round-trips via eval', () => {
    const cases = [
      'myBundle',
      "x'</script><script>alert(1)</script>",
      '<!-- comment -->',
      "a\n'\"\\</SCRIPT>",
    ];
    for (const s of cases) {
      const lit = jsScriptSingleString(s);
      expect(lit).not.toContain('<');
      expect(lit.toLowerCase()).not.toContain('</script');
      expect(lit).not.toContain('<!--');
      expect(eval(lit)).toBe(s);
    }
    expect(jsScriptSingleString('myBundle')).toBe("'myBundle'");
  });

  test('#380: index.html bundleName, package.json fields, call: member paths with new:, and cli.port', async () => {
    // 1. cli.port validation in normalizeCliServes
    for (const badPort of ['3000; evil()', '0', '70000', 3.5, 'abc', {}]) {
      expect(() => normalizeCliServes({ port: badPort }, 'demo')).toThrow(/cli\.port must be a port number/);
    }
    const okCli = { port: '8080' };
    normalizeCliServes(okCli, 'demo');
    expect(okCli.port).toBe(8080);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-380-'));
    try {
      // 2. index.html bundleName + package.json version (YAML number), author, description, repo.url (&), license, cli scripts
      const appDir = path.join(root, 'app-pkg');
      fs.mkdirSync(path.join(appDir, 'fnet'), { recursive: true });
      const evilBundle = "x'</script><script>alert(1)</script>";
      const evilAuthor = 'Alice "A"\nBob \\ Corp';
      const evilDesc = 'Line 1\n"Quoted" \\ end';
      const repoUrl = 'https://example.com/repo?a=1&b=2';
      fs.writeFileSync(
        path.join(appDir, 'fnet.yml'),
        Bun.YAML.stringify({
          name: 'demo-380',
          bundleName: evilBundle,
          'npm::version': 2,
          'npm::author': evilAuthor,
          'npm::description': evilDesc,
          repo: { type: 'git', url: repoUrl },
          license: 'MIT "Custom"',
          features: {
            runtime: { type: 'bun' },
            app: { enabled: true, export: true, format: 'iife' },
            cli: { enabled: true, mcp: { enabled: true } },
          },
        })
      );
      fs.writeFileSync(
        path.join(appDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({ main: { steps: [{ ok: { return: 1 } }] } })
      );
      const appBuild = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
        cwd: appDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (appBuild.exitCode !== 0) {
        throw new Error(`app-pkg build failed:\n${appBuild.stderr.toString()}`);
      }
      const pkg = JSON.parse(fs.readFileSync(path.join(appDir, '.workspace', 'package.json'), 'utf8'));
      expect(pkg.version).toBe('2');
      expect(typeof pkg.version).toBe('string');
      expect(pkg.author).toBe(evilAuthor);
      expect(pkg.description).toBe(evilDesc);
      expect(pkg.repository.url).toBe(repoUrl);
      expect(pkg.license).toBe('MIT "Custom"');
      expect(pkg.scripts.cli).toContain('bun');

      const html = fs.readFileSync(path.join(appDir, '.workspace', 'src', 'app', 'index.html'), 'utf8');
      const scriptMatch = html.match(/<script>\s*(const \{ createApp \} =\s*window\[[\s\S]*?)\s*<\/script>/);
      expect(scriptMatch).toBeTruthy();
      expect(scriptMatch[1]).not.toContain('</script>');
      expect(scriptMatch[1]).toContain('\\u003c/script>');
      new Bun.Transpiler({ loader: 'js' }).transformSync(scriptMatch[1]);

      // 3. call: with new: accepts member paths (ns.inc, ns?.inc, list[0]) — built and run
      const memberDir = path.join(root, 'member-call');
      fs.mkdirSync(path.join(memberDir, 'fnet'), { recursive: true });
      fs.mkdirSync(path.join(memberDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(memberDir, 'src', 'box.js'),
        `export default class Box {
  constructor(base) {
    this.base = base;
    this.ns = { inc: (n) => this.base + n };
    this.list = [(tag) => tag + '1'];
  }
}
`
      );
      fs.writeFileSync(
        path.join(memberDir, 'fnet.yml'),
        Bun.YAML.stringify({ name: 'member-call-380', features: { runtime: { type: 'bun' }, print_steps: false } })
      );
      fs.writeFileSync(
        path.join(memberDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            steps: [
              { dot: { import: 'box', new: [100], call: 'ns.inc', args: [6], result: 'a' } },
              { opt: { import: 'box', new: [100], call: 'ns?.inc', args: [6], result: 'b' } },
              { idx: { import: 'box', new: [0], call: 'list[0]', args: ['L'], result: 'c' } },
              { done: { return: { a: 'v::a', b: 'v::b', c: 'v::c' } } },
            ],
          },
        })
      );
      const memberBuild = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
        cwd: memberDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      if (memberBuild.exitCode !== 0) {
        throw new Error(`member-call build failed:\n${memberBuild.stderr.toString()}`);
      }
      fs.symlinkSync(
        path.join(CLI_ROOT, 'node_modules'),
        path.join(memberDir, '.workspace', 'node_modules'),
        'junction'
      );
      const { default: MemberEngine } = await import(
        path.join(memberDir, '.workspace', 'src', 'default', 'index.js') + `?t=${Date.now()}`
      );
      const memberRes = await new MemberEngine().run();
      expect(memberRes).toEqual({ a: 106, b: 106, c: 'L1' });

      // 4. call: with new: rejects invalid/injectable method names and tells what IS allowed
      for (const badMethod of ['add; process.exit(1)', '#priv', 'a["b"]']) {
        const badCallDir = path.join(root, `bad-call-${badMethod.length}-${Math.random().toString(36).slice(2, 6)}`);
        fs.mkdirSync(path.join(badCallDir, 'fnet'), { recursive: true });
        fs.mkdirSync(path.join(badCallDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(badCallDir, 'src', 'box.js'), 'export default class Box { add(x) { return x + 1; } }\n');
        fs.writeFileSync(
          path.join(badCallDir, 'fnet.yml'),
          Bun.YAML.stringify({ name: 'bad-call-380', features: { runtime: { type: 'bun' } } })
        );
        fs.writeFileSync(
          path.join(badCallDir, 'fnet', 'flows.yaml'),
          Bun.YAML.stringify({
            main: {
              steps: [
                {
                  bad: {
                    import: 'box',
                    new: [],
                    call: badMethod,
                  },
                },
              ],
            },
          })
        );
        const badCallBuild = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
          cwd: badCallDir,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        expect(badCallBuild.exitCode).not.toBe(0);
        const out = badCallBuild.stderr.toString() + badCallBuild.stdout.toString();
        expect(out).toContain('invalid method name');
        expect(out).toContain('ns.inc');
      }

      // 5. Legacy #160: call: use:e::Map + new: (without import:) still warns and builds
      const legacyDir = path.join(root, 'legacy-use-new');
      fs.mkdirSync(path.join(legacyDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, 'fnet.yml'),
        Bun.YAML.stringify({ name: 'legacy-use-380', features: { runtime: { type: 'bun' } } })
      );
      fs.writeFileSync(
        path.join(legacyDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            steps: [
              {
                s: {
                  call: 'use:e::Map',
                  new: [],
                },
              },
            ],
          },
        })
      );
      const legacyBuild = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
        cwd: legacyDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(legacyBuild.exitCode).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('#383: Bun params with backslashes round-trip into v[key] while dotted params stay nested and assign paths keep dot-prop escapes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-383-bun-'));
    try {
      // 1. Backslash params (with and without default, trailing backslash, dotted+backslash) + dotted param
      const pDir = path.join(root, 'params-bs');
      fs.mkdirSync(path.join(pDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(pDir, 'fnet.yml'),
        Bun.YAML.stringify({ name: 'params-bs-383', features: { runtime: { type: 'bun' }, print_steps: false } })
      );
      fs.writeFileSync(
        path.join(pDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            params: [
              'a\\b',
              { 'c\\d': 'def_cd' },
              { "it's\\": 'def_tail' },
              { 'nested.x\\y': 'def_n' },
              { 'dot.key': 'def_dot' },
            ],
            steps: [
              {
                done: {
                  return:
                    'e::({ ab: v["a\\\\b"] ?? null, ab_mangled: v["ab"] ?? null, cd: v["c\\\\d"] ?? null, cd_mangled: v["cd"] ?? null, tail: v["it\'s\\\\"] ?? null, nested: v.nested, dot: v.dot, dotKey: v.dot?.key ?? null })',
                },
              },
            ],
          },
        })
      );
      const b1 = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], { cwd: pDir, stdout: 'pipe', stderr: 'pipe' });
      expect(b1.exitCode).toBe(0);
      fs.symlinkSync(path.join(CLI_ROOT, 'node_modules'), path.join(pDir, '.workspace', 'node_modules'), 'junction');
      const { default: Engine1 } = await import(path.join(pDir, '.workspace', 'src', 'default', 'index.js') + `?t=${Date.now()}-1`);

      const r1 = await new Engine1().run({ 'a\\b': 11, 'c\\d': 33, "it's\\": 44, 'nested.x\\y': 55, 'dot.key': 66 });
      expect(r1).toEqual({
        ab: 11,
        ab_mangled: null,
        cd: 33,
        cd_mangled: null,
        tail: 44,
        nested: { 'x\\y': 55 },
        dot: { key: 66 },
        dotKey: 66,
      });

      const r1Def = await new Engine1().run({});
      expect(r1Def).toEqual({
        ab: null,
        ab_mangled: null,
        cd: 'def_cd',
        cd_mangled: null,
        tail: 'def_tail',
        nested: { 'x\\y': 'def_n' },
        dot: { key: 'def_dot' },
        dotKey: 'def_dot',
      });

      // 2. assign: paths preserve dot-prop v10 escape semantics (\., \\, \b, trailing \, \[0\])
      const aDir = path.join(root, 'assign-paths');
      fs.mkdirSync(path.join(aDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(aDir, 'fnet.yml'),
        Bun.YAML.stringify({ name: 'assign-paths-383', features: { runtime: { type: 'bun' }, print_steps: false } })
      );
      fs.writeFileSync(
        path.join(aDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            steps: [
              {
                s1: {
                  assign: [
                    { 'o1.a\\.b': 1 },
                    { 'o2.a\\\\b': 2 },
                    { 'o3.a\\b': 3 },
                    { 'o4.a\\': 4 },
                    { 'o5.a\\[0\\]': 5 },
                  ],
                },
              },
              {
                done: {
                  return: { o1: 'v::o1', o2: 'v::o2', o3: 'v::o3', o4: 'v::o4', o5: 'v::o5' },
                },
              },
            ],
          },
        })
      );
      const b2 = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], { cwd: aDir, stdout: 'pipe', stderr: 'pipe' });
      expect(b2.exitCode).toBe(0);
      fs.symlinkSync(path.join(CLI_ROOT, 'node_modules'), path.join(aDir, '.workspace', 'node_modules'), 'junction');
      const { default: Engine2 } = await import(path.join(aDir, '.workspace', 'src', 'default', 'index.js') + `?t=${Date.now()}-2`);
      const r2 = await new Engine2().run({});
      expect(r2).toEqual({
        o1: { 'a.b': 1 },
        o2: { 'a\\b': 2 },
        o3: { ab: 3 },
        o4: { 'a\\': 4 },
        o5: { 'a[0]': 5 },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
