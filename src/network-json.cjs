'use strict';

const { createHash } = require('node:crypto');

const MAX_BODY = 32 * 1024;
const MAX_EXPANDED_BODY = 512 * 1024;
const MAX_RECORDS = 32;
const MAX_BUFFER = 256 * 1024;
const MAX_EXPANDED_BUFFER = 2 * 1024 * 1024;
const MAX_PENDING = 64;
const MAX_CONCURRENT_READS = 4;
const SECRET_KEY = /^(?:pass(?:word|wd|code)?|secret|credentials?|authorization|cookie|set[-_]?cookie|token|(?:access|refresh|id|auth|csrf|xsrf)[_-]?token|api[_-]?key|client[_-]?secret)$/i;
const AUTH_PATH = /(?:^|\/)(?:auth(?:entication)?|oauth2?|oidc|log[io]n|logout|sign[io]n|signout|sessions?|(?:access[-_]|refresh[-_]|id[-_])?tokens?|passwords?|credentials?|mfa)(?:\/|$)/i;
const CANDIDATES = new Set(['XHR', 'Fetch']);
const jsonType = /^application\/(?:json|[a-z\d.+_-]+\+json)(?:\s*;|$)/i;
const navigationEvents = ['did-start-navigation', 'did-navigate-in-page'];
const terminalEvents = ['did-navigate', 'render-process-gone', 'destroyed'];
const TWO_PART_TLDS = new Set(['co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'co.jp', 'com.cn', 'net.cn', 'org.cn', 'com.br', 'com.mx', 'co.kr', 'com.tw', 'com.hk', 'com.sg']);

function pathSafe(pathname) {
  if (/%2f|%5c/i.test(pathname)) return false;
  try { return !AUTH_PATH.test(decodeURIComponent(pathname)); } catch { return false; }
}

function rootDomain(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  if (TWO_PART_TLDS.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join('.');
  return lastTwo;
}

function explicitPrefix(input) {
  if (typeof input !== 'string' || input.length < 2 || input.length > 256
      || !/^\/(?!\/)/.test(input) || /[\s\\?#]/.test(input) || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(input)) {
    throw new Error('JSON 数据流需要明确的同源路径前缀，例如 /sample/feed。');
  }
  const pathname = new URL(input, 'https://taskmaster.invalid').pathname.replace(/\/+$/, '');
  if (!pathname || pathname.length > 256 || !pathSafe(pathname)) throw new Error('不能监听此 JSON 路径。');
  return pathname;
}

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function originAllowed(url, context) {
  if (url.origin === context.origin) return true;
  if (context.allowedOrigin && url.origin === context.allowedOrigin) return true;
  if (context.allowSubdomains) {
    const pageDomain = rootDomain(new URL(context.origin).hostname);
    const reqDomain = rootDomain(url.hostname);
    return Boolean(pageDomain && reqDomain && pageDomain === reqDomain);
  }
  return false;
}

function matchingUrl(value, context) {
  const url = webUrl(value);
  if (!url || !originAllowed(url, context) || !pathSafe(url.pathname)
      || !(url.pathname === context.prefix || url.pathname.startsWith(context.prefix + '/'))) return null;
  if ([...url.searchParams.keys()].some(key => SECRET_KEY.test(key))) return null;
  return url.origin + url.pathname;
}

function number(value, fallback, low, high) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < low || value > high) throw new Error('JSON 数据流读取参数超出范围。');
  return value;
}

// Field-path projection supporting dot notation and `[]` array flattening (e.g. `data.items[].email`).
function extractPath(obj, segments, idx = 0) {
  if (obj === null || obj === undefined) return undefined;
  if (idx >= segments.length) return obj;
  const seg = segments[idx];
  if (seg.endsWith('[]')) {
    const key = seg.slice(0, -2);
    const target = key ? obj[key] : obj;
    if (!Array.isArray(target)) return undefined;
    return target.slice(0, 200).map(item => extractPath(item, segments, idx + 1)).filter(v => v !== undefined);
  }
  return extractPath(obj[seg], segments, idx + 1);
}

function projectFields(data, pick) {
  if (!Array.isArray(pick) || !pick.length) return data;
  const out = {};
  for (const rawPath of pick.slice(0, 24)) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    const clean = rawPath.trim().slice(0, 120);
    const val = extractPath(data, clean.split('.'));
    if (val !== undefined) out[clean] = val;
  }
  return out;
}

const RAW_SECRET_KV = /\b(pass(?:word|wd|code)?|secret|credentials?|authorization|cookie|set[-_]?cookie|(?:access|refresh|id|auth|csrf|xsrf)[_-]?token|token|api[_-]?key|client[_-]?secret)\s*([:=])\s*(?:Bearer\s+)?("[^"]*"|'[^']*'|[^\s,&;}\]]+)/gi;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;

function redactStreamText(raw) {
  return String(raw || '')
    .slice(0, 4096)
    .replace(RAW_SECRET_KV, (_m, k, sep) => `${k}${sep}[已隐藏]`)
    .replace(BEARER_TOKEN, 'Bearer [已隐藏]');
}

function compactData(body, bodyLimit = MAX_BODY, pick = null) {
  if (!body || body.base64Encoded !== false || typeof body.body !== 'string'
      || Buffer.byteLength(body.body) > bodyLimit) return null;
  try {
    const data = JSON.parse(body.body, (key, value) => SECRET_KEY.test(key) ? '[已隐藏]' : value);
    if (!data || typeof data !== 'object') return null;
    return pick?.length ? projectFields(data, pick) : data;
  } catch {
    return null;
  }
}

function parseGraphqlOp(request) {
  if (!request) return '';
  try {
    const url = new URL(request.url);
    const fromQuery = url.searchParams.get('operationName');
    if (fromQuery) return fromQuery;
  } catch {}
  if (typeof request.postData === 'string' && request.postData.length <= 65536) {
    try {
      const parsed = JSON.parse(request.postData);
      if (typeof parsed?.operationName === 'string') return parsed.operationName;
    } catch {}
  }
  return '';
}

class NetworkJsonTap {
  constructor({ engine }) {
    this.engine = engine;
    this.contents = engine.contents;
    this.target = this.contents.debugger;
    this.control = Promise.resolve();
    this.cleanup = Promise.resolve();
    this.sequence = 0;
    this.onMessage = this.onMessage.bind(this);
    this.onNavigate = this.onNavigate.bind(this);
    this.onGone = () => this.reset();
    this.onDetach = () => this.reset(false);
  }

  request(options = {}) {
    const operation = this.control.then(() => {
      switch (options.mode) {
        case 'start': return this.start(options);
        case 'read': return this.read(options);
        case 'stop': return this.stop();
        default: throw new Error('请选择 JSON 数据流的 start、read 或 stop。');
      }
    });
    this.control = operation.catch(() => {});
    return operation;
  }

  async start(inputOrOpts) {
    const opts = typeof inputOrOpts === 'string' ? { prefix: inputOrOpts } : (inputOrOpts || {});
    const prefix = explicitPrefix(opts.prefix);
    const allowSubdomains = opts.allowSubdomains === true;
    let allowedOrigin = null;
    if (typeof opts.origin === 'string' && opts.origin.trim()) {
      const parsedOrigin = webUrl(opts.origin.trim());
      if (!parsedOrigin) throw new Error('origin 需要有效的 HTTP/HTTPS 地址。');
      allowedOrigin = parsedOrigin.origin;
    }
    const pick = Array.isArray(opts.pick)
      ? opts.pick.filter(p => typeof p === 'string' && p.trim().length > 0 && p.length <= 120).slice(0, 24)
      : null;
    const graphqlOperation = typeof opts.graphqlOperation === 'string' && opts.graphqlOperation.trim()
      ? opts.graphqlOperation.trim().slice(0, 120) : null;
    const includeStreams = opts.includeStreams === true;
    const bodyLimit = number(opts.maxBodyBytes, pick?.length ? MAX_EXPANDED_BODY : MAX_BODY, 1024, MAX_EXPANDED_BODY);
    const bufferLimit = bodyLimit > MAX_BODY ? MAX_EXPANDED_BUFFER : MAX_BUFFER;

    this.reset();
    await this.cleanup;
    if (!this.target?.on || this.contents.isDestroyed?.()) throw new Error('这个窗口无法监听 JSON 数据流。');
    const page = webUrl(this.contents.getURL());
    if (!page) throw new Error('请先在当前窗口打开网页。');
    if (allowedOrigin && rootDomain(new URL(allowedOrigin).hostname) !== rootDomain(page.hostname)) {
      throw new Error('白名单 API 域名必须与当前页面同根域（防跨站凭据外泄）。');
    }

    const state = {
      prefix, origin: page.origin, allowedOrigin, allowSubdomains, pick, graphqlOperation, includeStreams,
      bodyLimit, bufferLimit, page: page.href, pending: new Map(), reqOps: new Map(), wsUrls: new Map(), sseUrls: new Map(),
      records: [], hashes: new Set(), cursor: this.sequence, inFlight: 0, bytes: 0, enabled: false,
    };
    this.current = state;
    this.target.on('message', this.onMessage);
    this.target.on('detach', this.onDetach);
    for (const event of navigationEvents) this.contents.on(event, this.onNavigate);
    for (const event of terminalEvents) this.contents.on(event, this.onGone);
    try {
      const { frameTree } = await this.engine.command('Page.getFrameTree');
      const frame = frameTree?.frame;
      if (!this.isCurrent(state) || !frame?.id || !frame.loaderId
          || (frame.url && webUrl(frame.url)?.origin !== page.origin)) {
        throw new Error('页面已变化，请在当前页面重新启动 JSON 数据流。');
      }
      state.frameId = frame.id;
      state.loaderId = frame.loaderId;
      state.enabled = true;
      if (typeof this.contents.acquireNetworkDomain === 'function') {
        await this.contents.acquireNetworkDomain({ maxTotalBufferSize: bufferLimit, maxResourceBufferSize: bodyLimit });
      } else {
        await this.engine.command('Network.enable', { maxTotalBufferSize: bufferLimit, maxResourceBufferSize: bodyLimit });
      }
      if (!this.isCurrent(state)) throw new Error('页面已变化，请在当前页面重新启动 JSON 数据流。');
      return this.status();
    } catch (error) {
      if (this.current === state) this.reset();
      await this.cleanup;
      throw error;
    }
  }

  isCurrent(state) {
    if (this.current !== state) return false;
    if (this.contents.isDestroyed?.() || webUrl(this.contents.getURL())?.href !== state.page) {
      this.reset();
      return false;
    }
    return true;
  }

  onNavigate(details, _legacyUrl, _legacyInPlace, legacyMainFrame) {
    if ((details?.isMainFrame ?? legacyMainFrame) !== false) this.reset();
  }

  reset(disable = true) {
    const state = this.current;
    if (!state) return;
    this.current = null;
    this.target.off('message', this.onMessage);
    this.target.off('detach', this.onDetach);
    for (const event of navigationEvents) this.contents.off(event, this.onNavigate);
    for (const event of terminalEvents) this.contents.off(event, this.onGone);
    state.pending.clear();
    state.reqOps.clear();
    state.wsUrls.clear();
    state.sseUrls.clear();
    state.records.length = 0;
    state.hashes.clear();
    if (disable && state.enabled && this.target.isAttached?.()) {
      this.cleanup = this.cleanup.then(async () => {
        if (typeof this.contents.releaseNetworkDomain === 'function') {
          await this.contents.releaseNetworkDomain();
        } else if (this.target.isAttached?.()) {
          await this.target.sendCommand('Network.disable');
        }
      }).catch(() => {});
    }
  }

  async stop() {
    this.reset();
    await this.cleanup;
    return this.status();
  }

  status() {
    const state = this.current;
    return { active: Boolean(state), prefix: state?.prefix, rows: [], next: this.sequence, dropped: 0 };
  }

  pushRecord(state, payload) {
    const json = JSON.stringify(payload);
    const key = createHash('sha256').update(json).digest('base64url');
    if (state.hashes.has(key)) return;
    const size = Buffer.byteLength(json);
    if (size > state.bodyLimit + 2048) return;
    state.hashes.add(key);
    if (state.hashes.size > MAX_RECORDS * 2) state.hashes.delete(state.hashes.values().next().value);
    state.records.push({ row: { seq: ++this.sequence, ...payload }, size });
    state.bytes += size;
    while (state.records.length > MAX_RECORDS || state.bytes > state.bufferLimit) state.bytes -= state.records.shift().size;
  }

  onMessage(_event, method, params = {}, sessionId) {
    const state = this.current;
    if (!state || sessionId) return;
    if (method === 'Page.frameNavigated') {
      const frame = params.frame;
      if (!frame?.parentId && state.frameId && (frame?.id !== state.frameId || frame.loaderId !== state.loaderId)) this.reset();
      return;
    }
    if (!state.enabled) return;

    if (method === 'Network.requestWillBeSent' && params.requestId) {
      if (state.graphqlOperation) {
        const op = parseGraphqlOp(params.request);
        if (op) {
          state.reqOps.set(params.requestId, op);
          if (state.reqOps.size > MAX_PENDING * 2) state.reqOps.delete(state.reqOps.keys().next().value);
        }
      }
      if (state.includeStreams && params.type === 'EventSource') {
        if (params.frameId === state.frameId && params.loaderId === state.loaderId) {
          const matched = matchingUrl(params.request?.url, state);
          if (matched) state.sseUrls.set(params.requestId, matched);
          else state.sseUrls.delete(params.requestId);
        } else {
          state.sseUrls.delete(params.requestId);
        }
      }
      return;
    }

    // WebSocket & SSE stream capture when includeStreams: true
    if (state.includeStreams) {
      if (method === 'Network.webSocketCreated' && params.requestId && params.url) {
        const wsHttp = String(params.url).replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
        const matched = matchingUrl(wsHttp, state);
        if (matched) state.wsUrls.set(params.requestId, matched);
        return;
      }
      if (method === 'Network.webSocketClosed') {
        state.wsUrls.delete(params.requestId);
        return;
      }
      if (method === 'Network.webSocketFrameReceived' && state.wsUrls.has(params.requestId)) {
        const raw = params.response?.payloadData;
        if (typeof raw === 'string' && raw.length && Buffer.byteLength(raw) <= state.bodyLimit) {
          const parsed = compactData({ body: raw, base64Encoded: false }, state.bodyLimit, state.pick);
          this.pushRecord(state, {
            url: state.wsUrls.get(params.requestId),
            stream: 'ws',
            data: parsed ?? redactStreamText(raw),
          });
        }
        return;
      }
      if (method === 'Network.eventSourceMessageReceived' && typeof params.data === 'string') {
        const matchedUrl = params.requestId && state.sseUrls.get(params.requestId);
        if (!matchedUrl) return;
        const raw = params.data;
        if (raw.length && Buffer.byteLength(raw) <= state.bodyLimit) {
          const parsed = compactData({ body: raw, base64Encoded: false }, state.bodyLimit, state.pick);
          this.pushRecord(state, {
            url: matchedUrl,
            stream: 'sse',
            ...(params.eventName && { eventName: params.eventName.slice(0, 64) }),
            data: parsed ?? redactStreamText(raw),
          });
        }
        return;
      }
    }

    if (method === 'Network.responseReceived') {
      const { requestId, frameId, loaderId, type, response } = params;
      if (state.includeStreams && typeof requestId === 'string' && requestId
          && (type === 'EventSource' || /^text\/event-stream(?:\s*;|$)/i.test(response?.mimeType || ''))) {
        const okScope = frameId === state.frameId && loaderId === state.loaderId
          && response && Number.isInteger(response.status) && response.status >= 200 && response.status < 300;
        const matched = okScope ? matchingUrl(response.url, state) : null;
        if (matched) state.sseUrls.set(requestId, matched);
        else state.sseUrls.delete(requestId);
        return;
      }
      if (typeof requestId !== 'string' || !requestId || !CANDIDATES.has(type)
          || frameId !== state.frameId || loaderId !== state.loaderId
          || !response || !jsonType.test(response.mimeType || '')
          || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) return;
      if (state.graphqlOperation) {
        const op = state.reqOps.get(requestId);
        state.reqOps.delete(requestId);
        if (op !== state.graphqlOperation) return;
      }
      const url = matchingUrl(response.url, state);
      if (!url) return;
      while (state.pending.size >= MAX_PENDING) state.pending.delete(state.pending.keys().next().value);
      state.pending.set(requestId, {
        url,
        status: response.status,
        ...(state.graphqlOperation && { graphqlOperation: state.graphqlOperation }),
      });
      return;
    }
    if (method === 'Network.loadingFailed') {
      state.pending.delete(params.requestId);
      state.reqOps.delete(params.requestId);
      state.sseUrls.delete(params.requestId);
      return;
    }
    if (method !== 'Network.loadingFinished') return;
    state.sseUrls.delete(params.requestId);
    const candidate = state.pending.get(params.requestId);
    state.pending.delete(params.requestId);
    if (!candidate || !Number.isFinite(params.encodedDataLength) || params.encodedDataLength < 0
        || params.encodedDataLength > state.bodyLimit || state.inFlight >= MAX_CONCURRENT_READS) return;
    void this.capture(state, candidate, params.requestId);
  }

  async capture(state, candidate, requestId) {
    state.inFlight += 1;
    try {
      if (!this.isCurrent(state)) return;
      const response = await this.engine.command('Network.getResponseBody', { requestId });
      if (!this.isCurrent(state)) return;
      const data = compactData(response, state.bodyLimit, state.pick);
      if (!data) return;
      this.pushRecord(state, { ...candidate, data });
    } catch {
      // The page or Chromium may have already evicted this optional body.
    } finally {
      state.inFlight -= 1;
    }
  }

  read({ after, limit, maxBytes }) {
    const state = this.current;
    if (!state || !this.isCurrent(state)) return this.status();
    const first = Math.min(number(after, state.cursor, 0, Number.MAX_SAFE_INTEGER), this.sequence);
    const count = number(limit, 5, 1, 20);
    const budget = number(maxBytes, 8192, 512, MAX_EXPANDED_BODY);
    const result = this.status();
    result.next = first;
    result.dropped = Math.max(0, (state.records[0]?.row.seq ?? first + 1) - first - 1);
    for (const { row } of state.records) {
      if (row.seq <= first) continue;
      if (result.rows.length >= count) break;
      const proposal = { ...result, next: row.seq, rows: [...result.rows, row] };
      if (Buffer.byteLength(JSON.stringify(proposal)) > budget) {
        if (result.rows.length) break;
        const summary = { seq: row.seq, status: row.status, dataOmitted: true };
        const withUrl = { ...summary, url: row.url };
        const size = Buffer.byteLength(JSON.stringify({ ...result, next: row.seq, rows: [withUrl] }));
        result.rows.push(size <= budget ? withUrl : summary);
      } else result.rows.push(row);
      result.next = row.seq;
    }
    state.cursor = Math.max(state.cursor, result.next);
    return result;
  }
}

module.exports = { NetworkJsonTap, rootDomain, projectFields };
