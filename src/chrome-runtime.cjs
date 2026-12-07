'use strict';

const { execFile, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { existsSync, renameSync, statSync } = require('node:fs');
const { mkdir, readFile, rm, unlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const { CdpPageAdapter } = require('./cdp-page-adapter.cjs');
const { locateChrome } = require('./chrome-locator.cjs');
const { createProxyBridge } = require('./proxy-bridge.cjs');
const {
  captureForegroundWindow,
  computeProportionalBounds,
  computeTileLayout,
  placeProcessBehindWindow,
} = require('./window-zorder.cjs');

const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 6_000;
const RPC_TIMEOUT_MS = 30_000;
const STARTUP_WAIT_MS = 15_000;
const WS_CONNECT_RETRIES_MS = [0, 150, 400, 800];

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readProcessCommandLine(pid, { platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return '';
  try {
    if (platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { timeout: 2500, windowsHide: true },
      );
      return String(stdout || '').trim();
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'args='], { timeout: 2000 });
    return String(stdout || '').trim();
  } catch {
    return '';
  }
}

function commandLineOwnsProfileDir(cmdLine, userDataDir, { platform = process.platform } = {}) {
  if (typeof cmdLine !== 'string' || !cmdLine.trim() || !userDataDir) return false;
  const resolved = path.resolve(userDataDir);
  if (platform === 'win32') {
    const normCmd = cmdLine.replace(/\//g, '\\').toLowerCase();
    const normDir = resolved.replace(/\//g, '\\').toLowerCase();
    return normCmd.includes(normDir);
  }
  return cmdLine.includes(resolved);
}

function sanitizeDownloadFilename(raw) {
  const base = path.basename(String(raw || 'download').replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')).trim();
  const safe = base && base !== '.' && base !== '..' ? base : 'download';
  return safe.slice(0, 180);
}

function uniqueDownloadPath(directory, filename) {
  const parsed = path.parse(filename);
  let candidate = path.join(directory, filename);
  for (let i = 1; i <= 500 && existsSync(candidate); i++) {
    candidate = path.join(directory, `${parsed.name} (${i})${parsed.ext}`);
  }
  return candidate;
}

async function openWebSocketWithRetry(wsUrl, { retriesMs = WS_CONNECT_RETRIES_MS, timeoutMs = 6000 } = {}) {
  let lastError;
  for (const waitMs of retriesMs) {
    if (waitMs > 0) await delay(waitMs);
    try {
      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(wsUrl);
        const timer = setTimeout(() => {
          try { socket.close(); } catch {}
          reject(new Error('CDP WebSocket connection timed out.'));
        }, timeoutMs);
        timer.unref();
        const cleanup = () => {
          clearTimeout(timer);
          socket.onopen = null;
          socket.onerror = null;
        };
        socket.onopen = () => { cleanup(); resolve(socket); };
        socket.onerror = err => { cleanup(); reject(err?.error || new Error('CDP WebSocket connection failed.')); };
      });
      return ws;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Unable to connect to Chrome CDP WebSocket.');
}

// Shared Browser-level CDP WebSocket multiplexer used by BOTH NativeChromeProvider and BitBrowserProvider.
// Performs a single JSON.parse per message and routes O(1) by sessionId (#14).
class CdpBrowserConnection extends EventEmitter {
  constructor(ws, { heartbeatMs = HEARTBEAT_INTERVAL_MS } = {}) {
    super();
    this.setMaxListeners(0);
    this.ws = ws;
    this.heartbeatMs = heartbeatMs;
    this.closed = false;
    this.nextId = 0;
    this.pending = new Map();
    this.pages = new Map();          // targetId -> CdpPageAdapter
    this.sessionToPage = new Map();  // sessionId (main or child iframe) -> CdpPageAdapter
    this.downloads = new Map();      // guid -> { page, suggestedFilename, url, state, totalBytes, receivedBytes }
    this.downloadDirs = new Map();
    this.creatingTargets = 0;   // browserContextId || 'default' -> downloadPath
    this.versionInfo = null;

    this.ws.addEventListener('message', event => this.onRawMessage(event.data));
    this.ws.addEventListener('close', () => this.handleClose('ws_closed'));
    this.ws.addEventListener('error', () => this.handleClose('ws_error'));
    this.startHeartbeat();
  }

  static async connect(wsUrl, options = {}) {
    const ws = await openWebSocketWithRetry(wsUrl, options);
    const conn = new CdpBrowserConnection(ws, options);
    await conn.initialize();
    return conn;
  }

  isOpen() {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  async initialize() {
    this.versionInfo = await this.send('Browser.getVersion').catch(() => null);
    await this.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
  }

  startHeartbeat() {
    if (!this.heartbeatMs || this.heartbeatMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen()) return;
      void this.send('Browser.getVersion', {}, undefined, HEARTBEAT_TIMEOUT_MS).catch(() => {
        this.handleClose('heartbeat_timeout');
      });
    }, this.heartbeatMs);
    this.heartbeatTimer.unref();
  }

  send(method, params = {}, sessionId, timeoutMs = RPC_TIMEOUT_MS) {
    if (!this.isOpen()) {
      return Promise.reject(Object.assign(new Error('Browser CDP connection is closed.'), { code: 'cdp_disconnected' }));
    }
    const id = ++this.nextId;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(Object.assign(new Error(`CDP command timed out: ${method}`), { code: 'cdp_timeout', method }));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  onRawMessage(raw) {
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); }
    catch { return; }

    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(Object.assign(new Error(msg.error.message || 'CDP error'), { cdpCode: msg.error.code }));
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }

    const { method, params = {}, sessionId } = msg;
    if (sessionId) {
      const page = this.sessionToPage.get(sessionId);
      if (page) {
        page.handleCdpEvent(method, params, sessionId);
      }
      return;
    }

    // Browser-level events
    if (method === 'Target.targetCreated') {
      const info = params.targetInfo;
      if (info?.type === 'page') {
        this.emit('target-created', info);
      }
    } else if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo;
      const page = info?.targetId && this.pages.get(info.targetId);
      if (page) page.updateTargetInfo(info);
      if (info?.type === 'page') this.emit('target-changed', info);
    } else if (method === 'Target.targetDestroyed') {
      const page = this.pages.get(params.targetId);
      if (page) this.dropPage(page, 'target_destroyed');
      this.emit('target-destroyed', params.targetId);
    } else if (method === 'Browser.downloadWillBegin') {
      const pages = [...this.pages.values()].filter(p => !p.isDestroyed());
      let ownerPage = params.frameId
        ? pages.find(p => p._mainFrameId === params.frameId || p._frameIds?.has(params.frameId))
        : null;
      if (!ownerPage && pages.length === 1) ownerPage = pages[0];
      const downloadDir = ownerPage?.downloadDir
        || this.downloadDirs.get(ownerPage?.browserContextId || 'default')
        || this.downloadDirs.get('default')
        || null;
      const record = {
        guid: params.guid,
        frameId: params.frameId,
        url: params.url,
        suggestedFilename: params.suggestedFilename || 'download',
        state: 'inProgress',
        totalBytes: 0,
        receivedBytes: 0,
        ownerPage: ownerPage || null,
        downloadDir,
        savedPath: null,
        savedName: null,
        bytes: null,
        resolvedPath: false,
      };
      this.downloads.set(params.guid, record);
      this.emit('download-will-begin', record);
      if (ownerPage && !ownerPage.isDestroyed()) {
        ownerPage.emit('download-will-begin', record);
      }
    } else if (method === 'Browser.downloadProgress') {
      const record = this.downloads.get(params.guid);
      if (!record) return;
      record.state = params.state;
      record.totalBytes = params.totalBytes ?? record.totalBytes ?? 0;
      record.receivedBytes = params.receivedBytes ?? record.receivedBytes ?? 0;
      if (params.state === 'completed' && !record.resolvedPath) {
        record.resolvedPath = true;
        const dir = record.downloadDir;
        const safeName = sanitizeDownloadFilename(record.suggestedFilename || 'download');
        if (dir && path.isAbsolute(dir)) {
          const guidFile = path.join(dir, params.guid);
          const directFile = path.join(dir, safeName);
          let finalPath = null;
          if (existsSync(guidFile)) {
            const dest = uniqueDownloadPath(dir, safeName);
            try { renameSync(guidFile, dest); finalPath = dest; }
            catch { finalPath = guidFile; }
          } else if (existsSync(directFile)) {
            finalPath = directFile;
          }
          if (finalPath) {
            record.savedPath = finalPath;
            record.savedName = path.basename(finalPath);
            try { record.bytes = statSync(finalPath).size; } catch { record.bytes = record.receivedBytes; }
          }
        }
        if (record.bytes === null && Number.isSafeInteger(record.receivedBytes) && record.receivedBytes >= 0) {
          record.bytes = record.receivedBytes;
        }
      }
      this.emit('download-progress', record);
      if (record.ownerPage && !record.ownerPage.isDestroyed()) {
        record.ownerPage.emit('download-progress', record);
      }
      if (params.state === 'completed' || params.state === 'canceled') {
        this.downloads.delete(params.guid);
      }
    }
  }

  async listTargets() {
    const { targetInfos = [] } = await this.send('Target.getTargets');
    return targetInfos;
  }

  async listPageTargets() {
    const all = await this.listTargets();
    return all.filter(info => info.type === 'page');
  }

  async attachTarget(targetInfo) {
    if (!targetInfo?.targetId) throw new Error('Target ID is required.');
    const existing = this.pages.get(targetInfo.targetId);
    if (existing && !existing.isDestroyed()) return existing;

    const { sessionId } = await this.send('Target.attachToTarget', {
      targetId: targetInfo.targetId,
      flatten: true,
    });
    const page = new CdpPageAdapter({
      targetId: targetInfo.targetId,
      sessionId,
      browserContextId: targetInfo.browserContextId,
      openerId: targetInfo.openerId,
      downloadDir: this.downloadDirs.get(targetInfo.browserContextId || 'default') || this.downloadDirs.get('default') || null,
      url: targetInfo.url || 'about:blank',
      title: targetInfo.title || '',
      transport: this,
      onCloseTarget: id => this.send('Target.closeTarget', { targetId: id }),
      onChildSessionAttach: (childId, owner) => this.sessionToPage.set(childId, owner),
      onChildSessionDetach: childId => this.sessionToPage.delete(childId),
    });
    this.pages.set(targetInfo.targetId, page);
    this.sessionToPage.set(sessionId, page);
    await page.initialize();
    return page;
  }

  async createPage({ url = 'about:blank', browserContextId, background = true, width, height } = {}) {
    const baseParams = { url };
    if (browserContextId) baseParams.browserContextId = browserContextId;
    if (Number.isInteger(width) && width > 0) baseParams.width = width;
    if (Number.isInteger(height) && height > 0) baseParams.height = height;

    let created;
    this.creatingTargets = (this.creatingTargets || 0) + 1;
    try {
      try {
        created = await this.send('Target.createTarget', { ...baseParams, ...(background ? { background: true } : {}) });
      } catch {
        // Fallback for older Chromium kernels that reject the background flag (#35).
        created = await this.send('Target.createTarget', baseParams);
      }
      const targetId = created.targetId;
      const targets = await this.listPageTargets().catch(() => []);
      const info = targets.find(item => item.targetId === targetId) || { targetId, url, browserContextId };
      const page = await this.attachTarget(info);
      if (!background) {
        await page.bringToFront().catch(() => {});
      }
      return page;
    } finally {
      this.creatingTargets = Math.max(0, (this.creatingTargets || 1) - 1);
    }
  }

  async configureDownloads(downloadPath, browserContextId) {
    if (!downloadPath) return;
    await mkdir(downloadPath, { recursive: true });
    this.downloadDirs.set(browserContextId || 'default', downloadPath);
    for (const page of this.pages.values()) {
      if ((page.browserContextId || 'default') === (browserContextId || 'default')) {
        page.downloadDir = downloadPath;
      }
    }
    try {
      await this.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath,
        eventsEnabled: true,
        ...(browserContextId ? { browserContextId } : {}),
      });
    } catch {
      await this.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath,
        eventsEnabled: true,
      }).catch(() => {});
    }
  }

  async setWindowBoundsForTarget(targetId, bounds) {
    const { windowId } = await this.send('Browser.getWindowForTarget', { targetId });
    await this.send('Browser.setWindowBounds', { windowId, bounds });
    return windowId;
  }

  async getWindowBoundsForTarget(targetId) {
    const { windowId, bounds } = await this.send('Browser.getWindowForTarget', { targetId });
    return { windowId, bounds };
  }

  async clearSiteData(origin, storageTypes = 'cookies,local_storage,cache_storage,indexeddb,service_workers') {
    const parsed = new URL(origin);
    const page = this.pages.values().next().value;
    if (page && !page.isDestroyed()) {
      await page.sendCommand('Storage.clearDataForOrigin', { origin: parsed.origin, storageTypes });
    } else {
      const temp = await this.createPage({ url: 'about:blank', background: true });
      try {
        await temp.sendCommand('Storage.clearDataForOrigin', { origin: parsed.origin, storageTypes });
      } finally {
        await this.send('Target.closeTarget', { targetId: temp.targetId }).catch(() => {});
      }
    }
  }

  // --- Chrome 158+ Extensions CDP API (verified live) ---
  async loadUnpackedExtension(extensionDir) {
    const { id } = await this.send('Extensions.loadUnpacked', { path: path.resolve(extensionDir) });
    return id;
  }

  async uninstallExtension(extensionId) {
    await this.send('Extensions.uninstall', { id: extensionId });
  }

  async withExtensionSession(extensionId, work) {
    const prefix = `chrome-extension://${extensionId}/`;
    let targets = await this.listTargets();
    let target = targets.find(t => (t.type === 'service_worker' || t.type === 'background_page' || t.type === 'page') && t.url.startsWith(prefix));
    let tempTargetId = null;

    if (!target) {
      // Content-script-only extensions without an active Service Worker (#21): open manifest page temporarily.
      const created = await this.send('Target.createTarget', { url: `${prefix}manifest.json`, background: true });
      tempTargetId = created.targetId;
      await delay(150);
      targets = await this.listTargets();
      target = targets.find(t => t.targetId === tempTargetId) || { targetId: tempTargetId };
    }

    const { sessionId } = await this.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    try {
      const retryDelays = [150, 300, 500];
      for (let attempt = 0; ; attempt++) {
        try {
          return await work(sessionId);
        } catch (error) {
          if (attempt < retryDelays.length && /Extension not found/i.test(error?.message || '')) {
            await delay(retryDelays[attempt]);
            continue;
          }
          throw error;
        }
      }
    } finally {
      await this.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      if (tempTargetId) {
        await this.send('Target.closeTarget', { targetId: tempTargetId }).catch(() => {});
      }
    }
  }

  async getExtensionStorage(extensionId, storageArea = 'local', keys) {
    return this.withExtensionSession(extensionId, async sessionId => {
      const params = { id: extensionId, storageArea, ...(Array.isArray(keys) ? { keys } : {}) };
      const { data } = await this.send('Extensions.getStorageItems', params, sessionId);
      return data || {};
    });
  }

  async setExtensionStorage(extensionId, storageArea = 'local', values = {}) {
    return this.withExtensionSession(extensionId, async sessionId => {
      await this.send('Extensions.setStorageItems', { id: extensionId, storageArea, values }, sessionId);
    });
  }

  dropPage(page, reason) {
    if (!page) return;
    this.pages.delete(page.targetId);
    this.sessionToPage.delete(page.sessionId);
    page.markDestroyed(reason);
  }

  async closeBrowserGracefully() {
    if (this.isOpen()) {
      await this.send('Browser.close').catch(() => {});
    }
    this.handleClose('browser_closed');
  }

  disconnect() {
    this.handleClose('disconnected');
  }

  handleClose(reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeatTimer);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(`Browser CDP disconnected (${reason}).`), { code: 'cdp_disconnected' }));
    }
    this.pending.clear();
    for (const page of [...this.pages.values()]) {
      this.dropPage(page, reason);
    }
    this.sessionToPage.clear();
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
    } catch {}
    this.emit('close', reason);
  }
}

