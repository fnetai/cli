/**
 * Single authoritative list of CLI mode-own and top-level reserved options,
 * shared by both Bun and Rust builders so option names and guards stay in sync.
 */

const MODE_OWN_OPT_SPECS = [
  { constName: 'OPT_CLI_PORT', hyphen: 'cli-port', underscore: 'cli_port', when: (f) => Boolean(f.anyServerEnabled) },
  { constName: 'OPT_CLI_HOST', hyphen: 'cli-host', underscore: 'cli_host', when: (f) => Boolean(f.anyServerEnabled) },
  { constName: 'OPT_CLI_MAX_BODY', hyphen: 'cli-max-body', underscore: 'cli_max_body', when: (f) => Boolean(f.anyServerEnabled) },
  { constName: 'OPT_MCP_TRANSPORT', hyphen: 'mcp-transport', underscore: 'mcp_transport', when: (f) => Boolean(f.mcpEnabled) },
  { constName: 'OPT_CLI_VERBOSE', hyphen: 'cli-verbose', underscore: 'cli_verbose', when: (f) => Boolean(f.mcpEnabled || f.a2aEnabled) },
  { constName: 'OPT_CLI_APP_ORIGIN', hyphen: 'cli-app-origin', underscore: 'cli_app_origin', when: (f) => Boolean(f.appEnabled) },
  { constName: 'OPT_APP_TRANSPORT', hyphen: 'app-transport', underscore: 'app_transport', when: (f) => Boolean(f.appEnabled) },
  { constName: 'OPT_WEBHOOK_PATH', hyphen: 'webhook-path', underscore: 'webhook_path', when: (f) => Boolean(f.webhookEnabled) },
  { constName: 'OPT_WEBHOOK_SECRET', hyphen: 'webhook-secret', underscore: 'webhook_secret', when: (f) => Boolean(f.webhookEnabled) },
  { constName: 'OPT_WEBHOOK_SIGNATURE_HEADER', hyphen: 'webhook-signature-header', underscore: 'webhook_signature_header', when: (f) => Boolean(f.webhookEnabled) },
  { constName: 'OPT_WS_HEARTBEAT', hyphen: 'ws-heartbeat', underscore: 'ws_heartbeat', when: (f) => Boolean(f.websocketEnabled) },
  { constName: 'OPT_PIPELINE_MODE', hyphen: 'pipeline-mode', underscore: 'pipeline_mode', when: (f) => Boolean(f.pipelineEnabled) },
  { constName: 'OPT_PIPELINE_FORMAT', hyphen: 'pipeline-format', underscore: 'pipeline_format', when: (f) => Boolean(f.pipelineEnabled) },
  { constName: 'OPT_PIPELINE_ORDER', hyphen: 'pipeline-order', underscore: 'pipeline_order', when: (f) => Boolean(f.pipelineEnabled) },
  { constName: 'OPT_PIPELINE_CONCURRENCY', hyphen: 'pipeline-concurrency', underscore: 'pipeline_concurrency', when: (f) => Boolean(f.pipelineEnabled) },
];

/**
 * Active CLI modes in canonical order:
 * `default, [http], [pipeline], [webhook], [websocket], [mcp], [a2a], call`.
 */
export function buildAvailableModes({
  httpEnabled = false,
  pipelineEnabled = false,
  webhookEnabled = false,
  websocketEnabled = false,
  mcpEnabled = false,
  a2aEnabled = false,
  appEnabled = false,
} = {}) {
  const modes = ['default'];
  if (httpEnabled) modes.push('http');
  if (pipelineEnabled) modes.push('pipeline');
  if (webhookEnabled) modes.push('webhook');
  if (websocketEnabled) modes.push('websocket');
  if (mcpEnabled) modes.push('mcp');
  if (a2aEnabled) modes.push('a2a');
  if (appEnabled) modes.push('app');
  modes.push('call');
  return modes;
}

/**
 * Ordered list of program-own CLI mode options active for the given feature flags.
 * Never respelled by schema lookup.
 *
 * @returns {Array<{ constName: string, hyphen: string, underscore: string }>}
 */
export function buildModeOwnOpts(flags = {}) {
  return MODE_OWN_OPT_SPECS
    .filter((spec) => spec.when(flags))
    .map(({ constName, hyphen, underscore }) => ({ constName, hyphen, underscore }));
}

/**
 * Top-level CLI options consumed by the runtime wrapper itself (separate from
 * `buildModeOwnOpts` so Rust keeps its exact `PROGRAM_OWN_OPTS` / `OPT_*` list).
 *
 * @returns {Array<{ hyphen: string, underscore: string | null }>}
 */
export function buildTopLevelReservedOpts({ enableJsonFlag = false, fargsEnabled = false } = {}) {
  const opts = [
    { hyphen: 'cli-mode', underscore: 'cli_mode' },
    { hyphen: 'stdout-format', underscore: 'stdout_format' },
    { hyphen: 'cli-error-format', underscore: 'cli_error_format' },
  ];
  if (fargsEnabled) {
    opts.push({ hyphen: 'fargs', underscore: null });
    opts.push({ hyphen: 'ftag', underscore: null });
  }
  if (enableJsonFlag) {
    opts.push({ hyphen: 'json', underscore: null });
  }
  return opts;
}
