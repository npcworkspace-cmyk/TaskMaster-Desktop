'use strict';

const { createHmac, randomBytes } = require('node:crypto');

const TTL_MS = 120_000;
const MAX_RECORDS = 64;
const MAX_READ = 20;
const completedListeners = new WeakMap();
const webFilter = { urls: ['http://*/*', 'https://*/*'] };
const resourceTypes = new Set(['subFrame', 'stylesheet', 'script', 'image', 'font', 'object', 'xhr', 'ping', 'media', 'other']);
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const errorName = /^(?:Uncaught (?:\(in promise\) )?)?(Error|TypeError|ReferenceError|RangeError|SyntaxError|URIError|EvalError|AggregateError|DOMException|AbortError|SecurityError)(?=:|$)/;

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return;
  const url = URL.parse(value);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
}

const cdpResourceMap = {
  Document: 'mainFrame',
  SubDocument: 'subFrame',
  Stylesheet: 'stylesheet',
  Script: 'script',
  Image: 'image',
  Font: 'font',
  Object: 'object',
  XHR: 'xhr',
  Fetch: 'xhr',
  Ping: 'ping',
  Media: 'media',
  Other: 'other',
};

// Supports both CDP (real Chrome / BitBrowser CdpPageAdapter) and Electron session.webRequest (legacy unit test mocks).
function subscribeNetwork(contents, listener, onConsoleFallback) {
  if (!contents.session?.webRequest && contents.debugger?.on) {
    const requests = new Map();
    const bindingName = onConsoleFallback ? `__tmPageErr_${randomBytes(6).toString('hex')}` : null;
    const cleanupKey = bindingName ? `${bindingName}_off` : null;
    const installConsoleBridge = () => {
      if (!bindingName || !contents.debugger?.isAttached?.() || typeof contents.debugger.sendCommand !== 'function') return;
      const hookExpr = `(() => {
        const bind = globalThis[${JSON.stringify(bindingName)}];
        if (typeof bind !== 'function' || globalThis[${JSON.stringify(cleanupKey)}]) return;
        const origErr = console.error;
        const send = (msg, src, line) => {
          try { bind(JSON.stringify({ message: String(msg || '').slice(0, 256), sourceId: String(src || location.href).slice(0, 512), lineNumber: Number.isInteger(line) ? line : 0 })); } catch {}
        };
        const wrapped = function(...args) {
          try { send(args.map(a => (a && typeof a === 'object' && a.message) ? (a.name ? a.name + ': ' + a.message : a.message) : String(a)).join(' '), location.href, 0); } catch {}
          return Reflect.apply(origErr, this, args);
        };
        console.error = wrapped;
        const onErr = e => send(e?.error?.name ? (e.error.name + ': ' + (e.error.message || '')) : (e?.message || 'Error'), e?.filename || location.href, e?.lineno || 0);
        const onRej = e => {
          const r = e?.reason;
          send(r?.name ? (r.name + ': ' + (r.message || '')) : String(r || 'Error'), location.href, 0);
        };
        window.addEventListener('error', onErr);
        window.addEventListener('unhandledrejection', onRej);
        globalThis[${JSON.stringify(cleanupKey)}] = () => {
          if (console.error === wrapped) console.error = origErr;
          window.removeEventListener('error', onErr);
          window.removeEventListener('unhandledrejection', onRej);
          try { delete globalThis[${JSON.stringify(bindingName)}]; } catch {}
          try { delete globalThis[${JSON.stringify(cleanupKey)}]; } catch {}
        };
      })()`;
      void contents.debugger.sendCommand('Runtime.addBinding', { name: bindingName })
        .then(() => contents.debugger.sendCommand('Runtime.evaluate', { expression: hookExpr }))
        .catch(() => {});
    };

    const onMessage = (_event, method, params = {}, sessionId) => {
      if (sessionId) return;
      if (bindingName && method === 'Runtime.bindingCalled' && params.name === bindingName) {
        try {
          const payload = JSON.parse(String(params.payload || '{}'));
          onConsoleFallback({
            level: 'error',
            message: String(payload.message || '').slice(0, 256),
            sourceId: typeof payload.sourceId === 'string' ? payload.sourceId : contents.getURL(),
            lineNumber: Number.isInteger(payload.lineNumber) ? payload.lineNumber : 0,
            frame: { url: contents.getURL() },
          });
        } catch {}
        return;
      }
      if (method === 'Network.requestWillBeSent') {
        const req = params.request;
        if (params.requestId && req?.url) {
          requests.set(params.requestId, {
            method: req.method,
            type: params.type,
            url: req.url,
            initiatorOrigin: webUrl(params.documentURL)?.origin || webUrl(params.initiator?.url)?.origin || null,
          });
          if (requests.size > 256) requests.delete(requests.keys().next().value);
        }
        if (params.redirectResponse && params.request?.url) {
          const prev = params.redirectResponse;
          const mapped = cdpResourceMap[params.type] || 'other';
          listener({
            statusCode: prev.status,
            resourceType: mapped,
            url: prev.url,
            method: params.request.method,
            initiatorOrigin: webUrl(params.documentURL)?.origin || webUrl(prev.url)?.origin,
          });
        }
      } else if (method === 'Network.loadingFailed' && params.requestId) {
        const meta = requests.get(params.requestId);
        requests.delete(params.requestId);
        const mapped = cdpResourceMap[params.type || meta?.type] || 'other';
        if (meta && mapped === 'mainFrame' && !params.canceled) {
          listener({
            kind: 'network_error',
            resourceType: 'mainFrame',
            url: meta.url,
            method: meta.method || 'GET',
            errorText: String(params.errorText || 'net::ERR_FAILED').slice(0, 80),
            initiatorOrigin: meta.initiatorOrigin || webUrl(contents.getURL())?.origin,
          });
        }
      } else if (method === 'Network.responseReceived') {
        const meta = requests.get(params.requestId);
        requests.delete(params.requestId);
        const res = params.response;
        if (!res) return;
        const mapped = cdpResourceMap[params.type] || 'other';
        listener({
          statusCode: res.status,
          resourceType: mapped,
          url: res.url,
          method: meta?.method || 'GET',
          initiatorOrigin: meta?.initiatorOrigin || webUrl(contents.getURL())?.origin,
        });
      }
    };
    contents.debugger.on('message', onMessage);
    if (typeof contents.acquireNetworkDomain === 'function') {
      void contents.acquireNetworkDomain({ maxTotalBufferSize: 131072, maxResourceBufferSize: 32768 }).catch(() => {});
    } else if (contents.debugger.isAttached?.()) {
      void contents.debugger.sendCommand('Network.enable', { maxTotalBufferSize: 131072, maxResourceBufferSize: 32768 }).catch(() => {});
    }
    installConsoleBridge();
    const unsub = () => {
      contents.debugger.off('message', onMessage);
      requests.clear();
      if (cleanupKey && contents.debugger?.isAttached?.() && typeof contents.debugger.sendCommand === 'function') {
        void contents.debugger.sendCommand('Runtime.evaluate', {
          expression: `try { globalThis[${JSON.stringify(cleanupKey)}]?.(); } catch {}`,
        }).catch(() => {});
      }
      if (typeof contents.releaseNetworkDomain === 'function') {
        void contents.releaseNetworkDomain().catch(() => {});
      }
    };
    unsub.reinstallConsoleBridge = installConsoleBridge;
    return unsub;
  }
  const network = contents.session.webRequest;
  let listeners = completedListeners.get(network);
  if (!listeners) {
    listeners = new Map();
    const emit = details => listeners.get(details.webContentsId ?? details.webContents?.id)?.(details);
    network.onCompleted(webFilter, emit);
    try { network.onBeforeRedirect(webFilter, emit); }
    catch (error) { network.onCompleted(null); throw error; }
    completedListeners.set(network, listeners);
  }
  const id = contents.id;
  listeners.set(id, listener);
  return () => {
    if (listeners.get(id) !== listener) return;
    listeners.delete(id);
    if (listeners.size) return;
    completedListeners.delete(network);
    network.onCompleted(null);
    network.onBeforeRedirect(null);
  };
}

