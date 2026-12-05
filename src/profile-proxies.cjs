'use strict';

const { isIP } = require('node:net');
const { isProfileId, openProfileData } = require('./profile-data.cjs');
const { probeBridgeExit } = require('./proxy-bridge.cjs');

const KOOKEEY_DOMAINS = ['kookeey.com', 'kookeey.net', 'kookeey.info', 'kookeey.io'];
const PROXY_PROTOCOLS = new Set(['http', 'https', 'socks5']);
const PROXY_EXIT_URL = 'https://www.cloudflare.com/cdn-cgi/trace';
const PROXY_EXIT_TIMEOUT = 5000;
const PROXY_EXIT_MAX_BYTES = 4096;

function proxyError(message) {
  return Object.assign(Error(message), { code: 'profile_proxy_unavailable' });
}

function proxyEndpoint(value, protocol) {
  if (typeof value !== 'string') return null;
  const match = /^(?:(https?|socks5):\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):(\d{1,5})\/?$/i.exec(value.trim());
  if (!match) return null;
  const scheme = match[1]?.toLowerCase() || protocol;
  const port = Number(match[3]);
  const url = URL.parse(`${scheme}://${match[2]}:${port}`);
  if (!url || !port || port > 65535 || !PROXY_PROTOCOLS.has(scheme)) return null;
  return { scheme, host: url.hostname.toLowerCase(), port };
}

function extractionUrl(value, allowLoopback) {
  const parsed = typeof value === 'string' && value.length <= 8192 && URL.parse(value.trim());
  if (!parsed || parsed.username || parsed.password || parsed.hash) return null;
  if (allowLoopback && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') return parsed.href;
  if (parsed.protocol !== 'https:' || parsed.port) return null;
  if (!KOOKEEY_DOMAINS.some(domain => parsed.hostname === domain || parsed.hostname.endsWith('.' + domain))) return null;
  return parsed.href;
}

function providedEndpoint(value, protocol, depth = 0) {
  if (depth > 4) return null;
  if (typeof value === 'string') {
    for (const line of value.split(/\r?\n/)) {
      const address = proxyEndpoint(line, protocol);
      if (address) return address;
    }
    return null;
  }
  if (!value || typeof value !== 'object' || value.success === false ||
      (Object.hasOwn(value, 'code') && ![0, '0', 200, '200'].includes(value.code))) return null;
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const address = providedEndpoint(candidate, protocol, depth + 1);
      if (address) return address;
    }
    return null;
  }
  const host = value.ip ?? value.host ?? value.hostname;
  if (typeof host === 'string' && ['string', 'number'].includes(typeof value.port)) {
    const address = proxyEndpoint(`${host}:${value.port}`, protocol);
    if (address) return address;
  }
  return providedEndpoint(value.data ?? value.proxies ?? value.list ?? value.proxy ?? value.endpoint, protocol, depth + 1);
}

async function extractEndpoint(link, protocol, request) {
  let body;
  try {
    const response = await request(link, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok || !response.body) { await response.body?.cancel(); throw Error(); }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > 32768) throw Error();
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks).toString('utf8').trim();
  } catch { throw proxyError('无法读取代理提取链接，请检查它是否有效、可访问。'); }
  let value = body;
  if (/^[\[{]/.test(body)) {
    try { value = JSON.parse(body); }
    catch { throw proxyError('代理服务返回的格式无法读取。'); }
  }
  const address = providedEndpoint(value, protocol);
  if (!address) throw proxyError('代理服务没有返回有效的代理地址。');
  return address;
}

function matchesProxyRoute(route, endpoint) {
  const match = typeof route === 'string' && /^(PROXY|HTTPS|SOCKS5) ([^;\s]+)$/.exec(route.trim());
  if (!match) return false;
  const scheme = match[1] === 'PROXY' ? 'http' : match[1].toLowerCase();
  if (scheme !== endpoint.scheme) return false;
  const address = proxyEndpoint(match[2], scheme);
  return address?.scheme === endpoint.scheme && address.host === endpoint.host && address.port === endpoint.port;
}

async function readProxyExit({ session, endpoint, credentials }, url, signal, requestExit) {
  const route = await session.resolveProxy(url);
  signal.throwIfAborted();
  if (!matchesProxyRoute(route, endpoint)) return null;
  const response = await requestExit({ session, endpoint, credentials, url, signal, maxBytes: PROXY_EXIT_MAX_BYTES });
  if (!response.ok || !response.body) {
    response.body?.destroy?.();
    await response.body?.cancel?.();
    return null;
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > PROXY_EXIT_MAX_BYTES) return null;
    chunks.push(chunk);
  }
  const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/);
  const addresses = lines.filter(line => line.startsWith('ip='));
  const countries = lines.filter(line => line.startsWith('loc='));
  if (addresses.length !== 1 || countries.length !== 1) return null;
  const ip = addresses[0].slice(3), country = countries[0].slice(4);
  return isIP(ip) && /^[A-Z]{2}$/.test(country) ? { ip, country } : null;
}

