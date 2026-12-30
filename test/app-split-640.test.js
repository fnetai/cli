import { describe, test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowFrontend, normalizeCliApp, isApiTarget, parseApiTarget } from '../src/builder/flow-frontend/index.js';
import { checkJsSrcConflict } from '../src/builder/runtimes/bun/js-frontend-hooks.js';

const createdTmpDirs = [];
afterEach(() => {
  while (createdTmpDirs.length > 0) {
    const dir = createdTmpDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function makeTmpProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnet-app-split-'));
  createdTmpDirs.push(dir);
  const srcDir = path.join(dir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return { dir, srcDir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

async function compileYaml(workflowObj, {
  runtime = 'bun',
  features = {},
  srcFiles = {},
  srcFileConflict = undefined,
  allowedApiFlows = null,
  skipMainCheck = false,
  buildMode = true,
  projectName = 'demo-app',
} = {}) {
  const tmp = makeTmpProject(srcFiles);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const context = {
      protocol: 'src:',
      projectSrcDir: tmp.srcDir,
      projectDir: tmp.dir,
      tags: [],
      project: {
        projectDir: tmp.dir,
        runtime: { type: runtime },
        workflowAtom: {
          type: 'workflow',
          doc: {
            name: projectName,
            features: structuredClone(features),
            content: structuredClone(workflowObj),
          },
        },
      },
    };
    const fe = new FlowFrontend(context);
    const compiled = await fe.compile({
      buildMode,
      protocol: 'src:',
      srcFileConflict,
      allowedApiFlows,
      skipMainCheck,
      validateSecrets: false,
    });
    await fe.resolve();
    const ir = fe.buildIR({ runtime });
    const bpmn = await fe.generateBpmn();
    return { compiled, ir, bpmn, warnings, fe, tmp };
  } finally {
    console.warn = origWarn;
  }
}

describe('#640 Commit 1: api: edge, unified graph split, P3-P5, BPMN', () => {
  test('Point 1 (RED-first): flow reached ONLY via m::flow mount lands in pageFlows and triggers P4 on Rust', async () => {
    const wf = {
      main: {
        steps: [
          { useShared: { call: 'mounted_shared' } },
        ],
      },
      app: {
        steps: [
          {
            panel: {
              form: 'npm:@fnet/form-group',
              props: {
                title: 'Panel',
                'm::flow': {
                  call: 'mounted_shared',
                  return: 'e::result?.value',
                },
              },
            },
          },
        ],
      },
      mounted_shared: {
        steps: [
          { done: { return: { ok: true } } },
        ],
      },
    };

    // On Bun, overlap is allowed, AND `mounted_shared` MUST be in pageFlows!
    const bunRes = await compileYaml(wf, {
      runtime: 'bun',
      features: { cli: { app: { enabled: true } } },
    });
    try {
      expect(bunRes.compiled.appSplit.pageFlows).toContain('mounted_shared');
      expect(bunRes.compiled.appSplit.programFlows).toContain('mounted_shared');
      expect(bunRes.ir.app.pageFlows).toContain('/mounted_shared');
    } finally {
      bunRes.tmp.cleanup();
    }

    // On Rust, P4 MUST refuse naming `mounted_shared` and both callers!
    await expect(
      compileYaml(wf, {
        runtime: 'rust',
        features: { cli: { app: { enabled: true } } },
      })
    ).rejects.toThrow(/mounted_shared[\s\S]*(mount\/module|panel)[\s\S]*main/i);
  });

  test('Point 1: follows modules:, m::action callbacks, and api: inside callbacks', async () => {
    const wf = {
      main: { steps: [{ done: { return: 1 } }] },
      greet: { steps: [{ done: { return: 'hi' } }] },
      mod_helper: { steps: [{ done: { return: 'helper' } }] },
      app: {
        steps: [
          {
            show: {
              form: 'npm:@fnet/form-text',
              props: {
                title: 'Ask',
                'm::action': {
                  call: 'api:greet',
                  result: 'g',
                },
              },
              modules: {
                helperFn: {
                  call: 'mod_helper',
                },
              },
            },
          },
        ],
      },
    };

    const res = await compileYaml(wf, {
      runtime: 'rust',
      features: { cli: { app: { enabled: true } } },
    });
    try {
      expect(res.compiled.appSplit.pageFlows.sort()).toEqual(['app', 'mod_helper']);
      expect(res.compiled.appSplit.apiFlows).toEqual(['greet']);
      expect(res.compiled.appSplit.programFlows.sort()).toEqual(['greet', 'main']);
    } finally {
      res.tmp.cleanup();
    }
  });

  test('Point 2: unreachable flow in Rust belongs to programFlows (all minus pageFlows)', async () => {
    const wf = {
      main: { steps: [{ ok: { return: 'main' } }] },
      orphan: { steps: [{ ok: { return: 'orphan' } }] },
      page_helper: { steps: [{ ok: { return: 'ph' } }] },
      app: { steps: [{ callHelper: { call: 'page_helper' } }] },
    };

    const res = await compileYaml(wf, {
      runtime: 'rust',
      features: { cli: { app: { enabled: true } } },
    });
    try {
      expect(res.compiled.appSplit.pageFlows.sort()).toEqual(['app', 'page_helper']);
      expect(res.compiled.appSplit.programFlows.sort()).toEqual(['main', 'orphan']);
    } finally {
      res.tmp.cleanup();
    }
  });

  test('P3: refuses call: api: outside page, without cli.app, computed, or combined with from/import/new/context', async () => {
    // 1. Inside main
    await expect(
      compileYaml(
        { main: { steps: [{ g: { call: 'api:greet' } }] }, greet: { steps: [{ r: { return: 1 } }] } },
        { features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/can only be used in the 'app' flow/i);

    // 2. Inside app without features.cli.app.enabled
    await expect(
      compileYaml(
        { main: { steps: [{ r: { return: 1 } }] }, greet: { steps: [{ r: { return: 1 } }] }, app: { steps: [{ g: { call: 'api:greet' } }] } },
        { features: {} }
      )
    ).rejects.toThrow(/features\.cli\.app\.enabled/i);

    // 3. Computed api: target
    expect(() => parseApiTarget('api:e::v.name', '/app/g')).toThrow(/computed expression/i);
    expect(() => parseApiTarget('api:', '/app/g')).toThrow(/without a flow name/i);
    expect(isApiTarget('api:greet')).toBe(true);
    expect(isApiTarget('greet')).toBe(false);

    // 4. api: with from:, import:, or new:
    await expect(
      compileYaml(
        { main: { steps: [{ r: { return: 1 } }] }, app: { steps: [{ g: { call: 'foo', from: 'api:greet' } }] } },
        { features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/cannot use api: with from: or import:/i);

    await expect(
      compileYaml(
        { main: { steps: [{ r: { return: 1 } }] }, app: { steps: [{ g: { call: 'api:greet', new: true } }] } },
        { features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/cannot combine call: api:greet with new:/i);
  });

  test('P4: Rust refuses shared flow naming flow and BOTH callers; Bun allows overlap', async () => {
    const wf = {
      main: { steps: [{ callShared: { call: 'shared' } }] },
      shared: { steps: [{ done: { return: 42 } }] },
      app: { steps: [{ callShared: { call: 'shared' } }] },
    };

    const bunRes = await compileYaml(wf, { runtime: 'bun', features: { cli: { app: { enabled: true } } } });
    try {
      expect(bunRes.compiled.appSplit.pageFlows).toContain('shared');
      expect(bunRes.compiled.appSplit.programFlows).toContain('shared');
    } finally {
      bunRes.tmp.cleanup();
    }

    await expect(
      compileYaml(wf, { runtime: 'rust', features: { cli: { app: { enabled: true } } } })
    ).rejects.toThrow(/Flow 'shared' is reached by both the page \(\/app\/callShared.*\) and the program \(\/main\/callShared.*\)/);
  });

  test('P5: missing target, form in target (direct & transitive), prompt/receive warnings, src/<flow>.yml lookup, cli.app.flows', async () => {
    // Missing via call: api:
    await expect(
      compileYaml(
        { main: { steps: [{ r: { return: 1 } }] }, app: { steps: [{ g: { call: 'api:missing' } }] } },
        { features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/API target 'missing' referenced by step \/app\/g does not exist/);

    // Missing via features.cli.app.flows
    await expect(
      compileYaml(
        { main: { steps: [{ r: { return: 1 } }] }, app: { steps: [{ r: { return: 1 } }] } },
        { features: { cli: { app: { enabled: true, flows: ['nope'] } } } }
      )
    ).rejects.toThrow(/API target 'nope' referenced by features\.cli\.app\.flows does not exist/);

    // Direct form in target
    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ g: { call: 'api:bad' } }] },
          bad: { steps: [{ ask: { form: 'npm:@fnet/form-text' } }] },
        },
        { features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/cannot show forms/i);

    // Transitive form in target
    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ g: { call: 'api:bad' } }] },
          bad: { steps: [{ sub: { call: 'inner' } }] },
          inner: { steps: [{ ask: { form: 'npm:@fnet/form-text' } }] },
        },
        { features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/reaches form step \/inner\/ask/i);

    // Warning for prompt: and receive: { ask }
    const warnRes = await compileYaml(
      {
        main: { steps: [{ r: { return: 1 } }] },
        app: {
          steps: [
            { a: { call: 'api:asks_prompt' } },
            { b: { call: 'api:asks_receive' } },
          ],
        },
        asks_prompt: { steps: [{ q: { prompt: 'Name?' } }] },
        asks_receive: { steps: [{ q: { receive: { ask: { of: 'user', say: 'Name?', answers: [{ name: 'ok', label: 'OK' }] } } } }] },
      },
      { features: { cli: { app: { enabled: true } } } }
    );
    try {
      expect(warnRes.warnings.some((w) => w.includes('asks_prompt') && w.includes('prompt:'))).toBe(true);
      expect(warnRes.warnings.some((w) => w.includes('asks_receive') && w.includes('receive: with ask:'))).toBe(true);
    } finally {
      warnRes.tmp.cleanup();
    }

    // call: api: loads flow from src/<flow>.yml
    const srcRes = await compileYaml(
      {
        main: { steps: [{ r: { return: 1 } }] },
        app: { steps: [{ g: { call: 'api:greet', args: { name: 'Ada' }, result: 'msg' } }] },
      },
      {
        features: { cli: { app: { enabled: true } } },
        srcFiles: {
          'src/greet.yml': 'params:\n  - name\nsteps:\n  - out:\n      return: e::"Hello " + v::name\n',
        },
      }
    );
    try {
      expect(srcRes.compiled.appSplit.apiFlows).toEqual(['greet']);
      expect(srcRes.compiled.appSplit.programFlows).toContain('greet');
      expect(srcRes.ir.nodes['/app/g'].payload).toMatchObject({ callKind: 'api', apiFlow: 'greet' });
    } finally {
      srcRes.tmp.cleanup();
    }
  });

  test('Point 5: src/greet.js beside src/greet.rs — legal split AND P4 not hidden by file conflict', async () => {
    const rustConflict = ({ name, projectSrcDir }) => fs.existsSync(path.resolve(projectSrcDir, `${name}.rs`));

    // Legal: app calls src/greet.js (not a flow in fnet.yml), main calls src/greet.rs (not a flow in fnet.yml)
    const okRes = await compileYaml(
      {
        main: { steps: [{ g: { call: 'greet' } }] },
        app: { steps: [{ g: { call: 'greet' } }] },
      },
      {
        runtime: 'rust',
        features: { cli: { app: { enabled: true } } },
        srcFiles: {
          'src/greet.js': 'export default async () => "js";\n',
          'src/greet.rs': 'pub fn default() -> String { "rs".into() }\n',
        },
        srcFileConflict: rustConflict,
      }
    );
    try {
      expect(okRes.compiled.appSplit.pageFlows).toEqual(['app']);
      expect(okRes.compiled.appSplit.programFlows).toEqual(['main']);
    } finally {
      okRes.tmp.cleanup();
    }

    // Also legal on JS side when checkJsSrcConflict runs
    const jsOk = await compileYaml(
      {
        main: { steps: [{ g: { call: 'greet' } }] },
        app: { steps: [{ g: { call: 'greet' } }] },
      },
      {
        runtime: 'bun',
        features: { cli: { app: { enabled: true } } },
        srcFiles: {
          'src/greet.js': 'export default async () => "js";\n',
          'src/greet.rs': 'pub fn default() -> String { "rs".into() }\n',
        },
        srcFileConflict: checkJsSrcConflict,
      }
    );
    try {
      expect(jsOk.compiled.appSplit.pageFlows).toEqual(['app']);
    } finally {
      jsOk.tmp.cleanup();
    }

    // P4 MUST NOT be hidden when a flow `greet` exists in fnet.yml alongside src/greet.js and src/greet.rs
    await expect(
      compileYaml(
        {
          main: { steps: [{ g: { call: 'greet' } }] },
          app: { steps: [{ g: { call: 'greet' } }] },
          greet: { steps: [{ r: { return: 'flow' } }] },
        },
        {
          runtime: 'rust',
          features: { cli: { app: { enabled: true } } },
          srcFiles: {
            'src/greet.js': 'export default async () => "js";\n',
            'src/greet.rs': 'pub fn default() -> String { "rs".into() }\n',
          },
          srcFileConflict: rustConflict,
        }
      )
    ).rejects.toThrow(/Flow 'greet' is reached by both the page/);
  });

  test('BPMN: call: api:<flow> emits bpmn:CallActivity naming the flow', async () => {
    const res = await compileYaml(
      {
        main: { steps: [{ r: { return: 1 } }] },
        greet: { steps: [{ r: { return: 'hi' } }] },
        app: { steps: [{ callGreet: { call: 'api:greet', result: 'msg' } }] },
      },
      { features: { cli: { app: { enabled: true } } } }
    );
    try {
      const xml = res.bpmn.diagramXML;
      expect(xml).toContain('bpmn:callActivity');
      expect(xml).toContain('calledElement="greet"');
      expect(xml).toContain('flownet:call="api:greet"');
    } finally {
      res.tmp.cleanup();
    }
  });

  test('Backward compatibility: project without features.cli.app emits no app key in IR', async () => {
    const res = await compileYaml(
      { main: { steps: [{ r: { return: 'ok' } }] } },
      { features: { cli: { enabled: true } } }
    );
    try {
      expect(res.compiled.appSplit).toBeNull();
      expect(Object.hasOwn(res.ir, 'app')).toBe(false);
    } finally {
      res.tmp.cleanup();
    }
  });

  test('normalizeCliApp only mutates features.cli when app key is present', () => {
    const untouched = { cli: { enabled: true } };
    expect(normalizeCliApp(untouched)).toBeNull();
    expect(Object.hasOwn(untouched.cli, 'app')).toBe(false);

    const enabled = { cli: { enabled: true, app: { enabled: true, flows: ['greet', 'greet'], max_body: '16mb' } } };
    const norm = normalizeCliApp(enabled);
    expect(norm.flows).toEqual(['greet']);
    expect(norm.max_body).toBe(16 * 1024 * 1024);

    // Empty object {} does NOT turn cli.app on (requires enabled: true)
    const emptyObj = { cli: { enabled: true, app: {} } };
    expect(normalizeCliApp(emptyObj).enabled).toBe(false);
  });

  test('#640 edge cases: function hides api flow, shared flow calling api:, empty page, api:app, wording', async () => {
    // 1a. src/greet.js beside src/greet.yml when call: api:greet (Bun)
    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ g: { call: 'api:greet' } }] },
        },
        {
          runtime: 'bun',
          features: { cli: { app: { enabled: true } } },
          srcFiles: {
            'src/greet.js': 'export default async () => "js";\n',
            'src/greet.yml': 'steps:\n  - r:\n      return: "flow"\n',
          },
          srcFileConflict: checkJsSrcConflict,
        }
      )
    ).rejects.toThrow(/One name, two things[\s\S]*src\/greet\.yml[\s\S]*src\/greet\.js/);

    // 1b. plain call: greet before call: api:greet must still catch the collision
    await expect(
      compileYaml(
        {
          main: { steps: [{ p: { call: 'greet' } }] },
          app: { steps: [{ g: { call: 'api:greet' } }] },
        },
        {
          runtime: 'bun',
          features: { cli: { app: { enabled: true } } },
          srcFiles: {
            'src/greet.js': 'export default async () => "js";\n',
            'src/greet.yml': 'steps:\n  - r:\n      return: "flow"\n',
          },
          srcFileConflict: checkJsSrcConflict,
        }
      )
    ).rejects.toThrow(/One name, two things[\s\S]*src\/greet\.yml[\s\S]*src\/greet\.js/);

    // 1c. src/greet.rs beside src/greet.yml on Rust
    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ g: { call: 'api:greet' } }] },
        },
        {
          runtime: 'rust',
          features: { cli: { app: { enabled: true } } },
          srcFiles: {
            'src/greet.rs': 'pub fn default() -> i32 { 1 }\n',
            'src/greet.yml': 'steps:\n  - r:\n      return: 1\n',
          },
        }
      )
    ).rejects.toThrow(/One name, two things[\s\S]*src\/greet\.yml[\s\S]*src\/greet\.rs/);

    // 2. Bun shared flow calling api: itself is refused naming program caller
    await expect(
      compileYaml(
        {
          main: { steps: [{ s: { call: 'shared' } }] },
          app: { steps: [{ s: { call: 'shared' } }] },
          shared: { steps: [{ o: { call: 'api:other' } }] },
          other: { steps: [{ r: { return: 1 } }] },
        },
        { runtime: 'bun', features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/shared[\s\S]*also reached from the program \(\/main\/s/);

    // 4. cli.app.enabled: true without app flow or features.app.extend
    await expect(
      compileYaml(
        { main: { steps: [{ r: { return: 1 } }] } },
        { runtime: 'bun', features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/no page: neither an 'app' flow nor features\.app\.extend: true/);

    // 5. api:app refused both via call: and via cli.app.flows (api:main allowed)
    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ self: { call: 'api:app' } }] },
        },
        { runtime: 'bun', features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/API target 'app' referenced by step \/app\/self is not allowed/);

    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ r: { return: 1 } }] },
        },
        { runtime: 'bun', features: { cli: { app: { enabled: true, flows: ['app'] } } } }
      )
    ).rejects.toThrow(/API target 'app' referenced by features\.cli\.app\.flows is not allowed/);

    const apiMain = await compileYaml(
      {
        main: { steps: [{ r: { return: 1 } }] },
        app: { steps: [{ m: { call: 'api:main' } }] },
      },
      { runtime: 'bun', features: { cli: { app: { enabled: true } } } }
    );
    try {
      expect(apiMain.compiled.appSplit.apiFlows).toEqual(['main']);
    } finally {
      apiMain.tmp.cleanup();
    }

    // 6. Wording says "the flows file", not "fnet.yml"
    await expect(
      compileYaml(
        {
          main: { steps: [{ r: { return: 1 } }] },
          app: { steps: [{ g: { call: 'api:missing' } }] },
        },
        { runtime: 'bun', features: { cli: { app: { enabled: true } } } }
      )
    ).rejects.toThrow(/in the flows file or src\/missing\.yml/);
  });
});
