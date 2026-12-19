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
      mcpPath: 'mcp',
      httpPath: '/demo-flow',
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
      mcpPath: "rpc/v1'\"\\${x}",
      httpPath: "/api/run'\"\\${y}",
    });
  });

  test('buildCliView falls back on empty string paths matching template `or` semantics', () => {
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
      mcpPath: 'mcp',
      httpPath: '/my-service',
    });
  });

  test('buildPlayView resolves enabled and disabled entry constants and MCP SDK', () => {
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
      mcpPath: 'custom-mcp',
      httpPath: '/orders',
      mcpSdk: 2,
      program: './dist/cli/esm/index.js',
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
      mcpPath: 'mcp',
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
