import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { createPartialEnv, renderTemplate, sealStrictViews } from '../src/builder/common/render-template.js';
import initFeatures from '../src/builder/api/init-features/index.js';
import { readProjectResources } from '../src/builder/api/project-resources/index.js';
import {
  initTools,
  initResources,
  initPromptTemplates,
  initCompleters,
  initChanges,
} from '../src/builder/flow-frontend/triggers.js';
import { assignJsTriggerEntries } from '../src/builder/runtimes/bun/js-frontend-hooks.js';
import {
  buildProjectView,
  buildCliView,
  buildMcpView,
  buildBuildView,
  buildPackageView,
  buildAppView,
  buildInputArgsView,
  buildHostView,
  buildPlayView,
  buildFlowView,
  buildDockerView,
  buildWindowView,
} from '../src/builder/common/views/index.js';
import {
  assertMatrixCapabilitiesSync,
  applyCapabilitiesToMatrix,
  supports,
  isDisablingOnlyFeatureValue,
  evaluateFeatureCapabilities,
  evaluateCopyTargetCapabilities,
  evaluateIrNodeCapabilities,
} from '../src/builder/common/capabilities.js';

const CLI_ROOT = path.resolve(import.meta.dir, '..');
const MATRIX_PATH = path.join(CLI_ROOT, 'matrix', 'runtime-features.yml');
const FLAT_WS = { workspaceFromRoot: '.workspace', rootFromWorkspace: '..' };

const FIXTURES = [
  { label: 'empty', atom: {}, opts: { kind: 'node', runtime: 'bun' } },
  {
    label: 'minimal-bun-flow',
    atom: { doc: { name: 'demo', features: { project: { format: 'esm' } } } },
    opts: { kind: 'flow', runtime: 'bun' },
  },
  {
    label: 'rich-bun-node',
    atom: {
      doc: {
        name: 'rich-node',
        'npm::author': 'Flownet',
        'npm::description': 'Rich',
        'npm::bin': 'rich',
        input: { type: 'object', properties: { q: { type: 'string' } } },
        features: {
          project: { format: 'cjs' },
          esm_enabled: false,
          library_cjs: true,
          dts_enabled: true,
          css_enabled: true,
          css: { options: { extract: true } },
          copy_enabled: true,
          copy_targets: [{ src: 'a', dest: 'b' }],
          host_enabled: true,
          secrets_enabled: true,
          print_steps: { enabled: true, timestamp: true },
          print_runners: true,
          app: { enabled: true, react: true, export: true, extend: true, format: 'iife', props: { x: 1 } },
          app_icon: { from: 'icon.svg', name: 'icon.svg', type: 'image/svg+xml' },
          react_version: 18,
          react_app_state_enabled: true,
          cli: {
            enabled: true,
            extend: true,
            host: '0.0.0.0',
            port: 8080,
            serves: { port_env: 'RICH_PORT', host_env: 'RICH_HOST' },
            fargs: { enabled: true, default: 'dev', tags: ['dev'] },
            http: { enabled: true, path: '/api' },
            webhook: { enabled: true },
            websocket: { enabled: true },
            pipeline: { enabled: true },
            mcp: {
              enabled: true,
              sdk: 2,
              http: true,
              ws: true,
              path: '/mcp2',
              session_idle: 500,
              tool: { name: 't', title: 'T', annotations: { readOnlyHint: true } },
            },
          },
          mcp_project_resources: [{ kind: 'input', name: 'project-input', uri: 'project://rich-node/input', metadata: {} }],
        },
      },
    },
    opts: { kind: 'node', runtime: 'bun' },
  },
  {
    label: 'rich-rust-flow',
    atom: {
      doc: {
        name: 'rich-rust',
        features: {
          cli: { enabled: true, mcp: { enabled: true, http: true, resources: true } },
          mcp_tools: [{ name: 'a', changes: ['item://{id}'] }],
          mcp_resources: [{ uri: 'item://{id}', template: true, list: 'list_it', listModule: 'Completer_0' }],
          mcp_prompts: [{ name: 'p' }],
          mcp_subscriptions: true,
          mcp_updates: true,
          mcp_completions: { resources: [{ name: 'r' }], prompts: [] },
          play: { enabled: true },
        },
      },
    },
    opts: { kind: 'flow', runtime: 'rust' },
  },
];

function collectUndefinedPaths(obj, prefix = '') {
  const out = [];
  if (obj === undefined) return [prefix || '<root>'];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v === undefined) out.push(p);
    else if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...collectUndefinedPaths(v, p));
  }
  return out;
}

describe('Shared template views (Design II Step 2)', () => {
  const VIEW_BUILDERS = [
    ['project', (a, o) => buildProjectView(a, o)],
    ['cli', (a, o) => buildCliView(a, o)],
    ['mcp', (a, o) => buildMcpView(a, o)],
    ['build', (a, o) => buildBuildView(a, { ...o, workspacePaths: FLAT_WS })],
    ['package', (a, o) => buildPackageView(a, o)],
    ['app', (a, o) => buildAppView(a, o)],
    ['input-args', (a, o) => buildInputArgsView(a, o)],
    ['host', (a) => buildHostView(a)],
    ['play', (a) => buildPlayView(a)],
    ['flow', (a) => buildFlowView(a, { flow: { name: 'main', definition: {} } })],
    ['docker', (a) => buildDockerView(a)],
    ['window', (a, o) => buildWindowView(a, o)],
  ];

  for (const [name, fn] of VIEW_BUILDERS) {
    test(`${name} view returns a fixed key set, zero undefined values, and never mutates atom`, () => {
      let expectedKeys = null;
      for (const fx of FIXTURES) {
        const cloned = structuredClone(fx.atom);
        const before = JSON.stringify(cloned);
        const view = fn(cloned, fx.opts);
        expect(JSON.stringify(cloned)).toBe(before);

        const keys = Object.keys(view).sort();
        if (expectedKeys === null) expectedKeys = keys;
        else expect(keys, `${name} keys drifted on ${fx.label}`).toEqual(expectedKeys);

        expect(collectUndefinedPaths(view), `${name} undefined values on ${fx.label}`).toEqual([]);
      }
    });
  }
});

