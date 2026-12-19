/**
 * Valid shell / Dockerfile environment variable identifier.
 */
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
  } else if (cliFeatures.port !== undefined || cliFeatures.host !== undefined) {
    cliFeatures.serves = cliServesEnvNames(binNameForEnv);
  }
}
