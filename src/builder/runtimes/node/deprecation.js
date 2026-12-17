/**
 * The node runtime is deprecated (fnetai/cli#196): Flownet 2.0 removes it. A build on it says so
 * once, on standard error, and names the command that moves the project to bun. What it builds
 * does not change. FNET_NODE_RUNTIME_QUIET=1 keeps it silent (fnode migrate builds the project as
 * it was with it, to compare).
 */
let said = false;

export function warnNodeRuntimeDeprecated(kind) {
  if (said || process.env.FNET_NODE_RUNTIME_QUIET === '1') return;
  said = true;
  const cli = kind === 'fnet' ? 'fnet' : 'fnode';
  process.stderr.write(
    `Warning: this project builds with the node runtime, which is deprecated and goes away in Flownet 2.0 (fnetai/cli#196).\n` +
    `  \`${cli} migrate\` moves it to bun and shows what changes in the package (\`${cli} migrate --dry-run\` only shows it).\n`
  );
}

/**
 * A flow project (fnet) with features.runtime.type: python currently falls back to the deprecated
 * node (JavaScript/Rollup) flow builder. Shares the `said` flag and FNET_NODE_RUNTIME_QUIET with
 * warnNodeRuntimeDeprecated so only one warning is printed (and never suggests `fnet migrate`,
 * which refuses python).
 */
export function warnPythonFlowDeprecated() {
  if (said || process.env.FNET_NODE_RUNTIME_QUIET === '1') return;
  said = true;
  process.stderr.write(
    `Warning: flow projects (fnet) with features.runtime.type: python do not have a native Python flow builder yet; building with the deprecated node (JavaScript/Rollup) runtime for now.\n` +
    `  This fallback is deprecated and may be refused in Flownet 2.0 (fnetai/cli#253). Set \`features.runtime.type: bun\` for JS flows or use \`fnode\` for Python nodes.\n`
  );
}