function opaqueRoute(state, path) {
  return createHmac('sha256', state.key).update(path).digest('hex').slice(0, 12);
}

function isBrowserErrorUrl(value) {
  return typeof value === 'string' && /^chrome-error:\/\//i.test(value);
}

class PageErrorTap {
  constructor(contents, { ttlMs = TTL_MS } = {}) {
    this.contents = contents;
    this.ttlMs = ttlMs;
    this.sequence = 0;
    this.onNavigate = (details, url, isInPlace, mainFrame) => {
      if ((details?.isMainFrame ?? mainFrame) === false) return;
      const state = this.current;
      const navUrl = details?.url ?? url;
      if (state && isBrowserErrorUrl(navUrl)) {
        state.onErrorPage = true;
        state.refreshing = false;
        return;
      }
      if (!state || (details?.isSameDocument ?? isInPlace) || !this.sameDocument(state, navUrl)) {
        return this.stop();
      }
      state.onErrorPage = false;
      state.rows.length = 0;
      state.first = state.cursor = this.sequence;
      state.refreshing = true;
    };
    this.onRedirect = (details, url, _isInPlace, mainFrame) => {
      if ((details?.isMainFrame ?? mainFrame) !== false && this.current &&
          !this.sameDocument(this.current, details?.url ?? url)) this.stop();
    };
    this.onCommit = (_event, url, status) => {
      const state = this.current;
      if (!state) return;
      if (isBrowserErrorUrl(url)) {
        state.onErrorPage = true;
        state.refreshing = false;
        return;
      }
      if (!this.sameDocument(state, url)) return this.stop();
      state.onErrorPage = false;
      if (!state.refreshing) return;
      state.refreshing = false;
      state.unsubscribe?.reinstallConsoleBridge?.();
      if (Number.isSafeInteger(status) && status >= 400 && status <= 599) {
        this.push(state, { kind: 'http', status, resourceType: 'mainFrame', routeId: opaqueRoute(state, webUrl(url).pathname) });
      }
    };
    this.onFailLoad = (_event, _code, reason, url, mainFrame) => {
      const state = this.current;
      if (!state || mainFrame === false) return;
      const parsed = webUrl(url);
      if (parsed && !this.sameDocument(state, parsed.href) && parsed.origin !== state.origin) return;
      state.onErrorPage = true;
      state.refreshing = false;
      const errText = String(reason || 'net::ERR_FAILED').slice(0, 80);
      const normErr = errText.replace(/^net::/i, '').toLowerCase();
      const now = Date.now();
      if (state.lastNetErrNorm === normErr && now - (state.lastNetErrAt || 0) < 250) return;
      this.push(state, {
        kind: 'network_error',
        resourceType: 'mainFrame',
        error: errText,
        ...(parsed && { routeId: opaqueRoute(state, parsed.pathname) }),
      });
      state.lastNetErrNorm = normErr;
      state.lastNetErrAt = now;
    };
    this.onLoadStopped = () => {
      const state = this.current;
      if (state?.refreshing && !this.contents.isLoadingMainFrame?.()) state.refreshing = false;
    };
    this.onNavigateInPage = (_event, _url, mainFrame) => {
      if (mainFrame !== false) this.stop();
    };
    this.onGone = () => this.stop();
    this.onConsole = this.onConsole.bind(this);
  }

