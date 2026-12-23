import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    ['build', (a, o) => buildBuildView(a, o)],
    ['package', (a, o) => buildPackageView(a, o)],
    ['app', (a, o) => buildAppView(a, o)],
    ['input-args', (a, o) => buildInputArgsView(a, o)],
    ['host', (a) => buildHostView(a)],
    ['play', (a) => buildPlayView(a)],
    ['flow', (a) => buildFlowView(a)],
    ['docker', (a) => buildDockerView(a)],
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
    expect(supports('cli-mode-a2a', 'rust', 'flow')).toBe('no');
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
        kind: 'flow',
        features: { cli: { a2a: true } },
      })
    ).toThrow("Feature 'cli.a2a' (A2A agent mode) is not supported in the Rust runtime yet.");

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
    ).toThrow("Flow 'main' uses 'skill:'");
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
    const emptyBuild = buildBuildView({}, { kind: 'node', runtime: 'bun' });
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

  test('every silentGap capability row has a real baseline fixture', async () => {
    const { CAPABILITIES } = await import('../src/builder/common/capabilities.js');
    const SILENT_GAP_FIXTURES = {
      'cli-mode-pipeline-lines': 'bn-cli-extend-fargs-tags',
      'cli-mode-pipeline-full': 'bf-cli-extend-all',
      'cli-mode-a2a': 'bn-cli-a2a-ignored',
      'host-bundle': 'rn-host-ignored',
      'app-ux-layer': 'rn-app-ignored',
      'deploy-atom-dryrun': 'rn-deploy-atom-refused',
      'removed-node-features': 'rn-removed-node-feat',
      'copy-target-transform': 'rn-copy-ignored',
    };
    const gapIds = CAPABILITIES
      .filter((c) => typeof c.silentGap === 'string' && c.silentGap.trim().length > 0)
      .map((c) => c.id)
      .sort();
    expect(Object.keys(SILENT_GAP_FIXTURES).sort()).toEqual(gapIds);

    const baselineSrc = fs.readFileSync(path.join(CLI_ROOT, 'scripts', 'verify-templates-baseline.mjs'), 'utf8');
    for (const [capId, fixtureId] of Object.entries(SILENT_GAP_FIXTURES)) {
      expect(
        baselineSrc.includes(`addSynth('${fixtureId}'`) || baselineSrc.includes(`addRef('${fixtureId}'`),
        `silentGap ${capId} maps to missing fixture '${fixtureId}' in scripts/verify-templates-baseline.mjs`,
      ).toBe(true);
    }
  });

  test('every "no" has a rule or silentGap, and every rule is reachable by an evaluator (#1241)', async () => {
    const { CAPABILITIES } = await import('../src/builder/common/capabilities.js');
    for (const cap of CAPABILITIES) {
      for (const [rt, byKind] of Object.entries(cap.support || {})) {
        for (const [kind, status] of Object.entries(byKind)) {
          if (status === 'no') {
            const hasRule = Boolean(cap.whenUnsupported?.[rt]?.[kind]);
            const hasGap = typeof cap.silentGap === 'string' && cap.silentGap.trim().length > 0;
            expect(hasRule || hasGap, `${cap.id} ${rt}.${kind} is "no" without rule or silentGap`).toBe(true);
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
          expect(
            handledByFeature || handledByCopy || handledByIr,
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
      expect(buildFlowView(flowAtom, { flow: { name: 'main', definition: {} } })).toEqual({
        formEnabled: true,
        secretsEnabled: true,
        receiveAskEnabled: true,
        printSteps: true,
        printStepsTimestamp: false,
        printRunners: true,
        printFormMounts: true,
        printModuleFinalNext: true,
        cjsCompat: true,
      });
      // Gated off for tool, cli flow, and server flow
      expect(buildFlowView(flowAtom, { flow: { name: 'main', definition: {} }, tool: true }).formEnabled).toBe(false);
      expect(buildFlowView(flowAtom, { flow: { name: 'cli', definition: {} } }).formEnabled).toBe(false);
      expect(buildFlowView(flowAtom, { flow: { name: 'srv', definition: { features: { server: true } } } }).formEnabled).toBe(false);

      // print_steps object variants
      const psOffAtom = structuredClone(flowAtom);
      psOffAtom.doc.features.print_steps = { enabled: false, timestamp: true };
      const psOff = buildFlowView(psOffAtom);
      expect(psOff.printSteps).toBe(false);
      expect(psOff.printStepsTimestamp).toBe(true);

      const psTsAtom = structuredClone(flowAtom);
      psTsAtom.doc.features.print_steps = { timestamp: true };
      const psTs = buildFlowView(psTsAtom);
      expect(psTs.printSteps).toBe(true);
      expect(psTs.printStepsTimestamp).toBe(true);

      // cjsCompat via library_cjs even when project.format is esm
      const libCjsAtom = structuredClone(flowAtom);
      libCjsAtom.doc.features.project = { format: 'esm' };
      libCjsAtom.doc.features.library_cjs = true;
      expect(buildFlowView(libCjsAtom).cjsCompat).toBe(true);

      // 2. buildPlayView through real initFeatures
      expect(buildPlayView(flowAtom)).toEqual({
        app: flowAtom.doc.features.app.output.file,
        mcpBasePath: 'custom-mcp',
        httpPath: '/run',
        mcpSdk: 2,
        program: flowAtom.doc.features.cli.output.file,
        secretsEnabled: true,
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
      buildView: buildBuildView(richAtom, { kind: 'flow', runtime: 'bun' }),
      packageView: buildPackageView(richAtom, { kind: 'flow', runtime: 'bun' }),
      appView: buildAppView(richAtom, { kind: 'flow', runtime: 'bun' }),
      inputArgsView: buildInputArgsView(richAtom, { kind: 'flow', runtime: 'bun' }),
      hostView: buildHostView(richAtom, { kind: 'flow', runtime: 'bun' }),
      playView: buildPlayView(richAtom),
      flowView: buildFlowView(richAtom, { flow: { name: 'main', definition: {} } }),
      dockerView: buildDockerView(richAtom),
    };

    // Closed nested sub-objects whose keys must also match bidirectionally.
    const CLOSED_NESTED = {
      cliView: ['a2a', 'serves'],
      mcpView: ['projectTool'],
      appView: ['icon'],
      inputArgsView: ['cliFargs'],
    };

    // Sole allowlist: cliView.serves is passed whole to portFind/portOr/hostOr in serves.njk.
    const UNREAD_ALLOWLIST = new Set([
      'cliView.serves.portEnv',
      'cliView.serves.hostEnv',
      'cliView.serves.port',
      'cliView.serves.host',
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
      let m;
      while ((m = refRe.exec(src)) !== null) {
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
});
