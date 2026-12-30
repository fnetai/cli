(() => {
  if (globalThis.__fnetBodyShimInstalled) return;
  globalThis.__fnetBodyShimInstalled = true;

  const enc = new TextEncoder();

  function concatBytes(parts) {
    let total = 0;
    for (let i = 0; i < parts.length; i += 1) total += parts[i].byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < parts.length; i += 1) {
      out.set(parts[i], offset);
      offset += parts[i].byteLength;
    }
    return out;
  }

  function randomBoundary() {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
    return `----FnetForm${hex}`;
  }

  function escapeQuoted(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r|\n/g, ' ');
  }

  function encodeHeaderValue(name, filename) {
    const safeName = escapeQuoted(name);
    if (filename === undefined || filename === null) {
      return `form-data; name="${safeName}"`;
    }
    const safeFile = escapeQuoted(filename);
    const hasNonAscii = /[^\x20-\x7e]/.test(String(filename));
    if (!hasNonAscii) {
      return `form-data; name="${safeName}"; filename="${safeFile}"`;
    }
    const utf8 = encodeURIComponent(String(filename)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `form-data; name="${safeName}"; filename="${safeFile}"; filename*=UTF-8''${utf8}`;
  }

  async function serializeFormData(fd) {
    const boundary = randomBoundary();
    const parts = [];
    for (const [name, value] of fd.entries()) {
      parts.push(enc.encode(`--${boundary}\r\n`));
      if (typeof Blob !== 'undefined' && value instanceof Blob) {
        const filename = typeof File !== 'undefined' && value instanceof File ? value.name : 'blob';
        const ctype = value.type || 'application/octet-stream';
        parts.push(enc.encode(`Content-Disposition: ${encodeHeaderValue(name, filename)}\r\n`));
        parts.push(enc.encode(`Content-Type: ${ctype}\r\n\r\n`));
        parts.push(new Uint8Array(await value.arrayBuffer()));
        parts.push(enc.encode('\r\n'));
      } else {
        parts.push(enc.encode(`Content-Disposition: ${encodeHeaderValue(name)}\r\n\r\n`));
        parts.push(enc.encode(String(value)));
        parts.push(enc.encode('\r\n'));
      }
    }
    parts.push(enc.encode(`--${boundary}--\r\n`));
    return {
      bytes: concatBytes(parts),
      contentType: `multipart/form-data; boundary=${boundary}`,
    };
  }

  function isBlob(v) {
    return typeof Blob !== 'undefined' && v instanceof Blob;
  }

  function isFormData(v) {
    return typeof FormData !== 'undefined' && v instanceof FormData;
  }

  async function convertBody(body, headers) {
    if (isFormData(body)) {
      const { bytes, contentType } = await serializeFormData(body);
      headers.set('content-type', contentType);
      return bytes;
    }
    if (isBlob(body)) {
      if (body.type && !headers.has('content-type')) {
        headers.set('content-type', body.type);
      }
      return new Uint8Array(await body.arrayBuffer());
    }
    return body;
  }

  function cloneHeaders(input) {
    try {
      return new Headers(input || undefined);
    } catch {
      return new Headers();
    }
  }

  // Wrap fetch to convert Blob / File / FormData request bodies into Uint8Array before send.
  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async function (input, init) {
      if (init && (isBlob(init.body) || isFormData(init.body))) {
        const headers = cloneHeaders(init.headers);
        const bytes = await convertBody(init.body, headers);
        return origFetch(input, { ...init, headers, body: bytes });
      }
      if (typeof Request !== 'undefined' && input instanceof Request && input.__fnetPendingBody) {
        const { body, headers } = input.__fnetPendingBody;
        const nextHeaders = cloneHeaders(headers);
        const bytes = await convertBody(body, nextHeaders);
        const reqInit = {
          method: input.method,
          headers: nextHeaders,
          body: bytes,
          mode: input.mode,
          credentials: input.credentials,
          cache: input.cache,
          redirect: input.redirect,
          referrer: input.referrer,
          referrerPolicy: input.referrerPolicy,
          integrity: input.integrity,
          keepalive: input.keepalive,
          signal: init && init.signal ? init.signal : input.signal,
        };
        return origFetch(new Request(input.url, reqInit));
      }
      return origFetch(input, init);
    };
  }

  // Wrap Request constructor so new Request(url, { body: blobOrFormData }) is also safe.
  if (typeof globalThis.Request === 'function') {
    const OrigRequest = globalThis.Request;
    const PatchedRequest = function (input, init) {
      if (init && (isBlob(init.body) || isFormData(init.body))) {
        const headers = cloneHeaders(init.headers);
        const pending = { body: init.body, headers };
        const req = new OrigRequest(input, { ...init, headers, body: new Uint8Array(0) });
        Object.defineProperty(req, '__fnetPendingBody', { value: pending, enumerable: false });
        return req;
      }
      return new OrigRequest(input, init);
    };
    PatchedRequest.prototype = OrigRequest.prototype;
    Object.setPrototypeOf(PatchedRequest, OrigRequest);
    globalThis.Request = PatchedRequest;
  }

  // Wrap XMLHttpRequest.prototype.send for Blob / File / FormData.
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    const origSend = XMLHttpRequest.prototype.send;
    const origAbort = XMLHttpRequest.prototype.abort;
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      if (!this.__fnetHeaders) this.__fnetHeaders = new Map();
      this.__fnetHeaders.set(String(name).toLowerCase(), value);
      return origSetHeader.call(this, name, value);
    };
    if (typeof origAbort === 'function') {
      XMLHttpRequest.prototype.abort = function () {
        this.__fnetAborted = true;
        return origAbort.call(this);
      };
    }
    XMLHttpRequest.prototype.send = function (body) {
      this.__fnetAborted = false;
      if (isFormData(body)) {
        const self = this;
        serializeFormData(body).then(({ bytes, contentType }) => {
          if (self.__fnetAborted) return;
          try { origSetHeader.call(self, 'Content-Type', contentType); } catch {}
          origSend.call(self, bytes);
        });
        return;
      }
      if (isBlob(body)) {
        const self = this;
        const hasType = self.__fnetHeaders && self.__fnetHeaders.has('content-type');
        body.arrayBuffer().then((ab) => {
          if (self.__fnetAborted) return;
          if (body.type && !hasType) {
            try { origSetHeader.call(self, 'Content-Type', body.type); } catch {}
          }
          origSend.call(self, new Uint8Array(ab));
        });
        return;
      }
      return origSend.call(this, body);
    };
  }

  // Wrap navigator.sendBeacon for Blob / File / FormData (falls back to keepalive fetch).
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      if (isFormData(data) || isBlob(data)) {
        const headers = new Headers();
        convertBody(data, headers)
          .then((bytes) => globalThis.fetch(url, { method: 'POST', headers, body: bytes, keepalive: true }))
          .catch(() => {});
        return true;
      }
      return origBeacon(url, data);
    };
  }
})();