  request({ mode, after, limit } = {}) {
    switch (mode) {
      case 'start': return this.start();
      case 'stop': return this.stop();
      case 'read': return this.read(after, limit);
      default: throw Error('Choose start, read or stop for the page error stream.');
    }
  }

  status() {
    return { active: Boolean(this.current), rows: [], next: this.sequence, dropped: 0 };
  }

  sameDocument(state, url) {
    const page = webUrl(url);
    return page?.origin === state.origin && opaqueRoute(state, page.href) === state.document;
  }

  start() {
    this.stop();
    if (this.contents.isDestroyed?.()) throw Error('The tab is closed.');
    const page = webUrl(this.contents.getURL());
    if (!page) throw Error('Open an HTTP or HTTPS page before observing browser errors.');
    const state = {
      origin: page.origin, key: randomBytes(32), rows: [], cursor: this.sequence, first: this.sequence,
      recentConsole: new Map(),
    };
    state.document = opaqueRoute(state, page.href);
    state.unsubscribe = subscribeNetwork(
      this.contents,
      details => this.onNetwork(state, details),
      details => this.onConsole(details, true),
    );
    this.current = state;
    this.contents.on('console-message', this.onConsole);
    this.contents.on('did-start-navigation', this.onNavigate);
    this.contents.on('will-redirect', this.onRedirect);
    this.contents.on('did-navigate', this.onCommit);
    this.contents.on('did-fail-load', this.onFailLoad);
    this.contents.on('did-stop-loading', this.onLoadStopped);
    this.contents.on('did-navigate-in-page', this.onNavigateInPage);
    this.contents.on('render-process-gone', this.onGone);
    this.contents.on('destroyed', this.onGone);
    state.timer = setTimeout(() => { if (this.current === state) this.stop(); }, this.ttlMs);
    state.timer.unref();
    return this.status();
  }

  stop() {
    const state = this.current;
    if (!state) return this.status();
    this.current = undefined;
    clearTimeout(state.timer);
    state.rows.length = 0;
    this.contents.off('console-message', this.onConsole);
    this.contents.off('did-start-navigation', this.onNavigate);
    this.contents.off('will-redirect', this.onRedirect);
    this.contents.off('did-navigate', this.onCommit);
    this.contents.off('did-fail-load', this.onFailLoad);
    this.contents.off('did-stop-loading', this.onLoadStopped);
    this.contents.off('did-navigate-in-page', this.onNavigateInPage);
    this.contents.off('render-process-gone', this.onGone);
    this.contents.off('destroyed', this.onGone);
    state.unsubscribe();
    return this.status();
  }