function fetchProxyExit({ session, url, signal }) {
  return session.fetch(url, { signal, credentials: 'omit', redirect: 'error', bypassCustomProtocolHandlers: true });
}

function validRecords(records) {
  return Array.isArray(records) && records.every(record => isProfileId(record?.profileId) &&
    ['extract', 'fixed'].includes(record.mode) && PROXY_PROTOCOLS.has(record.protocol) &&
    typeof record.hasCredentials === 'boolean' && typeof record.secret === 'string' && record.secret.length > 0) &&
    new Set(records.map(record => record.profileId)).size === records.length;
}

// Parses multi-line batch-pasted static proxies:
// Supports ip:port, ip:port:user:pass, http://user:pass@ip:port, https://..., socks5://user:pass@ip:port.
function parseStaticProxyLines(rawText, defaultProtocol = 'http') {
  const fallbackScheme = PROXY_PROTOCOLS.has(defaultProtocol) ? defaultProtocol : 'http';
  const lines = String(rawText || '').split(/\r?\n/);
  const items = [];
  const errors = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let scheme = fallbackScheme;
    let host = '';
    let port = 0;
    let username = '';
    let password = '';

    if (/^(?:https?|socks5):\/\//i.test(line)) {
      const parsed = URL.parse(line);
      if (parsed && PROXY_PROTOCOLS.has(parsed.protocol.slice(0, -1).toLowerCase())) {
        scheme = parsed.protocol.slice(0, -1).toLowerCase();
        host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        port = Number(parsed.port);
        username = decodeURIComponent(parsed.username || '');
        password = decodeURIComponent(parsed.password || '');
      }
    } else {
      const parts = line.split(':');
      if (parts.length === 2 || parts.length === 4) {
        const ep = proxyEndpoint(`${parts[0]}:${parts[1]}`, fallbackScheme);
        if (ep) {
          scheme = ep.scheme;
          host = ep.host;
          port = ep.port;
          if (parts.length === 4) {
            username = parts[2];
            password = parts[3];
          }
        }
      }
    }

    if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65535 || Boolean(username) !== Boolean(password)) {
      errors.push({ line: i + 1, raw: line.slice(0, 120), error: '格式无效，请使用 host:port、host:port:user:pass 或 protocol://user:pass@host:port。' });
      continue;
    }
    items.push({
      line: i + 1,
      protocol: scheme,
      host,
      port,
      source: `${host}:${port}`,
      username,
      password,
      hasCredentials: Boolean(username),
      display: `${scheme}://${host}:${port}${username ? ' (含认证)' : ''}`,
    });
  }
  return { items, errors };
}

