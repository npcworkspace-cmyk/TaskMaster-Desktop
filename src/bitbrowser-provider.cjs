'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { CdpBrowserConnection } = require('./chrome-runtime.cjs');
const { normalizeOrigin } = require('./profile-credentials.cjs');

const DEFAULT_BASE_URL = 'http://127.0.0.1:54345';
const DEFAULT_MIN_INTERVAL_MS = 280;
const DEFAULT_CLOSE_COOLDOWN_MS = 2500;
const DEFAULT_OPEN_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_CONCURRENT = 8;
const DEFAULT_MAX_CONCURRENT_LAUNCHES = 2;
const STALE_TAB_WARNING_THRESHOLD = 10;

// Auto-discover local BitBrowser port & authToken from its standard user config file.
function detectLocalBitBrowserConfig({ env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const candidates = [];
  if (platform === 'win32') {
    if (env.APPDATA) candidates.push(path.join(env.APPDATA, 'BitBrowser', 'config.json'));
    if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'BitBrowser', 'config.json'));
  } else if (platform === 'darwin') {
    candidates.push(path.join(homedir, 'Library', 'Application Support', 'BitBrowser', 'config.json'));
  } else {
    candidates.push(path.join(homedir, '.config', 'BitBrowser', 'config.json'));
  }
  for (const configPath of candidates) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const baseUrl = normalizeBaseUrl(raw.localServerAddress || DEFAULT_BASE_URL);
      const apiToken = typeof raw.authToken === 'string' ? raw.authToken.trim() : '';
      return {
        found: true,
        configPath,
        baseUrl,
        enableAuth: raw.enableAuth !== false,
        apiToken,
      };
    } catch {
      // Ignore unreadable/malformed candidate and keep trying
    }
  }
  return { found: false, baseUrl: DEFAULT_BASE_URL, enableAuth: false, apiToken: '' };
}

// Built-in startup / IP check pages BitBrowser commonly opens automatically (#1).
const BITBROWSER_BUILTIN_PATTERNS = [
  /^chrome:\/\/newtab\/?$/i,
  /^about:blank$/i,
  /^chrome-extension:\/\//i,
  /bitbrowser|browserleaks|ip-api|whoer|ipcheck/i,
];

function assertLoopbackUrl(raw, allowedProtocols, label = '地址') {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw Object.assign(new Error(`比特浏览器未返回有效的${label}。`), { code: 'bitbrowser_invalid_endpoint' });
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let parsed;
  try { parsed = new URL(withScheme); }
  catch { throw Object.assign(new Error(`比特浏览器返回的${label}格式无效。`), { code: 'bitbrowser_invalid_endpoint' }); }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw Object.assign(new Error(`比特浏览器返回的${label}协议不受允许。`), { code: 'bitbrowser_invalid_endpoint' });
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw Object.assign(new Error(`出于安全考虑，拒绝连接非本机回环的比特浏览器${label}。`), { code: 'bitbrowser_non_loopback_endpoint' });
  }
  return parsed.href;
}

function normalizeBaseUrl(raw) {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_BASE_URL;
  let parsed;
  try { parsed = new URL(input); }
  catch { throw new Error('请输入有效的比特浏览器 Local API 地址（例如 http://127.0.0.1:54345）。'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('比特浏览器接口仅支持 HTTP/HTTPS 协议。');
  }
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('出于安全考虑，比特浏览器桥接仅允许连接本机回环地址（127.0.0.1 / localhost）。');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function parseCoreMajor(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw !== 'string') return null;
  const match = /(\d{2,3})/.exec(raw.trim());
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(n) && n >= 70 && n <= 300 ? n : null;
}

function isBitBuiltinUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return true;
  return BITBROWSER_BUILTIN_PATTERNS.some(pattern => pattern.test(url.trim()));
}

