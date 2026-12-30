/**
 * Single `--help` text generator shared by Bun and Rust CLI builders.
 * Preserves Rust's exact `Options:` lines byte-for-character while allowing
 * per-runtime flags (`showJsonFlag`, Bun-only `fargsEnabled`).
 */

function formatAvailableModesList(availableModes = []) {
  const nonDefault = availableModes.filter((m) => m !== 'default');
  if (nonDefault.length === 0) return '';
  if (nonDefault.length === 1) return `or ${nonDefault[0]}`;
  return nonDefault
    .map((m, i) => (i === nonDefault.length - 1 ? `or ${m}` : m))
    .join(', ');
}

/**
 * Build the `Options:` lines (without trailing newlines) for `--help`.
 *
 * @returns {string[]}
 */
export function buildCliHelpOptionLines({
  availableModes = ['default', 'call'],
  cliErrorFormatHelp = 'text (default) or json',
  httpEnabled = false,
  webhookEnabled = false,
  websocketEnabled = false,
  mcpEnabled = false,
  a2aEnabled = false,
  appEnabled = false,
  anyServerEnabled = false,
  pipelineEnabled = false,
  cliPort = null,
  cliHost = null,
  cliMaxBodyHelp = null,
  showJsonFlag = false,
  fargsEnabled = false,
} = {}) {
  const lines = [
    `  --cli-mode <mode>           Execution mode: default (default), ${formatAvailableModesList(availableModes)}`,
    `  --cli-error-format <format> Error format on stderr: ${cliErrorFormatHelp}`,
  ];

  const httpOnly = Boolean(httpEnabled && !webhookEnabled && !websocketEnabled && !mcpEnabled && !a2aEnabled && !appEnabled);
  if (httpOnly) {
    lines.push(`  --cli-port <port>           HTTP server port (default: ${cliPort || 3000})`);
    lines.push(`  --cli-host <host>           HTTP server bind host (default: ${cliHost || 'all interfaces'})`);
  } else if (anyServerEnabled) {
    lines.push(`  --cli-port <port>           Server port (default: ${cliPort || 3000})`);
    lines.push(`  --cli-host <host>           Server bind host (default: ${cliHost || 'all interfaces'})`);
  }

  if (anyServerEnabled) {
    lines.push(`  --cli-max-body <size>       Max request/message size (e.g. 512kb, 16mb, 1gb; default: ${cliMaxBodyHelp || '128mb HTTP, 100mb WS, 16mb /mcp/ws'})`);
  }
  if (webhookEnabled) {
    lines.push('  --webhook-path <path>       Webhook endpoint path (default: /webhook)');
    lines.push('  --webhook-secret <secret>   HMAC-SHA256 secret (prefer WEBHOOK_SECRET env var)');
    lines.push('  --webhook-signature-header <header>  Signature header (default: x-hub-signature-256)');
  }
  if (websocketEnabled) {
    lines.push('  --ws-heartbeat <ms>         WebSocket ping interval in ms (default: 30000; 0 disables)');
  }
  if (mcpEnabled) {
    lines.push('  --mcp-transport <type>      MCP transport: stdio (default) or http');
    lines.push('  --cli-verbose               Log MCP HTTP requests');
  } else if (a2aEnabled) {
    lines.push('  --cli-verbose               Log A2A requests');
  }
  if (appEnabled) {
    lines.push('  --app-transport <type>      App transport: http (default) or stdio');
  }
  if (pipelineEnabled) {
    lines.push('  --pipeline-mode <mode>      Pipeline input mode: lines (default) or full');
    lines.push('  --pipeline-format <format>  Pipeline format: json (default) or text');
    lines.push('  --pipeline-order <order>    Pipeline output order: input (default) or completion');
    lines.push('  --pipeline-concurrency <n>  Pipeline max concurrent lines (default: 256)');
  }
  if (fargsEnabled) {
    lines.push('  --fargs <name>              Config name to load initial input args');
    lines.push('  --ftag <tag>                Tags to filter the config (repeatable)');
  }
  if (showJsonFlag) {
    lines.push('  --json <json>               Pass raw JSON object as input');
  }
  lines.push('  --stdout-format <format>    Output format: pretty (default) or json');
  lines.push('  -V, --version               Print version');
  lines.push('  -h, --help                  Print help (--help=schema prints the schema as JSON)');
  return lines;
}

/**
 * Build the complete `--help` text (used by Bun; Rust renders `{NAME}`, `{VERSION}`,
 * `{DESCRIPTION}` as runtime constants via `help.rs.njk`).
 */
export function buildCliHelpText({
  name,
  version,
  description = '',
  showJsonFlag = false,
  pipelineEnabled = false,
  inputHelpLines = [],
  optionLines = [],
} = {}) {
  const out = [`${name} ${version}`];
  if (description) out.push(description);
  out.push('');
  out.push('Usage:');
  out.push(`  ${name} [--<key> <value> ...]${showJsonFlag ? " [--json '<object>']" : ''} [--stdout-format json|pretty]`);
  if (pipelineEnabled) {
    out.push(`  echo '{"key":"value"}' | ${name} --cli-mode pipeline`);
  }
  out.push('');
  if (Array.isArray(inputHelpLines) && inputHelpLines.length > 0) {
    out.push('Input:');
    out.push(...inputHelpLines);
    out.push('');
  }
  out.push('Options:');
  out.push(...optionLines);
  return out.join('\n');
}