async function loadProfileProxies(filename, safeStorage, { sessionFor, allowLoopback = false, allowAuthenticatedSocks5 = false,
  request = fetch, exitUrl = PROXY_EXIT_URL, requestExit = fetchProxyExit, onStatusChange = () => {} }) {
  const store = await openProfileData(filename, () => [], validRecords);
  const workspaces = new Map();
  const bridgeStates = new Map();
  const appliedSessions = new WeakSet();
  const find = (records, profileId) => records.find(record => record.profileId === profileId);

  async function requireEncryption() {
    if (!await safeStorage.isAsyncEncryptionAvailable?.() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      throw proxyError('系统加密不可用，无法安全读取或保存代理资料。');
    }
  }

  async function read(record) {
    if (!record) return null;
    await requireEncryption();
    let value;
    try {
      const { result } = await safeStorage.decryptStringAsync(Buffer.from(record.secret, 'base64'));
      value = JSON.parse(result);
    } catch { throw proxyError('无法解密这个 Profile 的代理资料。'); }
    if (value?.profileId !== record.profileId || value.mode !== record.mode || value.protocol !== record.protocol ||
        typeof value.source !== 'string' || typeof value.username !== 'string' || typeof value.password !== 'string') {
      throw proxyError('代理资料与此 Profile 不匹配。');
    }
    return value;
  }

  function status(profileId) {
    const record = find(store.get(), profileId);
    const bridge = bridgeStates.get(profileId);
    if (bridge) {
      const active = Boolean(bridge.active);
      return {
        mode: record?.mode ?? 'system',
        protocol: record?.protocol ?? 'http',
        configured: Boolean(record),
        hasCredentials: record?.hasCredentials === true,
        inUse: active,
        active,
        egressStatus: active ? bridge.egressStatus : 'inactive',
        egress: active && bridge.egress ? { ...bridge.egress } : null,
        restartRequired: Boolean(bridge.restartRequired),
      };
    }
    const workspace = workspaces.get(profileId);
    const active = Boolean(workspace?.endpoint && !workspace.closing);
    // Display the routing choice without returning any link, endpoint or credentials to the shell.
    return { mode: record?.mode ?? 'system', protocol: record?.protocol ?? 'http', configured: Boolean(record),
      hasCredentials: record?.hasCredentials === true, inUse: active, active,
      egressStatus: active ? workspace.egressStatus : 'inactive', egress: active && workspace.egress ? { ...workspace.egress } : null,
      restartRequired: Boolean(workspace && workspace.secret !== (record?.secret ?? null)) };
  }

  function notify(profileId) {
    try { onStatusChange(profileId); } catch { /* A closed view does not affect proxy configuration. */ }
  }

  async function checkExit(profileId, workspace) {
    const controller = new AbortController();
    const { signal } = controller;
    workspace.exitCheck = controller;
    workspace.egressStatus = 'checking';
    const timeout = setTimeout(() => controller.abort(), PROXY_EXIT_TIMEOUT);
    timeout.unref();
    const aborted = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    const pending = readProxyExit(workspace, exitUrl, signal, requestExit).catch(() => null);
    notify(profileId);
    const egress = await Promise.race([pending, aborted]);
    clearTimeout(timeout);
    if (workspaces.get(profileId) !== workspace || workspace.closing) return;
    delete workspace.exitCheck;
    workspace.egress = egress;
    workspace.egressStatus = egress ? 'ready' : 'unavailable';
    notify(profileId);
  }

  async function configure(workspace, record) {
    const config = await read(record);
    const browser = workspace.session;
    if (!config) {
      if (appliedSessions.has(browser)) {
        await browser.setProxy({ mode: 'system' });
        await browser.closeAllConnections();
        await browser.clearAuthCache();
        appliedSessions.delete(browser);
      }
      return;
    }
    const link = config.mode === 'extract' && extractionUrl(config.source, allowLoopback);
    const endpoint = config.mode === 'extract'
      ? link && await extractEndpoint(link, config.protocol, request) : proxyEndpoint(config.source, config.protocol);
    if (!endpoint) throw proxyError('保存的代理地址或提取链接无效，请在 Profile 设置中修改。');
    if (!allowAuthenticatedSocks5 && endpoint.scheme === 'socks5' && config.username) throw proxyError('带账号密码的代理请选择 HTTP 或 HTTPS 协议。');
    await browser.setProxy({ mode: 'fixed_servers', proxyRules: `${endpoint.scheme}://${endpoint.host}:${endpoint.port}` });
    appliedSessions.add(browser);
    await browser.closeAllConnections();
    await browser.clearAuthCache();
    workspace.endpoint = endpoint;
    if (config.username) workspace.credentials = { username: config.username, password: config.password };
  }

  function prepare(profileId) {
    const existing = workspaces.get(profileId);
    if (existing?.closing) return existing.closing.then(() => prepare(profileId));
    if (existing) return existing.ready;
    const record = find(store.get(), profileId);
    const workspace = { session: sessionFor(profileId), secret: record?.secret ?? null };
    workspaces.set(profileId, workspace);
    workspace.ready = configure(workspace, record).then(() => {
      if (workspace.endpoint && !workspace.closing) void checkExit(profileId, workspace);
    }).catch(error => {
      if (!workspace.closing) workspaces.delete(profileId);
      throw error?.code === 'profile_proxy_unavailable' ? error : proxyError('无法启用此 Profile 的代理。');
    });
    return workspace.ready;
  }

  function release(profileId) {
    const hadBridge = bridgeStates.delete(profileId);
    if (hadBridge) notify(profileId);
    const workspace = workspaces.get(profileId);
    if (!workspace) return Promise.resolve();
    if (workspace.closing) return workspace.closing;
    workspace.closing = Promise.resolve(workspace.ready).catch(() => {}).then(async () => {
      if (workspace.endpoint) await workspace.session?.closeAllConnections?.();
    }).catch(() => {}).finally(() => {
      workspaces.delete(profileId);
      if (workspace.endpoint) notify(profileId);
    });
    workspace.exitCheck?.abort();
    return workspace.closing;
  }

  return {
    status, prepare, release,
    async save({ profileId, mode, protocol, source = '', username = '', password = '', clearCredentials = false }) {
      if (!isProfileId(profileId) || !['system', 'extract', 'fixed'].includes(mode)) throw proxyError('请选择有效的 Profile 和代理来源。');
      await store.update(async records => {
        const previous = find(records, profileId);
        if (mode === 'system') {
          if (previous) records.splice(records.indexOf(previous), 1);
          return;
        }
        if (!PROXY_PROTOCOLS.has(protocol) || typeof source !== 'string' || source.length > 8192 ||
            typeof username !== 'string' || username.length > 512 || typeof password !== 'string' || password.length > 4096) {
          throw proxyError('代理设置格式无效，请检查协议、地址和凭据。');
        }
        const old = previous && await read(previous);
        const raw = source.trim() || (old?.mode === mode ? old.source : '');
        let validatedSource = extractionUrl(raw, allowLoopback);
        if (mode === 'fixed') {
          const address = proxyEndpoint(raw, protocol);
          if (!address) throw proxyError('请输入有效的代理主机和端口。');
          protocol = address.scheme;
          validatedSource = `${address.host}:${address.port}`;
        } else if (!validatedSource) throw proxyError('请输入可用的 Kookeey HTTPS 提取链接。');
        const user = clearCredentials ? '' : username || old?.username || '';
        const pass = clearCredentials ? '' : password || old?.password || '';
        if (Boolean(user) !== Boolean(pass)) throw proxyError('请同时填写代理账号和密码。');
        if (!allowAuthenticatedSocks5 && user && protocol === 'socks5') throw proxyError('带账号密码的代理请选择 HTTP 或 HTTPS 协议。');
        const config = { profileId, mode, protocol, source: validatedSource, username: user, password: pass };
        if (old && Object.keys(config).every(key => config[key] === old[key])) return;
        await requireEncryption();
        let encrypted;
        try { encrypted = await safeStorage.encryptStringAsync(JSON.stringify(config)); }
        catch { throw proxyError('无法加密这份代理资料。'); }
        const record = { profileId, mode, protocol, hasCredentials: Boolean(user), secret: encrypted.toString('base64') };
        if (previous) records[records.indexOf(previous)] = record;
        else records.push(record);
      });
      return status(profileId);
    },
    // Decrypts and resolves upstream proxy endpoint for proxy-bridge.cjs (null for system mode, fail-closed on errors).
    async resolveUpstream(profileId) {
      const record = find(store.get(), profileId);
      if (!record) return null;
      const config = await read(record);
      if (!config) return null;
      const link = config.mode === 'extract' && extractionUrl(config.source, allowLoopback);
      const endpoint = config.mode === 'extract'
        ? link && await extractEndpoint(link, config.protocol, request)
        : proxyEndpoint(config.source, config.protocol);
      if (!endpoint) throw proxyError('保存的代理地址或提取链接无效，请在 Profile 设置中修改。');
      if (!allowAuthenticatedSocks5 && endpoint.scheme === 'socks5' && config.username) {
        throw proxyError('带账号密码的代理请选择 HTTP 或 HTTPS 协议。');
      }
      return {
        scheme: endpoint.scheme,
        host: endpoint.host,
        port: endpoint.port,
        username: config.username || '',
        password: config.password || '',
      };
    },
    // Hot-rotate dynamic (or updated) proxy IP on a live running Chrome profile without restarting Chrome (#20).
    async rotateDynamicProxy(profileId, chromeProvider, exitProbeOpts = {}) {
      const upstream = await this.resolveUpstream(profileId);
      if (!upstream) throw proxyError('该 Profile 当前未配置代理。');
      const inst = chromeProvider?.getInstance(profileId);
      if (inst?.bridge) {
        inst.bridge.updateUpstream(upstream);
        inst.proxyRestartRequired = false;
        const exit = await probeBridgeExit(inst.bridge.port, exitProbeOpts);
        bridgeStates.set(profileId, {
          active: true,
          endpoint: upstream,
          secret: find(store.get(), profileId)?.secret ?? null,
          egress: exit.ok ? { ip: exit.ip, country: exit.country } : null,
          egressStatus: exit.ok ? 'ready' : 'unavailable',
          restartRequired: false,
        });
        notify(profileId);
        return { rotated: true, liveHotSwap: true, exit };
      }
      return { rotated: true, liveHotSwap: false, upstream: { scheme: upstream.scheme, host: upstream.host, port: upstream.port } };
    },
    attachBridge(profileId, upstream) {
      const existing = bridgeStates.get(profileId);
      bridgeStates.set(profileId, {
        active: Boolean(upstream),
        endpoint: upstream || null,
        secret: find(store.get(), profileId)?.secret ?? null,
        egress: existing?.egress || null,
        egressStatus: upstream ? (existing?.egress ? 'ready' : 'checking') : 'inactive',
        restartRequired: false,
      });
      notify(profileId);
    },
    recordBridgeEgress(profileId, exit) {
      const existing = bridgeStates.get(profileId);
      bridgeStates.set(profileId, {
        active: true,
        endpoint: existing?.endpoint || null,
        secret: find(store.get(), profileId)?.secret ?? null,
        egress: exit?.ok ? { ip: exit.ip, country: exit.country } : null,
        egressStatus: exit?.ok ? 'ready' : 'unavailable',
        restartRequired: Boolean(existing?.restartRequired),
      });
      notify(profileId);
    },
    markBridgeRestartRequired(profileId, required = true) {
      const existing = bridgeStates.get(profileId);
      bridgeStates.set(profileId, {
        active: Boolean(existing?.active),
        endpoint: existing?.endpoint || null,
        secret: existing?.secret ?? null,
        egress: existing?.egress || null,
        egressStatus: existing?.egressStatus || 'inactive',
        restartRequired: Boolean(required),
      });
      notify(profileId);
    },
    // Bulk save static proxies with per-row target profileId + hot-update running bridges or enforce restart when switching system<->proxy.
    async saveBatchStatic(assignments = [], chromeProvider = null) {
      const saved = [];
      const restartRequiredIds = [];
      for (const row of assignments) {
        if (!isProfileId(row?.profileId)) continue;
        await this.save({
          profileId: row.profileId,
          mode: 'fixed',
          protocol: row.protocol || 'http',
          source: row.source || `${row.host}:${row.port}`,
          username: row.username || '',
          password: row.password || '',
          clearCredentials: !row.username,
        });
        const inst = chromeProvider?.getInstance(row.profileId);
        if (inst) {
          if (inst.bridge) {
            const upstream = await this.resolveUpstream(row.profileId).catch(() => null);
            if (upstream) {
              chromeProvider.updateProfileProxy(row.profileId, upstream);
              inst.proxyRestartRequired = false;
              this.attachBridge(row.profileId, upstream);
            }
          } else {
            // Running system-mode Chrome has no proxy bridge -> require restart before further navigation!
            inst.proxyRestartRequired = true;
            this.markBridgeRestartRequired(row.profileId, true);
            restartRequiredIds.push(row.profileId);
          }
        }
        saved.push(row.profileId);
      }
      return { count: saved.length, profileIds: saved, restartRequiredIds };
    },
    credentialsFor(browserSession, details, authInfo) {
      if (!authInfo?.isProxy || details?.firstAuthAttempt === false || !browserSession) return undefined;
      for (const workspace of workspaces.values()) {
        const target = workspace.endpoint;
        if (workspace.session === browserSession && !workspace.closing && target &&
            String(authInfo.host).toLowerCase().replace(/^\[|\]$/g, '') === target.host.replace(/^\[|\]$/g, '') &&
            authInfo.port === target.port) return workspace.credentials;
      }
    },
  };
}

module.exports = { loadProfileProxies, parseStaticProxyLines };
