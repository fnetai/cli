import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nunjucks from 'nunjucks';
import {
  jsComment,
  jsSingleString,
  jsDoubleString,
  jsTemplatePart,
  jsTemplateString,
  registerJsEscapeFilters,
} from '../src/builder/common/js-escape.js';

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
});