// BitBrowserProvider: pure-execution CDP bridge via BitBrowser's official Local API.
// NEVER touches BitBrowser IP, proxy, fingerprint, or extension configuration.
class BitBrowserProvider extends EventEmitter {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    apiToken = '',
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    closeCooldownMs = DEFAULT_CLOSE_COOLDOWN_MS,
    openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
    maxConcurrentWindows = DEFAULT_MAX_CONCURRENT,
    maxConcurrentLaunches = DEFAULT_MAX_CONCURRENT_LAUNCHES,
    fetchImpl = fetch,
    connectCdp = (wsUrl, opts) => CdpBrowserConnection.connect(wsUrl, opts),
  } = {}) {
    super();
    this.setMaxListeners(0);
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.apiToken = typeof apiToken === 'string' ? apiToken.trim() : '';
    this.minIntervalMs = minIntervalMs;
    this.closeCooldownMs = closeCooldownMs;
    this.openTimeoutMs = openTimeoutMs;
    this.maxConcurrentWindows = maxConcurrentWindows;
    this.maxConcurrentLaunches = Math.max(1, Math.min(4, maxConcurrentLaunches));
    this.fetchImpl = fetchImpl;
    this.connectCdp = connectCdp;

    this.queue = Promise.resolve();
    this.lastApiCallAt = 0;
    this.activeLaunches = 0;
    this.launchWaiters = [];

    this.connections = new Map();     // bitProfileId -> { profileId, wsUrl, conn, openedByUser, agentTargetIds, startedAt, closed }
    this.opening = new Map();         // bitProfileId -> Promise
    this.inFlightOpens = new Set();   // bitProfileIds currently reserving a concurrency slot during launch/CDP connect
    this.closingUntil = new Map();    // bitProfileId -> timestamp ms (#27 cloud sync cooldown)
    this.keepOpenIds = new Set();     // profileIds configured as keepOpenAfterTask (#3)
    this.keepOpenGroups = new Set();  // group names configured as keepOpenAfterTask (#3)
    this.profileMeta = new Map();     // bitProfileId -> latest read-only metadata
    this.orphanTimers = new Set();
  }

  async withLaunchSlot(bitProfileId, fn) {
    if (this.activeLaunches >= this.maxConcurrentLaunches) {
      this.emit('lifecycle', { type: 'launch_queued', profileId: bitProfileId, activeLaunches: this.activeLaunches });
      await new Promise(resolve => this.launchWaiters.push(resolve));
    }
    this.activeLaunches++;
    try {
      return await fn();
    } finally {
      this.activeLaunches--;
      const next = this.launchWaiters.shift();
      if (next) next();
    }
  }

  scheduleOrphanReclaim(bitProfileId) {
    // If /browser/open timed out client-side, BitBrowser may still finish launching seconds later.
    // Check twice in the background and cleanly close it if it materialized without an active connection.
    for (const waitMs of [3500, 9000]) {
      const timer = setTimeout(async () => {
        this.orphanTimers.delete(timer);
        if (this.getConnection(bitProfileId) || this.opening.has(bitProfileId)) return;
        const alive = await this.checkAlivePid(bitProfileId).catch(() => false);
        if (!alive || this.getConnection(bitProfileId) || this.opening.has(bitProfileId)) return;
        try {
          await this.closeProfileViaApi(bitProfileId);
          this.emit('lifecycle', { type: 'orphan_reclaimed', profileId: bitProfileId });
        } catch {}
      }, waitMs);
      timer.unref?.();
      this.orphanTimers.add(timer);
    }
  }

  configure({ baseUrl, apiToken, maxConcurrentWindows, keepOpenIds, keepOpenGroups } = {}) {
    if (baseUrl !== undefined) this.baseUrl = normalizeBaseUrl(baseUrl);
    if (apiToken !== undefined) this.apiToken = typeof apiToken === 'string' ? apiToken.trim() : '';
    if (Number.isInteger(maxConcurrentWindows) && maxConcurrentWindows >= 1 && maxConcurrentWindows <= 64) {
      this.maxConcurrentWindows = maxConcurrentWindows;
    }
    if (Array.isArray(keepOpenIds)) this.keepOpenIds = new Set(keepOpenIds.filter(v => typeof v === 'string'));
    if (Array.isArray(keepOpenGroups)) this.keepOpenGroups = new Set(keepOpenGroups.filter(v => typeof v === 'string'));
  }

  shouldKeepOpen(bitProfileId, groupName) {
    if (this.keepOpenIds.has(bitProfileId)) return true;
    const meta = this.profileMeta.get(bitProfileId);
    const group = groupName ?? meta?.group;
    return Boolean(group && this.keepOpenGroups.has(group));
  }

  // Serialized QPS-throttled Local API request with 429 exponential backoff (#5).
  apiRequest(endpoint, body = {}, { timeoutMs = 15_000, maxRetries = 2 } = {}) {
    const run = async () => {
      let attempt = 0;
      while (true) {
        const waitMs = Math.max(0, this.lastApiCallAt + this.minIntervalMs - Date.now());
        if (waitMs > 0) await delay(waitMs);
        this.lastApiCallAt = Date.now();

        const headers = { 'Content-Type': 'application/json' };
        if (this.apiToken) headers['x-api-key'] = this.apiToken;

        let response;
        try {
          response = await this.fetchImpl(`${this.baseUrl}${endpoint}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
          const detail = String(error?.cause?.message || error?.message || '');
          const isRedirect = /redirect/i.test(detail);
          throw Object.assign(
            new Error(
              isRedirect ? '出于安全考虑，已拒绝比特浏览器 API 重定向响应。'
                : isTimeout ? `比特浏览器接口响应超时 (${endpoint})。`
                : '无法连接比特浏览器，请确认比特客户端已启动并开启 Local API（Windows 若默认 54345 端口被 Hyper-V/WSL 保留段占用，可在比特设置中改用其他端口如 54445 后重启）。',
            ),
            { code: isRedirect ? 'bitbrowser_redirect_rejected' : isTimeout ? 'bitbrowser_timeout' : 'bitbrowser_offline' },
          );
        }
        if (response.status >= 300 && response.status < 400) {
          throw Object.assign(new Error('出于安全考虑，已拒绝比特浏览器 API 重定向响应。'), { code: 'bitbrowser_redirect_rejected' });
        }

        if (response.status === 429 && attempt < maxRetries) {
          attempt++;
          await delay(400 * (2 ** attempt));
          continue;
        }

        let payload;
        try { payload = await response.json(); }
        catch { throw Object.assign(new Error(`比特浏览器接口返回格式异常 (HTTP ${response.status})。`), { code: 'bitbrowser_invalid_response' }); }

        if (payload?.success === false) {
          const msg = String(payload.msg || payload.message || '比特浏览器接口调用失败。');
          if (/login\s*out|未登录|登录失效|not\s*log(?:ged)?\s*in/i.test(msg)) {
            throw Object.assign(new Error('比特浏览器客户端未登录或会话已过期，请先在比特客户端内登录后重试。'), {
              code: 'bitbrowser_logged_out',
            });
          }
          const syncing = /同步|关闭中|closing|sync/i.test(msg);
          if (syncing && attempt < maxRetries) {
            attempt++;
            await delay(1000 * attempt);
            continue;
          }
          const proxyFailed = /代理|proxy/i.test(msg);
          throw Object.assign(new Error(msg), {
            code: proxyFailed ? 'bitbrowser_proxy_check_failed' : syncing ? 'bitbrowser_syncing' : 'bitbrowser_api_error',
          });
        }
        return payload?.data ?? payload;
      }
    };

    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  async healthCheck() {
    const start = Date.now();
    try {
      const data = await this.apiRequest('/browser/list', { page: 0, pageSize: 1 }, { timeoutMs: 5000, maxRetries: 0 });
      return {
        ok: true,
        baseUrl: this.baseUrl,
        latencyMs: Date.now() - start,
        totalProfiles: Number(data?.totalNum ?? (Array.isArray(data?.list) ? data.list.length : 0)),
      };
    } catch (error) {
      return { ok: false, baseUrl: this.baseUrl, code: error?.code || 'bitbrowser_offline', error: error.message };
    }
  }

  async listAlivePids() {
    try {
      const alive = await this.apiRequest('/browser/pids/all', {}, { timeoutMs: 5000, maxRetries: 0 });
      if (alive && typeof alive === 'object' && !Array.isArray(alive)) return alive;
    } catch {
      try {
        const alive = await this.apiRequest('/browser/pids/alive', {}, { timeoutMs: 5000, maxRetries: 0 });
        if (alive && typeof alive === 'object' && !Array.isArray(alive)) return alive;
      } catch {}
    }
    return null;
  }

  async reconcileDeadConnections() {
    const aliveMap = await this.listAlivePids();
    if (aliveMap === null) return false;
    for (const [id, entry] of [...this.connections.entries()]) {
      if (!aliveMap[id]) {
        entry.closed = true;
        this.connections.delete(id);
        entry.conn.disconnect();
      }
    }
    return true;
  }

  async listGroups({ pageSize = 100 } = {}) {
    const data = await this.apiRequest('/group/list', { page: 0, pageSize }, { timeoutMs: 8000 });
    const rows = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : [];
    return rows
      .filter(row => row?.id)
      .map(row => ({
        id: String(row.id),
        name: String(row.groupName || row.name || '').trim(),
      }));
  }

  // Strictly metadata-only update (ONLY remark and/or groupId). NEVER touches proxy, IP, fingerprint, or extensions.
  async updateProfileMeta(bitIds, { remark, groupName, groupId } = {}) {
    const ids = [...new Set((Array.isArray(bitIds) ? bitIds : [bitIds]).map(v => String(v || '').trim()).filter(Boolean))];
    if (!ids.length) throw new Error('请指定至少一个比特环境 ID。');
    let resolvedGroupId = typeof groupId === 'string' && groupId.trim() ? groupId.trim() : undefined;
    let resolvedGroupName = typeof groupName === 'string' && groupName.trim() ? groupName.trim() : undefined;

    if (!resolvedGroupId && resolvedGroupName) {
      const groups = await this.listGroups();
      const lower = resolvedGroupName.toLowerCase();
      const matched = groups.find(g => g.name.toLowerCase() === lower);
      if (!matched) {
        const available = groups.map(g => g.name).filter(Boolean).slice(0, 12).join('、');
        throw Object.assign(
          new Error(`找不到比特分组「${resolvedGroupName}」${available ? `（已有分组：${available}）` : ''}。`),
          { code: 'bitbrowser_group_not_found' },
        );
      }
      resolvedGroupId = matched.id;
      resolvedGroupName = matched.name;
    }

    const body = { ids };
    if (typeof remark === 'string') body.remark = remark.slice(0, 500);
    if (resolvedGroupId) body.groupId = resolvedGroupId;
    if (body.remark === undefined && body.groupId === undefined) {
      throw new Error('请至少提供备注（notes）或分组（group）其中一项。');
    }

    await this.apiRequest('/browser/update/partial', body, { timeoutMs: 12_000 });

    for (const id of ids) {
      const prev = this.profileMeta.get(id);
      if (prev) {
        if (body.remark !== undefined) prev.notes = body.remark.slice(0, 300);
        if (resolvedGroupName) {
          prev.group = resolvedGroupName;
          prev.keepOpenAfterTask = this.shouldKeepOpen(id, resolvedGroupName);
        }
      }
    }
    return {
      updated: ids.length,
      ids,
      ...(body.remark !== undefined && { notes: body.remark }),
      ...(resolvedGroupName && { group: resolvedGroupName, groupId: resolvedGroupId }),
    };
  }

  // Read complete BitBrowser profile detail via official POST /browser/detail (#B7 adapter).
  // Maps vendor fields cleanly into TaskMaster's provider-agnostic ProfileDetail + Credential model.
  async getProfileDetail(bitProfileId) {
    const id = String(bitProfileId || '').trim();
    if (!id) throw new Error('请指定比特环境 ID。');
    const row = await this.apiRequest('/browser/detail', { id }, { timeoutMs: 10_000 });
    if (!row || typeof row !== 'object') {
      throw Object.assign(new Error(`无法读取比特环境详情：${id}`), { code: 'bitbrowser_detail_unavailable' });
    }
    const fp = row.browserFingerPrint || {};
    const rawCore = fp.coreVersion ?? row.coreVersion ?? row.kernelVersion ?? null;
    const coreMajor = parseCoreMajor(rawCore);
    const coreProduct = String(row.coreProduct || fp.coreProduct || 'chrome').toLowerCase();
    const proxyType = String(row.proxyType || 'noproxy').toLowerCase();
    const proxySummary = proxyType === 'noproxy'
      ? { mode: 'direct', proxyType }
      : {
          mode: 'provider_managed',
          proxyType,
          ...(row.host && { host: String(row.host) }),
          ...(row.port && { port: Number(row.port) || row.port }),
          ...(row.ipCheckService && { ipCheckService: String(row.ipCheckService) }),
          ...(row.city && { city: String(row.city) }),
          ...(row.country && { country: String(row.country) }),
        };
    const rawPlatform = String(row.platform || '').trim();
    const rawUrl = String(row.url || '').trim();
    const cleanPlatformOrigin = normalizeOrigin(rawPlatform);
    const cleanUrlOrigin = normalizeOrigin(rawUrl);
    const cleanOrigin = cleanPlatformOrigin || cleanUrlOrigin || '';
    const credential = (row.userName || row.password || row.faSecretKey) ? {
      credentialId: `bit:${id}`,
      origin: cleanOrigin,
      ...(rawUrl && rawUrl !== cleanOrigin ? { rawUrl: rawUrl.slice(0, 400) } : {}),
      platform: rawPlatform,
      username: String(row.userName || '').trim(),
      password: String(row.password || ''),
      totpSecret: String(row.faSecretKey || '').trim(),
      source: 'bitbrowser',
    } : null;

    return {
      id: `bit:${id}`,
      rawBitId: id,
      provider: 'bitbrowser',
      seq: Number.isSafeInteger(row.seq) ? row.seq : null,
      name: String(row.name || row.seq || id).trim(),
      group: String(row.groupName || row.groupId || '').trim(),
      groupId: row.groupId ? String(row.groupId) : '',
      platform: rawPlatform,
      url: cleanUrlOrigin || rawUrl,
      ...(rawUrl && cleanUrlOrigin && rawUrl !== cleanUrlOrigin ? { rawUrl: rawUrl.slice(0, 400) } : {}),
      notes: String(row.remark || '').trim(),
      coreProduct,
      coreVersion: rawCore ? String(rawCore) : null,
      coreMajor,
      proxySummary,
      browserFlags: {
        credentialsEnableService: Boolean(row.credentialsEnableService),
        syncCookies: Boolean(row.syncCookies),
        syncTabs: Boolean(row.syncTabs),
        syncIndexedDb: Boolean(row.syncIndexedDb),
        syncLocalStorage: Boolean(row.syncLocalStorage),
        syncBookmarks: Boolean(row.syncBookmarks),
        syncExtensions: Boolean(row.syncExtensions),
        clearCacheFilesBeforeLaunch: Boolean(row.clearCacheFilesBeforeLaunch),
        clearCookiesBeforeLaunch: Boolean(row.clearCookiesBeforeLaunch),
        workbench: row.workbench || undefined,
      },
      extra: {
        os: fp.os || row.os || undefined,
        ostype: fp.ostype || undefined,
        createdTime: row.createdTime || undefined,
        lastOpenTime: row.lastOpenTime || undefined,
      },
      credential,
    };
  }

  // Sync account credential fields back to BitBrowser via official POST /browser/update/partial (#B7).
  // NEVER modifies proxy, IP, or fingerprint settings.
  async syncCredentialToProfile(bitProfileId, { username, password, totpSecret, platform, url, remark } = {}) {
    const id = String(bitProfileId || '').trim();
    if (!id) throw new Error('请指定比特环境 ID。');
    const body = { ids: [id] };
    if (typeof username === 'string' && username.trim()) body.userName = username.trim().slice(0, 200);
    if (typeof password === 'string' && password.length > 0) body.password = password.slice(0, 256);
    if (typeof totpSecret === 'string' && totpSecret.trim()) body.faSecretKey = totpSecret.trim().slice(0, 256);
    if (typeof platform === 'string' && platform.trim()) body.platform = platform.trim().slice(0, 120);
    if (typeof url === 'string' && url.trim()) body.url = url.trim().slice(0, 400);
    if (typeof remark === 'string') body.remark = remark.slice(0, 500);
    if (Object.keys(body).length <= 1) {
      return { synced: false };
    }
    await this.apiRequest('/browser/update/partial', body, { timeoutMs: 12_000 });
    return { synced: true, id };
  }

  // Read-only paginated list of ALL BitBrowser profiles (never mutates IP/fingerprint/proxy).
  async listProfiles({ pageSize = 100, maxPages = 50 } = {}) {
    const profiles = [];
    const aliveMap = (await this.listAlivePids()) || {};

    for (let page = 0; page < maxPages; page++) {
      const data = await this.apiRequest('/browser/list', { page, pageSize });
      const rows = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : [];
      for (const row of rows) {
        if (!row?.id) continue;
        const fp = row.browserFingerPrint || {};
        const rawCore = fp.coreVersion ?? row.coreVersion ?? row.kernelVersion ?? null;
        const coreMajor = parseCoreMajor(rawCore);
        const coreProduct = String(row.coreProduct || fp.coreProduct || 'chrome').toLowerCase();
        const item = {
          id: String(row.id),
          provider: 'bitbrowser',
          seq: Number.isSafeInteger(row.seq) ? row.seq : null,
          name: String(row.name || row.seq || row.id).trim().slice(0, 80),
          group: String(row.groupName || row.groupId || '').trim().slice(0, 60),
          notes: String(row.remark || '').trim().slice(0, 300),
          coreProduct,
          coreVersion: rawCore ? String(rawCore) : null,
          coreMajor,
          running: Boolean(aliveMap[row.id] || this.getConnection(String(row.id))),
          keepOpenAfterTask: this.shouldKeepOpen(String(row.id), String(row.groupName || '')),
        };
        this.profileMeta.set(item.id, item);
        profiles.push(item);
      }
      const total = Number(data?.totalNum);
      if (rows.length < pageSize || (Number.isFinite(total) && profiles.length >= total)) break;
    }
    return profiles;
  }

  getConnection(bitProfileId) {
    const entry = this.connections.get(bitProfileId);
    return entry && !entry.closed && entry.conn.isOpen() ? entry : null;
  }

  listConnectedProfileIds() {
    return [...this.connections.entries()]
      .filter(([, entry]) => !entry.closed && entry.conn.isOpen())
      .map(([id]) => id);
  }

  async waitForCloseCooldown(bitProfileId) {
    const until = this.closingUntil.get(bitProfileId);
    if (!until) return;
    const remaining = until - Date.now();
    if (remaining > 0) await delay(remaining);
    this.closingUntil.delete(bitProfileId);
  }

  async checkAlivePid(bitProfileId) {
    try {
      const alive = await this.apiRequest('/browser/pids/alive', { ids: [bitProfileId] }, { timeoutMs: 4000, maxRetries: 0 });
      if (alive && typeof alive === 'object' && alive[bitProfileId]) return Number(alive[bitProfileId]) || true;
      return false;
    } catch {
      try {
        const all = await this.apiRequest('/browser/pids/all', {}, { timeoutMs: 4000, maxRetries: 0 });
        if (all && typeof all === 'object' && all[bitProfileId]) return Number(all[bitProfileId]) || true;
      } catch {}
    }
    return false;
  }

  async ensureProfileConnected(bitProfileId, { args, loadExtensions } = {}) {
    const existing = this.getConnection(bitProfileId);
    if (existing) return existing;
    if (this.opening.has(bitProfileId)) return this.opening.get(bitProfileId);

    const task = this.connectOrOpen(bitProfileId, { args, loadExtensions }).finally(() => {
      this.opening.delete(bitProfileId);
    });
    this.opening.set(bitProfileId, task);
    return task;
  }

  projectedActiveCount(excludeProfileId = null) {
    const connected = new Set(this.listConnectedProfileIds());
    for (const id of this.inFlightOpens) {
      if (id !== excludeProfileId) connected.add(id);
    }
    if (excludeProfileId) connected.delete(excludeProfileId);
    return connected.size;
  }

  async connectOrOpen(bitProfileId, { args, loadExtensions } = {}) {
    // Respect close cloud-sync cooldown (#27) so we never reopen before BitBrowser finishes syncing cookies.
    await this.waitForCloseCooldown(bitProfileId);

    const openBody = { id: bitProfileId };
    if (Array.isArray(args) && args.length) openBody.args = args;
    if (typeof loadExtensions === 'boolean') openBody.loadExtensions = loadExtensions;

    let openedByUser = false;
    let slotReserved = false;
    try {
      // Serialize launches through bounded semaphore (max 2 simultaneous /browser/open) and enforce
      // concurrency ceiling atomically inside the slot to prevent parallel-burst TOCTOU overshoot.
      const opened = await this.withLaunchSlot(bitProfileId, async () => {
        let activeCount = this.projectedActiveCount(bitProfileId);
        if (activeCount >= this.maxConcurrentWindows && this.listConnectedProfileIds().length > 0) {
          await this.reconcileDeadConnections();
          activeCount = this.projectedActiveCount(bitProfileId);
        }
        if (activeCount >= this.maxConcurrentWindows) {
          throw Object.assign(
            new Error(`比特浏览器同时运行窗口已达软上限（${this.maxConcurrentWindows}），请先结束部分任务或调用 browser_close(profile) 释放窗口。`),
            { code: 'bitbrowser_concurrency_limit', activeCount, limit: this.maxConcurrentWindows },
          );
        }
        this.inFlightOpens.add(bitProfileId);
        slotReserved = true;

        // Check if the user ALREADY manually opened this BitBrowser window (Attach Existing, #5/#28).
        const alreadyAlive = await this.checkAlivePid(bitProfileId);
        openedByUser = Boolean(alreadyAlive);

        try {
          return await this.apiRequest('/browser/open', openBody, { timeoutMs: this.openTimeoutMs });
        } catch (error) {
          if (!openedByUser && error?.code === 'bitbrowser_timeout') {
            this.scheduleOrphanReclaim(bitProfileId);
          }
          throw error;
        }
      });

      const rawWs = opened?.ws || (opened?.http ? await this.resolveWsFromHttp(opened.http) : '');
      if (!rawWs) {
        if (!openedByUser) await this.closeProfileViaApi(bitProfileId).catch(() => {});
        throw Object.assign(new Error('比特浏览器未返回有效的 CDP WebSocket 地址。'), { code: 'bitbrowser_no_ws' });
      }
      const wsUrl = assertLoopbackUrl(rawWs, ['ws:', 'wss:'], 'CDP WebSocket 地址');

      // Connect with 3x short backoff retry to avoid ECONNREFUSED right after launch (#28).
      let conn;
      try {
        conn = await this.connectCdp(wsUrl);
      } catch (error) {
        // Prevent orphan leak if /browser/open succeeded but CDP WebSocket connect failed.
        if (!openedByUser) await this.closeProfileViaApi(bitProfileId).catch(() => {});
        throw error;
      }
      const existingTargets = await conn.listPageTargets().catch(() => []);
      const nonBuiltinCount = existingTargets.filter(t => !isBitBuiltinUrl(t.url)).length;
      const staleTabsWarning = nonBuiltinCount >= STALE_TAB_WARNING_THRESHOLD ? nonBuiltinCount : 0;

      const entry = {
        provider: 'bitbrowser',
        profileId: bitProfileId,
        wsUrl,
        conn,
        openedByUser,
        staleTabsWarning,
        agentTargetIds: new Set(),
        startedAt: Date.now(),
        closed: false,
      };
      this.connections.set(bitProfileId, entry);

      conn.once('close', reason => {
        if (entry.closed) return;
        entry.closed = true;
        this.connections.delete(bitProfileId);
        this.emit('profile-closed', { profileId: bitProfileId, reason });
      });

      return entry;
    } finally {
      if (slotReserved) this.inFlightOpens.delete(bitProfileId);
    }
  }

  async resolveWsFromHttp(httpAddr) {
    const base = assertLoopbackUrl(httpAddr, ['http:', 'https:'], 'CDP HTTP 调试地址').replace(/\/+$/, '');
    const endpoint = `${base}/json/version`;
    const res = await this.fetchImpl(endpoint, { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(new Error('出于安全考虑，已拒绝比特浏览器 CDP 调试地址重定向。'), { code: 'bitbrowser_redirect_rejected' });
    }
    const info = await res.json();
    return info?.webSocketDebuggerUrl ? assertLoopbackUrl(info.webSocketDebuggerUrl, ['ws:', 'wss:'], 'CDP WebSocket 地址') : '';
  }

  // Always opens a clean dedicated task tab instead of hijacking BitBrowser's startup IP-check page (#1).
  async openTab(bitProfileId, { url = 'about:blank', background = true } = {}) {
    const entry = await this.ensureProfileConnected(bitProfileId);
    const page = await entry.conn.createPage({ url: 'about:blank', background });
    entry.agentTargetIds.add(page.targetId);
    page.once('destroyed', () => entry.agentTargetIds.delete(page.targetId));
    if (url && url !== 'about:blank') {
      try {
        await page.loadURL(url);
      } catch (error) {
        entry.agentTargetIds.delete(page.targetId);
        await entry.conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
        throw error;
      }
    }
    return { instance: entry, page, staleTabsWarning: entry.staleTabsWarning };
  }

  // Attach to an existing non-builtin tab when user explicitly selects it.
  async attachExistingTabs(bitProfileId) {
    const entry = await this.ensureProfileConnected(bitProfileId);
    const targets = await entry.conn.listPageTargets();
    const pages = [];
    for (const info of targets) {
      if (isBitBuiltinUrl(info.url)) continue;
      const page = await entry.conn.attachTarget(info).catch(() => null);
      if (page) pages.push(page);
    }
    return pages;
  }

  // Gracefully closes a BitBrowser profile ONLY via official POST /browser/close (NEVER kills PID, #3/#27).
  async closeProfileViaApi(bitProfileId) {
    const entry = this.connections.get(bitProfileId);
    if (entry) {
      entry.closed = true;
      this.connections.delete(bitProfileId);
      entry.conn.disconnect();
    }

    await this.apiRequest('/browser/close', { id: bitProfileId }, { timeoutMs: 15_000 });

    // Wait for process exit confirmation + cloud sync cooldown (#27) so cookies flush safely.
    const pollDeadline = Date.now() + 8000;
    while (Date.now() < pollDeadline) {
      const alive = await this.checkAlivePid(bitProfileId);
      if (!alive) break;
      await delay(250);
    }
    this.closingUntil.set(bitProfileId, Date.now() + this.closeCooldownMs);
    this.emit('profile-closed', { profileId: bitProfileId, reason: 'closed_via_bitbrowser_api' });
    return { closedViaApi: true };
  }

  // Task completion policy (#3):
  // - Manually pre-opened windows (openedByUser) -> keep open.
  // - Profiles/groups marked keepOpenAfterTask (e.g. Ads) -> keep open.
  // - All other Agent-launched BitBrowser profiles -> auto-close cleanly via POST /browser/close!
  async handleTaskFinished(bitProfileId, { hasRemainingWork = false, hasPendingVerification = false, skippedBeforeUnload = false } = {}) {
    const entry = this.getConnection(bitProfileId);
    if (!entry) return { action: 'already_closed' };
    if (hasRemainingWork || hasPendingVerification || skippedBeforeUnload) {
      return { action: 'kept_open_active' };
    }
    if (entry.openedByUser) {
      return { action: 'kept_open_user_window' };
    }
    if (this.shouldKeepOpen(bitProfileId)) {
      return { action: 'kept_open_policy' };
    }
    await this.closeProfileViaApi(bitProfileId);
    return { action: 'closed_via_api' };
  }

  // Cleanly close all idle/orphan BitBrowser windows (skipping active, user-opened, and keepOpen whitelist).
  async cleanupIdleProfiles({ activeProfileIds = new Set(), includeUntracked = true } = {}) {
    const aliveMap = (await this.listAlivePids()) || {};
    const candidates = new Set(this.listConnectedProfileIds());
    if (includeUntracked) {
      for (const id of Object.keys(aliveMap)) {
        if (aliveMap[id]) candidates.add(id);
      }
    }
    const closedIds = [];
    const keptIds = [];
    for (const id of candidates) {
      const entry = this.connections.get(id);
      if (activeProfileIds.has(id) || entry?.openedByUser || this.shouldKeepOpen(id)) {
        keptIds.push(id);
        continue;
      }
      try {
        await this.closeProfileViaApi(id);
        closedIds.push(id);
      } catch {
        keptIds.push(id);
      }
    }
    return { closedIds, keptIds };
  }

  // On TaskMaster Desktop app quit (#3): ONLY detach CDP WebSockets; NEVER kill user's BitBrowser windows.
  detachAll() {
    for (const timer of this.orphanTimers) clearTimeout(timer);
    this.orphanTimers.clear();
    for (const [id, entry] of [...this.connections.entries()]) {
      entry.closed = true;
      this.connections.delete(id);
      entry.conn.disconnect();
    }
  }
}

module.exports = {
  BitBrowserProvider,
  DEFAULT_BASE_URL,
  assertLoopbackUrl,
  detectLocalBitBrowserConfig,
  isBitBuiltinUrl,
  normalizeBaseUrl,
  parseCoreMajor,
};
