/**
 * Closed, pure, non-mutating view for `template/window/`.
 */

function escapeRustString(value) {
  const s = String(value ?? '');
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f || code > 0x7e) {
      out += `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

export function defaultWindowIdentifier(name) {
  const raw = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return `ai.flownet.local.${raw || 'app'}`;
}

function toRustFloat(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  const v = Number.isFinite(n) && n > 0 ? n : fallback;
  return Number.isInteger(v) ? `${v}.0` : String(v);
}

export function buildWindowView(atom, opts = {}) {
  const doc = atom?.doc || {};
  const cliApp = doc.features?.cli?.app;
  const windowCfg = (cliApp && typeof cliApp === 'object' && cliApp.window && typeof cliApp.window === 'object')
    ? cliApp.window
    : {};

  const projectName = String(doc.name || 'fnet-window').trim() || 'fnet-window';
  const productName = String(opts.productName ?? projectName).trim() || 'fnet-window';
  const version = String(opts.version ?? doc.version ?? '0.1.0').trim() || '0.1.0';
  const identifier = String(opts.identifier ?? windowCfg.identifier ?? defaultWindowIdentifier(projectName)).trim()
    || defaultWindowIdentifier(projectName);
  const title = String(opts.title ?? windowCfg.title ?? productName);
  const width = toRustFloat(opts.width ?? windowCfg.width, 960);
  const height = toRustFloat(opts.height ?? windowCfg.height, 720);

  return {
    productName,
    version,
    identifier,
    bundleActive: Boolean(opts.bundleActive),
    sidecarExternalBin: String(opts.sidecarExternalBin ?? ''),
    titleRust: escapeRustString(title),
    width,
    height,
    programCmdRust: escapeRustString(opts.programCmd ?? ''),
    programEntryRust: escapeRustString(opts.programEntry ?? ''),
    programBundled: Boolean(opts.programBundled),
  };
}