describe('Single capability table & matrix ID sync (Design II Step 2)', () => {
  test('capabilities.json and matrix/runtime-features.yml have exact 1-to-1 IDs', () => {
    const rawMatrix = Bun.YAML.parse(fs.readFileSync(MATRIX_PATH, 'utf8'));
    expect(() => assertMatrixCapabilitiesSync(rawMatrix.features)).not.toThrow();

    // Stripped matrix YAML holds no status fields of its own
    for (const feat of rawMatrix.features) {
      expect(feat.cells.bun.status).toBeUndefined();
      expect(feat.cells.rust.status).toBeUndefined();
    }

    const hydrated = applyCapabilitiesToMatrix(rawMatrix);
    expect(hydrated.features.length).toBe(rawMatrix.features.length);
    for (const feat of hydrated.features) {
      expect(['yes', 'partial', 'no', 'n/a']).toContain(feat.cells.bun.status);
      expect(['yes', 'partial', 'no', 'n/a']).toContain(feat.cells.rust.status);
    }

    // Throws with explicit diff on missing/extra IDs
    expect(() => assertMatrixCapabilitiesSync(rawMatrix.features.slice(1))).toThrow(/missing in matrix/);
    expect(() => assertMatrixCapabilitiesSync([...rawMatrix.features, { id: 'ghost-id' }])).toThrow(/missing in src\/builder\/common\/capabilities\.json/);
  });

  test('supports() and isDisablingOnlyFeatureValue() behave accurately', () => {
    expect(supports('cli-mode-http', 'bun', 'node')).toBe('yes');
    expect(supports('host-bundle', 'rust', 'node')).toBe('no');
    expect(supports('cli-mode-a2a', 'bun', 'node')).toBe('no');
    expect(supports('cli-mode-a2a', 'bun', 'flow')).toBe('yes');
    expect(supports('cli-mode-a2a', 'rust', 'node')).toBe('no');
    expect(supports('cli-mode-a2a', 'rust', 'flow')).toBe('yes');
    expect(supports('cli-mode-app', 'bun', 'node')).toBe('no');
    expect(supports('cli-mode-app', 'bun', 'flow')).toBe('yes');
    expect(supports('cli-mode-app', 'rust', 'node')).toBe('no');
    expect(supports('cli-mode-app', 'rust', 'flow')).toBe('yes');
    expect(supports('deploy-target-crates', 'rust', 'node')).toBe('yes');
    expect(supports('deploy-target-crates', 'rust', 'flow')).toBe('no');
    expect(supports('deploy-target-binary', 'bun', 'node')).toBe('yes');
    expect(supports('deploy-target-binary', 'bun', 'flow')).toBe('yes');
    expect(supports('deploy-target-binary', 'rust', 'node')).toBe('yes');
    expect(supports('deploy-target-binary', 'rust', 'flow')).toBe('yes');
    expect(supports('ir-receive', 'rust', 'flow')).toBe('yes');
    expect(supports('ir-receive-no-ask', 'bun', 'flow')).toBe('yes');
    expect(supports('ir-receive-no-ask', 'rust', 'flow')).toBe('no');
    expect(supports('shell-filemap', 'bun', 'flow')).toBe('yes');
    expect(supports('shell-filemap', 'rust', 'flow')).toBe('no');
    expect(() => supports('does-not-exist', 'bun')).toThrow(/Unknown capability id/);

    expect(isDisablingOnlyFeatureValue(false)).toBe(true);
    expect(isDisablingOnlyFeatureValue(null)).toBe(true);
    expect(isDisablingOnlyFeatureValue(undefined)).toBe(true);
    expect(isDisablingOnlyFeatureValue({ enabled: false, nested: null })).toBe(true);
    expect(isDisablingOnlyFeatureValue(true)).toBe(false);
    expect(isDisablingOnlyFeatureValue([])).toBe(false);
    expect(isDisablingOnlyFeatureValue({ enabled: true })).toBe(false);
  });

  test('evaluate*Capabilities enforces moved builder guards word-for-word', () => {
    const warnings = [];
    evaluateFeatureCapabilities({
      runtime: 'bun',
      kind: 'node',
      features: { rollup: true, babel: false },
      warn: (m) => warnings.push(m),
    });
    expect(warnings).toEqual([
      'Ignored Node/Rollup-only feature(s): rollup — removed with the Node.js runtime (fnetai/cli#470).',
    ]);

    expect(() =>
      evaluateFeatureCapabilities({
        runtime: 'rust',
        kind: 'node',
        features: { cli: { a2a: true } },
      })
    ).toThrow("Feature 'cli.a2a' (A2A agent mode) is not supported in the Rust runtime yet. For the Rust build only, turn it off: t::rust::s::features.cli.a2a: false");
    expect(() =>
      evaluateFeatureCapabilities({
        runtime: 'rust',
        kind: 'flow',
        features: { cli: { a2a: true } },
      })
    ).not.toThrow();

    // Exact Bun activation parity: cli.a2a only activates on true or { enabled: true }, NOT { port: 8792 }
    expect(() =>
      evaluateFeatureCapabilities({
        runtime: 'rust',
        kind: 'node',
        features: { cli: { a2a: { port: 8792 } } },
      })
    ).not.toThrow();

    const copyWarnings = [];
    evaluateCopyTargetCapabilities({
      runtime: 'bun',
      kind: 'node',
      targets: [{ src: 'a.txt', dest: 'b.txt', transform: () => {} }],
      warn: (m) => copyWarnings.push(m),
    });
    expect(copyWarnings).toEqual([
      'Warning: copy: "transform" of a target is not applied by the bun runtime (target "a.txt").',
    ]);

    expect(() =>
      evaluateIrNodeCapabilities({
        runtime: 'rust',
        kind: 'flow',
        key: '/main/s1',
        node: { kind: 'form' },
      })
    ).toThrow("Step /main/s1 uses 'form:'");
    expect(() =>
      evaluateIrNodeCapabilities({
        runtime: 'rust',
        kind: 'flow',
        key: '/main',
        node: { kind: 'workflow', name: 'main', triggers: { skill: {} } },
      })
    ).not.toThrow();
    expect(() =>
      evaluateIrNodeCapabilities({
        runtime: 'rust',
        kind: 'flow',
        key: '/main',
        node: { kind: 'workflow', name: 'main', triggers: { agentDesk: {} } },
      })
    ).not.toThrow();
    expect(() =>
      evaluateIrNodeCapabilities({
        runtime: 'rust',
        kind: 'flow',
        key: '/main/p1',
        node: { kind: 'assign', common: { page: {} } },
      })
    ).toThrow("Step /main/p1 uses 'page:'");
  });

  test('project view is the single owner of shared defaults and matches template truthiness', () => {
    const emptyProj = buildProjectView({}, { kind: 'node', runtime: 'bun' });
    expect(emptyProj.esmEnabled).toBe(false);
    const emptyBuild = buildBuildView({}, { kind: 'node', runtime: 'bun', workspacePaths: FLAT_WS });
    const emptyPkg = buildPackageView({}, { kind: 'node', runtime: 'bun' });
    expect(emptyBuild.esmEnabled).toBe(emptyProj.esmEnabled);
    expect(emptyPkg.esmEnabled).toBe(emptyProj.esmEnabled);

    const atom = {
      doc: {
        features: {
          esm_enabled: true,
          cli: { fargs: { enabled: true, default: 'dev', tags: ['dev'] } },
        },
      },
    };
    const p = buildProjectView(atom, { kind: 'flow', runtime: 'bun' });
    const ia = buildInputArgsView(atom, { kind: 'flow', runtime: 'bun' });
    expect(ia.cliFargs).toEqual(p.fargs);
  });

  test('views preserve raw YAML types instead of narrowing with typeof/Array.isArray', () => {
    const app = buildAppView({ doc: { features: { app: { enabled: true, react: true }, react_version: '17' } } });
    expect(app.reactVersion).toBe('17');

    const proj = buildProjectView({ doc: { features: { cli: { fargs: { enabled: true, tags: 'dev' } } } } });
    expect(proj.fargs.tags).toBe('dev');

    const mcp = buildMcpView({ doc: { features: { cli: { mcp: { enabled: true, sdk: '1', session_idle: '900' } } } } });
    expect(mcp.sessionIdle).toBe('900');
  });

  test('buildMcpView matches real init-features, project-resources, and flow trigger outputs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-view-real-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'src', 'index.js'), 'export default function(x){ return x; }\n');

      // 1. Real Bun Node run through initFeatures + readProjectResources
      const nodeAtom = {
        id: 'node-demo',
        doc: {
          name: 'node-demo',
          version: '2.3.4',
          description: 'Node description',
          input: { type: 'object', properties: { q: { type: 'string' } } },
          output: { type: 'object', properties: { ok: { type: 'boolean' } } },
          features: {
            runtime: { type: 'bun' },
            app: false,
            cli: {
              enabled: true,
              mcp: {
                enabled: true,
                sdk: 2,
                http: 'yes',
                ws: true,
                path: '/my-mcp',
                name: 'srv-node',
                hosts: ['example.com'],
                origins: ['https://example.com'],
                session_idle: 600,
                resources: true,
                tool: {
                  name: 'my_tool',
                  title: 'My Tool',
                  description: 'Tool desc',
                  output: true,
                  annotations: { readOnlyHint: true },
                },
              },
            },
          },
        },
      };
      await initFeatures({
        atom: nodeAtom,
        context: { kind: 'node', project: { projectDir: tmpDir }, projectDir: tmpDir, templateDir: path.join(CLI_ROOT, 'template', 'fnode', 'bun') },
        setProgress: () => {},
      });
      readProjectResources({ features: nodeAtom.doc.features, name: nodeAtom.doc.name, kind: 'node' });

      const nodeView = buildMcpView(nodeAtom, { kind: 'node' });
      expect(nodeView).toEqual({
        httpEnabled: false,
        httpRaw: 'yes',
        wsEnabled: true,
        wsRaw: true,
        serverName: 'srv-node',
        serverVersion: '2.3.4',
        hosts: ['example.com'],
        origins: ['https://example.com'],
        sessionIdle: 600,
        projectTool: {
          name: 'my_tool',
          title: 'My Tool',
          description: 'Tool desc',
          output: { type: 'object', properties: { ok: { type: 'boolean' } } },
          hasOutput: true,
          annotations: { readOnlyHint: true },
        },
        tools: [],
        hasFlowTools: false,
        resources: [],
        hasResources: false,
        prompts: [],
        hasPrompts: false,
        projectResources: nodeAtom.doc.features.mcp_project_resources,
        hasProjectResources: true,
        subscriptions: false,
        updates: false,
        completions: null,
        hasCompletions: false,
      });

      // 2. Real Bun Flow run through initFeatures + triggers.js + assignJsTriggerEntries + readProjectResources
      const flowAtom = {
        id: 'flow-demo',
        doc: {
          name: 'flow-demo',
          version: '1.2.3',
          description: 'Flow description',
          input: { type: 'object', properties: { name: { type: 'string' } } },
          features: {
            runtime: { type: 'bun' },
            app: false,
            cli: {
              enabled: true,
              mcp: {
                enabled: true,
                sdk: '1',
                session_idle: '900',
                resources: true,
              },
            },
          },
        },
      };
      await initFeatures({
        atom: flowAtom,
        context: { kind: 'flow', project: { projectDir: tmpDir, runtime: { type: 'bun' } }, projectDir: tmpDir, templateDir: path.join(CLI_ROOT, 'template', 'fnet', 'bun') },
        setProgress: () => {},
      });
      const root = {
        childs: [
          {
            name: 'place_order',
            codeKey: 'place_order',
            definition: {
              tool: { description: 'Place an order' },
              changes: ['item://{id}'],
              params: [{ id: '1' }],
            },
            childs: [],
          },
          {
            name: 'item_res',
            codeKey: 'item_res',
            definition: {
              resource: {
                uri: 'item://{id}',
                list: 'list_items',
                updates: { every: 5000 },
                complete: { id: 'complete_ids' },
              },
              params: [{ id: '1' }],
            },
            childs: [],
          },
          {
            name: 'greet_prompt',
            codeKey: 'greet_prompt',
            definition: {
              'prompt-template': { description: 'Greet a user' },
              params: [{ who: 'world' }],
              arguments: { type: 'object', properties: { who: { type: 'string' } } },
              complete: { who: ['alice', 'bob'] },
            },
            childs: [],
          },
          { name: 'list_items', codeKey: 'list_items', definition: {}, childs: [] },
          { name: 'complete_ids', codeKey: 'complete_ids', definition: {}, childs: [] },
        ],
      };
      const f = flowAtom.doc.features;
      initTools({ root, features: f });
      initResources({ root, features: f });
      initPromptTemplates({ root, features: f });
      initCompleters({ root, features: f });
      initChanges({ root, features: f });
      assignJsTriggerEntries({ root, features: f });
      readProjectResources({ features: f, name: flowAtom.doc.name, kind: 'flow' });

      const flowView = buildMcpView(flowAtom, { kind: 'flow' });
      expect(flowView.sessionIdle).toBe('900'); // raw YAML string preserved
      expect(flowView.hasFlowTools).toBe(true);
      expect(flowView.tools[0].module).toBe('Tool_0');
      expect(flowView.hasResources).toBe(true);
      expect(flowView.resources[0].template).toBe(true);
      expect(flowView.resources[0].listModule).toBeTruthy();
      expect(flowView.hasPrompts).toBe(true);
      expect(flowView.prompts[0].module).toBe('Prompt_0');
      expect(flowView.hasProjectResources).toBe(true);
      expect(flowView.subscriptions).toBe(true);
      expect(flowView.updates).toBe(true);
      expect(flowView.hasCompletions).toBe(true);
      expect(flowView.completions.knownPrompts).toEqual(['greet_prompt']);
      expect(flowView.completions.knownResources).toEqual(['item://{id}']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('every "no" has a rule, and every rule is reachable by an evaluator (#1241)', async () => {
    const { CAPABILITIES } = await import('../src/builder/common/capabilities.js');
    for (const cap of CAPABILITIES) {
      for (const [rt, byKind] of Object.entries(cap.support || {})) {
        for (const [kind, status] of Object.entries(byKind)) {
          if (status === 'no') {
            const hasRule = Boolean(cap.whenUnsupported?.[rt]?.[kind]);
            expect(hasRule, `${cap.id} ${rt}.${kind} is "no", and nothing tells the user`).toBe(true);
          }
        }
      }
      for (const [rt, byKind] of Object.entries(cap.whenUnsupported || {})) {
        for (const kind of Object.keys(byKind)) {
          const handledByFeature =
            (cap.kind === 'removed_node_feature' && Array.isArray(cap.featureKeys)) ||
            Boolean(cap.configPath && !cap.option);
          const handledByCopy = Boolean(cap.option);
          const handledByIr = Boolean(cap.irConstruct);
          const handledByDeployTarget = Boolean(cap.deployTarget);
          const handledByLifecycle = cap.kind === 'lifecycle';
          expect(
            handledByFeature || handledByCopy || handledByIr || handledByDeployTarget || handledByLifecycle,
            `${cap.id} (${rt}.${kind}) has a rule not handled by any evaluator`
          ).toBe(true);
        }
      }
    }
    // Unprobed kind throws rather than silently copying node->flow
    expect(() => supports('fnode-install-fbin', 'bun', 'flow')).toThrow(/no support entry/);
    expect(() => supports('fnet-flow-create', 'bun', 'node')).toThrow(/no support entry/);
  });

  test('buildFlowView, buildHostView, and buildPlayView match real init-features output', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fhp-views-real-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'src', 'index.js'), 'export default function(x){ return x; }\n');

      // 1. Flow atom with truthy non-boolean print flags, secrets, receive ask, and cjs format
      const flowAtom = {
        id: 'flow-flags',
        doc: {
          name: 'flow-flags',
          secrets: { api_key: { description: 'Test secret' } },
          features: {
            runtime: { type: 'bun' },
            project: { format: 'cjs' },
            print_runners: 'yes',
            print_steps: 'yes',
            print_form_mounts: 1,
            print_module_final_next: '1',
            form: true,
            receive_ask_enabled: true,
            app: { enabled: true },
            cli: {
              enabled: true,
              mcp: { enabled: true, sdk: 2, path: 'custom-mcp' },
              http: { enabled: true, path: 'run' },
            },
          },
        },
      };
      await initFeatures({
        atom: flowAtom,
        context: { kind: 'flow', project: { projectDir: tmpDir, runtime: { type: 'bun' } }, projectDir: tmpDir, templateDir: path.join(CLI_ROOT, 'template', 'fnet', 'bun') },
        setProgress: () => {},
      });

      // Normal flow: formEnabled is true
      expect(buildFlowView(flowAtom, { flow: { name: 'main', definition: { features: { back: true, history: true } } } })).toEqual({
        formEnabled: true,
        backEnabled: true,
        historyEnabled: true,
        parallelEnabled: false,
        parallelCancelEnabled: false,
        secretsEnabled: true,
        needsRedaction: true,
        receiveAskEnabled: true,
        printSteps: true,
        printStepsTimestamp: false,
        printRunners: true,
        printFormMounts: true,
        printModuleFinalNext: true,
        cjsCompat: true,
      });
      // Missing flow throws loudly
      expect(() => buildFlowView(flowAtom)).toThrow(/buildFlowView requires a flow object/);
      // Gated off for tool, cli flow, and server flow
      expect(buildFlowView(flowAtom, { flow: { name: 'main', definition: {} }, tool: true }).formEnabled).toBe(false);
      expect(buildFlowView(flowAtom, { flow: { name: 'cli', definition: {} } }).formEnabled).toBe(false);
      expect(buildFlowView(flowAtom, { flow: { name: 'srv', definition: { features: { server: true } } } }).formEnabled).toBe(false);

      // print_steps object variants
      const psOffAtom = structuredClone(flowAtom);
      psOffAtom.doc.features.print_steps = { enabled: false, timestamp: true };
      const psOff = buildFlowView(psOffAtom, { flow: { name: 'main', definition: {} } });
      expect(psOff.printSteps).toBe(false);
      expect(psOff.printStepsTimestamp).toBe(true);

      const psTsAtom = structuredClone(flowAtom);
      psTsAtom.doc.features.print_steps = { timestamp: true };
      const psTs = buildFlowView(psTsAtom, { flow: { name: 'main', definition: {} } });
      expect(psTs.printSteps).toBe(true);
      expect(psTs.printStepsTimestamp).toBe(true);

      // cjsCompat via library_cjs even when project.format is esm
      const libCjsAtom = structuredClone(flowAtom);
      libCjsAtom.doc.features.project = { format: 'esm' };
      libCjsAtom.doc.features.library_cjs = true;
      expect(buildFlowView(libCjsAtom, { flow: { name: 'main', definition: {} } }).cjsCompat).toBe(true);

      // 2. buildPlayView through real initFeatures
      expect(buildPlayView(flowAtom)).toEqual({
        app: flowAtom.doc.features.app.output.file,
        cliAppEnabled: false,
        mcpBasePath: 'custom-mcp',
        httpPath: '/run',
        mcpSdk: 2,
        program: flowAtom.doc.features.cli.output.file,
        secretsEnabled: true,
        rustRuntime: false,
      });

      // 3. buildHostView through real initFeatures (with and without top-level secrets)
      const nodeWithSecrets = {
        id: 'host-sec',
        doc: {
          name: 'host-sec',
          secrets: { token: { description: 'Host secret' } },
          features: { runtime: { type: 'bun' }, app: false, cli: false },
        },
      };
      await initFeatures({
        atom: nodeWithSecrets,
        context: { kind: 'node', project: { projectDir: tmpDir, runtime: { type: 'bun' } }, projectDir: tmpDir, templateDir: path.join(CLI_ROOT, 'template', 'fnode', 'bun') },
        setProgress: () => {},
      });
      expect(buildHostView(nodeWithSecrets, { kind: 'node', runtime: 'bun' })).toEqual({ secretsEnabled: true });

      const nodeNoSecrets = {
        id: 'host-nosec',
        doc: {
          name: 'host-nosec',
          features: { runtime: { type: 'bun' }, app: false, cli: false },
        },
      };
      await initFeatures({
        atom: nodeNoSecrets,
        context: { kind: 'node', project: { projectDir: tmpDir, runtime: { type: 'bun' } }, projectDir: tmpDir, templateDir: path.join(CLI_ROOT, 'template', 'fnode', 'bun') },
        setProgress: () => {},
      });
      expect(buildHostView(nodeNoSecrets, { kind: 'node', runtime: 'bun' })).toEqual({ secretsEnabled: false });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('bidirectional view-key contract: every view key is read and every template view reference exists', () => {
    const richAtom = {
      doc: {
        name: 'rich-view',
        version: '1.0.0',
        description: 'Rich',
        'npm::author': 'Author',
        'npm::description': 'Desc',
        'npm::bin': 'rich',
        features: {
          project: { format: 'cjs' },
          esm_enabled: true,
          library_cjs: true,
          dts_enabled: true,
          css_enabled: true,
          css: { options: { extract: true } },
          copy_enabled: true,
          copy_targets: [],
          host_enabled: true,
          host_flows: [],
          secrets_enabled: true,
          receive_ask_enabled: true,
          print_steps: { enabled: true, timestamp: true },
          print_runners: true,
          print_form_mounts: true,
          print_module_final_next: true,
          form_enabled: true,
          app: { enabled: true, react: true, export: true, extend: true, format: 'iife', props: { x: 1 }, dir: './dist/app' },
          app_icon: { from: 'icon.svg', name: 'icon.svg', href: 'icon.svg', type: 'image/svg+xml' },
          react_version: 18,
          react_app_state_enabled: true,
          multiple: false,
          play: { enabled: true },
          cli: {
            enabled: true,
            extend: true,
            host: '127.0.0.1',
            port: 3000,
            serves: { port_env: 'APP_PORT', host_env: 'APP_HOST' },
            fargs: { enabled: true, default: 'dev', tags: ['dev'] },
            http: { enabled: true, path: '/run' },
            webhook: { enabled: true },
            websocket: { enabled: true },
            pipeline: { enabled: true },
            a2a: { enabled: true },
            mcp: {
              enabled: true,
              sdk: 2,
              http: true,
              ws: true,
              path: '/mcp',
              session_idle: 1800,
              hosts: [],
              origins: [],
              tool: { name: 't', title: 'T', description: 'D', output: {}, annotations: {} },
            },
          },
          mcp_tools: [],
          mcp_resources: [],
          mcp_prompts: [],
          mcp_project_resources: [],
          mcp_completions: { prompts: [], resources: [] },
          mcp_subscriptions: false,
          mcp_updates: false,
          offered_entries: [],
        },
      },
    };

    const viewObjects = {
      cliView: buildCliView(richAtom, { kind: 'flow', runtime: 'bun' }),
      mcpView: buildMcpView(richAtom, { kind: 'flow' }),
      buildView: buildBuildView(richAtom, { kind: 'flow', runtime: 'bun', workspacePaths: FLAT_WS }),
      packageView: buildPackageView(richAtom, { kind: 'flow', runtime: 'bun' }),
      appView: buildAppView(richAtom, { kind: 'flow', runtime: 'bun' }),
      inputArgsView: buildInputArgsView(richAtom, { kind: 'flow', runtime: 'bun' }),
      hostView: buildHostView(richAtom, { kind: 'flow', runtime: 'bun' }),
      playView: buildPlayView(richAtom),
      windowView: buildWindowView(richAtom, { kind: 'flow', runtime: 'bun' }),
      flowView: buildFlowView(richAtom, { flow: { name: 'main', definition: {} } }),
      dockerView: buildDockerView(richAtom),
    };

    // Closed nested sub-objects whose keys must also match bidirectionally.
    const CLOSED_NESTED = {
      cliView: ['a2a', 'app', 'serves'],
      mcpView: ['projectTool'],
      appView: ['icon'],
      inputArgsView: ['cliFargs'],
    };

    // Allowlist:
    // - cliView.serves is passed whole to portFind/portOr/hostOr in serves.njk.
    // - flowView.cjsCompat is read in JS by src/builder/runtimes/bun/block-views.js (buildLibraryView).
    const UNREAD_ALLOWLIST = new Set([
      'cliView.serves.portEnv',
      'cliView.serves.hostEnv',
      'cliView.serves.port',
      'cliView.serves.host',
      'flowView.cjsCompat',
    ]);

    const expectedTopKeys = {};
    const expectedNestedKeys = {};
    for (const [viewName, view] of Object.entries(viewObjects)) {
      expectedTopKeys[viewName] = new Set(Object.keys(view));
      for (const nestedKey of CLOSED_NESTED[viewName] || []) {
        const sub = view[nestedKey];
        expect(sub && typeof sub === 'object' && !Array.isArray(sub), `${viewName}.${nestedKey} must be a non-null object in richAtom`).toBe(true);
        expectedNestedKeys[`${viewName}.${nestedKey}`] = new Set(Object.keys(sub));
      }
    }

    const walkNjk = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkNjk(full));
        else if (entry.name.endsWith('.njk')) out.push(full);
      }
      return out;
    };

    const viewNames = Object.keys(viewObjects);
    const refRe = new RegExp(`\\b(${viewNames.join('|')})\\.([A-Za-z_][A-Za-z0-9_]*)(?:\\.([A-Za-z_][A-Za-z0-9_]*))?`, 'g');
    const seenTop = Object.fromEntries(viewNames.map((v) => [v, new Set()]));
    const seenNested = Object.fromEntries(Object.keys(expectedNestedKeys).map((k) => [k, new Set()]));
    const unknownRefs = [];

    for (const file of walkNjk(path.join(CLI_ROOT, 'template'))) {
      const rel = path.relative(CLI_ROOT, file);
      const src = fs.readFileSync(file, 'utf8').replace(/\{#[\s\S]*?#\}/g, '');
      for (const m of src.matchAll(refRe)) {
        const [, viewName, topKey, subKey] = m;
        if (!expectedTopKeys[viewName].has(topKey)) {
          unknownRefs.push(`${rel}: ${viewName}.${topKey}`);
          continue;
        }
        seenTop[viewName].add(topKey);
        const nestedPath = `${viewName}.${topKey}`;
        if (subKey && expectedNestedKeys[nestedPath]) {
          if (!expectedNestedKeys[nestedPath].has(subKey)) {
            unknownRefs.push(`${rel}: ${nestedPath}.${subKey}`);
            continue;
          }
          seenNested[nestedPath].add(subKey);
        }
      }
    }

    const unreadKeys = [];
    for (const viewName of viewNames) {
      for (const topKey of expectedTopKeys[viewName]) {
        const fullPath = `${viewName}.${topKey}`;
        if (!seenTop[viewName].has(topKey) && !UNREAD_ALLOWLIST.has(fullPath)) {
          unreadKeys.push(fullPath);
        }
      }
    }
    for (const [nestedPath, keys] of Object.entries(expectedNestedKeys)) {
      for (const subKey of keys) {
        const fullPath = `${nestedPath}.${subKey}`;
        if (!seenNested[nestedPath].has(subKey) && !UNREAD_ALLOWLIST.has(fullPath)) {
          unreadKeys.push(fullPath);
        }
      }
    }

    expect(unknownRefs).toEqual([]);
    expect(unreadKeys).toEqual([]);
  });

  test('AST free-name guard locks free symbols per template tree and catches planted view/symbol mistakes', async () => {
    const BUILTINS = new Set(['true', 'false', 'null', 'undefined', 'none', 'loop', 'super', 'range', 'cycler', 'joiner']);
    const ALLOWED_FREE_BY_TREE = {
      'bun/app': new Set(['appView', 'atom']),
      'bun/build': new Set(['atom', 'buildView']),
      'bun/cli': new Set(['atom', 'cliView', 'mcpSchemaView', 'mcpView']),
      'bun/play': new Set(['playView']),
      'common/call-bin': new Set(['secretsEnabled']),
      'common/readme': new Set(['content', 'howto', 'input', 'output']),
      'common/secrets': new Set(['names']),
      'common/static': new Set([]),
      'deploy/to-docker': new Set(['config', 'dockerView', 'params']),
      'deploy/to-rust': new Set(['params']),
      'fnet/bun/blocks': new Set(['caller', 'flowView', 'stepView']),
      'fnet/bun/engine': new Set(['flow', 'flowView', 'library', 'ui']),
      'fnet/bun/workflow': new Set(['context', 'fingerprint', 'flowView', 'indexKey', 'name', 'receiveDefines', 'receives', 'typeId']),
      'fnet/project': new Set(['name', 'npm', 'runtime']),
      'fnet/rust': new Set(['cliMod', 'flow', 'flows', 'mainMod', 'rust', 'step', 'stepMacros']),
      'fnode/bun/engine': new Set(['atom', 'projectFormat']),
      'fnode/bun/gitignore': new Set([]),
      'fnode/bun/host': new Set(['atom', 'hostView']),
      'fnode/bun/input-args': new Set(['inputArgsView']),
      'fnode/bun/validate': new Set(['schemaView']),
      'fnode/bun/package': new Set(['atom', 'packageDependencies', 'packageDevDependencies', 'packagePeerDependencies', 'packageView']),
      'fnode/bun/tsconfig': new Set(['atom']),
      'fnode/project': new Set(['name', 'npm', 'runtime']),
      'fnode/rust/validate': new Set(['schemaView', 'emitInputFn']),
      'fnode/rust': new Set(['atom', 'cliCompileDevScript', 'cliCompileScript', 'content', 'exeExt', 'howto', 'input', 'mcpSchemaView', 'output', 'rust']),
      'window': new Set(['windowView']),
    };

    const collectFreeSymbols = (src) => {
      const ast = nunjucks.parser.parse(src);
      const free = new Set();
      const visitList = (nodes, scope) => {
        const local = new Set(scope);
        for (const node of nodes || []) {
          if (node && node.typename === 'Macro' && node.name?.value) local.add(node.name.value);
        }
        for (const node of nodes || []) visit(node, local);
      };
      const visit = (node, scope) => {
        if (!node || typeof node !== 'object') return;
        switch (node.typename) {
          case 'Root':
          case 'NodeList':
            visitList(node.children, scope);
            return;
          case 'Symbol':
            if (!scope.has(node.value) && !BUILTINS.has(node.value)) free.add(node.value);
            return;
          case 'LookupVal':
            visit(node.target, scope);
            if (node.val && node.val.typename !== 'Literal') visit(node.val, scope);
            return;
          case 'Filter':
            visit(node.args, scope);
            return;
          case 'FunCall':
            visit(node.name, scope);
            visit(node.args, scope);
            return;
          case 'KeywordArgs':
          case 'Dict':
            for (const pair of node.children || []) visit(pair.value, scope);
            return;
          case 'Set':
            visit(node.value, scope);
            visit(node.body, scope);
            for (const t of node.targets || []) if (t?.value) scope.add(t.value);
            return;
          case 'For': {
            visit(node.arr, scope);
            const loopScope = new Set(scope);
            const addTargets = (n) => {
              if (!n) return;
              if (n.typename === 'Symbol') loopScope.add(n.value);
              else if (n.children) n.children.forEach(addTargets);
            };
            addTargets(node.name);
            visit(node.body, loopScope);
            if (node.else_) visit(node.else_, scope);
            return;
          }
          case 'Macro': {
            if (node.name?.value) scope.add(node.name.value);
            const mScope = new Set(scope);
            for (const arg of node.args?.children || []) {
              if (arg.typename === 'Symbol') mScope.add(arg.value);
              else if (arg.typename === 'KeywordArgs') {
                for (const pair of arg.children || []) {
                  if (pair.key?.value) mScope.add(pair.key.value);
                  visit(pair.value, scope);
                }
              }
            }
            visit(node.body, mScope);
            return;
          }
          case 'Import':
            if (node.target) scope.add(typeof node.target === 'string' ? node.target : node.target.value);
            return;
          case 'FromImport':
            for (const n of node.names?.children || []) {
              if (typeof n === 'string') scope.add(n);
              else if (n?.typename === 'Symbol' && n.value) scope.add(n.value);
              else if (n && typeof n === 'object') for (const alias of Object.values(n)) scope.add(typeof alias === 'string' ? alias : alias?.value);
            }
            return;
          case 'Include':
          case 'Extends':
            return;
          case 'Is':
            visit(node.left, scope);
            if (node.right?.typename === 'FunCall') visit(node.right.args, scope);
            return;
          default:
            for (const [k, v] of Object.entries(node)) {
              if (k === 'typename' || k === 'lineno' || k === 'colno') continue;
              if (Array.isArray(v)) for (const item of v) visit(item, scope);
              else if (v && typeof v === 'object' && v.typename) visit(v, scope);
            }
        }
      };
      visit(ast, new Set());
      return [...free].sort();
    };

    const treeOf = (rel) => {
      if (rel.startsWith('template/fnet/bun/src/app/') || rel.startsWith('template/fnode/bun/src/app/')) return 'bun/app';
      if (rel.startsWith('template/fnode/bun/build')) return 'bun/build';
      if (rel.startsWith('template/fnet/bun/src/cli/') || rel.startsWith('template/fnode/bun/src/cli/')) return 'bun/cli';
      if (rel.startsWith('template/fnet/bun/play/')) return 'bun/play';
      if (rel === 'template/fnet/bun/src/default/engine.js.njk') return 'fnet/bun/engine';
      if (rel.startsWith('template/fnet/bun/src/default/workflow')) return 'fnet/bun/workflow';
      if (rel.startsWith('template/fnet/bun/src/default/')) return 'fnet/bun/blocks';
      if (rel === 'template/fnode/bun/src/default/engine.js.njk') return 'fnode/bun/engine';
      if (rel === 'template/fnode/bun/src/default/input.args.js.njk') return 'fnode/bun/input-args';
      if (rel === 'template/fnode/bun/src/default/validate_input.js.njk' || rel.startsWith('template/fnode/bun/src/default/validate/')) return 'fnode/bun/validate';
      if (rel.startsWith('template/fnode/bun/src/host/')) return 'fnode/bun/host';
      if (rel === 'template/fnode/bun/package.json.njk') return 'fnode/bun/package';
      if (rel === 'template/fnode/bun/tsconfig.json.njk') return 'fnode/bun/tsconfig';
      if (rel === 'template/fnode/bun/.gitignore.njk') return 'fnode/bun/gitignore';
      if (rel.startsWith('template/deploy/to-docker/')) return 'deploy/to-docker';
      if (rel.startsWith('template/deploy/to-rust/')) return 'deploy/to-rust';
      if (rel.startsWith('template/common/call-bin')) return 'common/call-bin';
      if (rel === 'template/common/readme.md.njk') return 'common/readme';
      if (rel === 'template/common/secrets.js.njk') return 'common/secrets';
      if (rel.startsWith('template/common/')) return 'common/static';
      if (rel.startsWith('template/fnet/project/')) return 'fnet/project';
      if (rel.startsWith('template/fnode/project/')) return 'fnode/project';
      if (rel.startsWith('template/fnet/rust/')) return 'fnet/rust';
      if (rel.startsWith('template/fnode/rust/src/bin/cli/core/validate/')) return 'fnode/rust/validate';
      if (rel.startsWith('template/fnode/rust/')) return 'fnode/rust';
      if (rel.startsWith('template/window/')) return 'window';
      throw new Error(`Unmapped template tree for ${rel}`);
    };

    const walkNjk = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkNjk(full));
        else if (entry.name.endsWith('.njk')) out.push(full);
      }
      return out.sort();
    };

    // 1. Check every tracked .njk file stays within its tree's allowed free symbols
    const unexpected = [];
    for (const full of walkNjk(path.join(CLI_ROOT, 'template'))) {
      const rel = path.relative(CLI_ROOT, full).split(path.sep).join('/');
      const tree = treeOf(rel);
      const allowed = ALLOWED_FREE_BY_TREE[tree];
      for (const sym of collectFreeSymbols(fs.readFileSync(full, 'utf8'))) {
        if (!allowed.has(sym)) unexpected.push(`${rel} (${tree}): ${sym}`);
      }
    }
    expect(unexpected).toEqual([]);

    // 2. Closed Proxy views + AST guard catch planted mistakes; dump works cleanly; lenient mode stays unwrapped
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-views-10-'));
    try {
      const strictEnv = createPartialEnv(tmpDir);
      const lenientEnv = createPartialEnv(tmpDir, { strictUndefined: false });
      const ctx = {
        flowView: { formEnabled: true, backEnabled: false },
        cliView: { httpEnabled: true, serves: { port: 3000, host: '127.0.0.1' }, a2a: { path: 'a2a' } },
        mcpView: {
          tools: [{ module: 'Tool_0' }],
          completions: { prompts: ['p'], resources: [] },
          projectTool: { output: { type: 'object', properties: { ok: { type: 'boolean' } } } },
        },
      };

      const renderStr = (env, src, tplName) => renderTemplate(new nunjucks.Template(src, env, tplName), ctx, tplName);

      // dump works cleanly through closed Proxy views
      expect(await renderStr(strictEnv, '{{ mcpView.projectTool.output | dump | safe }}', 'dump-out.njk')).toBe(
        '{"type":"object","properties":{"ok":{"type":"boolean"}}}'
      );
      expect(await renderStr(strictEnv, '{{ cliView.serves | dump | safe }}', 'dump-serves.njk')).toBe(
        '{"port":3000,"host":"127.0.0.1"}'
      );

      // Opt-out lenient mode does NOT wrap views in a throwing Proxy
      expect(await renderStr(lenientEnv, '{% if flowView["typo"] %}bad{% else %}ok{% endif %}', 'lenient.njk')).toBe('ok');
      expect(sealStrictViews({ flowView: ctx.flowView }, 'unit.njk').flowView).not.toBe(ctx.flowView);

      // Ten planted mistakes:
      // 1. Bracket typo on view -> closed Proxy
      await expect(renderStr(strictEnv, '{% if flowView["typo"] %}{% endif %}', 'm1.njk')).rejects.toThrow(
        /Unknown key "typo" on flowView in template m1\.njk/
      );
      // 2. Dot typo on view -> closed Proxy
      await expect(renderStr(strictEnv, '{% if flowView.typo %}{% endif %}', 'm2.njk')).rejects.toThrow(
        /Unknown key "typo" on flowView in template m2\.njk/
      );
      // 3. Typo in view name itself -> AST free-name guard
      expect(collectFreeSymbols('{% if flowVeiw.formEnabled %}{% endif %}').filter((s) => !ALLOWED_FREE_BY_TREE['fnet/bun/engine'].has(s))).toEqual(['flowVeiw']);
      // 4. Real view name used in a tree that does not pass it -> AST free-name guard
      expect(collectFreeSymbols('{% if cliView.httpEnabled %}{% endif %}').filter((s) => !ALLOWED_FREE_BY_TREE['fnet/bun/engine'].has(s))).toEqual(['cliView']);
      // 5. Nested typo on serves -> closed Proxy
      await expect(renderStr(strictEnv, '{% set serves = cliView.serves %}{% if serves.portt %}{% endif %}', 'm5.njk')).rejects.toThrow(
        /Unknown key "portt" on cliView\.serves in template m5\.njk/
      );
      // 6. Nested typo on mcpView.completions -> closed Proxy
      await expect(renderStr(strictEnv, '{% for x in mcpView.completions.promptz %}{% endfor %}', 'm6.njk')).rejects.toThrow(
        /Unknown key "promptz" on mcpView\.completions in template m6\.njk/
      );
      // 7. Loose symbol typo (and removed backEnabled) -> AST free-name guard
      expect(collectFreeSymbols('{% if backEnabledd %}{% endif %}').filter((s) => !ALLOWED_FREE_BY_TREE['fnet/bun/blocks'].has(s))).toEqual(['backEnabledd']);
      expect(collectFreeSymbols('{% if backEnabled %}{% endif %}').filter((s) => !ALLOWED_FREE_BY_TREE['fnet/bun/blocks'].has(s))).toEqual(['backEnabled']);
      // 8. Loose symbol typo projectFormatt -> AST free-name guard
      expect(collectFreeSymbols('{% if projectFormatt %}{% endif %}').filter((s) => !ALLOWED_FREE_BY_TREE['fnode/bun/engine'].has(s))).toEqual(['projectFormatt']);
      // 9. Nested typo on cliView.a2a -> closed Proxy
      await expect(renderStr(strictEnv, '{% if cliView.a2a.pathh %}{% endif %}', 'm9.njk')).rejects.toThrow(
        /Unknown key "pathh" on cliView\.a2a in template m9\.njk/
      );
      // 10. Loop item typo: printing throws via strictUndefined; `{% if %}` on array item stays open by design (arrays are unwrapped).
      await expect(renderStr(strictEnv, '{% for tool in mcpView.tools %}{{ tool.modulee }}{% endfor %}', 'm10a.njk')).rejects.toThrow(
        /attempted to output null or undefined value/
      );
      expect(await renderStr(strictEnv, '{% for tool in mcpView.tools %}{% if tool.modulee %}bad{% else %}open{% endif %}{% endfor %}', 'm10b.njk')).toBe('open');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Bun flow block/macro/type templates pass explicit macro args with zero with-context imports (#536)', () => {
    const BUILTINS = new Set(['true', 'false', 'null', 'undefined', 'none', 'loop', 'super', 'range', 'cycler', 'joiner', 'caller']);
    const BASE = path.join(CLI_ROOT, 'template', 'fnet', 'bun', 'src', 'default');
    const DIRS = ['blocks', 'macros', 'types'];
    const walkNjk = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkNjk(full));
        else if (entry.name.endsWith('.njk')) out.push(full);
      }
      return out.sort();
    };

    const files = DIRS.flatMap((d) => walkNjk(path.join(BASE, d)));
    const macroArities = {
      'block.header': 2,
      'block.definition': 2,
      'block.footer': 2,
      step_next: 1,
      step_assign: 1,
      step_modules: 2,
      step_library_header: 1,
      defaultOf: 2,
      hold_for_signal: 2,
    };

    const withContextViolations = [];
    const macroFreeViolations = [];
    const arityViolations = [];
    const seenMacros = new Set();

    const visit = (node, { rel, inMacro, macroName, scope, importedMacros }) => {
      if (!node || typeof node !== 'object') return;
      switch (node.typename) {
        case 'Import':
        case 'FromImport': {
          if (node.withContext) {
            withContextViolations.push(`${rel}:${node.lineno} uses with context`);
          }
          if (node.typename === 'Import' && node.target?.value) {
            importedMacros.add(node.target.value);
          } else if (node.typename === 'FromImport') {
            for (const n of node.names?.children || []) {
              if (typeof n === 'string') importedMacros.add(n);
              else if (n?.typename === 'Symbol' && n.value) importedMacros.add(n.value);
              else if (n && typeof n === 'object') {
                for (const alias of Object.values(n)) {
                  importedMacros.add(typeof alias === 'string' ? alias : alias?.value);
                }
              }
            }
          }
          return;
        }
        case 'Macro': {
          const name = node.name?.value;
          if (name) {
            seenMacros.add(name);
            importedMacros.add(name);
          }
          const mScope = new Set([...importedMacros, ...BUILTINS]);
          for (const arg of node.args?.children || []) {
            if (arg.typename === 'Symbol' && arg.value) mScope.add(arg.value);
          }
          visit(node.body, { rel, inMacro: true, macroName: name, scope: mScope, importedMacros });
          return;
        }
        case 'For': {
          visit(node.arr, { rel, inMacro, macroName, scope, importedMacros });
          const fScope = new Set(scope);
          const addTargets = (n) => {
            if (!n) return;
            if (n.typename === 'Symbol') fScope.add(n.value);
            else if (n.children) n.children.forEach(addTargets);
          };
          addTargets(node.name);
          visit(node.body, { rel, inMacro, macroName, scope: fScope, importedMacros });
          if (node.else_) visit(node.else_, { rel, inMacro, macroName, scope, importedMacros });
          return;
        }
        case 'Symbol':
          if (inMacro && !scope.has(node.value)) {
            macroFreeViolations.push(`${rel} macro ${macroName}: free symbol '${node.value}'`);
          }
          return;
        case 'LookupVal':
          visit(node.target, { rel, inMacro, macroName, scope, importedMacros });
          if (node.val && node.val.typename !== 'Literal') {
            visit(node.val, { rel, inMacro, macroName, scope, importedMacros });
          }
          return;
        case 'Filter':
          visit(node.args, { rel, inMacro, macroName, scope, importedMacros });
          return;
        case 'FunCall': {
          let callName = null;
          if (node.name?.typename === 'Symbol') {
            callName = node.name.value;
          } else if (
            node.name?.typename === 'LookupVal' &&
            node.name.target?.typename === 'Symbol' &&
            node.name.val?.typename === 'Literal'
          ) {
            callName = `${node.name.target.value}.${node.name.val.value}`;
          }
          if (callName && Object.hasOwn(macroArities, callName)) {
            const positional = (node.args?.children || []).filter((a) => a.typename !== 'KeywordArgs');
            const expected = macroArities[callName];
            if (positional.length !== expected) {
              arityViolations.push(`${rel}:${node.lineno} ${callName} called with ${positional.length} args (expected ${expected})`);
            }
          }
          // Skip validating callName itself as a free symbol when it's a known local/imported macro
          if (!(callName && importedMacros.has(callName))) {
            visit(node.name, { rel, inMacro, macroName, scope, importedMacros });
          }
          visit(node.args, { rel, inMacro, macroName, scope, importedMacros });
          return;
        }
        case 'KeywordArgs':
        case 'Dict':
          for (const pair of node.children || []) {
            visit(pair.value, { rel, inMacro, macroName, scope, importedMacros });
          }
          return;
        case 'Include':
        case 'Extends':
          return;
        default: {
          if (Array.isArray(node.children)) {
            const localMacros = new Set(importedMacros);
            for (const ch of node.children) {
              if (ch?.typename === 'Macro' && ch.name?.value) localMacros.add(ch.name.value);
            }
            for (const ch of node.children) {
              visit(ch, { rel, inMacro, macroName, scope: new Set([...scope, ...localMacros]), importedMacros: localMacros });
            }
            return;
          }
          for (const [k, v] of Object.entries(node)) {
            if (k === 'typename' || k === 'lineno' || k === 'colno') continue;
            if (Array.isArray(v)) {
              for (const item of v) visit(item, { rel, inMacro, macroName, scope, importedMacros });
            } else if (v && typeof v === 'object' && v.typename) {
              visit(v, { rel, inMacro, macroName, scope, importedMacros });
            }
          }
        }
      }
    };

    for (const file of files) {
      const rel = path.relative(CLI_ROOT, file).split(path.sep).join('/');
      const ast = nunjucks.parser.parse(fs.readFileSync(file, 'utf8'));
      visit(ast, { rel, inMacro: false, macroName: null, scope: new Set(BUILTINS), importedMacros: new Set() });
    }

    expect(withContextViolations).toEqual([]);
    expect(macroFreeViolations).toEqual([]);
    expect(arityViolations).toEqual([]);
    expect(seenMacros.size).toBe(10);
  });
});
