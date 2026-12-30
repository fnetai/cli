import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCliView } from '../src/builder/common/views/cli.js';
import { buildPlayView } from '../src/builder/common/views/play.js';
import createCli from '../src/builder/api/create-cli/index.js';
import initFeaturesRust from '../src/builder/runtimes/rust/api/init-features.js';
import { createPartialEnv, renderPartialFile } from '../src/builder/common/render-template.js';

const REPO_ROOT = path.resolve(import.meta.dir, '..');

describe('cli-views (#386)', () => {
  test('buildCliView resolves MCP and HTTP defaults without mutating atom', () => {
    const atom = {
      doc: {
        name: 'demo-flow',
        features: {
          cli: { enabled: true },
        },
      },
    };
    const snapshot = JSON.stringify(atom);

    expect(buildCliView(atom, { kind: 'flow' })).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/demo-flow',
      jsonDepthGuard: false,
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: false,
      elicitAsk: false,
      serves: null,
    });
    expect(JSON.stringify(atom)).toBe(snapshot);
  });

  test('buildCliView preserves custom paths including hazard characters', () => {
    const atom = {
      doc: {
        name: 'fallback',
        features: {
          cli: {
            mcp: { path: "rpc/v1'\"\\${x}" },
            http: { path: "api/run'\"\\${y}" },
          },
        },
      },
    };

    expect(buildCliView(atom, { kind: 'flow' })).toMatchObject({
      mcpBasePath: "rpc/v1'\"\\${x}",
      httpPath: "/api/run'\"\\${y}",
      jsonDepthGuard: false,
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: false,
      elicitAsk: false,
      serves: null,
    });

    const a2aAtom = {
      doc: {
        name: 'a2a-app',
        features: {
          runtime: { type: 'bun' },
          receive_ask_enabled: true,
          cli: {
            extend: true,
            a2a: { enabled: true },
            mcp: { enabled: true, sdk: 2 },
            port: 8080,
            host: '127.0.0.1',
            serves: { port_env: 'A2A_APP_PORT', host_env: 'A2A_APP_HOST' },
          },
        },
      },
    };
    expect(buildCliView(a2aAtom, { kind: 'flow' })).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/a2a-app',
      jsonDepthGuard: true,
      receiveAsk: true,
      cliExtend: true,
      mcpSdk2: true,
      a2aEnabled: true,
      elicitAsk: true,
      serves: {
        portEnv: 'A2A_APP_PORT',
        hostEnv: 'A2A_APP_HOST',
        port: 8080,
        host: '127.0.0.1',
      },
    });
    // Bun node ignores cli.a2a (no a2a template in fnode) while keeping jsonDepthGuard on raw flag.
    expect(buildCliView({
      doc: {
        name: 'a2a-node',
        features: {
          runtime: { type: 'bun' },
          cli: { a2a: { enabled: true } },
        },
      },
    }, { kind: 'node' })).toMatchObject({
      a2aEnabled: false,
      jsonDepthGuard: true,
    });

    // mcpSdk2 requires mcp.enabled === true; elicitAsk requires receiveAsk
    expect(
      buildCliView({
        doc: {
          name: 'sdk2-off',
          features: {
            receive_ask_enabled: false,
            cli: {
              mcp: { enabled: false, sdk: 2 },
              a2a: { enabled: true },
              serves: { port_env: 'X_PORT', host_env: 'X_HOST' },
            },
          },
        },
      }, { kind: 'flow' }),
    ).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/sdk2-off',
      jsonDepthGuard: true,
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: true,
      elicitAsk: false,
      serves: {
        portEnv: 'X_PORT',
        hostEnv: 'X_HOST',
        port: null,
        host: null,
      },
    });

    // receiveAsk + MCP SDK v1 (without A2A) keeps elicitAsk and jsonDepthGuard false
    expect(
      buildCliView({
        doc: {
          name: 'sdk1-ask',
          features: {
            runtime: { type: 'bun' },
            receive_ask_enabled: true,
            cli: {
              mcp: { enabled: true, sdk: 1 },
              a2a: { enabled: false },
            },
          },
        },
      }, { kind: 'flow' }),
    ).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/sdk1-ask',
      jsonDepthGuard: false,
      receiveAsk: true,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: false,
      elicitAsk: false,
      serves: null,
    });
  });

  test('buildCliView falls back on empty string paths and non-string/missing name', () => {
    const atom = {
      doc: {
        name: 'my-service',
        features: {
          cli: {
            mcp: { path: '' },
            http: { path: '' },
          },
        },
      },
    };

    expect(buildCliView(atom, { kind: 'node' })).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/my-service',
      jsonDepthGuard: false,
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: false,
      elicitAsk: false,
      serves: null,
    });

    expect(buildCliView({ doc: { features: { cli: {} } } }, { kind: 'node' })).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/',
      jsonDepthGuard: false,
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: false,
      elicitAsk: false,
      serves: null,
    });
    expect(buildCliView({ doc: { name: null, features: { cli: {} } } }, { kind: 'node' })).toMatchObject({
      mcpBasePath: 'mcp',
      httpPath: '/',
      jsonDepthGuard: false,
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      a2aEnabled: false,
      elicitAsk: false,
      serves: null,
    });

    // #409: buildCliView refuses non-object cli.serves and invalid env var names (null stays unset)
    expect(buildCliView({ doc: { name: 'demo', features: { cli: { serves: null } } } }).serves).toBeNull();
    for (const badServes of [[], 'MY_APP', 123, true, false]) {
      expect(() =>
        buildCliView({ doc: { name: 'demo', features: { cli: { serves: badServes } } } })
      ).toThrow(/cli\.serves must be an object/);
    }
    for (const badEnv of [undefined, '', '123_BAD', 'MY-PORT', 'FOO=1\nRUN id', 'A B']) {
      expect(() =>
        buildCliView({
          doc: { name: 'demo', features: { cli: { serves: { port_env: badEnv, host_env: 'OK_HOST' } } } },
        })
      ).toThrow(/cli\.serves\.port_env must be a valid environment variable name/);
      expect(() =>
        buildCliView({
          doc: { name: 'demo', features: { cli: { serves: { port_env: 'OK_PORT', host_env: badEnv } } } },
        })
      ).toThrow(/cli\.serves\.host_env must be a valid environment variable name/);
    }
  });

  test('buildPlayView resolves enabled/disabled constants, empty output.file, and MCP SDK', () => {
    const enabled = {
      doc: {
        name: 'cafe',
        features: {
          app: { enabled: true, output: { file: './dist/app/esm/index.js' } },
          cli: {
            enabled: true,
            output: { file: './dist/cli/esm/index.js' },
            mcp: { enabled: true, sdk: 2, path: 'custom-mcp' },
            http: { enabled: true, path: 'orders' },
          },
        },
      },
    };
    expect(buildPlayView(enabled)).toEqual({
      app: './dist/app/esm/index.js',
      cliAppEnabled: false,
      mcpBasePath: 'custom-mcp',
      httpPath: '/orders',
      mcpSdk: 2,
      program: './dist/cli/esm/index.js',
      secretsEnabled: false,
      rustRuntime: false,
    });

    // Empty output.file stays '' (uses ??, not ||)
    const emptyOutputFile = {
      doc: {
        name: 'cafe',
        features: {
          app: { enabled: true, output: { file: '' } },
          cli: { enabled: true, output: { file: '' } },
        },
      },
    };
    expect(buildPlayView(emptyOutputFile)).toEqual({
      app: '',
      cliAppEnabled: false,
      mcpBasePath: 'mcp',
      httpPath: '/cafe',
      mcpSdk: 0,
      program: '',
      secretsEnabled: false,
      rustRuntime: false,
    });

    const disabled = {
      doc: {
        name: 'cafe',
        features: {
          app: { enabled: false, output: { file: './dist/app/esm/index.js' } },
          cli: {
            enabled: false,
            output: { file: './dist/cli/esm/index.js' },
            mcp: { enabled: false, sdk: 2 },
          },
        },
      },
    };
    expect(buildPlayView(disabled)).toEqual({
      app: null,
      cliAppEnabled: false,
      mcpBasePath: 'mcp',
      httpPath: '/cafe',
      mcpSdk: 0,
      program: null,
      secretsEnabled: false,
      rustRuntime: false,
    });

    const mcpNoSdk = {
      doc: {
        name: 'cafe',
        features: {
          cli: {
            enabled: true,
            output: { file: './dist/cli/esm/index.js' },
            mcp: { enabled: true },
          },
        },
      },
    };
    expect(buildPlayView(mcpNoSdk).mcpSdk).toBe(0);
  });

  test('Bun–Rust twin parity for http.path and mcp.path with and without leading slashes (#402)', async () => {
    const httpCases = [
      { input: 'lead', expected: '/lead' },
      { input: '/lead', expected: '/lead' },
      { input: '///lead', expected: '/lead' },
      { input: 'lead/', expected: '/lead/' },
      { input: '/lead/', expected: '/lead/' },
      { input: 'api/v1/lead', expected: '/api/v1/lead' },
      { input: '/api/v1/lead', expected: '/api/v1/lead' },
      { input: '/', expected: '/' },
      { input: '', expected: '/demo' },
      { input: undefined, expected: '/demo' },
    ];

    const mcpCases = [
      { input: 'rpc', expected: '/rpc' },
      { input: '/rpc', expected: '/rpc' },
      { input: '///rpc', expected: '/rpc' },
      { input: 'rpc/', expected: '/rpc/' },
      { input: '/rpc/', expected: '/rpc/' },
      { input: 'v1/mcp', expected: '/v1/mcp' },
      { input: '/v1/mcp', expected: '/v1/mcp' },
      { input: 5, expected: '/5' },
      { input: '/', expected: '/mcp' },
      { input: '///', expected: '/mcp' },
      { input: '', expected: '/mcp' },
      { input: undefined, expected: '/mcp' },
    ];

    const rustTemplateRoot = path.join(REPO_ROOT, 'template', 'fnode', 'rust');
    const rustEnv = createPartialEnv(rustTemplateRoot);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-views-402-twin-'));
    try {
      for (const { input, expected } of httpCases) {
        // Rust side: initFeaturesRust + rendered constants.rs
        const rustAtom = {
          id: 'demo',
          type: 'node',
          coreFilePath: path.join(tmpDir, 'missing.rs'),
          doc: {
            name: 'demo',
            features: {
              runtime: { type: 'rust' },
              cli: { enabled: true, http: { enabled: true, ...(input !== undefined ? { path: input } : {}) } },
            },
          },
        };
        await initFeaturesRust({ atom: rustAtom, context: { dev: false }, setProgress: () => {} });
        const rustConst = await renderPartialFile(
          path.join(rustTemplateRoot, 'src', 'bin', 'cli', 'modes', 'http', 'constants.rs.njk'),
          rustEnv,
          { rust: rustAtom.doc.features.rust },
        );
        const rustMatch = rustConst.match(/const HTTP_PATH: &str = ("(?:[^"\\]|\\.)*");/);
        expect(rustMatch).not.toBeNull();
        const rustRoute = JSON.parse(rustMatch[1]);
        expect(rustRoute).toBe(expected);

        // Bun side (both fnode and fnet): buildCliView + buildPlayView + rendered src/cli/index.js
        for (const kind of ['fnode', 'fnet']) {
          const outDir = path.join(tmpDir, `http-${kind}-${String(input).replace(/[^a-z0-9]/gi, '_')}`);
          fs.mkdirSync(outDir, { recursive: true });
          const bunAtom = {
            id: 'demo',
            type: kind === 'fnet' ? 'workflow' : 'node',
            relativePath: '../default/index.js',
            doc: {
              name: 'demo',
              version: '1.0.0',
              features: {
                runtime: { type: 'bun' },
                cli_default_entry_file: 'index.js',
                main_default_entry_file: 'index.js',
                cli: {
                  enabled: true,
                  http: { enabled: true, ...(input !== undefined ? { path: input } : {}) },
                  mcp: {},
                  webhook: {},
                  websocket: {},
                  pipeline: {},
                  call: {},
                  a2a: {},
                },
              },
            },
          };
          expect(buildCliView(bunAtom).httpPath).toBe(rustRoute);
          expect(buildPlayView(bunAtom).httpPath).toBe(rustRoute);
          await createCli({
            atom: bunAtom,
            setProgress: () => {},
            context: {
              projectDir: outDir,
              kind: kind === 'fnet' ? 'flow' : 'node',
              templateDir: path.join(REPO_ROOT, 'template', kind, 'bun'),
              templateDirs: kind === 'fnet'
                ? [path.join(REPO_ROOT, 'template', 'fnet', 'bun'), path.join(REPO_ROOT, 'template', 'fnode', 'bun')]
                : [path.join(REPO_ROOT, 'template', 'fnode', 'bun')],
              atom: bunAtom,
            },
            packageDependencies: [],
          });
          const bunSrc = fs.readFileSync(path.join(outDir, 'src', 'cli', 'index.js'), 'utf8');
          const bunMatch = bunSrc.match(/const path = '((?:[^'\\]|\\.)*)';/);
          expect(bunMatch).not.toBeNull();
          expect(bunMatch[1]).toBe(rustRoute);
        }
      }

      for (const { input, expected } of mcpCases) {
        // Rust side: initFeaturesRust + rendered constants.rs
        const rustAtom = {
          id: 'demo',
          type: 'node',
          coreFilePath: path.join(tmpDir, 'missing.rs'),
          doc: {
            name: 'demo',
            features: {
              runtime: { type: 'rust' },
              cli: { enabled: true, mcp: { enabled: true, ...(input !== undefined ? { path: input } : {}) } },
            },
          },
        };
        await initFeaturesRust({ atom: rustAtom, context: { dev: false }, setProgress: () => {} });
        const rustConst = await renderPartialFile(
          path.join(rustTemplateRoot, 'src', 'bin', 'cli', 'modes', 'mcp', 'transport-http', 'constants.rs.njk'),
          rustEnv,
          { rust: rustAtom.doc.features.rust },
        );
        const rustMatch = rustConst.match(/const MCP_HTTP_PATH: &str = ("(?:[^"\\]|\\.)*");/);
        expect(rustMatch).not.toBeNull();
        const rustRoute = JSON.parse(rustMatch[1]);
        expect(rustRoute).toBe(expected);

        // Bun side (both fnode and fnet, both MCP SDK v1 and v2): buildCliView + buildPlayView + rendered src/cli/index.js
        for (const kind of ['fnode', 'fnet']) {
          for (const sdk of [1, 2]) {
            const outDir = path.join(tmpDir, `mcp-${kind}-v${sdk}-${String(input).replace(/[^a-z0-9]/gi, '_')}`);
            fs.mkdirSync(outDir, { recursive: true });
            const bunAtom = {
              id: 'demo',
              type: kind === 'fnet' ? 'workflow' : 'node',
              relativePath: '../default/index.js',
              doc: {
                name: 'demo',
                version: '1.0.0',
                features: {
                  runtime: { type: 'bun' },
                  cli_default_entry_file: 'index.js',
                  main_default_entry_file: 'index.js',
                  offered_entries: [],
                  mcp_tools: [],
                  mcp_resources: [],
                  mcp_prompts: [],
                  cli: {
                    enabled: true,
                    mcp: { enabled: true, sdk, http: true, ...(input !== undefined ? { path: input } : {}) },
                    http: {},
                    webhook: {},
                    websocket: {},
                    pipeline: {},
                    call: {},
                    a2a: {},
                  },
                },
              },
            };
            const view = buildCliView(bunAtom);
            expect(`/${view.mcpBasePath}`).toBe(rustRoute);
            expect(`/${buildPlayView(bunAtom).mcpBasePath}`).toBe(rustRoute);
            await createCli({
              atom: bunAtom,
              setProgress: () => {},
              context: {
                projectDir: outDir,
                kind: kind === 'fnet' ? 'flow' : 'node',
                templateDir: path.join(REPO_ROOT, 'template', kind, 'bun'),
                templateDirs: kind === 'fnet'
                  ? [path.join(REPO_ROOT, 'template', 'fnet', 'bun'), path.join(REPO_ROOT, 'template', 'fnode', 'bun')]
                  : [path.join(REPO_ROOT, 'template', 'fnode', 'bun')],
                atom: bunAtom,
              },
              packageDependencies: [],
            });
            const bunSrc = fs.readFileSync(path.join(outDir, 'src', 'cli', 'index.js'), 'utf8');
            const bunMatch = sdk === 2
              ? bunSrc.match(/const basePath = ("(?:[^"\\]|\\.)*");/)
              : bunSrc.match(/const basePath = '((?:[^'\\]|\\.)*)';/);
            expect(bunMatch).not.toBeNull();
            const bunBasePath = sdk === 2 ? JSON.parse(bunMatch[1]) : bunMatch[1];
            expect(`/${bunBasePath}`).toBe(rustRoute);
          }
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
