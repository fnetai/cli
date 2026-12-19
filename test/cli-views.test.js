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
    });

    expect(
      buildCliView({
        doc: {
          name: 'a2a-app',
          features: {
            receive_ask_enabled: true,
            cli: { extend: true },
          },
        },
      }),
    ).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/a2a-app',
      receiveAsk: true,
      cliExtend: true,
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
    });

    expect(buildCliView({ doc: { features: { cli: {} } } })).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/',
      receiveAsk: false,
      cliExtend: false,
    });
    expect(buildCliView({ doc: { name: null, features: { cli: {} } } })).toEqual({
      mcpBasePath: 'mcp',
      httpPath: '/',
      receiveAsk: false,
      cliExtend: false,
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
