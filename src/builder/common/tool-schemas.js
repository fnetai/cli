import { inspectSchema } from '../schema/read.js';

/**
 * Checks MCP tool input/output schemas at build time using Flownet's own schema reader.
 * On Bun, runs for SDK v2 only; on Rust, runs whenever MCP tools are declared and MCP is enabled.
 */
export function checkToolSchemas({ features, runtime = 'bun' }) {
  if (features?.cli?.mcp?.enabled !== true) return;
  if (runtime === 'bun' && features.cli.mcp.sdk !== 2) return;
  for (const tool of features.mcp_tools || []) {
    for (const [key, schema] of [['input', tool.input], ['output', tool.output]]) {
      if (!schema) continue;
      const check = inspectSchema(schema, { runtime, dialects: 'mcp' });
      if (check.invalid) {
        const msg = check.faults.find((f) => f.invalid)?.message || check.reasons[0];
        throw new Error(`The ${key} schema of the tool '${tool.name}' (flow '${tool.flow}') cannot be compiled, so its MCP server could not start: ${msg}`);
      }
    }
  }
}
