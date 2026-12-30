/**
 * Page-to-program API client for `call: api:<flow>` (fnetai/cli#640).
 *
 * Sends `POST api/<flow>` relative to the current page:
 * - JSON args (no `File` values): `Content-Type: application/json`.
 * - Args containing `File` values: builds ONE `Uint8Array` `multipart/form-data` body with
 *   part `args` (JSON with `null` at every file position) first, followed by each file part
 *   named by its RFC 6901 JSON pointer (`/photos/0`). Never hands a `Blob` or `FormData` to
 *   `fetch()` because macOS WKWebView drops those to 0 bytes and Linux WebKitGTK segfaults
 *   on custom URI schemes.
 */

const MAX_FILES = 64;
const enc = new TextEncoder();

function escapePointer(segment) {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function isFileLike(value) {
  return typeof File !== 'undefined' && value instanceof File;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function collectFiles(value, pointer, files) {
  if (isFileLike(value)) {
    if (files.length >= MAX_FILES) {
      throw new Error(`call: api: allows at most ${MAX_FILES} files per request.`);
    }
    files.push({ at: pointer, file: value });
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => collectFiles(item, `${pointer}/${idx}`, files));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = collectFiles(v, `${pointer}/${escapePointer(k)}`, files);
    }
    return out;
  }
  return value;
}

function randomBoundary() {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return `----fnet${hex}`;
}

function sanitizeHeaderValue(value) {
  return String(value ?? '').replace(/[\r\n"]/g, '_');
}

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) total += parts[i].byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

async function buildMultipartBytes(jsonArgs, files) {
  const boundary = randomBoundary();
  const chunks = [];
  const jsonBytes = enc.encode(JSON.stringify(jsonArgs));
  chunks.push(
    enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="args"\r\nContent-Type: application/json\r\n\r\n`),
    jsonBytes,
    enc.encode('\r\n')
  );
  for (let i = 0; i < files.length; i++) {
    const entry = files[i];
    const file = entry.file;
    const rawName = sanitizeHeaderValue(file.name || `file-${i}`);
    const fileType = String(file.type || 'application/octet-stream').replace(/[\r\n]/g, '');
    const bytes = new Uint8Array(await file.arrayBuffer());
    chunks.push(
      enc.encode(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${entry.at}"; filename="${rawName}"\r\n` +
        `Content-Type: ${fileType}\r\n\r\n`
      ),
      bytes,
      enc.encode('\r\n')
    );
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: concatBytes(chunks),
  };
}

function combineSignals(signal, timeoutMs) {
  if (!timeoutMs && !signal) return { signal: undefined, cleanup: () => {} };
  if (!timeoutMs) return { signal, cleanup: () => {} };
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    const err = new Error(`call: api: timed out after ${timeoutMs} ms`);
    err.name = 'TimeoutError';
    ctrl.abort(err);
  }, timeoutMs);
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

export async function callApi({ flow, step, hasArgs = false, args, timeout, signal } = {}) {
  const payload = hasArgs && args !== undefined ? args : {};
  const files = [];
  const prepared = collectFiles(payload, '', files);

  let contentType;
  let body;
  if (files.length > 0) {
    if (!isPlainObject(prepared)) {
      throw new Error(`Step ${step || flow}: call: api:${flow} requires an object for args.`);
    }
    const mp = await buildMultipartBytes(prepared, files);
    contentType = mp.contentType;
    body = mp.body;
  } else {
    contentType = 'application/json';
    body = enc.encode(JSON.stringify(prepared));
  }

  const { signal: reqSignal, cleanup } = combineSignals(signal, timeout);
  try {
    const res = await fetch(`api/${encodeURIComponent(flow)}`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
      ...(reqSignal ? { signal: reqSignal } : {}),
    });

    if (res.status === 204) return undefined;

    if (!res.ok) {
      let info = {};
      try { info = await res.json(); } catch {}
      const code = typeof info?.error === 'string' ? info.error : 'flow.failed';
      const refusedName = typeof info?.name === 'string' ? info.name : undefined;
      const err = new Error(refusedName ? `${code}: ${refusedName}` : code);
      err.status = res.status;
      err.code = code;
      err.name = refusedName || code;
      throw err;
    }

    return await res.json();
  } finally {
    cleanup();
  }
}
