import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkRepoNodeModules, unlinkRepoNodeModules } from './helpers/bun-workspace.js';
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
        const srcDir = path.join(dir, '.workspace', 'bun', 'src');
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
          path.join(dir, '.workspace', 'bun', 'node_modules'),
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

      const richSrcDir = path.join(richDir, '.workspace', 'bun', 'src');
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
      transpiler.transformSync(fs.readFileSync(path.join(richDir, '.workspace', 'bun', 'build.js'), 'utf8'));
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
      const pkg = JSON.parse(fs.readFileSync(path.join(appDir, '.workspace', 'bun', 'package.json'), 'utf8'));
      expect(pkg.version).toBe('2');
      expect(typeof pkg.version).toBe('string');
      expect(pkg.author).toBe(evilAuthor);
      expect(pkg.description).toBe(evilDesc);
      expect(pkg.repository.url).toBe(repoUrl);
      expect(pkg.license).toBe('MIT "Custom"');
      expect(pkg.scripts.cli).toContain('bun');

      const html = fs.readFileSync(path.join(appDir, '.workspace', 'bun', 'src', 'app', 'index.html'), 'utf8');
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
      linkRepoNodeModules(path.join(memberDir, '.workspace', 'bun'));
      const { default: MemberEngine } = await import(
        path.join(memberDir, '.workspace', 'bun', 'src', 'default', 'index.js') + `?t=${Date.now()}`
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
      unlinkRepoNodeModules(path.join(root, 'member-call', '.workspace', 'bun'));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('#383: dot-prop params/assign path semantics and build-time plain-backslash warning', async () => {
    const { findPlainBackslashEscape } = await import(path.join(CLI_ROOT, 'src/builder/common/report.js'));

    // Unit checks for findPlainBackslashEscape (including astral/multi-unit code points)
    expect(findPlainBackslashEscape('a\\b')).toEqual({ seq: '\\b', char: 'b' });
    expect(findPlainBackslashEscape('nested.x\\y')).toEqual({ seq: '\\y', char: 'y' });
    expect(findPlainBackslashEscape('é\\😀')).toEqual({ seq: '\\😀', char: '😀' });
    expect(findPlainBackslashEscape('u\\\\v')).toBeNull();
    expect(findPlainBackslashEscape('x\\.y')).toBeNull();
    expect(findPlainBackslashEscape('a\\[0\\]')).toBeNull();
    expect(findPlainBackslashEscape("it's\\")).toBeNull();
    expect(findPlainBackslashEscape('plain.key')).toBeNull();

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-383-bun-'));
    try {
      // 1. Plain backslash in params & assign triggers build-time warning with clear suggestion
      const warnDir = path.join(root, 'warn-plain-bs');
      fs.mkdirSync(path.join(warnDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(warnDir, 'fnet.yml'),
        Bun.YAML.stringify({ name: 'warn-bs-383', features: { runtime: { type: 'bun' }, print_steps: false } })
      );
      fs.writeFileSync(
        path.join(warnDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            params: ['a\\b', { 'nested.x\\y': 'def' }],
            steps: [
              {
                s1: {
                  assign: [{ 'p\\q': 1 }],
                  return: 'e::({ ab: v.ab, nested: v.nested, pq: v.pq })',
                },
              },
            ],
          },
        })
      );
      const wb = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], { cwd: warnDir, stdout: 'pipe', stderr: 'pipe' });
      expect(wb.exitCode).toBe(0);
      const warnText = wb.stderr.toString() + wb.stdout.toString();
      expect(warnText).toContain('key "a\\b" — in a path "\\b" means "b"; write "a\\\\b" for a literal backslash.');
      expect(warnText).toContain('key "nested.x\\y" — in a path "\\y" means "y"; write "nested.x\\\\y" for a literal backslash.');
      expect(warnText).toContain('Step /main/s1: key "p\\q" — in a path "\\q" means "q"; write "p\\\\q" for a literal backslash.');

      // 2. Properly escaped dot-prop paths (x\.y, u\\v, a\[0\], trailing \) emit ZERO backslash warnings and preserve Bun semantics
      const cleanDir = path.join(root, 'clean-escaped');
      fs.mkdirSync(path.join(cleanDir, 'fnet'), { recursive: true });
      fs.writeFileSync(
        path.join(cleanDir, 'fnet.yml'),
        Bun.YAML.stringify({ name: 'clean-bs-383', features: { runtime: { type: 'bun' }, print_steps: false } })
      );
      fs.writeFileSync(
        path.join(cleanDir, 'fnet', 'flows.yaml'),
        Bun.YAML.stringify({
          main: {
            params: ['x\\.y', 'u\\\\v', { 'a\\[0\\]': 'def_arr' }],
            steps: [
              {
                s1: {
                  assign: [
                    { 'o1.a\\.b': 1 },
                    { 'o2.a\\\\b': 2 },
                    { 'o4.a\\': 4 },
                    { 'o5.a\\[0\\]': 5 },
                  ],
                  return:
                    'e::({ xy: v["x.y"], uv: v["u\\\\v"], arr: v["a[0]"], o1: v.o1, o2: v.o2, o4: v.o4, o5: v.o5 })',
                },
              },
            ],
          },
        })
      );
      const cb = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], { cwd: cleanDir, stdout: 'pipe', stderr: 'pipe' });
      expect(cb.exitCode).toBe(0);
      expect(cb.stderr.toString() + cb.stdout.toString()).not.toContain('for a literal backslash');
      linkRepoNodeModules(path.join(cleanDir, '.workspace', 'bun'));
      const { default: Engine } = await import(path.join(cleanDir, '.workspace', 'bun', 'src', 'default', 'index.js') + `?t=${Date.now()}`);
      const res = await new Engine().run({ 'x.y': 10, 'u\\v': 20 });
      expect(res).toEqual({
        xy: 10,
        uv: 20,
        arr: 'def_arr',
        o1: { 'a.b': 1 },
        o2: { 'a\\b': 2 },
        o4: { 'a\\': 4 },
        o5: { 'a[0]': 5 },
      });
    } finally {
      unlinkRepoNodeModules(path.join(root, 'clean-escaped', '.workspace', 'bun'));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('#409: cli.serves rejects non-object values and invalid env var names across Bun, Rust, and Docker deployer', async () => {
    // 1. normalizeCliServes validation (with and without cli.port/cli.host)
    for (const badServes of [[], 'not-an-object', 42, true, false]) {
      expect(() => normalizeCliServes({ serves: badServes }, 'demo')).toThrow(/cli\.serves must be an object/);
      expect(() => normalizeCliServes({ port: 8080, serves: badServes }, 'demo')).toThrow(/cli\.serves must be an object/);
    }
    for (const badEnv of [undefined, null, '', '123_BAD', 'BAD-NAME', 'FOO=1\nRUN id', 'A B', 99]) {
      expect(() =>
        normalizeCliServes({ serves: { port_env: badEnv, host_env: 'OK_HOST' } }, 'demo')
      ).toThrow(/cli\.serves\.port_env must be a valid environment variable name/);
      expect(() =>
        normalizeCliServes({ host: '127.0.0.1', serves: { port_env: 'OK_PORT', host_env: badEnv } }, 'demo')
      ).toThrow(/cli\.serves\.host_env must be a valid environment variable name/);
    }
    const nullServes = { port: 8080, serves: null };
    normalizeCliServes(nullServes, 'demo');
    expect(nullServes.serves).toEqual({ port_env: 'DEMO_PORT', host_env: 'DEMO_HOST' });

    // Precedence matches base: port/host overwrites valid serves with derived <BIN>_PORT/<BIN>_HOST
    const servesWithPort = { port: 8080, serves: { port_env: 'CUSTOM_PORT', host_env: 'CUSTOM_HOST' } };
    normalizeCliServes(servesWithPort, 'demo');
    expect(servesWithPort.serves).toEqual({ port_env: 'DEMO_PORT', host_env: 'DEMO_HOST' });

    const servesWithHost = { host: '127.0.0.1', serves: { port_env: 'CUSTOM_PORT', host_env: 'CUSTOM_HOST' } };
    normalizeCliServes(servesWithHost, 'demo');
    expect(servesWithHost.serves).toEqual({ port_env: 'DEMO_PORT', host_env: 'DEMO_HOST' });

    // Standalone valid serves without port/host is preserved
    const standaloneServes = { serves: { port_env: 'CUSTOM_PORT', host_env: 'CUSTOM_HOST' } };
    normalizeCliServes(standaloneServes, 'demo');
    expect(standaloneServes.serves).toEqual({ port_env: 'CUSTOM_PORT', host_env: 'CUSTOM_HOST' });

    // 2. End-to-end build refusal in both Bun and Rust
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-409-'));
    try {
      const badCases = [
        ['array', [], /cli\.serves must be an object/],
        ['string', 'MY_APP', /cli\.serves must be an object/],
        ['dockerfile-injection', { port_env: 'OK_PORT', host_env: 'FOO=1\nRUN id' }, /cli\.serves\.host_env must be a valid environment variable name/],
      ];
      for (const runtime of ['bun', 'rust']) {
        for (const [label, servesVal, pattern] of badCases) {
          const dir = path.join(root, `${runtime}-${label}`);
          fs.mkdirSync(path.join(dir, 'fnet'), { recursive: true });
          fs.writeFileSync(
            path.join(dir, 'fnet.yml'),
            Bun.YAML.stringify({
              name: `probe-${runtime}`,
              features: {
                runtime: { type: runtime },
                app: false,
                cli: { enabled: true, http: { enabled: true }, serves: servesVal },
              },
            }),
          );
          fs.writeFileSync(
            path.join(dir, 'fnet', 'flows.yaml'),
            Bun.YAML.stringify({ main: { steps: [{ ok: { return: 1 } }] } }),
          );
          const r = Bun.spawnSync(['bun', FNET_CLI, 'build', '--mode', 'file'], {
            cwd: dir,
            stdout: 'pipe',
            stderr: 'pipe',
          });
          expect(r.exitCode).not.toBe(0);
          expect(r.stderr.toString() + r.stdout.toString()).toMatch(pattern);
        }
      }

      // 3. Direct Docker deployer defense-in-depth check (Rule 11)
      const { default: dockerDeployer } = await import('../src/builder/deploy/docker/deployer.js');
      const srcDir = path.join(root, 'dock-src');
      const destDir = path.join(root, 'dock-dest');
      fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"dock-409"}\n');
      fs.mkdirSync(destDir, { recursive: true });

      await expect(
        dockerDeployer({
          atom: {
            doc: {
              name: 'dock-409',
              features: { cli: { host: '127.0.0.1', serves: { host_env: 'FOO=1\nRUN id' } } },
            },
          },
          params: { name: 'dock-409', template: 'docker' },
          config: { scripts: {} },
          src: srcDir,
          dest: destDir,
          dryRun: true,
        })
      ).rejects.toThrow(/cli\.serves\.host_env must be a valid environment variable name/);

      const okRes = await dockerDeployer({
        atom: {
          doc: {
            name: 'dock-409',
            features: { cli: { host: '127.0.0.1', serves: { host_env: 'SAFE_APP_HOST' } } },
          },
        },
        params: { name: 'dock-409', template: 'docker' },
        config: { scripts: {} },
        src: srcDir,
        dest: destDir,
        dryRun: true,
      });
      const dockerfile = fs.readFileSync(path.join(okRes.outDir, 'Dockerfile'), 'utf8');
      expect(dockerfile).toContain('ENV SAFE_APP_HOST=0.0.0.0');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test('docker deployer keeps additional_template_dir lenient and refuses missing/blank gcloud.project_id without leaking values', async () => {
    const { default: dockerDeployer } = await import('../src/builder/deploy/docker/deployer.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-step5-docker-'));
    try {
      const srcDir = path.join(root, 'src');
      const destDir = path.join(root, 'dest');
      const extraDir = path.join(root, 'extra');
      fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'package.json'), '{"name":"dock-step5"}\n');
      fs.mkdirSync(destDir, { recursive: true });
      fs.mkdirSync(extraDir, { recursive: true });
      fs.writeFileSync(
        path.join(extraDir, 'extra.txt.njk'),
        'a={{ missing }}|b={{ missing | dump | safe }}|c={{ missing | safe }}|d={{ missing | jsSingleString }}\n',
        'utf8'
      );

      // 1. additional_template_dir stays lenient on undefined
      const extraRes = await dockerDeployer({
        atom: { doc: { name: 'dock-step5', features: { cli: {} } } },
        params: { name: 'dock-extra', template: 'docker', additional_template_dir: extraDir },
        config: { scripts: {} },
        src: srcDir,
        dest: destDir,
        dryRun: true,
      });
      expect(fs.readFileSync(path.join(extraRes.outDir, 'extra.txt'), 'utf8')).toBe("a=|b=|c=|d=''\n");

      // 2. gcloud without project_id / null / blank / non-string refuses BEFORE removing package_dir or rendering, and leaks no config value
      const sentinel = 'SECRET_PROJECT_SENTINEL_123';
      const badCases = [
        { cfg: { scripts: {} }, expectedText: 'requires "gcloud.project_id" in the deploy config' },
        { cfg: { scripts: {}, gcloud: { project_id: null } }, expectedText: 'requires "gcloud.project_id" in the deploy config' },
        { cfg: { scripts: {}, gcloud: { project_id: '   ' } }, expectedText: 'requires "gcloud.project_id" in the deploy config' },
        { cfg: { scripts: {}, gcloud: { project_id: 12345 } }, expectedText: '"gcloud.project_id" in the deploy config must be a string' },
        { cfg: { scripts: {}, gcloud: { project_id: { nested: sentinel } } }, expectedText: '"gcloud.project_id" in the deploy config must be a string' },
      ];
      for (const { cfg: badCfg, expectedText } of badCases) {
        const badDest = path.join(root, `bad-${Math.random().toString(36).slice(2, 7)}`);
        const keepDir = path.join(badDest, '.package', 'my-gcloud-target');
        fs.mkdirSync(keepDir, { recursive: true });
        fs.writeFileSync(path.join(keepDir, 'keep.txt'), 'preserve-me\n', 'utf8');
        let caught = null;
        try {
          await dockerDeployer({
            atom: { doc: { name: 'dock-step5', features: { cli: {} } } },
            params: { name: 'my-gcloud-target', template: 'gcloud' },
            config: badCfg,
            src: srcDir,
            dest: badDest,
            dryRun: true,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).not.toBeNull();
        expect(caught.message).toContain('my-gcloud-target');
        expect(caught.message).toContain(expectedText);
        expect(caught.message).not.toContain(sentinel);
        expect(caught.message).not.toContain('12345');
        expect(fs.existsSync(path.join(keepDir, 'keep.txt'))).toBe(true);
        expect(fs.existsSync(path.join(badDest, '.out', 'my-gcloud-target', 'Dockerfile'))).toBe(false);
        expect(fs.existsSync(path.join(badDest, '.out', 'my-gcloud-target', 'build.sh'))).toBe(false);
      }

      // 3. gcloud with valid project_id renders cleanly without {{ BUILD_ARGS }}
      const okRes = await dockerDeployer({
        atom: { doc: { name: 'dock-step5', features: { cli: {} } } },
        params: { name: 'my-gcloud-ok', template: 'gcloud' },
        config: { scripts: {}, gcloud: { project_id: 'demo-proj' } },
        src: srcDir,
        dest: destDir,
        dryRun: true,
      });
      const buildSh = fs.readFileSync(path.join(okRes.outDir, 'build.sh'), 'utf8');
      expect(buildSh).toContain('gcloud config set project "demo-proj"');
      expect(buildSh).toContain('IMAGE_NAME="gcr.io/demo-proj/my-gcloud-ok"');
      expect(buildSh).toContain('gcloud builds submit --tag ${IMAGE_NAME}:${IMAGE_TAG} --project demo-proj');
      expect(buildSh).not.toContain('BUILD_ARGS }}');

      // 4. isCliTemplatePath distinguishes CLI package templates from user overrides
      const { isCliTemplatePath } = await import('../src/utils/resolve-template-path.js');
      const cliGcloudDir = path.join(CLI_ROOT, 'template', 'deploy', 'to-docker', 'gcloud');
      const userGcloudDir = path.join(root, 'user-proj', 'template', 'deploy', 'to-docker', 'gcloud');
      fs.mkdirSync(userGcloudDir, { recursive: true });
      expect(isCliTemplatePath(cliGcloudDir)).toBe(true);
      expect(isCliTemplatePath(userGcloudDir)).toBe(false);

      // 5. CLI docker templates convert YAML null entries to '' without mutating input, while undefined stays strict
      const nullCfg = {
        env: { NPM_TOKEN: null, KEEP: '1' },
        args: { COMMIT: null },
        scripts: { start: [null, 'echo cs'], end: ['echo ce', null] },
      };
      const nullParams = {
        name: 'my-aws-null',
        template: 'aws',
        env: { P_ENV: null },
        args: { P_ARG: null },
        scripts: { start: ['echo ps', null], end: [null, 'echo pe'] },
      };
      const nullRes = await dockerDeployer({
        atom: { doc: { name: 'dock-step5', features: { cli: {} } } },
        params: nullParams,
        config: nullCfg,
        src: srcDir,
        dest: destDir,
        dryRun: true,
      });
      const awsBuildSh = fs.readFileSync(path.join(nullRes.outDir, 'build.sh'), 'utf8');
      expect(awsBuildSh).toContain("--build-arg NPM_TOKEN=''");
      expect(awsBuildSh).toContain("--build-arg COMMIT=''");
      expect(awsBuildSh).toContain("--build-arg P_ENV=''");
      expect(awsBuildSh).toContain("--build-arg P_ARG=''");
      expect(nullCfg.env.NPM_TOKEN).toBeNull();
      expect(nullCfg.args.COMMIT).toBeNull();
      expect(nullCfg.scripts.start[0]).toBeNull();
      expect(nullCfg.scripts.end[1]).toBeNull();
      expect(nullParams.env.P_ENV).toBeNull();
      expect(nullParams.args.P_ARG).toBeNull();
      expect(nullParams.scripts.start[1]).toBeNull();
      expect(nullParams.scripts.end[0]).toBeNull();

      await expect(
        dockerDeployer({
          atom: { doc: { name: 'dock-step5', features: { cli: {} } } },
          params: { name: 'my-undef-fail', template: 'docker' },
          config: { env: { UNDEF_KEY: undefined }, scripts: {} },
          src: srcDir,
          dest: destDir,
          dryRun: true,
        })
      ).rejects.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