async function waitForDevToolsWs(proc, userDataDir, timeoutMs = STARTUP_WAIT_MS, getSpawnError = null) {
  let wsUrl = '';
  let stderr = '';
  const onStderr = chunk => {
    const text = chunk.toString('utf8');
    stderr = (stderr + text).slice(-4096);
    const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(text);
    if (match) wsUrl = match[1];
  };
  proc.stderr?.on('data', onStderr);

  let exited = false;
  let exitCode = null;
  let spawnErr = getSpawnError?.() || null;
  const onExit = code => { exited = true; exitCode = code; };
  const onError = err => { spawnErr = err; };
  proc.once('exit', onExit);
  proc.once('error', onError);

  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (spawnErr || getSpawnError?.()) {
        const err = spawnErr || getSpawnError();
        throw Object.assign(new Error(`Chrome 进程启动失败：${err.message || err}`), { code: err.code || 'chrome_spawn_failed', cause: err });
      }
      if (wsUrl) return wsUrl;
      if (exited) {
        throw new Error(`Chrome exited prematurely (code ${exitCode}): ${stderr.slice(-400)}`);
      }
      try {
        const activePort = await readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8');
        const lines = activePort.trim().split(/\r?\n/);
        if (lines.length >= 2 && /^\d+$/.test(lines[0]) && lines[1].startsWith('/')) {
          return `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        }
      } catch {}
      await delay(80);
    }
    throw new Error(`Timed out waiting for Chrome DevTools endpoint. ${stderr.slice(-300)}`);
  } finally {
    proc.stderr?.off('data', onStderr);
    proc.off('exit', onExit);
    proc.off('error', onError);
  }
}

// Removes stale SingletonLock files left behind by an abruptly killed managed Chrome process.
// Strictly verifies live PID command-line ownership of userDataDir before sending any signal (prevents PID reuse kills).
async function healStaleProfileLocks(userDataDir, pidFile, { inspectCmdline = readProcessCommandLine, killProcess = (pid, sig) => process.kill(pid, sig), checkAlive = isProcessAlive, platform = process.platform } = {}) {
  let killed = false;
  try {
    const raw = JSON.parse(await readFile(pidFile, 'utf8'));
    if (raw?.pid && checkAlive(raw.pid)) {
      const cmdLine = await inspectCmdline(raw.pid, { platform });
      if (commandLineOwnsProfileDir(cmdLine, userDataDir, { platform })) {
        try { killProcess(raw.pid, 'SIGTERM'); killed = true; } catch {}
        await delay(300);
        if (checkAlive(raw.pid)) {
          try { killProcess(raw.pid, 'SIGKILL'); } catch {}
        }
      }
    }
  } catch {}
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort']) {
    await unlink(path.join(userDataDir, lockName)).catch(() => {});
  }
  await unlink(pidFile).catch(() => {});
  return { killed };
}

// NativeChromeProvider: manages persistent real-Chrome profiles + ephemeral incognito browser contexts.
class NativeChromeProvider extends EventEmitter {
  constructor({
    userDataRoot,
    downloadsRoot,
    customChromePath,
    getManagerBounds = () => null,
    getWorkArea = () => null,
    allowLoopbackProxy = false,
  }) {
    super();
    this.setMaxListeners(0);
    this.userDataRoot = userDataRoot;
    this.downloadsRoot = downloadsRoot || path.join(userDataRoot, 'downloads');
    this.profilesDir = path.join(userDataRoot, 'chrome-profiles');
    this.customChromePath = customChromePath;
    this.getManagerBounds = getManagerBounds;
    this.getWorkArea = getWorkArea;
    this.allowLoopbackProxy = allowLoopbackProxy;

    this.instances = new Map();       // profileId -> managed Chrome instance
    this.launching = new Map();       // profileId -> Promise
    this.ephemeralHost = null;        // shared incognito host for ephemeral tasks & crawls
    this.ephemeralContexts = new Map(); // taskKey -> { browserContextId, downloadDir }
    this.ephemeralContextsPending = new Map(); // taskKey -> Promise
    this.ephemeralExternalUsers = new Set(); // external lease keys (e.g. crawl:<jobId>)
    this.ephemeralStarting = null;
    this.windowIndex = 0;
  }

  setCustomChromePath(filepath) {
    this.customChromePath = filepath || undefined;
  }

  async resolveBinary() {
    const found = await locateChrome({ customPath: this.customChromePath });
    if (!found.available || !found.selected) {
      throw Object.assign(new Error('未检测到本机 Google Chrome 或兼容浏览器。请在设置中指定路径，或改用比特浏览器桥接模式。'), {
        code: 'chrome_not_found',
      });
    }
    return found.selected;
  }

  profileUserDataDir(profileId) {
    return path.join(this.profilesDir, profileId);
  }

  profileDownloadDir(profileId) {
    return path.join(this.downloadsRoot, profileId);
  }

  getInstance(profileId) {
    const inst = this.instances.get(profileId);
    return inst && !inst.closed && inst.conn.isOpen() ? inst : null;
  }

  listRunningProfileIds() {
    return [...this.instances.entries()]
      .filter(([, inst]) => !inst.closed && inst.conn.isOpen())
      .map(([id]) => id);
  }

  async ensureProfileRunning(profileId, options = {}) {
    const existing = this.getInstance(profileId);
    if (existing) return existing;
    if (this.launching.has(profileId)) return this.launching.get(profileId);

    const launchPromise = this.launchProfile(profileId, options).finally(() => {
      this.launching.delete(profileId);
    });
    this.launching.set(profileId, launchPromise);
    return launchPromise;
  }

  async launchProfile(profileId, {
    launchMode = 'behind', // 'behind' | 'foreground' | 'headless'
    proxyUpstream = null,  // null | { scheme, host, port, username?, password? }
    requireProxy = false,
    extensionDirs = [],
    enableExtensionDebugging = false,
    windowBounds = null,
    lang = '',
    timezone = '',
    muted = false,
    incognito = false,
    userDataDirOverride = null,
  } = {}) {
    const binary = await this.resolveBinary();
    const userDataDir = userDataDirOverride || this.profileUserDataDir(profileId);
    const downloadDir = this.profileDownloadDir(profileId);
    const pidFile = path.join(userDataDir, '.taskmaster-pid.json');
    await mkdir(userDataDir, { recursive: true });
    await mkdir(downloadDir, { recursive: true });
    await healStaleProfileLocks(userDataDir, pidFile);

    let bridge = null;
    if (requireProxy || proxyUpstream) {
      bridge = await createProxyBridge({
        upstream: proxyUpstream,
        allowLoopback: this.allowLoopbackProxy,
      });
    }

    const prevHwnd = launchMode === 'behind' ? await captureForegroundWindow() : null;
    const bounds = windowBounds || computeProportionalBounds(this.getManagerBounds(), this.getWorkArea(), {
      offsetIndex: this.windowIndex++,
    });

    const args = [
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      // Prevent Windows occlusion throttling when running cleanly behind the active window (#16).
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      `--window-size=${bounds.width},${bounds.height}`,
      `--window-position=${bounds.left},${bounds.top}`,
    ];
    if (launchMode === 'headless') args.push('--headless=new');
    if (incognito) args.push('--incognito');
    if (muted) args.push('--mute-audio');
    if (lang && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(lang)) args.push(`--lang=${lang}`);
    if (enableExtensionDebugging || extensionDirs.length > 0) {
      args.push('--enable-unsafe-extension-debugging');
    }
    if (bridge) {
      args.push(
        `--proxy-server=${bridge.proxyServerArg}`,
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      );
      if (this.allowLoopbackProxy) {
        args.push('--proxy-bypass-list=<-loopback>');
      }
    }
    args.push('about:blank');

    const proc = spawn(binary.path, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: launchMode === 'headless',
      detached: false,
    });
    let spawnError = null;
    proc.on('error', err => { spawnError = err; });

    try {
      if (spawnError) {
        throw Object.assign(new Error(`Chrome 进程启动失败：${spawnError.message || spawnError}`), { code: spawnError.code || 'chrome_spawn_failed', cause: spawnError });
      }
      if (proc.pid) {
        await writeFile(pidFile, JSON.stringify({ pid: proc.pid, startedAt: Date.now(), profileId, userDataDir }), 'utf8').catch(() => {});
      }
      const wsUrl = await waitForDevToolsWs(proc, userDataDir, STARTUP_WAIT_MS, () => spawnError);
      const conn = await CdpBrowserConnection.connect(wsUrl);
      await conn.configureDownloads(downloadDir);

      // Strict startup order (#21): load all assigned unpacked extensions BEFORE navigating any business URL.
      const loadedExtensions = new Map();
      for (const extDir of extensionDirs) {
        try {
          const extId = await conn.loadUnpackedExtension(extDir);
          loadedExtensions.set(path.resolve(extDir), extId);
        } catch (error) {
          this.emit('extension-load-error', { profileId, extDir, error });
        }
      }

      if (launchMode === 'behind' && prevHwnd && proc.pid) {
        void placeProcessBehindWindow(proc.pid, prevHwnd);
      }

      const instance = {
        provider: 'chrome',
        profileId,
        pid: proc.pid,
        proc,
        conn,
        bridge,
        userDataDir,
        downloadDir,
        pidFile,
        launchMode,
        timezone,
        muted,
        loadedExtensions,
        startedAt: Date.now(),
        closed: false,
      };
      this.instances.set(profileId, instance);

      const handleTeardown = reason => {
        if (instance.closed) return;
        instance.closed = true;
        this.instances.delete(profileId);
        void bridge?.close().catch(() => {});
        void unlink(pidFile).catch(() => {});
        this.emit('profile-closed', { profileId, reason });
      };

      conn.once('close', reason => handleTeardown(reason));
      proc.once('exit', () => {
        conn.disconnect();
        handleTeardown('process_exit');
      });

      // Attach initial blank target if present so callers can reuse or create fresh tabs cleanly.
      const initialTargets = await conn.listPageTargets().catch(() => []);
      if (initialTargets[0]) {
        const firstPage = await conn.attachTarget(initialTargets[0]).catch(() => null);
        if (firstPage && timezone) {
          await firstPage.sendCommand('Emulation.setTimezoneOverride', { timezoneId: timezone }).catch(() => {});
        }
      }

      return instance;
    } catch (error) {
      try { proc.kill(); } catch {}
      await bridge?.close().catch(() => {});
      await unlink(pidFile).catch(() => {});
      throw error;
    }
  }

  async openTab(profileId, { url = 'about:blank', background = true, ...launchOptions } = {}) {
    const inst = await this.ensureProfileRunning(profileId, launchOptions);
    const existingPages = [...inst.conn.pages.values()].filter(p => !p.isDestroyed());
    let page;
    let reusedInitial = false;
    // Reuse pristine single initial about:blank tab if no real page has been loaded yet.
    if (existingPages.length === 1 && existingPages[0].getURL() === 'about:blank' && !existingPages[0]._claimed) {
      page = existingPages[0];
      page._claimed = true;
      reusedInitial = true;
    } else {
      page = await inst.conn.createPage({ url: 'about:blank', background });
      page._claimed = true;
    }
    if (inst.timezone) {
      await page.sendCommand('Emulation.setTimezoneOverride', { timezoneId: inst.timezone }).catch(() => {});
    }
    if (url && url !== 'about:blank') {
      try {
        await page.loadURL(url);
      } catch (error) {
        if (reusedInitial) {
          page._claimed = false;
        } else {
          await inst.conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
        }
        throw error;
      }
    }
    return { instance: inst, page };
  }

  // Hot-rotate upstream dynamic or static proxy without restarting the running Chrome profile (#20).
  updateProfileProxy(profileId, nextUpstream) {
    const inst = this.getInstance(profileId);
    if (!inst?.bridge) return false;
    inst.bridge.updateUpstream(nextUpstream);
    return true;
  }

  async closeProfile(profileId, { force = false } = {}) {
    const inst = this.instances.get(profileId);
    if (!inst || inst.closed) return;
    inst.closed = true;
    this.instances.delete(profileId);
    await inst.conn.closeBrowserGracefully().catch(() => {});
    await new Promise(resolve => {
      if (inst.proc.exitCode !== null || inst.proc.killed) return resolve();
      const timer = setTimeout(() => {
        if (force || isProcessAlive(inst.proc.pid)) {
          try { inst.proc.kill(); } catch {}
        }
        resolve();
      }, 3000);
      timer.unref();
      inst.proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    await inst.bridge?.close().catch(() => {});
    await unlink(inst.pidFile).catch(() => {});
    this.emit('profile-closed', { profileId, reason: 'closed_by_manager' });
  }

  // --- Ephemeral Incognito Contexts (zero disk persistence, fast teardown) ---
  async ensureEphemeralHost({ headless = true } = {}) {
    if (this.ephemeralHost && !this.ephemeralHost.closed && this.ephemeralHost.conn.isOpen()) {
      return this.ephemeralHost;
    }
    if (this.ephemeralStarting) return this.ephemeralStarting;
    this.ephemeralStarting = (async () => {
      const tempRoot = path.join(tmpdir(), `tm-ephemeral-${process.pid}-${Date.now()}`);
      const inst = await this.launchProfile('__ephemeral_host__', {
        launchMode: headless ? 'headless' : 'behind',
        incognito: true,
        muted: true,
        userDataDirOverride: tempRoot,
      });
      this.instances.delete('__ephemeral_host__');
      inst.tempRoot = tempRoot;
      this.ephemeralHost = inst;
      inst.conn.once('close', () => {
        if (this.ephemeralHost === inst) this.ephemeralHost = null;
        this.ephemeralContexts.clear();
        this.ephemeralContextsPending.clear();
        void rm(tempRoot, { recursive: true, force: true }).catch(() => {});
      });
      return inst;
    })().finally(() => {
      this.ephemeralStarting = null;
    });
    return this.ephemeralStarting;
  }

  acquireEphemeralHostLease(leaseKey) {
    if (leaseKey) this.ephemeralExternalUsers.add(leaseKey);
  }

  async releaseEphemeralHostLease(leaseKey) {
    if (leaseKey) this.ephemeralExternalUsers.delete(leaseKey);
    await this.maybeShutdownEphemeralHost();
  }

  async maybeShutdownEphemeralHost() {
    if (!this.ephemeralHost) return;
    if (this.ephemeralContexts.size || this.ephemeralContextsPending.size || this.ephemeralExternalUsers.size) return;
    const host = this.ephemeralHost;
    this.ephemeralHost = null;
    await host.conn.closeBrowserGracefully().catch(() => {});
    try { host.proc.kill(); } catch {}
    if (host.tempRoot) await rm(host.tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  async openEphemeralTab(taskKey, { url = 'about:blank', headless = true } = {}) {
    const host = await this.ensureEphemeralHost({ headless });
    let ctx = this.ephemeralContexts.get(taskKey);
    if (!ctx) {
      let pending = this.ephemeralContextsPending.get(taskKey);
      if (!pending) {
        pending = (async () => {
          const { browserContextId } = await host.conn.send('Target.createBrowserContext', { disposeOnDetach: true });
          const downloadDir = path.join(this.downloadsRoot, `ephemeral-${taskKey.replace(/[^a-z0-9_-]/gi, '_')}`);
          await host.conn.configureDownloads(downloadDir, browserContextId);
          const created = { browserContextId, downloadDir };
          this.ephemeralContexts.set(taskKey, created);
          return created;
        })().finally(() => {
          this.ephemeralContextsPending.delete(taskKey);
        });
        this.ephemeralContextsPending.set(taskKey, pending);
      }
      ctx = await pending;
    }
    const page = await host.conn.createPage({ url: 'about:blank', browserContextId: ctx.browserContextId, background: true });
    if (url && url !== 'about:blank') await page.loadURL(url);
    return { instance: host, page, browserContextId: ctx.browserContextId };
  }

  async releaseEphemeralContext(taskKey) {
    const pending = this.ephemeralContextsPending.get(taskKey);
    if (pending) await pending.catch(() => {});
    const ctx = this.ephemeralContexts.get(taskKey);
    if (!ctx) return false;
    this.ephemeralContexts.delete(taskKey);
    if (this.ephemeralHost?.conn.isOpen()) {
      await this.ephemeralHost.conn.send('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }).catch(() => {});
    }
    await this.maybeShutdownEphemeralHost();
    return true;
  }

  // One-click tile all running Chrome windows and bring them to the foreground (#17).
  async tileRunningWindows(workArea, { bringToFront = true } = {}) {
    const running = [...this.instances.values()].filter(inst => !inst.closed && inst.conn.isOpen() && inst.launchMode !== 'headless');
    if (!running.length) return { tiled: 0 };
    const rects = computeTileLayout(running.length, workArea || this.getWorkArea());
    let tiled = 0;
    for (let i = 0; i < running.length; i++) {
      const inst = running[i];
      const page = [...inst.conn.pages.values()].find(p => !p.isDestroyed());
      if (!page) continue;
      try {
        await inst.conn.setWindowBoundsForTarget(page.targetId, { windowState: 'normal' }).catch(() => {});
        await inst.conn.setWindowBoundsForTarget(page.targetId, rects[i]);
        if (bringToFront) await page.bringToFront();
        tiled++;
      } catch {}
    }
    return { tiled };
  }

  async bringProfileToFront(profileId) {
    const inst = this.getInstance(profileId);
    if (!inst) return false;
    const page = [...inst.conn.pages.values()].find(p => !p.isDestroyed());
    if (!page) return false;
    await inst.conn.setWindowBoundsForTarget(page.targetId, { windowState: 'normal' }).catch(() => {});
    await page.bringToFront();
    return true;
  }

  async minimizeRunningWindows() {
    let count = 0;
    for (const inst of this.instances.values()) {
      if (inst.closed || !inst.conn.isOpen() || inst.launchMode === 'headless') continue;
      const page = [...inst.conn.pages.values()].find(p => !p.isDestroyed());
      if (!page) continue;
      try {
        await inst.conn.setWindowBoundsForTarget(page.targetId, { windowState: 'minimized' });
        count++;
      } catch {}
    }
    return { minimized: count };
  }

  // Resume health check after system sleep/unlock (#18).
  async probeAllConnections() {
    const results = [];
    for (const [profileId, inst] of [...this.instances.entries()]) {
      try {
        await inst.conn.send('Browser.getVersion', {}, undefined, 4000);
        results.push({ profileId, alive: true });
      } catch {
        inst.conn.disconnect();
        results.push({ profileId, alive: false });
      }
    }
    return results;
  }

  async shutdownAll() {
    const ids = [...this.instances.keys()];
    await Promise.allSettled(ids.map(id => this.closeProfile(id, { force: true })));
    if (this.ephemeralHost) {
      const host = this.ephemeralHost;
      this.ephemeralHost = null;
      this.ephemeralContexts.clear();
      this.ephemeralContextsPending.clear();
      this.ephemeralExternalUsers.clear();
      await host.conn.closeBrowserGracefully().catch(() => {});
      try { host.proc.kill(); } catch {}
      if (host.tempRoot) await rm(host.tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

module.exports = {
  CdpBrowserConnection,
  NativeChromeProvider,
  commandLineOwnsProfileDir,
  healStaleProfileLocks,
  openWebSocketWithRetry,
};
