(() => {
  if (globalThis.__fnetBodies) return;
  Object.defineProperty(globalThis, '__fnetBodies', { value: true });
  // The webview itself turns a Blob, File or FormData into bytes; only its request path loses them.
  const heavy = (b) => b instanceof Blob || b instanceof FormData;
  const send = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    if (!(input instanceof Request) && !heavy(init?.body)) return send(input, init);
    const request = new Request(input, init);
    if (request.method === 'GET' || request.method === 'HEAD') return send(request);
    const body = await request.arrayBuffer();
    return send(new Request(request.url, { method: request.method, headers: request.headers, body, signal: request.signal, credentials: request.credentials, cache: request.cache, redirect: request.redirect, mode: request.mode === 'navigate' ? undefined : request.mode, referrerPolicy: request.referrerPolicy, integrity: request.integrity, keepalive: request.keepalive }));
  };
  const open = XMLHttpRequest.prototype.open, set = XMLHttpRequest.prototype.setRequestHeader, go = XMLHttpRequest.prototype.send;
  const typed = new WeakMap();
  XMLHttpRequest.prototype.open = function (...a) { typed.delete(this); return open.apply(this, a); };
  XMLHttpRequest.prototype.setRequestHeader = function (n, v) { if (/^content-type$/i.test(n)) typed.set(this, true); return set.call(this, n, v); };
  XMLHttpRequest.prototype.send = function (body) {
    if (!heavy(body)) return go.call(this, body);
    const r = new Response(body);
    r.arrayBuffer().then((b) => { if (this.readyState !== 1) return; const t = r.headers.get('content-type'); if (t && !typed.get(this)) set.call(this, 'content-type', t); go.call(this, b); });
  };
  const beacon = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (url, data) => { if (!heavy(data)) return beacon(url, data); fetch(url, { method: 'POST', body: data, keepalive: true }).catch(() => {}); return true; };

  // Route cross-origin links (http/https/mailto) through on_new_window so they open externally.
  document.addEventListener('click', (event) => {
    const target = event.composedPath ? event.composedPath()[0] : event.target;
    if (event.defaultPrevented || event.button !== 0 || !(target instanceof Element)) return;
    const a = target.closest('a[href]');
    if (!a) return;
    let url;
    try {
      url = new URL(a.href, location.href);
    } catch {
      return;
    }
    const isMailto = url.protocol === 'mailto:';
    const isExternalHttp = (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== location.origin;
    if (isMailto || isExternalHttp) {
      const targetAttr = (a.getAttribute('target') || '').trim().toLowerCase();
      const staysInWindow = !targetAttr || targetAttr === '_self' || targetAttr === '_top' || targetAttr === '_parent';
      if (!globalThis.__fnetIsMac && !staysInWindow) return;
      setTimeout(() => {
        if (!event.defaultPrevented) window.open(url.href, '_blank');
      });
    }
  }, true);
})();
