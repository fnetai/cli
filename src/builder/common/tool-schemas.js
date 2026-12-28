import { normalizeToDraft2020_12 } from '../schema/normalize.js';
import { inspectSchema } from '../schema/read.js';

/**
 * Checks MCP tool input/output schemas at build time using Flownet's own dialect normalizer
 * and schema reader (refusing both invalid schemas and uncovered keywords).
 * On Bun, runs for SDK v2 only; on Rust, runs whenever MCP tools are declared and MCP is enabled.
 */
export function checkToolSchemas({ features, runtime = 'bun' }) {
  if (features?.cli?.mcp?.enabled !== true) return;
  if (runtime === 'bun' && features.cli.mcp.sdk !== 2) return;
  for (const tool of features.mcp_tools || []) {
    for (const [key, schema] of [['input', tool.input], ['output', tool.output]]) {
      if (!schema) continue;
      const norm = normalizeToDraft2020_12(schema);
      if (!norm.ok) {
        throw new Error(`The ${key} schema of the tool '${tool.name}' (flow '${tool.flow}') cannot be compiled, so its MCP server could not start: ${norm.reason}`);
      }
      const check = inspectSchema(norm.schema, { runtime });
      if (!check.ok) {
        const detail = check.faults.map((f) => `${f.path || '/'} (${f.keyword}): ${f.message}`).join('; ');
        const hint = check.faults.some((f) => !f.invalid)
          ? ' Write the schema without this keyword.'
          : '';
        throw new Error(`The ${key} schema of the tool '${tool.name}' (flow '${tool.flow}') cannot be compiled, so its MCP server could not start: ${detail}${hint}`);
      }
    }
  }
}
