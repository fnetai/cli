import { describe, expect, test } from 'bun:test';
import { buildCliView, buildPlayView } from '../src/builder/common/cli-views.js';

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

    expect(buildCliView(atom)).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/demo-flow',
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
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

    expect(buildCliView(atom)).toEqual({
      mcpBasePath: "rpc/v1'\"\\${x}",
      httpPath: "/api/run'\"\\${y}",
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      elicitAsk: false,
      serves: null,
    });

    expect(
      buildCliView({
        doc: {
          name: 'a2a-app',
          features: {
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
      }),
    ).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/a2a-app',
      receiveAsk: true,
      cliExtend: true,
      mcpSdk2: true,
      elicitAsk: true,
      serves: {
        portEnv: 'A2A_APP_PORT',
        hostEnv: 'A2A_APP_HOST',
        port: 8080,
        host: '127.0.0.1',
      },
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
      }),
    ).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/sdk2-off',
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      elicitAsk: false,
      serves: {
        portEnv: 'X_PORT',
        hostEnv: 'X_HOST',
        port: null,
        host: null,
      },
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

    expect(buildCliView(atom)).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/my-service',
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      elicitAsk: false,
      serves: null,
    });

    expect(buildCliView({ doc: { features: { cli: {} } } })).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/',
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      elicitAsk: false,
      serves: null,
    });
    expect(buildCliView({ doc: { name: null, features: { cli: {} } } })).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/',
      receiveAsk: false,
      cliExtend: false,
      mcpSdk2: false,
      elicitAsk: false,
      serves: null,
    });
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
      mcpBasePath: 'custom-mcp',
      httpPath: '/orders',
      mcpSdk: 2,
      program: './dist/cli/esm/index.js',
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
      mcpBasePath: 'mcp',
      httpPath: '/cafe',
      mcpSdk: 0,
      program: '',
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
      mcpBasePath: 'mcp',
      httpPath: '/cafe',
      mcpSdk: 0,
      program: null,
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
});
