import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019.js';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/**
 * Compiles MCP tool input/output schemas as the MCP SDK v2 compiles them at server start.
 * On Bun, runs for SDK v2 only; on Rust, runs whenever MCP tools are declared and MCP is enabled.
 */
export function checkToolSchemas({ features, runtime = 'bun' }) {
  if (features?.cli?.mcp?.enabled !== true) return;
  if (runtime === 'bun' && features.cli.mcp.sdk !== 2) return;
  const engines = {};
  const engineOf = (schema) => {
    const dialect = typeof schema.$schema === 'string' ? schema.$schema.replace(/#$/, '') : undefined;
    if (!dialect || /2020-12/.test(dialect)) return engines.v2020 ||= new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
    if (/2019-09/.test(dialect)) return engines.v2019 ||= new Ajv2019({ strict: false, validateSchema: false, allErrors: true });
    if (/draft-0[67]/.test(dialect)) {
      if (!engines.v7) { engines.v7 = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true, logger: false }); addFormats(engines.v7); }
      return engines.v7;
    }
    throw new Error(`its $schema is ${schema.$schema}, a dialect the MCP SDK does not take (2020-12, 2019-09, draft-07 or draft-06)`);
  };
  for (const tool of features.mcp_tools || []) {
    for (const [key, schema] of [['input', tool.input], ['output', tool.output]]) {
      if (!schema) continue;
      try {
        engineOf(schema).compile(schema);
      } catch (error) {
        throw new Error(`The ${key} schema of the tool '${tool.name}' (flow '${tool.flow}') cannot be compiled, so its MCP server could not start: ${error.message}`);
      }
    }
  }
}
