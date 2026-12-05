'use strict';

const { createHash } = require('node:crypto');

const MAX_BODY = 32 * 1024;
const MAX_RECORDS = 32;
const MAX_BUFFER = 256 * 1024;
const MAX_PENDING = 64;
const MAX_CONCURRENT_READS = 4;
const SECRET_KEY = /^(?:pass(?:word|wd|code)?|secret|credentials?|authorization|cookie|set[-_]?cookie|token|(?:access|refresh|id|auth|csrf|xsrf)[_-]?token|api[_-]?key|client[_-]?secret)$/i;
const AUTH_PATH = /(?:^|\/)(?:auth(?:entication)?|oauth2?|oidc|log[io]n|logout|sign[io]n|signout|sessions?|(?:access[-_]|refresh[-_]|id[-_])?tokens?|passwords?|credentials?|mfa)(?:\/|$)/i;
const CANDIDATES = new Set(['XHR', 'Fetch']);
const jsonType = /^application\/(?:json|[a-z\d.+_-]+\+json)(?:\s*;|$)/i;
const navigationEvents = ['did-start-navigation', 'did-navigate-in-page'];
const terminalEvents = ['did-navigate', 'render-process-gone', 'destroyed'];

function pathSafe(pathname) {
  if (/%2f|%5c/i.test(pathname)) return false;
  try { return !AUTH_PATH.test(decodeURIComponent(pathname)); } catch { return false; }
}

function explicitPrefix(input) {
  if (typeof input !== 'string' || input.length < 2 || input.length > 256
      || !/^\/(?!\/)/.test(input) || /[\s\\?#]/.test(input) || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(input)) {
    throw new Error('JSON 数据流需要明确的同源路径前缀，例如 /sample/feed。');
  }
  const path = new URL(input, 'https://taskmaster.invalid').pathname.replace(/\/+$/, '');
  if (!path || path.length > 256 || !pathSafe(path)) throw new Error('不能监听此 JSON 路径。');
  return path;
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

function matchingUrl(value, context) {
  const url = webUrl(value);
  if (!url || url.origin !== context.origin || !pathSafe(url.pathname)
      || !(url.pathname === context.prefix || url.pathname.startsWith(context.prefix + '/'))) return null;
  if ([...url.searchParams.keys()].some((key) => SECRET_KEY.test(key))) return null;
  return url.origin + url.pathname;
}

function number(value, fallback, low, high) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < low || value > high) throw new Error('JSON 数据流读取参数超出范围。');
  return value;
}

function compactData(body) {
  if (!body || body.base64Encoded !== false || typeof body.body !== 'string'
      || Buffer.byteLength(body.body) > MAX_BODY) return null;
  try {
    const data = JSON.parse(body.body, (key, value) => SECRET_KEY.test(key) ? '[已隐藏]' : value);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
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
        case 'start': return this.start(options.prefix);
        case 'read': return this.read(options);
        case 'stop': return this.stop();
        default: throw new Error('请选择 JSON 数据流的 start、read 或 stop。');
      }
    });
    this.control = operation.catch(() => {});
    return operation;
  }

  async start(input) {
    const prefix = explicitPrefix(input);
    this.reset();
    await this.cleanup;
    if (!this.target?.on || this.contents.isDestroyed?.()) throw new Error('这个窗口无法监听 JSON 数据流。');
    const page = webUrl(this.contents.getURL());
    if (!page) throw new Error('请先在当前窗口打开网页。');
    const state = {
      prefix, origin: page.origin, page: page.href, pending: new Map(), records: [], hashes: new Set(),
      cursor: this.sequence, inFlight: 0, bytes: 0, enabled: false,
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
        await this.contents.acquireNetworkDomain({ maxTotalBufferSize: MAX_BUFFER, maxResourceBufferSize: MAX_BODY });
      } else {
        await this.engine.command('Network.enable', { maxTotalBufferSize: MAX_BUFFER, maxResourceBufferSize: MAX_BODY });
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

  onMessage(_event, method, params = {}, sessionId) {
    const state = this.current;
    if (!state || sessionId) return;
    if (method === 'Page.frameNavigated') {
      const frame = params.frame;
      if (!frame?.parentId && state.frameId && (frame?.id !== state.frameId || frame.loaderId !== state.loaderId)) this.reset();
      return;
    }
    if (!state.enabled) return;
    if (method === 'Network.responseReceived') {
      const { requestId, frameId, loaderId, type, response } = params;
      if (typeof requestId !== 'string' || !requestId || !CANDIDATES.has(type)
          || frameId !== state.frameId || loaderId !== state.loaderId
          || !response || !jsonType.test(response.mimeType || '')
          || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300) return;
      const url = matchingUrl(response.url, state);
      if (!url) return;
      while (state.pending.size >= MAX_PENDING) state.pending.delete(state.pending.keys().next().value);
      state.pending.set(requestId, { url, status: response.status });
      return;
    }
    if (method === 'Network.loadingFailed') {
      state.pending.delete(params.requestId);
      return;
    }
    if (method !== 'Network.loadingFinished') return;
    const candidate = state.pending.get(params.requestId);
    state.pending.delete(params.requestId);
    if (!candidate || !Number.isFinite(params.encodedDataLength) || params.encodedDataLength < 0
        || params.encodedDataLength > MAX_BODY || state.inFlight >= MAX_CONCURRENT_READS) return;
    void this.capture(state, candidate, params.requestId);
  }

  async capture(state, candidate, requestId) {
    state.inFlight += 1;
    try {
      if (!this.isCurrent(state)) return;
      const response = await this.engine.command('Network.getResponseBody', { requestId });
      if (!this.isCurrent(state)) return;
      const data = compactData(response);
      if (!data) return;
      const payload = { ...candidate, data };
      const json = JSON.stringify(payload);
      const key = createHash('sha256').update(json).digest('base64url');
      if (state.hashes.has(key)) return;
      const size = Buffer.byteLength(json);
      if (size > MAX_BODY + 2048) return;
      state.hashes.add(key);
      if (state.hashes.size > MAX_RECORDS * 2) state.hashes.delete(state.hashes.values().next().value);
      state.records.push({ row: { seq: ++this.sequence, ...payload }, size });
      state.bytes += size;
      while (state.records.length > MAX_RECORDS || state.bytes > MAX_BUFFER) state.bytes -= state.records.shift().size;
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
    const budget = number(maxBytes, 8192, 512, 65536);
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

module.exports = { NetworkJsonTap };