  push(state, row) {
    state.rows.push({ seq: ++this.sequence, ...row });
    if (state.rows.length > MAX_RECORDS) state.rows.shift();
  }

  onNetwork(state, details) {
    if (this.current !== state) return;
    if (details.kind === 'network_error' && details.resourceType === 'mainFrame') {
      const url = webUrl(details.url);
      if (url && !this.sameDocument(state, url.href) && url.origin !== state.origin) return;
      state.onErrorPage = true;
      state.refreshing = false;
      const errText = String(details.errorText || 'net::ERR_FAILED').slice(0, 80);
      const normErr = errText.replace(/^net::/i, '').toLowerCase();
      const now = Date.now();
      if (state.lastNetErrNorm === normErr && now - (state.lastNetErrAt || 0) < 250) return;
      this.push(state, {
        kind: 'network_error',
        resourceType: 'mainFrame',
        error: errText,
        ...(methods.has(details.method) && { method: details.method }),
        ...(url && { routeId: opaqueRoute(state, url.pathname) }),
      });
      state.lastNetErrNorm = normErr;
      state.lastNetErrAt = now;
      return;
    }
    if (!Number.isSafeInteger(details.statusCode)) return;
    if (details.resourceType === 'mainFrame') {
      if (details.statusCode >= 400 && details.statusCode <= 599) {
        const url = webUrl(details.url);
        if (url && this.sameDocument(state, url.href)) {
          state.refreshing = false;
          this.push(state, { kind: 'http', status: details.statusCode, resourceType: 'mainFrame', routeId: opaqueRoute(state, url.pathname) });
        }
      } else if (state.refreshing) {
        const url = webUrl(details.url);
        if (url && this.sameDocument(state, url.href)) state.refreshing = false;
      }
      return;
    }
    if (state.refreshing || details.statusCode < 300 || details.statusCode > 599 || !resourceTypes.has(details.resourceType)) return;
    const url = webUrl(details.url);
    if (url?.origin !== state.origin || details.initiatorOrigin !== state.origin) return;
    this.push(state, { kind: 'http', status: details.statusCode, resourceType: details.resourceType,
      ...(methods.has(details.method) && { method: details.method }), routeId: opaqueRoute(state, url.pathname) });
  }

  onConsole(details, fromBridge = false) {
    const state = this.current;
    if (!state || state.refreshing || details?.level !== 'error') return;
    let origin;
    try { origin = webUrl(details.frame?.url)?.origin; }
    catch { return; } // Electron may dispose a frame before its console event is handled.
    if (origin !== state.origin) return;
    const category = errorName.exec(typeof details.message === 'string' ? details.message.slice(0, 64) : '')?.[1];
    const source = webUrl(details.sourceId);
    const line = details.lineNumber;
    // Deduplicate when both native CDP Runtime.consoleAPICalled and the stealth-kernel bridge fire.
    const msgKey = `${category || ''}|${String(details.message || '').slice(0, 120)}`;
    const now = Date.now();
    const prev = state.recentConsole?.get(msgKey);
    if (prev && prev.fromBridge !== fromBridge && now - prev.at < 250) return;
    state.recentConsole?.set(msgKey, { at: now, fromBridge });
    if (state.recentConsole?.size > 32) {
      for (const [k, v] of state.recentConsole) {
        if (now - v.at >= 500) state.recentConsole.delete(k);
      }
    }
    this.push(state, { kind: 'console', ...(category && { category }),
      ...(Number.isSafeInteger(line) && line >= 1 && line <= 10_000_000 && { line }),
      ...(source?.origin === state.origin && { sourceId: opaqueRoute(state, source.pathname) }) });
  }

  read(after = this.current?.cursor, limit = 8) {
    if ((after !== undefined && (!Number.isSafeInteger(after) || after < 0)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_READ) throw Error('Invalid page error cursor or row limit.');
    const state = this.current;
    const liveUrl = this.contents.getURL?.();
    if (!state || this.contents.isDestroyed?.() || (!isBrowserErrorUrl(liveUrl) && !this.sameDocument(state, liveUrl))) {
      return this.stop();
    }
    const previous = Math.max(state.first, Math.min(after, this.sequence));
    const rows = state.rows.filter(row => row.seq > previous).slice(0, limit);
    const next = rows.at(-1)?.seq ?? previous;
    state.cursor = Math.max(state.cursor, next);
    return { active: true, rows, next, dropped: Math.max(0, (rows[0]?.seq ?? previous + 1) - previous - 1) };
  }
}

module.exports = { PageErrorTap, MAX_READ };
