import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import nunjucks from 'nunjucks';
import { createPartialEnv } from '../src/builder/common/render-template.js';
import { rustViewFlags, buildRustTemplateContext } from '../src/builder/runtimes/rust/api/template-context.js';
import initDependenciesRust from '../src/builder/runtimes/rust/api/init-dependencies.js';

const ROOT = path.resolve(import.meta.dir, '..');

const RUST_TEMPLATES = [
  ['template/fnode/rust', 'src/bin/cli.rs.njk'],
  ['template/fnode/rust', 'src/lib.rs.njk'],
  ['template/fnode/rust', 'Cargo.toml.njk'],
  ['template/fnode/rust', 'package.json.njk'],
  ['template/fnet/rust', 'src/flow_core.rs.njk'],
  ['template/fnet/rust', 'src/flow_engine.rs.njk'],
  ['template/fnet/rust', 'src/call_bin.rs.njk'],
];

const EXTRA_PKG_CTX = {
  exeExt: '',
  cliCompileScript: 'x',
  cliCompileDevScript: 'y',
};

const lit = (s) => JSON.stringify(s);

function makeSyntheticAtom(c) {
  const rust = {
    crateName: 'demo',
    libIdent: 'demo',
    binName: 'demo',
    version: '0.1.0',
    description: 'd',
    license: null,
    edition: '2021',
    profile: 'release',
    isAsync: c.isAsync,
    inputSchemaFields: c.validateInput ? [{ key: 'a', type: 'string' }] : [],
    rustDependencies: [{ tomlLine: 'serde = "1"' }],
  };
  if (c.validateInput) Object.assign(rust, { validateInput: true, inputSchemaJson: '{"type":"object"}' });
  if (c.http) Object.assign(rust, { httpEnabled: true, httpPath: '/demo' });
  if (c.webhook) rust.webhookEnabled = true;
  if (c.ws) rust.websocketEnabled = true;
  if (c.http || c.webhook) rust.httpServerEnabled = true;
  if (c.mcp) {
    Object.assign(rust, {
      mcpEnabled: true,
      mcpServerNameLiteral: lit('demo'),
      mcpServerVersionLiteral: lit('0.0.1'),
      mcpToolNameLiteral: lit('demo'),
      mcpToolDescriptionLiteral: lit(''),
      mcpToolInputSchemaJson: '{}',
      mcpToolInputSchemaPrettyJson: '{}',
      mcpToolHasInputSchema: c.mcpIn,
      mcpPathLiteral: lit('/mcp'),
      mcpSessionIdleMs: 1800000,
    });
    if (c.mcpTitle) rust.mcpToolTitleLiteral = lit('T');
    if (c.mcpOut) rust.mcpToolOutputSchemaJson = '{"type":"object"}';
    if (c.mcpAnn) rust.mcpToolAnnotationsJson = '{}';
    if (c.mcpFlowTools) {
      rust.mcpFlowTools = [
        { flowNameLiteral: lit('f'), nameLiteral: lit('f'), descriptionLiteral: lit(''), inputSchemaJson: '{}' },
      ];
    }
    if (c.mcpHttpEp) Object.assign(rust, { mcpHttpEndpointEnabled: true, mcpHttpInputPathLiteral: lit('/mcp/input') });
    if (c.mcpWsEp) Object.assign(rust, { mcpWsEndpointEnabled: true, mcpWsPathLiteral: lit('/mcp/ws') });
  }
  if (c.secrets) Object.assign(rust, { secretsEnabled: true, secretEntries: [] });
  if (c.flow >= 1) rust.isFlow = true;
  if (c.flow >= 2) rust.flowNeedsProcess = true;
  if (c.flow >= 3) rust.flowNeedsCallBin = true;

  const features = { cli: { enabled: true }, rust };
  if (c.res !== 'none') {
    features.mcp_project_resources = {
      empty: [],
      readme: [{ kind: 'readme', name: 'project-readme', uri: 'flownet://demo/readme', metadata: { title: 'Readme', description: 'Project readme', mimeType: 'text/markdown' }, rustTextLiteral: lit('# demo') }],
      input: [
        { kind: 'readme', name: 'project-readme', uri: 'flownet://demo/readme', metadata: { title: 'Readme', description: 'Project readme', mimeType: 'text/markdown' }, rustTextLiteral: lit('# demo') },
        { kind: 'input', name: 'project-input', uri: 'flownet://demo/input', metadata: { title: 'Input', description: 'Project input', mimeType: 'application/json' } },
      ],
    }[c.res];
  }
  return { coreRelativePath: '../src/index.rs', doc: { name: 'demo', ...(c.validateInput ? { input: { type: 'object' } } : {}), features } };
}

