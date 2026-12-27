/**
 * Valid shell / Dockerfile environment variable identifier.
 */
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const DEFAULT_HTTP_MAX_BODY_BYTES = 128 * 1024 * 1024;
export const DEFAULT_WS_MAX_BODY_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MCP_WS_MAX_BODY_BYTES = 16 * 1024 * 1024;

const BYTE_SIZE_RE = /^\s*(\d+)\s*(b|kb|kib|mb|mib|gb|gib)?\s*$/i;
const BYTE_UNIT_SCALE = {
  '': 1,
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

/**
 * Parse a positive byte size (integer, or string with binary unit b/kb/kib/mb/mib/gb/gib).
 * Returns null on invalid input, zero, negative, fraction, unknown unit, or overflow.
 */
export function parseByteSize(raw) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || !Number.isSafeInteger(raw)) return null;
    return raw;
  }
  if (typeof raw !== 'string') return null;
  const match = BYTE_SIZE_RE.exec(raw);
  if (!match) return null;
  const num = Number(match[1]);
  const scale = BYTE_UNIT_SCALE[String(match[2] || '').toLowerCase()];
  if (!Number.isSafeInteger(num) || num < 1 || !scale) return null;
  const total = num * scale;
  if (!Number.isSafeInteger(total) || total < 1) return null;
  return total;
}

/**
 * Format a positive integer byte count using the largest exact binary unit (gb/mb/kb/b).
 */
export function formatByteSize(bytes) {
  if (bytes % (1024 * 1024 * 1024) === 0) return `${bytes / (1024 * 1024 * 1024)}gb`;
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)}mb`;
  if (bytes % 1024 === 0) return `${bytes / 1024}kb`;
  return `${bytes}b`;
}

/**
 * Validate and normalize `features.cli.max_body` into a positive integer byte count.
 */
export function normalizeCliMaxBody(cliFeatures) {
  if (cliFeatures.max_body === null) {
    delete cliFeatures.max_body;
    return;
  }
  if (cliFeatures.max_body === undefined) return;
  const parsed = parseByteSize(cliFeatures.max_body);
  if (parsed === null) {
    throw new Error(
      `cli.max_body must be a positive byte size (such as 1048576, "512kb", "16mb", "1gb"), not ${JSON.stringify(cliFeatures.max_body)}.`
    );
  }
  cliFeatures.max_body = parsed;
}

/**
 * Assert that `value` is a valid environment variable name (`^[A-Za-z_][A-Za-z0-9_]*$`).
 */
export function assertValidEnvVarName(field, value) {
  if (typeof value !== 'string' || !ENV_VAR_NAME_RE.test(value)) {
    throw new Error(
      `${field} must be a valid environment variable name (^[A-Za-z_][A-Za-z0-9_]*$), not ${JSON.stringify(value)}.`
    );
  }
}

/**
 * Assert that `serves` is a plain object `{ port_env, host_env }` whose keys are
 * valid environment variable names.
 */
export function assertValidCliServes(serves) {
  if (serves === null || typeof serves !== 'object' || Array.isArray(serves)) {
    throw new Error(
      `cli.serves must be an object with port_env and host_env, not ${JSON.stringify(serves)}.`
    );
  }
  assertValidEnvVarName('cli.serves.port_env', serves.port_env);
  assertValidEnvVarName('cli.serves.host_env', serves.host_env);
}

/**
 * Derive `<BIN>_PORT` and `<BIN>_HOST` environment variable names from a CLI
 * binary/project name (stripping any npm scope and prefixing leading digits
 * with `_` so shells can export them). Shared across runtimes so switching
 * between Bun and Rust reads the exact same environment variables.
 */
export function cliServesEnvNames(name) {
  let base = String(name || '')
    .replace(/^@[^/]+\//, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'PROGRAM';
  if (/^[0-9]/.test(base)) base = `_${base}`;
  return { port_env: `${base}_PORT`, host_env: `${base}_HOST` };
}

/**
 * Validate and normalize `features.cli.port`, `features.cli.host`, and
 * `features.cli.serves`.
 */
export function normalizeCliServes(cliFeatures, binNameForEnv) {
  normalizeCliMaxBody(cliFeatures);
  if (cliFeatures.port === null) delete cliFeatures.port;
  if (cliFeatures.host === null) delete cliFeatures.host;
  if (cliFeatures.serves === null) delete cliFeatures.serves;
  if (cliFeatures.port !== undefined) {
    const written = cliFeatures.port;
    const port = typeof written === 'number' || (typeof written === 'string' && /^\s*\d+\s*$/.test(written))
      ? Number(written)
      : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`cli.port must be a port number (1-65535), not ${JSON.stringify(written)}.`);
    }
    cliFeatures.port = port;
  }
  if (cliFeatures.host !== undefined) {
    if (typeof cliFeatures.host !== 'string' || !cliFeatures.host.trim()) {
      throw new Error(`cli.host must be an address to listen on, such as 127.0.0.1, not ${JSON.stringify(cliFeatures.host)}.`);
    }
    cliFeatures.host = cliFeatures.host.trim();
  }
  if (cliFeatures.serves !== undefined) {
    assertValidCliServes(cliFeatures.serves);
  }
  if (cliFeatures.port !== undefined || cliFeatures.host !== undefined) {
    cliFeatures.serves = cliServesEnvNames(binNameForEnv);
  }
}