describe('Rust template context & rustViewFlags (#356 Step 2)', () => {
  test('rustViewFlags computes pure data flags, Rust mode order, and matches init-dependencies jsonschema gating', async () => {
    const empty = rustViewFlags();
    expect(empty.anyServerEnabled).toBe(false);
    expect(empty.availableModes).toEqual(['default', 'pipeline', 'call']);
    expect(empty.serverModes).toEqual([]);
    expect(empty.mcpNeedsValidation).toBe(false);
    expect(empty.inputSchemaMode).toBe('none');
    expect(empty.needsSchemaValidator).toBe(false);
    expect(empty.needsJsonschemaCrate).toBe(false);
    expect(empty.needsFormats).toBe(false);
    expect(empty.needsRegexCrate).toBe(false);
    expect(empty.mcpProjectResources).toEqual([]);
    expect(empty.mcpHasProjectResources).toBe(false);
    expect(empty.mcpHasInputResource).toBe(false);
    expect(empty.mcpToolHasMeta).toBe(false);
    expect(empty.serverHelpersSite).toBe(null);
    expect(empty.needsInvokeServerCore).toBe(false);

    // serverHelpersSite precedence: http > websocket > mcp > null, and needsInvokeServerCore gating
    expect(rustViewFlags({ httpServerEnabled: true, websocketEnabled: true, mcpEnabled: true })).toMatchObject({
      serverHelpersSite: 'http',
      needsInvokeServerCore: true,
    });
    expect(rustViewFlags({ websocketEnabled: true, mcpEnabled: true })).toMatchObject({
      serverHelpersSite: 'websocket',
      needsInvokeServerCore: true,
    });
    expect(rustViewFlags({ mcpEnabled: true })).toMatchObject({
      serverHelpersSite: 'mcp',
      needsInvokeServerCore: false,
    });
    expect(rustViewFlags({ mcpEnabled: true, mcpHttpEndpointEnabled: true })).toMatchObject({
      serverHelpersSite: 'mcp',
      needsInvokeServerCore: true,
    });
    expect(rustViewFlags({ mcpEnabled: true, mcpWsEndpointEnabled: true })).toMatchObject({
      serverHelpersSite: 'mcp',
      needsInvokeServerCore: true,
    });

    // Self-consistency: httpEnabled alone (without httpServerEnabled) still sets anyServerEnabled + serverModes
    const httpOnly = rustViewFlags({ httpEnabled: true });
    expect(httpOnly.anyServerEnabled).toBe(true);
    expect(httpOnly.pipelineEnabled).toBe(true);
    expect(httpOnly.availableModes).toEqual(['default', 'http', 'pipeline', 'call']);
    expect(httpOnly.serverModes).toEqual(['http']);

    const noPipeline = rustViewFlags({ pipelineDisabled: true, httpEnabled: true });
    expect(noPipeline.pipelineEnabled).toBe(false);
    expect(noPipeline.availableModes).toEqual(['default', 'http', 'call']);

    // All modes enabled preserves exact Rust ordering & pure mode names (zero Rust code strings)
    const allModes = rustViewFlags(
      {
        httpEnabled: true,
        webhookEnabled: true,
        websocketEnabled: true,
        mcpEnabled: true,
        mcpToolTitleLiteral: '"T"',
        mcpFlowTools: [{}],
      },
      [{ kind: 'readme' }, { kind: 'input' }]
    );
    expect(allModes.anyServerEnabled).toBe(true);
    expect(allModes.availableModes).toEqual(['default', 'http', 'pipeline', 'webhook', 'websocket', 'mcp', 'call']);
    expect(allModes.serverModes).toEqual(['http', 'webhook', 'websocket', 'mcp']);
    expect(allModes.mcpNeedsValidation).toBe(true);
    expect(allModes.needsSchemaValidator).toBe(true);
    expect(allModes.needsJsonschemaCrate).toBe(true);
    expect(allModes.needsFormats).toBe(true);
    expect(allModes.needsRegexCrate).toBe(true);

    // Split flag behavior when input schema uses 'own' mode (future Rust own validator)
    expect(rustViewFlags({ validateInput: true }, [], { schemaMode: 'own' })).toMatchObject({
      inputSchemaMode: 'own',
      needsSchemaValidator: true,
      needsJsonschemaCrate: false,
      needsFormats: false,
      needsRegexCrate: false,
    });
    expect(rustViewFlags({ validateInput: true, mcpEnabled: true, mcpToolHasInputSchema: true }, [], { schemaMode: 'own' })).toMatchObject({
      inputSchemaMode: 'own',
      needsSchemaValidator: true,
      needsJsonschemaCrate: true,
      needsFormats: true,
      needsRegexCrate: true,
    });
    expect(rustViewFlags({ validateInput: true, mcpEnabled: true, mcpFlowResources: [{ isTemplate: true }] }, [], { schemaMode: 'own' })).toMatchObject({
      inputSchemaMode: 'own',
      needsSchemaValidator: true,
      needsJsonschemaCrate: false,
      needsFormats: false,
      needsRegexCrate: true,
    });

    // Single source of truth with initDependenciesRust for jsonschema + regex
    for (const cfg of [
      { validateInput: false, mcpEnabled: false },
      { validateInput: true, mcpEnabled: false },
      { validateInput: false, mcpEnabled: true, mcpToolHasInputSchema: false },
      { validateInput: false, mcpEnabled: true, mcpToolHasInputSchema: true },
      { validateInput: false, mcpEnabled: true, mcpToolOutputSchemaJson: '{}' },
      { validateInput: false, mcpEnabled: true, mcpFlowTools: [{}] },
    ]) {
      const atom = { doc: { ...(cfg.validateInput ? { input: { type: 'object' } } : {}), features: { rust: { ...cfg } } } };
      await initDependenciesRust({ atom, setProgress: async () => {} });
      const depLines = atom.rustDependencies.map((d) => d.tomlLine);
      const flags = buildRustTemplateContext(atom).rust;
      const hasJsonschema = depLines.some((l) => l.startsWith('jsonschema ='));
      const hasRegex = depLines.some((l) => l.startsWith('regex ='));
      expect(hasJsonschema).toBe(flags.needsJsonschemaCrate);
      expect(hasRegex).toBe(flags.needsRegexCrate);
      if (cfg.validateInput && !cfg.mcpEnabled) {
        expect(hasJsonschema).toBe(false);
        expect(hasRegex).toBe(false);
      }
    }
    const fallbackAtom = {
      doc: { input: { type: 'object', unevaluatedProperties: false }, features: { rust: { validateInput: true, mcpEnabled: false } } },
    };
    await initDependenciesRust({ atom: fallbackAtom, setProgress: async () => {} });
    const fbLines = fallbackAtom.rustDependencies.map((d) => d.tomlLine);
    const fbFlags = buildRustTemplateContext(fallbackAtom).rust;
    expect(fbLines.some((l) => l.startsWith('jsonschema ='))).toBe(fbFlags.needsJsonschemaCrate);
    expect(fbFlags.needsJsonschemaCrate).toBe(true);
    expect(fbLines.some((l) => l.startsWith('regex ='))).toBe(fbFlags.needsRegexCrate);
  });

  test('buildRustTemplateContext never mutates atom.doc.features.rust and forwards extra keys', () => {
    const atom = {
      doc: {
        name: 'demo',
        features: {
          rust: { crateName: 'demo', httpEnabled: true },
          mcp_project_resources: [{ kind: 'readme', name: 'project-readme' }],
        },
      },
    };
    const before = JSON.stringify(atom.doc.features.rust);
    const ctx = buildRustTemplateContext(atom, { exeExt: '.exe' });

    expect(JSON.stringify(atom.doc.features.rust)).toBe(before);
    expect(ctx.atom).toBe(atom);
    expect(ctx.exeExt).toBe('.exe');
    expect(ctx.rust.crateName).toBe('demo');
    expect(ctx.rust.anyServerEnabled).toBe(true);
    expect(ctx.rust.mcpHasProjectResources).toBe(true);
    expect(ctx.rust.mcpHasInputResource).toBe(false);
    expect(ctx.rust.mcpProjectResources).toEqual([{ kind: 'readme', name: 'project-readme' }]);
    expect(ctx.schemaView).toEqual({
      mode: 'none',
      needsFormats: false,
      library: null,
      own: null,
    });

    const validatedAtom = {
      doc: {
        name: 'demo',
        input: { type: 'object', properties: { a: { type: 'string' } } },
        features: {
          rust: { crateName: 'demo', validateInput: true, inputSchemaJson: '{"type":"object"}' },
        },
      },
    };
    const validatedCtx = buildRustTemplateContext(validatedAtom);
    expect(validatedCtx.schemaView.mode).toBe('own');
    expect(validatedCtx.schemaView.needsFormats).toBe(false);
    expect(validatedCtx.schemaView.library).toBe(null);
    expect(validatedCtx.schemaView.own).not.toBe(null);

    const fallbackAtom = {
      doc: {
        name: 'demo',
        input: { type: 'object', unevaluatedProperties: false },
        features: {
          rust: { crateName: 'demo', validateInput: true, inputSchemaJson: '{"type":"object","unevaluatedProperties":false}' },
        },
      },
    };
    const fallbackCtx = buildRustTemplateContext(fallbackAtom);
    expect(fallbackCtx.schemaView).toEqual({
      mode: 'library',
      needsFormats: true,
      library: { inputSchemaJson: '{"type":"object","unevaluatedProperties":false}' },
      own: null,
    });
  });

  test('sampled combinatorial render across all 7 Rust templates (step 64) satisfies flag invariants with zero render errors', () => {
    const compiled = RUST_TEMPLATES.map(([dir, rel]) => {
      const env = createPartialEnv(path.join(ROOT, dir));
      const full = path.join(ROOT, dir, rel);
      return new nunjucks.Template(fs.readFileSync(full, 'utf8'), env, full, true);
    });

    const keys = [
      'http', 'webhook', 'ws', 'mcp', 'validateInput',
      'mcpIn', 'mcpOut', 'mcpFlowTools', 'mcpTitle', 'mcpAnn',
      'mcpHttpEp', 'mcpWsEp', 'isAsync', 'secrets',
    ];
    const combos = [];
    for (let m = 0; m < (1 << keys.length); m++) {
      const c = {};
      keys.forEach((k, i) => { c[k] = Boolean(m & (1 << i)); });
      if (!c.mcp && (c.mcpIn || c.mcpOut || c.mcpFlowTools || c.mcpTitle || c.mcpAnn || c.mcpHttpEp || c.mcpWsEp)) {
        continue;
      }
      combos.push(c);
    }

    const sampleStep = 64;
    const ress = ['none', 'empty', 'readme', 'input'];
    let idx = 0;
    let renderedCount = 0;

    for (const base of combos) {
      for (const res of ress) {
        for (const flow of [0, 1, 2, 3]) {
          idx++;
          if (idx % sampleStep !== 0) continue;
          const c = { ...base, res, flow };
          const atom = makeSyntheticAtom(c);
          const origRustSnapshot = JSON.stringify(atom.doc.features.rust);

          for (let i = 0; i < compiled.length; i++) {
            if (i >= 4 && flow === 0) continue;
            const ctx = buildRustTemplateContext(atom, i === 3 ? EXTRA_PKG_CTX : {});
            const out = compiled[i].render(ctx);
            expect(typeof out).toBe('string');
            expect(out.length).toBeGreaterThan(0);
            renderedCount++;

            // Verify key flag invariants on cli.rs.njk (i === 0)
            if (i === 0) {
              expect(out.includes('fn extract_http_bind_opts(')).toBe(ctx.rust.anyServerEnabled);
              expect(out.includes('fn ajv_regex_match(')).toBe(ctx.rust.needsFormats);
              expect(out.includes('fn format_mcp_validation_error(')).toBe(ctx.rust.mcpNeedsValidation);
              expect(out.includes('const MCP_TOOL_INPUT_SCHEMA_PRETTY_JSON:')).toBe(
                Boolean(ctx.rust.mcpEnabled && ctx.rust.mcpHasInputResource)
              );
              expect(out.includes('const MCP_PROJECT_RESOURCES:')).toBe(
                Boolean(ctx.rust.mcpEnabled && ctx.rust.mcpHasProjectResources)
              );
              expect(out.match(/\bfn write_server_log_line\(/g)?.length ?? 0).toBe(
                ctx.rust.serverHelpersSite ? 1 : 0
              );
              expect(out.match(/\bfn bind_http_listener\(/g)?.length ?? 0).toBe(
                ctx.rust.serverHelpersSite ? 1 : 0
              );
              expect(out.match(/\bfn invoke_server_core\(/g)?.length ?? 0).toBe(
                ctx.rust.needsInvokeServerCore ? 1 : 0
              );
              if (ctx.rust.anyServerEnabled) {
                const expectedCond = ctx.rust.serverModes
                  .map((m) => (m === 'mcp' ? 'cli_mode == "mcp" && mcp_transport == "http"' : `cli_mode == "${m}"`))
                  .join(' || ');
                expect(out).toContain(`let (cli_port, cli_host) = if ${expectedCond} {`);
              }
            }
          }
          expect(JSON.stringify(atom.doc.features.rust)).toBe(origRustSnapshot);
        }
      }
    }

    expect(renderedCount).toBeGreaterThan(10_000);
  });

  test('exhaustive 128-shape server helper dedupe covers all serverHelpersSite sites and exact fn counts', () => {
    const cliRoot = path.join(ROOT, 'template/fnode/rust');
    const cliPath = path.join(cliRoot, 'src/bin/cli.rs.njk');
    const cliTpl = new nunjucks.Template(
      fs.readFileSync(cliPath, 'utf8'),
      createPartialEnv(cliRoot),
      cliPath
    );

    const bools = [false, true];
    const sitesSeen = new Set();
    let renders = 0;

    for (const http of bools) {
      for (const webhook of bools) {
        for (const ws of bools) {
          for (const mcp of bools) {
            for (const mcpHttpEp of bools) {
              for (const mcpWsEp of bools) {
                for (const isAsync of bools) {
                  const atom = makeSyntheticAtom({
                    isAsync,
                    validateInput: false,
                    http,
                    webhook,
                    ws,
                    mcp,
                    mcpIn: false,
                    mcpTitle: false,
                    mcpOut: false,
                    mcpAnn: false,
                    mcpFlowTools: false,
                    mcpHttpEp,
                    mcpWsEp,
                    secrets: false,
                    res: 'none',
                    flow: 0,
                  });
                  const ctx = buildRustTemplateContext(atom);
                  const out = cliTpl.render(ctx);
                  renders++;

                  const expectedSite = (http || webhook) ? 'http' : ws ? 'websocket' : mcp ? 'mcp' : null;
                  const expectedInvoke = Boolean(http || webhook || ws || (mcp && (mcpHttpEp || mcpWsEp)));
                  expect(ctx.rust.serverHelpersSite).toBe(expectedSite);
                  expect(ctx.rust.needsInvokeServerCore).toBe(expectedInvoke);
                  sitesSeen.add(expectedSite);

                  const expectedHelpers = expectedSite ? 1 : 0;
                  expect(out.match(/\bfn write_server_log_line\(/g)?.length ?? 0).toBe(expectedHelpers);
                  expect(out.match(/\bfn bind_dual_stack\(/g)?.length ?? 0).toBe(expectedHelpers);
                  expect(out.match(/\bfn bind_http_listener\(/g)?.length ?? 0).toBe(expectedHelpers);
                  expect(out.match(/\bfn invoke_server_core\(/g)?.length ?? 0).toBe(expectedInvoke ? 1 : 0);

                  // Verify helpers were emitted at the expected site in cli.rs
                  const logIdx = out.indexOf('fn write_server_log_line(');
                  if (expectedSite === 'http') {
                    const corsIdx = out.indexOf('fn cors_response(');
                    const anchorIdx = http
                      ? out.indexOf('async fn handle_http_request(')
                      : out.indexOf('struct WebhookConfig {');
                    expect(logIdx).toBeGreaterThan(corsIdx);
                    expect(logIdx).toBeLessThan(anchorIdx);
                  } else if (expectedSite === 'websocket') {
                    const wsIdx = out.indexOf('async fn process_ws_text(');
                    expect(logIdx).toBeGreaterThan(-1);
                    expect(logIdx).toBeLessThan(wsIdx);
                  } else if (expectedSite === 'mcp') {
                    const mcpConstIdx = out.indexOf('const MCP_HTTP_PATH:');
                    expect(logIdx).toBeGreaterThan(-1);
                    expect(logIdx).toBeLessThan(mcpConstIdx);
                  } else {
                    expect(logIdx).toBe(-1);
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(renders).toBe(128);
    expect(sitesSeen).toEqual(new Set(['http', 'websocket', 'mcp', null]));
  });

  test('callBinSha2Crate switches between sha2 and sha2_callbin based on webhookEnabled', () => {
    expect(rustViewFlags({ webhookEnabled: false }).callBinSha2Crate).toBe('sha2');
    expect(rustViewFlags({ webhookEnabled: true }).callBinSha2Crate).toBe('sha2_callbin');
    expect(buildRustTemplateContext({ doc: { features: { rust: { webhookEnabled: true } } } }).rust.callBinSha2Crate)
      .toBe('sha2_callbin');
  });
});
