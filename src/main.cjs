const { app, BrowserWindow, WebContentsView, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, powerSaveBlocker, safeStorage, session, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { EventEmitter, once } = require('node:events');
const { readFile, writeFile, mkdir, rename } = require('node:fs/promises');
const path = require('node:path');
const { freemem, totalmem } = require('node:os');
const { BrowserEngine } = require('./browser.cjs');
const { JobManager } = require('./jobs.cjs');
const { CrawlManager, crawlSummary } = require('./crawl.cjs');
const { CrawlBrowserPool } = require('./crawl-browser.cjs');
const { captureRegion } = require('./visual.cjs');
const { NetworkJsonTap } = require('./network-json.cjs');
const { PageErrorTap } = require('./page-errors.cjs');
const { createExtensionDebugger } = require('./extension-debugger.cjs');
const { discoverChromiumProfiles, importChromiumProfile } = require('./browser-import.cjs');
const { startGateway } = require('./gateway.cjs');
const { loadProfiles } = require('./profiles.cjs');
const { loadProfileProxies } = require('./profile-proxies.cjs');
const { requestProfileExit } = require('./profile-proxy-transport.cjs');
const { createUserAgentLab } = require('./user-agent-lab.cjs');
const { historyUrl, loadBrowserHistory } = require('./browser-history.cjs');
const { createTemporaryProfiles } = require('./temporary-profiles.cjs');
const { createAgentProfileLeases, PROFILE_LEASE_ACTIONS } = require('./agent-profile-leases.cjs');
const { validFormBatch } = require('./form-batch.cjs');
const { createNavigationAdmission, loadWithinDeadline } = require('./navigation-admission.cjs');
const { loadPasswordVault } = require('./password-vault.cjs');
const { fillSavedLogin } = require('./login-fill.cjs');
const { forwardSurfaceInput } = require('./surface-input.cjs');
const { Handoff } = require('./handoff.cjs');
const { MAX_VERIFICATION_WATCH_MS, validVerificationWatch, observeVerification, startVerificationWatch } = require('./verification-watch.cjs');
const { addressUrl, navigationFailure, systemWebLink, webUrl } = require('./navigation.cjs');
const { openBrowserLibrary } = require('./browser-library.cjs');
const { createExtensionCatalog } = require('./extension-catalog.cjs');
const { createChromeStore } = require('./chrome-store.cjs');
const { removeManagedFile } = require('./managed-cleanup.cjs');
const { NativeDialogs } = require('./native-dialogs.cjs');
const { createActivityLog } = require('./activity-log.cjs');
const { createFailureDiagnostics, captureFailureImage, privateDiagnosticAction } = require('./failure-diagnostics.cjs');
const { actionName, errorLocation, identifier, pageOrigin, operationDetail, trackOperation } = require('./operation-diagnostics.cjs');

app.setName('TaskMaster Desktop');
const isSmoke = process.argv.includes('--smoke') && !!process.env.TASKMASTER_DATA_DIR;
if (process.argv.includes('--smoke') && !isSmoke) {
  console.error('Set TASKMASTER_DATA_DIR to an isolated test directory before using --smoke.');
  process.exit(2);
}
if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
const windows = new Map();
const closedTabs = new Map();
const profileChanges = new Set();
const openingProfiles = new Map();
const jobWaiters = new Map();
const collectionProfiles = new Set();
const agentActivity = new Map();
const browserImportDirectories = new Set();
const demoStats = { crawlerMediaRequests: 0 };
let host, jobs, crawls, crawlBrowser, gateway, demo, demoBase, activeId, layout, previewTimer;
let profiles, vault, tray, browserHistory, profileProxies;
let library, cleaning, previewGeneration = 0, previewsPaused = false;
let extensionCatalog;
let chromeStore;
let extensionDebugger;
let activityLog;
const temporaryProfiles = createTemporaryProfiles(partition => session.fromPartition(partition, { cache: false }));
const agentProfileLeases = createAgentProfileLeases();
const userAgentLab = createUserAgentLab();
const navigationAdmission = createNavigationAdmission();
const mib = 1024 ** 2;
const externalTabLimit = Math.min(64, Math.max(20, Math.floor(totalmem() / (420 * mib))));
const profileTabLimit = Math.min(32, externalTabLimit);
const AGENT_WRITE_LEASE_MS = 2400;
const BACKGROUND_IDLE_MS = 45_000;
const MAX_QUIET_HOSTS = 4;
const quietHosts = new Set();
const idleQuietHosts = new Map();
const quietHostEvents = new EventEmitter().setMaxListeners(0);
const failureDiagnostics = createFailureDiagnostics();
const diagnosticInputTabs = new WeakSet();
let stateWrite = Promise.resolve();
let previewIndex = 0;
let selectionRevision = 0;
let quitting = false;
let shellObscured = false;
let suspendBlocker;
const backgroundStart = process.argv.includes('--background');
const systemLinks = [];
let systemLinkReady = false, openingSystemLinks = false;

function dataPath(name) { return path.join(app.getPath('userData'), name); }
async function readJson(filename, fallback) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
async function saveJson(filename, data) {
  const temporary = filename + '.tmp';
  await writeFile(temporary, JSON.stringify(data, null, 2));
  await rename(temporary, filename);
}
function emit(topic, data) {
  if (topic === 'error') activityLog?.record({ source: 'system', action: 'error', phase: 'event',
    status: 'failed', code: 'desktop_error' });
  if (host && !host.isDestroyed()) host.webContents.send('taskmaster:update', { topic, data });
}

function workspaceShortcut(event, input) {
  const mac = process.platform === 'darwin';
  if (input.type !== 'keyDown' || input.isAutoRepeat || (mac ? !input.meta || input.control : !input.control || input.meta)) return;
  const key = /^Key[A-Z]$/.test(input.code) ? input.code[3].toLowerCase() : input.key.toLowerCase();
  let action;
  if (key === 'd' && !input.alt && !input.shift && activeId) action = 'saveBookmark';
  if (key === (mac ? 'y' : 'h') && !input.alt && !input.shift) action = 'history';
  if (mac ? key === 'b' && input.alt && !input.shift : key === 'o' && input.shift && !input.alt) action = 'bookmarks';
  if (action) {
    event.preventDefault();
    emit('workspaceShortcut', action);
  }
}

function logWindow(entry) {
  if (!entry) return {};
  return { windowId: entry.id, profileId: entry.profileId,
    profile: profiles?.get(entry.profileId)?.name, origin: entry.temporaryProfile ? undefined : pageOrigin(entry.url) };
}

function operationWindow(args, result) {
  const entry = windows.get(args.id) || windows.get(result?.id);
  if (entry) return logWindow(entry);
  const profile = profiles?.get(args.profileId || args.id);
  return profile ? { profileId: profile.id, profile: profile.name } : {};
}

function loggedOperation(source, action, args, client, run) {
  const privateTab = args.ephemeral === true || windows.get(args.id)?.temporaryProfile;
  return activityLog ? trackOperation(activityLog, {
    source, action, args: privateTab ? { ...args, url: undefined } : args, client,
    windowDetails: result => operationWindow(args, result),
  }, run) : run();
}

async function diagnoseAction(action, args, client, run) {
  const entry = windows.get(args.id);
  if (!entry || !['act', 'batch'].includes(action) || quitting) return run();
  const input = action === 'batch' ? args.steps?.[0] || {} : args;
  if (privateDiagnosticAction(input.type)) diagnosticInputTabs.add(entry);
  const scope = 'window:' + entry.id + ':' + (client?.id || 'local');
  const started = performance.now();
  const note = (failed, result) => failureDiagnostics.note(scope, {
    type: input.type, ref: input.ref, code: result?.code, failed, elapsedMs: performance.now() - started,
  });
  try {
    const result = await run();
    const outcome = action === 'batch' ? result?.results?.at(-1) : result;
    const failed = outcome?.ok === false || outcome?.verified === false || Boolean(outcome?.blocker);
    note(failed, outcome);
    if (!failed || outcome.diagnostic || quitting) return result;
    let capture;
    if (input.diagnostics === true && outcome.blocker?.kind !== 'dialog' && windows.get(entry.id) === entry) {
      try { capture = captureFailureImage(entry, input.type, { privateInput: () => diagnosticInputTabs.has(entry) }); }
      catch { /* Optional image capture must not affect the browser receipt. */ }
    }
    const diagnostic = failureDiagnostics.failure(scope, { capture });
    const enhanced = { ...outcome, diagnostic };
    return action === 'batch' ? { ...result, results: [...result.results.slice(0, -1), enhanced] } : enhanced;
  } catch (error) {
    note(true, error);
    if (!quitting && error instanceof Error) error.diagnostic = failureDiagnostics.failure(scope);
    throw error;
  }
}

function logWindowEvent(entry, action, status = 'info', fields) {
  activityLog?.record({ source: 'browser', action, phase: 'event', status, ...logWindow(entry), ...fields,
    ...(entry.temporaryProfile && { origin: undefined }) });
}

function logRejectedCommand({ action, args, client, code, message }) {
  activityLog?.record({ source: client?.id?.startsWith('cli-') ? 'cli' : 'agent',
    action: actionName(action, args), phase: 'finished', status: 'failed',
    ...operationWindow(args), agent: client?.name, agentId: client?.id, code, message, detail: operationDetail(args) });
}

function listAgentActivity() {
  return [...agentActivity.values()].reverse().map(({ pending, ...last }) => {
    const current = [...pending.values()].at(-1);
    return current ? { ...last, ...current.details } : last;
  });
}

function recordAgentActivity(event) {
  const previous = agentActivity.get(event.id);
  const pending = previous?.pending || new Map();
  const entry = windows.get(event.windowId);
  const details = { action: event.action, phase: event.phase, profileName: entry && profiles.get(entry.profileId)?.name,
    windowTitle: entry?.title };
  let key = `${event.action}:${event.windowId || ''}`;
  if (event.phase !== 'running' && !pending.has(key) && event.action === 'open') key = 'open:';
  const count = pending.get(key)?.count || 0;
  if (event.phase === 'running') pending.set(key, { count: count + 1, details });
  else if (count > 1) pending.get(key).count -= 1;
  else pending.delete(key);
  agentActivity.delete(event.id);
  agentActivity.set(event.id, { id: event.id, name: event.name, lastSeen: new Date().toISOString(), pending, ...details });
  if (agentActivity.size > 40) agentActivity.delete(agentActivity.keys().next().value);
  emit('agents', listAgentActivity());
}

function agentConnection() {
  const serverName = 'taskmaster';
  if (!app.isPackaged) return { available: false, serverName, message: '请从安装版复制可自动唤醒应用的配置。' };
  const args = [path.join(process.resourcesPath, 'app.asar', 'tools', 'taskmaster.cjs'), 'mcp'];
  const spec = { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } };
  return { available: true, serverName, spec };
}
function storedWindow({ id, title, url, profileId, offscreen }) {
  return { id, title, profileId, offscreen, url: url.startsWith(demoBase) ? '@demo' : url };
}
function saveWindows() {
  const state = [...windows.values()].filter(entry => !entry.temporaryProfile).map(storedWindow).concat([...closedTabs.values()]);
  stateWrite = stateWrite.catch(() => {}).then(() => saveJson(dataPath('windows.json'), state));
  stateWrite.catch(error => emit('error', error.message));
}
function entryFor(id) {
  const entry = windows.get(id);
  if (!entry) throw Error('找不到浏览器窗口。');
  return entry;
}
function proxyExitFor(profileId) {
  const status = profileProxies?.status(profileId);
  if (!status || status.egressStatus === 'inactive') return;
  if (status.egressStatus === 'ready' && status.egress) {
    return { state: 'verified', ip: status.egress.ip, countryCode: status.egress.country };
  }
  if (['checking', 'unavailable'].includes(status.egressStatus)) return { state: status.egressStatus };
}
function publicWindow(entry) {
  const { id, title, url, profileId, offscreen, batchEnabled, collectionEnabled, collectionRequest, realtimeActive, status, task, download, navigation } = entry;
  const browserDialog = entry.engine.nativeDialogs?.last;
  const proxyExit = !entry.temporaryProfile && proxyExitFor(profileId);
  return { id, title, url, profileId, profileName: entry.temporaryProfile ? '临时资料' : profiles.get(profileId)?.name,
    ...(entry.temporaryProfile && { ephemeral: true }), batchEnabled, collectionEnabled,
    ...(proxyExit && { proxyExit }),
    mode: collectionEnabled ? 'collection' : 'realtime',
    offscreen, collectionRequest, realtimeActive, verification: entry.handoff.verification, handoffRevision: entry.handoff.revision,
    ...(entry.privateLogin && { privateLogin: true }),
    status: browserDialog ? 'dialog' : status, task, download, navigation, ...(browserDialog && { dialog: browserDialog }) };
}
function agentWindow(entry) {
  const window = publicWindow(entry);
  if (!entry.privateLogin) return window;
  const { title, url, navigation, dialog, download, task, ...state } = window;
  return { ...state, title: '等待你登录', url: pageOrigin(url) || 'about:blank', status: 'waiting' };
}
function report(entry, change = {}) {
  Object.assign(entry, change);
  if (windows.get(entry.id) !== entry || entry.temporaryProfile || quitting) return;
  emit('window', publicWindow(entry));
}

const LIVE_FEEDBACK = new Set(['observe', 'find', 'extract', 'wait', 'capture', 'act', 'batch']);
function markRealtimeActivity(entry) {
  if (entry.manual || entry.collectionEnabled || entry.handoff.verification) return;
  clearTimeout(entry.activityTimer);
  if (!entry.realtimeActive) report(entry, { realtimeActive: true });
  entry.activityTimer = setTimeout(() => report(entry, { realtimeActive: false }), 2400);
  entry.activityTimer.unref();
}
function wakeTab(entry) {
  entry.lastUsed = performance.now();
  if (!entry.idleThrottled) return;
  entry.idleThrottled = false;
  if (!entry.view.webContents.isDestroyed()) entry.view.webContents.setBackgroundThrottling(false);
}
function updateView() {
  if (!host || host.isDestroyed()) return;
  const entry = activeId && windows.get(activeId);
  const page = entry?.view.webContents;
  if (!page || page.isDestroyed()) return;
  if (!layout || layout.width < 1 || layout.height < 1 || shellObscured || !host.isVisible() || host.isMinimized()) {
    stopScreen(entry);
    parkView(entry);
    return;
  }
  const { width, height } = host.getContentBounds();
  const x = Math.max(0, Math.min(width, Math.round(layout.x)));
  const y = Math.max(0, Math.min(height, Math.round(layout.y)));
  const bounds = {
    x, y, width: Math.max(0, Math.min(width - x, Math.round(layout.width))),
    height: Math.max(0, Math.min(height - y, Math.round(layout.height)))
  };
  if (entry.offscreen) {
    entry.screenLease ||= useParkedSurface(entry);
    const { width, height } = bounds;
    if (width < 1 || height < 1 || !entry.quietHost) return;
    const current = entry.view.getBounds();
    if (current.width !== width || current.height !== height) {
      entry.quietHost.setContentSize(width, height);
      entry.view.setBounds({ x: 0, y: 0, width, height });
    }
    page.invalidate();
    return;
  }
  if (entry.surfaceLeases) return;
  const current = entry.view.getBounds();
  if (current.x !== bounds.x || current.y !== bounds.y ||
      current.width !== bounds.width || current.height !== bounds.height) {
    entry.view.setBounds(bounds);
  }
  if (entry.parked) host.contentView.addChildView(entry.view);
  entry.parked = false;
  entry.engine.presented = true;
  if (!entry.view.getVisible()) entry.view.setVisible(true);
}
function stopScreen(entry) {
  const release = entry.screenLease;
  entry.screenLease = undefined;
  release?.(false);
}
function parkView(entry) {
  const page = entry.view.webContents;
  if (entry.parked || !page || page.isDestroyed()) return;
  entry.parked = true;
  entry.engine.presented = false;
  entry.view.setVisible(false);
  const { width, height } = entry.view.getBounds();
  // Background input can briefly show the view. Keep it outside the host's visible area.
  entry.view.setBounds({ x: -width - 1, y: 0, width, height });
  host.contentView.addChildView(entry.view, 0);
  if (entry.surfaceLeases) entry.view.setVisible(true);
}
function disposeQuietHost(entry) {
  const auxiliary = entry.quietHost;
  entry.quietHost = undefined;
  entry.quietLease = false;
  if (!auxiliary || auxiliary.isDestroyed()) return;
  if (auxiliary.contentView.children.includes(entry.view)) auxiliary.contentView.removeChildView(entry.view);
  if (quitting) { auxiliary.destroy(); return; }
  const timer = setTimeout(() => {
    idleQuietHosts.delete(auxiliary);
    if (!auxiliary.isDestroyed()) auxiliary.destroy();
  }, 4500);
  timer.unref();
  idleQuietHosts.set(auxiliary, timer);
  quietHostEvents.emit('available');
  if (activeId !== entry.id) queueMicrotask(updateView);
}

function getQuietHost(width, height) {
  const idle = idleQuietHosts.keys().next().value;
  if (idle) {
    clearTimeout(idleQuietHosts.get(idle));
    idleQuietHosts.delete(idle);
    return idle;
  }
  if (quietHosts.size >= MAX_QUIET_HOSTS || quitting) return null;
  const auxiliary = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, frame: false,
    useContentSize: true, enableLargerThanScreen: true, paintWhenInitiallyHidden: true, width, height,
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  quietHosts.add(auxiliary);
  auxiliary.once('closed', () => {
    quietHosts.delete(auxiliary);
    clearTimeout(idleQuietHosts.get(auxiliary));
    idleQuietHosts.delete(auxiliary);
    quietHostEvents.emit('available');
  });
  return auxiliary;
}

function useParkedSurface(entry) {
  const page = entry.view.webContents;
  if (!page || page.isDestroyed() || !entry.parked || !host || host.isDestroyed()) return null;
  if (!entry.offscreen && (!host.isVisible() || host.isMinimized())) return null;
  if (!entry.surfaceLeases) {
    if (entry.offscreen) {
      const { width, height } = entry.view.getBounds();
      entry.quietHost = getQuietHost(width, height);
      if (!entry.quietHost) return null;
      const bounds = entry.quietHost.getContentBounds();
      if (bounds.width !== width || bounds.height !== height) entry.quietHost.setContentSize(width, height);
      host.contentView.removeChildView(entry.view);
      entry.view.setBounds({ x: 0, y: 0, width, height });
      entry.quietHost.contentView.addChildView(entry.view);
      entry.quietLease = true;
    }
    entry.view.setVisible(true);
  }
  entry.surfaceLeases = (entry.surfaceLeases || 0) + 1;
  let released = false;
  return (update = true) => {
    if (released) return;
    released = true;
    entry.surfaceLeases -= 1;
    // Electron clears view.webContents before emitting destroyed on the page.
    if (entry.surfaceLeases || page.isDestroyed() || host.isDestroyed()) return;
    entry.view.setVisible(false);
    if (entry.quietLease) {
      entry.quietLease = false;
      entry.quietHost.contentView.removeChildView(entry.view);
      const { width, height } = entry.view.getBounds();
      entry.view.setBounds({ x: -width - 1, y: 0, width, height });
      host.contentView.addChildView(entry.view, 0);
      disposeQuietHost(entry);
    }
    if (update && activeId === entry.id) updateView();
  };
}
function selectWindow(id) {
  if (activeId) {
    const previous = windows.get(activeId);
    if (previous) {
      stopScreen(previous);
      parkView(previous);
      setImmediate(() => refreshPreview(previous));
    }
  }
  activeId = id ? entryFor(id).id : undefined;
  if (activeId) wakeTab(windows.get(activeId));
  selectionRevision++;
  layout = undefined;
  host?.webContents.focus();
  return activeId;
}
async function refreshPreview(entry) {
  if (quitting || !entry || windows.get(entry.id) !== entry || !host || host.isDestroyed() ||
      !host.isVisible() || host.isMinimized() || entry.previewing || entry.url === 'about:blank') return;
  const page = entry.view.webContents;
  if (!page || page.isDestroyed()) return;
  if (previewsPaused || entry.privateLogin || entry.idleThrottled || backgroundOwns(entry.id)) return;
  const generation = previewGeneration;
  entry.previewing = true;
  try {
    const image = await entry.engine.preview();
    if (image && generation === previewGeneration && windows.get(entry.id) === entry && !entry.privateLogin) {
      const source = nativeImage.createFromDataURL(image);
      if (source.isEmpty()) return;
      const resized = source.resize({ width: Math.min(420, source.getSize().width), quality: 'good' });
      const thumbnail = 'data:image/jpeg;base64,' + resized.toJPEG(67).toString('base64');
      if (entry.thumbnail !== thumbnail) {
        entry.thumbnail = thumbnail;
        emit('preview', { id: entry.id, image: thumbnail });
      }
    }
  } catch {}
  finally {
    entry.previewing = false;
  }
}
function profilePartition(id) { return 'persist:taskmaster-' + id; }
function recordBrowserVisit(entry, url, inPage = false) {
  if (quitting || entry.temporaryProfile || entry.restoringHistory || entry.privateLogin || entry.handoff.verification ||
      pageOrigin(url) === pageOrigin(demoBase)) return;
  if (inPage && entry.historyVisit?.url === historyUrl(url)) return;
  entry.historyVisit = browserHistory.record(url);
}
function profileSession(id) {
  const browserSession = session.fromPartition(profilePartition(id));
  extensionDebugger?.register(browserSession);
  return browserSession;
}
function checkExternalTabCapacity(profileId) {
  if (windows.size >= externalTabLimit || [...windows.values()].filter(entry => entry.profileId === profileId).length >= profileTabLimit) {
    throw Object.assign(Error('已达到并发标签上限，请结束一个任务释放标签。'), { code: 'tab_capacity' });
  }
  if (windows.size >= 12 && freemem() < 640 * mib) {
    throw Object.assign(Error('当前可用内存不足，请结束空闲任务后重试。'), { code: 'memory_pressure' });
  }
}

async function useAgentSurface(entry) {
  const deadline = AbortSignal.timeout(5000);
  while (!quitting && windows.get(entry.id) === entry) {
    const release = useParkedSurface(entry);
    if (release || !entry.offscreen || !entry.parked) return release;
    try { await once(quietHostEvents, 'available', { signal: deadline }); }
    catch {
      throw Object.assign(Error('后台视觉操作正在排队，请缩小同时操作的标签数量。'), { code: 'surface_busy' });
    }
  }
  return null;
}

function extensionWindow(profile, show = false) {
  const window = new BrowserWindow({ width: 520, height: 660, show, parent: show ? host : undefined,
    webPreferences: { session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const current = URL.parse(window.webContents.getURL());
    const next = URL.parse(event.url ?? url ?? '');
    if (!current || next?.protocol !== 'chrome-extension:' || next.hostname !== current.hostname) event.preventDefault();
  });
  return window;
}

async function loadBrowserPage(entry, url) {
  try {
    const page = entry.view.webContents;
    if (entry.external) await loadWithinDeadline(page, url);
    else await page.loadURL(url);
    return { ok: true, verified: true };
  } catch (error) {
    const timeout = error.code === 'navigation_timeout';
    const message = timeout ? error.message : navigationFailure(error);
    if (!message) {
      if (entry.navigation?.loading && entry.navigation.url === url) report(entry, { navigation: undefined });
      return { ok: false, verified: false, code: 'navigation_interrupted' };
    }
    if (!entry.navigation?.error) report(entry, { navigation: { url, error: message } });
    return { ok: false, verified: false, code: timeout ? error.code : 'navigation_failed', error: message };
  }
}

async function createWindow({ url = 'about:blank', profileId, restore = false, waitForLoad = !restore, ...options } = {}) {
  const profile = options.temporaryProfile ?? profiles.get(profileId);
  if (!profile) throw Error('找不到此 Profile。');
  const destination = url === '@demo' ? demoBase : webUrl(url);
  if (!options.temporaryProfile) await profileProxies.prepare(profile.id);
  const extensions = !options.temporaryProfile && library?.activate(profile.id);
  if (extensions) {
    openingProfiles.set(profile.id, (openingProfiles.get(profile.id) || 0) + 1);
    try {
      for (const result of await extensions) if (result.status === 'rejected') emit('error', result.reason.message);
    } finally {
      const openings = openingProfiles.get(profile.id) - 1;
      if (openings) openingProfiles.set(profile.id, openings);
      else openingProfiles.delete(profile.id);
    }
  }
  async function open() {
    if (options.external) {
      checkAgentConnection(options.taskScope?.sessionId);
      if (options.temporaryProfile?.closing) throw Object.assign(Error('此任务正在回收临时 Profile。'), { code: 'task_closing' });
      if (!options.temporaryProfile && (!profiles.get(profile.id) || profileChanges.has(profile.id))) {
        throw Error('此 Profile 正在打开或关闭，或已删除。');
      }
      checkExternalTabCapacity(profile.id);
    }
    if (!options.temporaryProfile) await profileProxies.prepare(profile.id);
    const entry = mountWindow({ ...options, profileId: profile.id, restoringHistory: restore });
    if (restore) entry.url = destination;
    const loaded = loadBrowserPage(entry, destination);
    if (waitForLoad) await loaded;
    if (!entry.temporaryProfile) saveWindows();
    return publicWindow(entry);
  }
  return options.external ? navigationAdmission.run(profile.id, destination, open) : open();
}

function mountWindow({ id = randomUUID(), title = '新标签页', profileId, offscreen = false, guest,
  taskScope, familyId = id, openedForJob, temporaryProfile, external = false, restoringHistory = false } = {}) {
  if (windows.has(id)) throw Error('此窗口已存在。');
  previewsPaused = false;
  const view = new WebContentsView({
    ...(guest ? { webContents: guest } : {}),
    webPreferences: {
      partition: temporaryProfile?.slot.partition ?? profilePartition(profileId),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: offscreen === true
    }
  });
  view.setBounds({ x: 0, y: 0, width: 1120, height: 690 });
  const entry = {
    id, view, title, profileId, url: 'about:blank', engine: new BrowserEngine({ view, id }), offscreen: offscreen === true,
    batchEnabled: collectionProfiles.has(profileId), collectionEnabled: collectionProfiles.has(profileId),
    status: 'ready', task: '', queue: Promise.resolve(), handoff: new Handoff(), collectionGate: new Handoff(),
    downloads: 0, taskScope, familyId, openedForJob, temporaryProfile, external, navigationVersion: 0,
    lastUsed: performance.now(), pageWaits: 0, restoringHistory
  };
  entry.engine.nativeSurface = () => useAgentSurface(entry);
  parkView(entry);
  windows.set(id, entry);
  const page = view.webContents;
  page.on('before-input-event', workspaceShortcut);
  entry.engine.nativeDialogs = new NativeDialogs(page, {
    offscreen: entry.offscreen,
    canKeepOpen: () => !quitting && !entry.closingTab && !entry.offscreen && !entry.externalInput &&
      !backgroundOwns(id) && activeId === id && host.isVisible() && !host.isMinimized(),
    onChange: () => {
      const dialog = entry.engine.nativeDialogs?.last;
      if (dialog) logWindowEvent(entry, 'dialog.' + dialog.type, dialog.state);
      report(entry);
    },
  });
  logWindowEvent(entry, 'tab.opened');
  page.on('render-process-gone', (_event, details) => {
    logWindowEvent(entry, 'tab.rendererStopped', 'failed', { code: identifier(details.reason),
      detail: 'exitCode=' + details.exitCode });
  });
  const partitionSession = page.session;
  if (entry.offscreen) {
    page.setFrameRate(24);
    page.on('paint', (_event, _dirty, bitmap) => {
      if (activeId !== entry.id || !entry.screenLease || shellObscured || !host.isVisible() || bitmap.isEmpty()) return;
      emit('surfaceFrame', { id: entry.id, image: `data:image/jpeg;base64,${bitmap.toJPEG(75).toString('base64')}` });
    });
  }
  const onNavigation = (event, target) => {
    try { webUrl(event.url ?? target); }
    catch { event.preventDefault(); }
  };
  page.on('will-navigate', onNavigation);
  page.on('will-redirect', onNavigation);
  page.on('did-start-navigation', (details, target, sameDocument, mainFrame) => {
    if (!(details.isMainFrame ?? mainFrame) || (details.isSameDocument ?? sameDocument)) return;
    entry.navigationVersion++;
    entry.historyVisit = undefined;
    const url = details.url ?? target;
    report(entry, { navigation: url === 'about:blank' ? undefined : { url, loading: true } });
  });
  page.on('did-fail-load', (_event, _code, reason, url, mainFrame) => {
    if (!mainFrame) return;
    entry.restoringHistory = false;
    const error = navigationFailure(reason);
    if (error) {
      logWindowEvent(entry, 'tab.load', 'failed', { code: identifier(reason), origin: pageOrigin(url) });
      report(entry, { navigation: { url, error } });
    }
    else if (entry.navigation?.loading && entry.navigation.url === url) report(entry, { navigation: undefined });
  });
  page.setWindowOpenHandler(({ url: target, disposition }) => {
    let url;
    try {
      url = webUrl(target || 'about:blank');
    } catch { return { action: 'deny' }; }
    if (quitting || entry.closingTab || profileChanges.has(entry.profileId)) return { action: 'deny' };
    if (entry.temporaryProfile?.closing || temporaryProfiles.disconnected((entry.actionTaskScope ?? entry.taskScope)?.sessionId)) {
      return { action: 'deny' };
    }
    if (entry.external || entry.externalInput) {
      try { checkExternalTabCapacity(profileId); }
      catch { return { action: 'deny' }; }
    }
    const front = activeId === entry.id && !entry.externalInput && !backgroundOwns(entry.id) &&
      disposition !== 'background-tab' && host.isVisible() && !host.isMinimized();
    return {
      action: 'allow', outlivesOpener: true,
      overrideBrowserWindowOptions: { webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: entry.offscreen,
      } },
      createWindow(options) {
        const triggeredBy = entry.actionTaskScope;
        const child = mountWindow({ profileId, offscreen: entry.offscreen, guest: options.webContents,
          taskScope: entry.taskScope, familyId: entry.familyId,
          openedForJob: entry.activeJobId || entry.openedForJob, temporaryProfile: entry.temporaryProfile,
          external: entry.external || entry.externalInput });
        const childPage = child.view.webContents;
        entry.engine.openedWindow({ id: child.id, url }, { read: async () => {
          const signal = AbortSignal.timeout(350);
          while (!signal.aborted && !childPage.isDestroyed() &&
            (childPage.isLoadingMainFrame() || childPage.getURL() === 'about:blank' || !childPage.getTitle())) {
            await once(childPage, 'did-stop-loading', { signal }).catch(() => undefined);
          }
          if (windows.get(child.id) !== child || childPage.isDestroyed()) return undefined;
          const loaded = childPage.getURL();
          let title = childPage.getTitle();
          // On a fast commit the browser title can still be the generated URL label.
          if (loaded && loaded !== 'about:blank' && (!title || title === loaded || title === loaded.replace(/^https?:\/\//, ''))) {
            const titleDeadline = AbortSignal.timeout(250);
            const documentTitle = await Promise.race([
              childPage.executeJavaScript('document.title').catch(() => undefined),
              once(titleDeadline, 'abort').then(() => undefined),
            ]);
            if (windows.get(child.id) !== child || childPage.isDestroyed() || childPage.getURL() !== loaded) return undefined;
            if (typeof documentTitle === 'string' && documentTitle.trim()) title = documentTitle.trim();
          }
          return { id: child.id, url: loaded && loaded !== 'about:blank' ? loaded : url,
            title: title || child.title };
        }, claim: () => { if (triggeredBy && !child.temporaryProfile && windows.get(child.id) === child) child.taskScope = triggeredBy; } });
        if (!child.temporaryProfile) saveWindows();
        if (front) {
          selectWindow(child.id);
          emit('focusWindow', { id: child.id });
        }
        return child.view.webContents;
      },
    };
  });
  page.on('page-title-updated', (_event, value, explicitSet) => {
    report(entry, { title: page.getURL() === 'about:blank' ? '新标签页' : value || '浏览器窗口' });
    if (explicitSet && !entry.privateLogin && !entry.handoff.verification) {
      browserHistory.setTitle(entry.historyVisit, page.getURL(), value);
    }
    if (!entry.temporaryProfile) saveWindows();
  });
  const updated = () => {
    report(entry, { url: page.getURL() || 'about:blank' });
    if (!entry.temporaryProfile) saveWindows();
  };
  page.on('did-navigate', (_event, url, status) => {
    if (status === 429) navigationAdmission.backOff(profileId, url);
    updated();
    recordBrowserVisit(entry, url);
    logWindowEvent(entry, 'tab.navigate', 'completed');
  });
  page.on('did-navigate-in-page', (_event, url, mainFrame) => {
    updated();
    if (mainFrame) {
      entry.navigationVersion++;
      recordBrowserVisit(entry, url, true);
      if (!entry.privateLogin && !entry.handoff.verification) {
        browserHistory.setTitle(entry.historyVisit, url, page.getTitle());
      }
      logWindowEvent(entry, 'tab.navigateInPage', 'completed');
    }
  });
  page.on('input-event', (_event, input) => {
    if (entry.offscreen || entry.externalInput || backgroundOwns(id)) return;
    const type = String(input?.type).toLowerCase();
    if (type === 'mousedown') logWindowEvent(entry, 'input.click', 'info', { detail: identifier(input.button) });
    if (type === 'keydown' && !input.isAutoRepeat) logWindowEvent(entry, 'input.key', 'info');
    if (type === 'mousewheel' && performance.now() - (entry.scrollLoggedAt || 0) > 400) {
      entry.scrollLoggedAt = performance.now();
      logWindowEvent(entry, 'input.scroll', 'info');
    }
  });
  page.on('did-finish-load', () => {
    entry.restoringHistory = false;
    if (!entry.privateLogin && !entry.handoff.verification) {
      browserHistory.setTitle(entry.historyVisit, page.getURL(), page.getTitle());
    }
    previewsPaused = false;
    if (entry.navigation?.loading) report(entry, { navigation: undefined });
    updated();
    setTimeout(() => refreshPreview(entry), 180);
  });
  partitionSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const onDownload = (_event, item, contents) => {
    if (contents !== page) return;
    entry.downloads += 1;
    const name = item.getFilename().replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 115).replace(/[ .]+$/, '') || 'download';
    const target = path.join(app.getPath('downloads'), 'TaskMaster', randomUUID().slice(0, 8), name);
    const started = performance.now();
    logWindowEvent(entry, 'download', 'started');
    item.setSavePath(target);
    item.once('done', (_finished, state) => {
      entry.downloads -= 1;
      if (state === 'completed') report(entry, { download: {
        name, path: item.getSavePath() || target, bytes: item.getReceivedBytes()
      } });
      else report(entry, { task: '下载未完成' });
      logWindowEvent(entry, 'download', state, { elapsedMs: Math.round(performance.now() - started),
        detail: 'bytes=' + item.getReceivedBytes() });
      if (!entry.downloads && entry.reclaimAfterDownload && !quitting && windows.get(id) === entry) {
        entry.reclaimAfterDownload = false;
        void closeWindow(id).catch(() => {});
      }
    });
  };
  partitionSession.on('will-download', onDownload);
  page.once('destroyed', () => {
    partitionSession.off('will-download', onDownload);
    stopVerificationObservation(entry);
    if (quitting || windows.get(id) !== entry) return;
    if (activeId === id) {
      stopScreen(entry);
      activeId = undefined;
      layout = undefined;
    }
    windows.delete(id);
    logWindowEvent(entry, 'tab.closed', 'completed');
    clearTimeout(entry.activityTimer);
    entry.agentPageWait?.abort();
    entry.handoff.close();
    entry.collectionGate.close();
    entry.feed?.stop().catch(() => {});
    entry.pageErrors?.stop();
    if (host && !host.isDestroyed()) host.contentView.removeChildView(entry.view);
    disposeQuietHost(entry);
    if (entry.temporaryProfile) {
      if (entry.temporaryProfile.closing && !entry.temporaryProfile.pending.size &&
          ![...windows.values()].some(other => other.profileId === profileId)) {
        void temporaryProfiles.release(entry.temporaryProfile);
      }
      return;
    }
    if (!openingProfiles.has(profileId) && ![...windows.values()].some(other => other.profileId === profileId)) {
      try { library?.deactivate(profileId); }
      catch (error) { emit('error', error.message); }
      void profileProxies.release(profileId);
    }
    saveWindows();
    if (!quitting) emit('state', publicState());
  });
  report(entry);
  return entry;
}
function canClose(entry, keepTabs) {
  if (backgroundOwns(entry.id) || entry.downloads) throw Error('请先等此窗口的任务或下载结束。');
  if (entry.handoff.verification) throw Error('此窗口正在等待人工验证。');
  if (!keepTabs && allJobs(entry.id).some(job => job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status))) {
    throw Error('此窗口有可恢复的断点。请让 Agent 继续原任务。');
  }
}

const TAB_CLOSE_TIMEOUT_MS = 4000;
function tabCloseError(code) {
  const message = {
    beforeunload: '网页阻止了关闭。请检查是否有未保存的内容，再关闭标签。',
    close_busy: '此窗口的操作尚未结束，请稍后重试关闭。',
    close_timeout: '浏览器未在时限内确认关闭，请刷新窗口列表后重试。',
  }[code];
  return Object.assign(new Error(message), { code });
}

async function closeWindow(id, keepTabs = false, discardTemporary = false) {
  const entry = entryFor(id);
  const discard = discardTemporary && Boolean(entry.temporaryProfile);
  const nativeDialogs = entry.engine.nativeDialogs;
  const started = performance.now();
  const deadline = started + TAB_CLOSE_TIMEOUT_MS;
  let waitExpired = false;
  let queueTimer;
  try {
    if (nativeDialogs?.current) {
      canClose(entry, keepTabs);
      await nativeDialogs.dismiss();
    }
    const queueTimeout = new Promise((_, reject) => {
      queueTimer = setTimeout(() => {
        waitExpired = true;
        reject(tabCloseError('close_busy'));
      }, Math.max(0, deadline - performance.now()));
    });
    const closing = withWindow(entry, async () => {
      clearTimeout(queueTimer);
      if (waitExpired) return;
      canClose(entry, keepTabs);
      const page = entry.view.webContents;
      if (!page || page.isDestroyed()) return { id, closed: true };
      entry.closingTab = true;
      let savedTab = false;
      try {
        await nativeDialogs?.dismiss();
        if (page.isDestroyed()) return { id, closed: true };
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw tabCloseError('close_timeout');
        if (keepTabs && !entry.temporaryProfile) {
          closedTabs.set(id, { ...storedWindow(entry), closed: true });
          savedTab = true;
        }
        await new Promise((resolve, reject) => {
          const finish = error => {
            clearTimeout(timer);
            page.off('destroyed', destroyed);
            page.off('will-prevent-unload', blocked);
            if (error) reject(error);
            else resolve();
          };
          const destroyed = () => finish();
          const blocked = () => finish(tabCloseError('beforeunload'));
          const timer = setTimeout(() => finish(tabCloseError('close_timeout')), remaining);
          page.once('destroyed', destroyed);
          page.once('will-prevent-unload', blocked);
          try { page.close({ waitForBeforeUnload: !discard }); }
          catch (error) { finish(error); }
        });
        return { id, closed: true };
      } catch (error) {
        if (savedTab) {
          closedTabs.delete(id);
          saveWindows();
        }
        throw error;
      } finally {
        entry.closingTab = false;
      }
    });
    return await Promise.race([closing, queueTimeout]);
  } catch (error) {
    logWindowEvent(entry, 'tab.close', error.code === 'beforeunload' ? 'blocked' : 'failed', {
      code: error.code || 'close_failed', elapsedMs: Math.round(performance.now() - started)
    });
    throw error;
  }
}

async function closeTabs(profileId) {
  if (profileId !== undefined && (!profileId || !profiles.get(profileId))) {
    throw Error('请选择有效的 Profile。');
  }
  const entries = [...windows.values()].filter(entry => profileId === undefined || entry.profileId === profileId);
  const closableProfiles = new Set(entries.map(entry => entry.profileId).filter(id => !profileChanges.has(id)));
  for (const id of closableProfiles) profileChanges.add(id);
  try {
    return await closeSelectedTabs(entries, entry => closableProfiles.has(entry.profileId));
  } finally {
    for (const id of closableProfiles) profileChanges.delete(id);
  }
}

async function closeSelectedTabs(entries, mayClose, reclaim = false) {
  const previous = windows.get(activeId);
  const revision = selectionRevision;
  try {
    const results = await Promise.all(entries.map(async entry => {
      const { id } = entry;
      if (!mayClose(entry)) return { id, reason: '此 Profile 正在打开或关闭。' };
      try {
        if (windows.has(id)) await closeWindow(id, false, reclaim);
        return null;
      } catch (error) {
        if (reclaim && entry.downloads) entry.reclaimAfterDownload = true;
        return { id, reason: error.message, ...(error.code && { code: error.code }) };
      }
    }));
    if (!quitting && previous && revision === selectionRevision && !activeId && !windows.has(previous.id)) {
      const remaining = [...windows.values()].find(entry => entry.profileId === previous.profileId);
      if (remaining) selectWindow(remaining.id);
    }
    const skipped = results.filter(Boolean);
    return { closed: entries.length - skipped.length, skipped };
  } finally {
    emit('state', publicState());
  }
}

function sameTask(left, right) {
  return left?.sessionId === right?.sessionId && left?.taskId === right?.taskId;
}

function checkAgentConnection(sessionId) {
  if (temporaryProfiles.disconnected(sessionId)) throw Object.assign(Error('此 MCP 连接已结束。'), { code: 'task_closed' });
}

async function finishTask(sessionId, taskId, disconnect) {
  const temporary = temporaryProfiles.prepareFinish(sessionId, taskId, disconnect);
  const persistent = agentProfileLeases.prepareFinish(sessionId, taskId, disconnect);
  const belongs = scope => scope?.sessionId === sessionId && (disconnect || scope.taskId === taskId);
  for (const entry of windows.values()) {
    if (!temporary.includes(entry.temporaryProfile) && !(disconnect && belongs(entry.taskScope))) continue;
    const page = entry.view.webContents;
    if (page && !page.isDestroyed() && page.isLoadingMainFrame()) page.stop();
  }
  await Promise.allSettled([...temporary.flatMap(lease => [...lease.pending]), ...persistent.flatMap(lease => lease.pending)]);
  const producing = [...windows.values()].flatMap(entry => [...(entry.pendingInputs ?? [])]
    .filter(([, scope]) => belongs(scope) || belongs(entry.taskScope)).map(([operation]) => operation));
  await Promise.allSettled(producing);
  const entries = [...windows.values()].filter(entry => belongs(entry.taskScope) || temporary.includes(entry.temporaryProfile));
  const result = await closeSelectedTabs(entries, entry => !profileChanges.has(entry.profileId), true);
  for (const entry of windows.values()) {
    const lease = entry.writeLease;
    if (lease?.owner === sessionId && !lease.active && (disconnect || lease.taskId === taskId)) entry.writeLease = undefined;
  }
  const completed = temporary.filter(lease => ![...windows.values()].some(entry => entry.temporaryProfile === lease));
  const released = await Promise.all(completed.map(lease => temporaryProfiles.release(lease)));
  for (const lease of persistent) {
    lease.release(() => entries.some(entry => entry.profileId === lease.profileId && windows.get(entry.id) === entry &&
      (!disconnect || backgroundOwns(entry.id))));
  }
  return temporary.length ? { ...result, temporaryProfilesReleased: released.filter(Boolean).length,
    ...(released.some(success => !success) && { temporaryProfileCleanupFailed: true }) } : result;
}

function withWindow(entry, callback) {
  const result = entry.queue.then(callback);
  const tail = result.catch(() => {});
  entry.queue = tail;
  entry.queuedOperations = (entry.queuedOperations || 0) + 1;
  void tail.then(() => { entry.queuedOperations--; });
  return result;
}

function acquireAgentWrite(entry, client, taskId) {
  if (!client?.id?.startsWith('mcp-')) return () => {};
  const now = performance.now();
  const current = entry.writeLease;
  if (current && current.owner !== client.id && (current.active || current.expires > now)) {
    throw Object.assign(Error('这个标签正在由另一位 Agent 操作，请等待或打开自己的标签。'), { code: 'busy_by_agent' });
  }
  const lease = current?.owner === client.id ? current : { owner: client.id, active: 0, expires: 0 };
  entry.writeLease = lease;
  lease.taskId = taskId;
  lease.active++;
  return () => {
    lease.active--;
    lease.expires = performance.now() + AGENT_WRITE_LEASE_MS;
  };
}

async function runFormBatch(entry, steps) {
  if (!validFormBatch(steps)) throw Error('连续操作只接受 2 至 5 个名称明确的填表动作。');
  const results = [];
  const navigationVersion = entry.navigationVersion;
  const page = entry.view.webContents;
  const originalUrl = page.getURL();
  let completed = 0;
  let code;
  for (const step of steps) {
    if (entry.handoff.verification || entry.engine.nativeDialogs?.current) { code = 'dialog'; break; }
    if (entry.navigationVersion !== navigationVersion || page.getURL() !== originalUrl) { code = 'navigation_changed'; break; }
    const result = await entry.engine.act(step, entry.actionTaskScope, { formBatch: true });
    results.push(result);
    if (result.ok !== true || result.verified !== true) { code = result.code || 'unverified_step'; break; }
    completed++;
    if (result.blocker || result.dialog || result.snapshot?.dialogs?.length || entry.engine.nativeDialogs?.current) {
      code = 'dialog';
      break;
    }
    if (entry.navigationVersion !== navigationVersion || page.getURL() !== originalUrl || result.openedWindow) {
      code = 'navigation_changed';
      break;
    }
  }
  const verified = completed === steps.length && !code;
  return { microBatch: true, ok: verified, verified, completed, requested: steps.length, results, ...(code && { code }) };
}

function acquireJobFeed(entry, verifiedHandoff) {
  return withWindow(entry, () => {
    if (windows.get(entry.id) !== entry ||
        (entry.handoff.verification && entry.handoff.verification !== verifiedHandoff)) throw Error('请先交还原任务窗口。');
    entry.feed ||= new NetworkJsonTap({ engine: entry.engine });
    const tap = entry.feed;
    if (entry.jobFeed || tap.status().active) throw Error('此窗口已有数据流，请先停止后再启动后台任务的数据流。');
    const lease = {
      request: options => tap.request(options),
      async close() {
        try { return await tap.request({ mode: 'stop' }); }
        finally { if (entry.jobFeed === lease) entry.jobFeed = undefined; }
      },
    };
    entry.jobFeed = lease;
    return lease;
  });
}

async function changeProfile(id, work) {
  if (!id || !profiles.get(id)) throw Error('请选择有效的 Profile。');
  if (profileChanges.has(id)) throw Error('此 Profile 正在打开或关闭。');
  profileChanges.add(id);
  try { return await work(); }
  finally {
    profileChanges.delete(id);
    saveWindows();
    emit('state', publicState());
  }
}

async function openProfile(id) {
  let selected = [...windows.values()].find(entry => entry.profileId === id);
  for (const record of [...closedTabs.values()].filter(entry => entry.profileId === id)) {
    closedTabs.delete(record.id);
    try { selected = await createWindow({ ...record, restore: true }); }
    catch (error) { closedTabs.set(record.id, record); throw error; }
  }
  return selected ? publicWindow(windows.get(selected.id)) : createWindow({ profileId: id });
}

async function closeProfile(id) {
  const entries = [...windows.values()].filter(entry => entry.profileId === id);
  for (const entry of entries) canClose(entry, true);
  try {
    for (const entry of entries) await closeWindow(entry.id, true);
  } catch (error) {
    if (entries.some(entry => closedTabs.has(entry.id))) await openProfile(id);
    throw error;
  }
  library.deactivate(id);
  await profileProxies.release(id);
  return { closed: entries.length };
}

async function deleteProfile(id) {
  const affected = [...windows.values(), ...closedTabs.values()].filter(entry => entry.profileId === id);
  if (affected.some(entry => allJobs(entry.id).some(job =>
    job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status)))) {
    throw Error('此 Profile 有可恢复的任务。请让 Agent 继续原任务。');
  }
  await closeProfile(id);
  const local = profileSession(id);
  await local.clearStorageData();
  await local.clearCache();
  await local.clearCodeCaches({});
  await vault.removeProfile(id);
  await profileProxies.save({ profileId: id, mode: 'system' });
  await library.removeProfile(id);
  collectionProfiles.delete(id);
  for (const record of affected) closedTabs.delete(record.id);
  saveWindows();
  await stateWrite;
  await profiles.remove(id);
  return { deleted: true };
}

function cleanFiles(includeResults) {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    failureDiagnostics.clear();
    previewsPaused = true;
    previewGeneration++;
    let screenshots = 0;
    for (const entry of windows.values()) {
      if (entry.thumbnail) screenshots++;
      entry.thumbnail = undefined;
    }
    emit('previewsCleared');
    let caches = 0, skipped = 0;
    for (const profile of profiles.list().profiles) {
      if ([...windows.values()].some(entry => entry.profileId === profile.id && backgroundOwns(entry.id))) { skipped++; continue; }
      try {
        await profileSession(profile.id).clearCache();
        await profileSession(profile.id).clearCodeCaches({});
        caches++;
      } catch { skipped++; }
    }
    const scripted = await jobs.cleanup(includeResults);
    const crawled = await crawls.cleanup(includeResults);
    const legacy = await removeManagedFile(dataPath(''), 'settings.json');
    emit('jobs', allJobs());
    return { screenshots, caches, skipped, scripts: scripted.scripts,
      temporary: scripted.temporary + crawled.temporary + Number(legacy), outputs: scripted.outputs + crawled.outputs };
  })().finally(() => { cleaning = undefined; });
  return cleaning;
}
function allJobs(id) {
  return [...(jobs?.list(id) || []), ...(crawls?.summaries(id) || [])]
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
    .map(jobDiagnostic);
}
function jobDiagnostic(job) {
  const diagnostic = job.status === 'failed' && failureDiagnostics.job(job.id);
  return diagnostic ? { ...job, diagnostic } : job;
}
function jobProfileId(job) {
  return job.profileId || windows.get(job.windowId)?.profileId || closedTabs.get(job.windowId)?.profileId;
}
function ledgerJob(job) {
  const profileId = jobProfileId(job);
  const profileName = profileId && profiles.get(profileId)?.name;
  const recoverable = ['stopped', 'interrupted', 'failed'].includes(job.status);
  return { ...job, ...(profileId && { profileId }), ...(profileName && { profileName }),
    canResume: Boolean(profileName && recoverable && job.hasCheckpoint),
    canCancel: Boolean(profileName && (recoverable || ['queued', 'running', 'stopping'].includes(job.status))) };
}
function waitJob({ jobId, timeoutMs = 25000 }) {
  const job = allJobs().find(item => item.id === jobId);
  if (!job) throw Error('找不到此后台任务。');
  if (!['queued', 'running', 'stopping'].includes(job.status)) return { ready: true, job };
  if (job.verification?.state === 'expired') return { ready: false, job };
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30000) throw Error('等待时限应为 50 至 30000 毫秒。');
  const waiters = jobWaiters.get(jobId) || new Set();
  if (waiters.size >= 16) throw Error('此任务的等待连接已满。');
  jobWaiters.set(jobId, waiters);
  return new Promise(resolve => {
    const finish = (ready, settled) => {
      clearTimeout(timer);
      waiters.delete(finish);
      if (!waiters.size) jobWaiters.delete(jobId);
      resolve({ ready, job: settled });
    };
    const timer = setTimeout(() => finish(false, allJobs().find(item => item.id === jobId)), timeoutMs);
    waiters.add(finish);
  });
}
function backgroundOwns(id) {
  return jobs?.owns(id) || crawls?.owns(id);
}
function isCrawl(jobId) {
  return crawls?.has(jobId);
}
function updateSuspendBlocker() {
  const working = !quitting && [...windows.values()].some(entry => backgroundOwns(entry.id));
  if (working && suspendBlocker === undefined) suspendBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!working && suspendBlocker !== undefined) {
    powerSaveBlocker.stop(suspendBlocker);
    suspendBlocker = undefined;
  }
}
function backgroundChanged(job) {
  const activeJob = ['queued', 'running', 'stopping'].includes(job.status);
  const entry = windows.get(job.windowId);
  if (job.status === 'failed' && !quitting) {
    const crawl = isCrawl(job.id);
    let capture;
    if (!crawl && job.diagnostics === true) {
      try { capture = captureFailureImage(entry, 'click', { privateInput: () => diagnosticInputTabs.has(entry) }); }
      catch { /* The job failure remains independently visible. */ }
    }
    failureDiagnostics.failure('job:' + job.id, { jobId: job.id, capture, kind: crawl ? 'crawl' : 'job' });
  }
  if (!activeJob || job.verification?.state === 'expired') {
    const waiters = jobWaiters.get(job.id);
    if (waiters) for (const finish of waiters) finish(!activeJob, jobDiagnostic(isCrawl(job.id) ? crawlSummary(job) : job));
  }
  emit('jobs', allJobs());
  const progress = job.progress;
  activityLog?.record({ source: 'job', action: isCrawl(job.id) ? 'job.crawl' : 'job.script',
    phase: activeJob ? 'event' : 'finished', status: job.status, ...logWindow(entry), windowId: job.windowId,
    detail: ['job=' + job.id, Number.isFinite(progress?.done) ? 'done=' + progress.done : '',
      Number.isFinite(progress?.total) ? 'total=' + progress.total : ''].filter(Boolean).join(' · ') });
  if (entry) {
    entry.activeJobId = activeJob ? job.id : undefined;
    report(entry);
  }
  if (isCrawl(job.id) && !activeJob) crawlBrowser?.closeJob(job.id);
  if (!quitting && job.status === 'completed') {
    const completedTask = [...windows.values()].filter(tab => tab.openedForJob === job.id ||
      (entry?.offscreen && tab.familyId === entry.familyId) ||
      (entry?.taskScope?.taskId && sameTask(entry.taskScope, tab.taskScope)));
    if (completedTask.length && !completedTask.some(tab => backgroundOwns(tab.id))) {
      void closeSelectedTabs(completedTask, tab => !profileChanges.has(tab.profileId), true).catch(error => emit('error', error.message));
    }
  }
  updateSuspendBlocker();
}
function publicState() {
  const { profiles: items, defaultId } = publicProfiles();
  return {
    windows: [...windows.values()].filter(entry => !entry.temporaryProfile).map(publicWindow), jobs: allJobs(),
    demoUrl: demoBase,
    chromium: process.versions.chrome, platform: process.platform, activeId, profiles: items, defaultProfileId: defaultId
  };
}
function publicProfiles(sessionId) {
  const { profiles: items, defaultId } = profiles.list();
  return { defaultId, profiles: items.map(profile => {
    const owner = agentProfileLeases.owner(profile.id);
    const proxyExit = (!sessionId || !owner || owner.sessionId === sessionId) && proxyExitFor(profile.id);
    return { ...profile, open: [...windows.values()].some(entry => entry.profileId === profile.id),
      ...(proxyExit && { proxyExit }),
      savedTabs: [...closedTabs.values()].filter(entry => entry.profileId === profile.id).length,
      mode: collectionProfiles.has(profile.id) ? 'collection' : 'realtime',
      occupancy: owner ? { state: 'occupied', agentName: owner.name, ownedByCaller: owner.sessionId === sessionId }
        : { state: 'idle' } };
  }) };
}

function checkAgentProfile(profileId, sessionId) {
  const owner = agentProfileLeases.owner(profileId);
  if (!owner || owner.sessionId === sessionId) return;
  const { profiles: items, defaultId } = profiles.list();
  const profile = items.find(item => item.id === profileId);
  const idle = items.filter(item => !agentProfileLeases.owner(item.id));
  const alternatives = [...idle.filter(item => item.id === defaultId), ...idle.filter(item => item.id !== defaultId)]
    .slice(0, 5).map(({ id, name }) => ({ id, name, ...(id === defaultId && { isDefault: true }) }));
  const profileName = profile?.name || '当前资料';
  const choices = alternatives.length ? `空闲 Profile 有 ${alternatives.map(item => `「${item.name}」`).join('、')}。` : '目前没有空闲 Profile。';
  throw Object.assign(Error(`「${profileName}」正在由「${owner.name}」使用。${choices}需要原登录资料时请等待其释放。`), {
    code: 'profile_busy', profileConflict: { profileId, profileName, agentName: owner.name, alternatives },
  });
}

function setProfileMode(id, mode) {
  if (!id || !profiles.get(id) || !['realtime', 'collection'].includes(mode)) throw Error('请选择 Profile 和使用模式。');
  const collecting = mode === 'collection';
  const affected = [...windows.values()].filter(entry => entry.profileId === id);
  if (affected.some(entry => backgroundOwns(entry.id))) {
    throw Error('请先等此 Profile 的任务结束。');
  }
  if (collecting) collectionProfiles.add(id);
  else collectionProfiles.delete(id);
  for (const entry of affected) {
    report(entry, { collectionEnabled: collecting, collectionRequest: undefined, batchEnabled: collecting });
    if (collecting) entry.collectionGate.complete({ collectionEnabled: true });
  }
  emit('state', publicState());
  return { id, mode };
}

async function dispatch(action, args = {}, source = 'external', client) {
  const channel = source !== 'external' ? 'desktop' : client?.id?.startsWith('cli-') ? 'cli' : 'agent';
  return loggedOperation(channel, action, args, client,
    () => diagnoseAction(action, args, client, () => dispatchBrowser(action, args, source, client)));
}

async function dispatchBrowser(action, args, source, client) {
  const sessionId = /^mcp-[a-f0-9-]{36}$/i.test(client?.id || '') ? client.id : undefined;
  const external = source === 'external';
  const accessible = entry => {
    if (entry.temporaryProfile) return entry.temporaryProfile.scope.sessionId === sessionId;
    const owner = external && agentProfileLeases.owner(entry.profileId);
    return !owner || owner.sessionId === sessionId;
  };
  const checkEntry = entry => {
    if (external && !entry.temporaryProfile) checkAgentProfile(entry.profileId, sessionId);
    if (!accessible(entry)) throw Error('找不到浏览器窗口。');
  };
  const scopeFor = taskId => ({ sessionId, name: client?.name || 'Agent', taskId });
  const checkJob = jobId => {
    const job = allJobs().find(item => item.id === jobId);
    const profileId = job && jobProfileId(job);
    if (external && profileId) checkAgentProfile(profileId, sessionId);
    return job;
  };
  if (action === 'list') {
    const { profile, offset = 0, limit } = args;
    if (!Number.isSafeInteger(offset) || offset < 0 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100))) {
      throw Error('无效的窗口分页参数。');
    }
    const selected = profile === undefined ? undefined : profiles.resolve(profile);
    if (profile !== undefined && !selected) throw Error('找不到此 Profile。');
    if (external && selected) checkAgentProfile(selected.id, sessionId);
    return [...windows.values()].filter(entry => accessible(entry) && (!selected || selected.id === entry.profileId))
      .slice(offset, limit === undefined ? undefined : offset + limit).map(agentWindow);
  }
  if (action === 'profiles') return publicProfiles(sessionId);
  if (action === 'service') return { running: true, visible: host.isVisible() && !host.isMinimized(),
    version: app.getVersion(), browser: 'chromium', chromium: process.versions.chrome,
    electron: process.versions.electron, userAgent: session.defaultSession.getUserAgent() };
  if (action === 'open') {
    checkAgentConnection(sessionId);
    const url = args.url === undefined ? 'about:blank' : webUrl(args.url);
    const taskScope = sessionId ? { sessionId, taskId: args.taskId } : undefined;
    if (args.ephemeral === true) {
      return temporaryProfiles.open(taskScope, lease => createWindow({ url, profileId: lease.id, offscreen: true, taskScope,
        temporaryProfile: lease, external: true }));
    }
    const profile = args.newProfile === undefined ? profiles.resolve(args.profile) : await profiles.create(args.newProfile);
    if (!profile) throw Error('找不到此 Profile。');
    if (profileChanges.has(profile.id)) throw Error('此 Profile 正在打开或关闭。');
    if (external) checkAgentProfile(profile.id, sessionId);
    if (args.newProfile !== undefined) emit('state', publicState());
    const open = () => createWindow({ url, profileId: profile.id, offscreen: true, taskScope, external: true });
    return external && sessionId ? agentProfileLeases.run(profile.id, scopeFor(args.taskId), open) : open();
  }
  if (action === 'finishTask' || action === 'disconnectTaskSession') {
    if (!sessionId) throw Error('此操作只清理当前 MCP 连接创建的标签。');
    return finishTask(sessionId, args.taskId, action === 'disconnectTaskSession');
  }
  if (action === 'close') {
    const entry = entryFor(args.id);
    checkEntry(entry);
    return closeWindow(args.id, false, true);
  }
  if (action === 'diagnostic') return failureDiagnostics.read(args.id, args.image === true);
  if (action === 'jobs') {
    if ((args.recoverableOnly !== undefined && typeof args.recoverableOnly !== 'boolean') ||
        (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100))) {
      throw Error('请输入有效的账本筛选条件。');
    }
    const items = allJobs(args.id).filter(job => !args.jobId || args.jobId === job.id).map(ledgerJob)
      .filter(job => {
        const owner = external && job.profileId && agentProfileLeases.owner(job.profileId);
        return (!owner || owner.sessionId === sessionId) && (!args.recoverableOnly || job.canResume);
      });
    if (args.recoverableOnly) items.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
    return items.slice(0, args.limit ?? items.length);
  }
  if (action === 'waitJob' || action === 'jobResult' || action === 'crawlRows') {
    checkJob(args.jobId);
    if (action === 'waitJob') return waitJob(args);
    return action === 'jobResult' ? jobs.result(args) : crawls.rows(args);
  }
  if (action === 'stopJob') {
    checkJob(args.jobId);
    return isCrawl(args.jobId) ? crawls.stop(args.jobId).then(crawlSummary) : jobs.stop(args.jobId);
  }
  if (action === 'cancelJob') {
    if (args.userConfirmed !== true) throw Error('请先确认用户要取消这一项任务。');
    const job = checkJob(args.jobId);
    if (!job) throw Error('找不到要取消的任务。');
    const profileId = jobProfileId(job);
    const cancel = () => job.kind === 'crawl' ? crawls.cancel(job.id).then(crawlSummary).then(ledgerJob)
      : jobs.cancel(job.id).then(ledgerJob);
    if (!external || !sessionId || !profileId) return cancel();
    checkAgentConnection(sessionId);
    const scope = windows.get(job.windowId)?.taskScope;
    return agentProfileLeases.run(profileId, scopeFor(scope?.sessionId === sessionId ? scope.taskId : undefined), cancel);
  }
  if (action === 'resumeJob') {
    const job = allJobs().find(item => item.id === args.jobId);
    if (!job || (args.id && args.id !== job.windowId)) throw Error('找不到该窗口可恢复的任务。');
    const id = job.windowId;
    const previous = windows.get(id) || closedTabs.get(id);
    const profileId = job.profileId || previous?.profileId;
    if (!profileId || !profiles.get(profileId) || (previous && previous.profileId !== profileId)) {
      throw Error('任务原来的 Profile 已不可用，请检查原 Profile。');
    }
    if (external) checkAgentProfile(profileId, sessionId);
    if (job.status === 'running') return job;
    if (!job.hasCheckpoint || !['stopped', 'interrupted', 'failed'].includes(job.status)) {
      throw Error('这项任务没有可用的续跑断点。');
    }
    const resume = async () => {
      let entry = windows.get(id);
      if (!entry) {
        const saved = closedTabs.get(id);
        if (!saved && job.kind !== 'crawl') throw Error('找不到任务原来的标签页，无法从这里恢复脚本。');
        await createWindow({ id, profileId, url: saved?.url, title: saved?.title, offscreen: true,
          openedForJob: job.id, external, ...(sessionId && { taskScope: { sessionId, taskId: args.taskId } }) });
        closedTabs.delete(id);
        saveWindows();
        entry = entryFor(id);
      }
      checkEntry(entry);
      return dispatchWindowAction(action, { ...args, id }, source, client, sessionId, entry);
    };
    if (!external || !sessionId) return resume();
    checkAgentConnection(sessionId);
    const taskId = args.taskId ?? (previous?.taskScope?.sessionId === sessionId ? previous.taskScope.taskId : undefined);
    return agentProfileLeases.run(profileId, scopeFor(taskId), resume);
  }
  const entry = entryFor(args.id);
  checkEntry(entry);
  const execute = () => dispatchWindowAction(action, args, source, client, sessionId, entry);
  if (!external || !sessionId || entry.temporaryProfile || !PROFILE_LEASE_ACTIONS.has(action)) return execute();
  checkAgentConnection(sessionId);
  const taskId = args.taskId ?? (entry.taskScope?.sessionId === sessionId ? entry.taskScope?.taskId : undefined);
  return agentProfileLeases.run(entry.profileId, scopeFor(taskId), execute);
}

async function dispatchWindowAction(action, args, source, client, sessionId, entry) {
  if (entry.temporaryProfile && ['requestVerification', 'waitHandoff', 'resumeVerification', 'requestCollection', 'waitCollection',
    'crawl', 'submitJob', 'resumeJob', 'rerunScript'].includes(action)) {
    throw Object.assign(Error('请在持久 Profile 中使用需要人工交接或后台续跑的任务。'), { code: 'persistent_profile_required' });
  }
  const checkLogin = () => {
    if (entry.privateLogin && source !== 'human') throw Error('此标签正在等待你登录。请交还后再继续。');
    if (entry.handoff.verification?.observation === 'expired' && source !== 'human') {
      throw Object.assign(Error('验证观察已超时。等用户在 Agent 对话里确认完成后，再恢复任务。'), { code: 'verification_expired' });
    }
  };
  const readPage = callback => withWindow(entry, () => {
    checkLogin();
    wakeTab(entry);
    return callback();
  });
  if (action === 'status') return { ...(source === 'human' ? publicWindow(entry) : agentWindow(entry)), jobs: allJobs(args.id) };
  if (action === 'scriptVersions') return jobs.scriptVersions(entry.id);
  if (action === 'requestVerification') {
    if (entry.handoff.verification) return { ready: false, after: entry.handoff.revision, verification: entry.handoff.verification };
    if (!validVerificationWatch(args.watch)) throw Error('验证观察需要有效的验证码与就绪选择器。');
    const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 400) : '';
    if (args.jobId && !allJobs(entry.id).some(job => job.id === args.jobId)) throw Error('此任务不属于当前窗口。');
    if (args.jobId && entry.activeJobId && args.jobId !== entry.activeJobId) throw Error('请交接当前正在运行的后台任务。');
    const jobId = args.jobId || entry.activeJobId;
    const state = entry.handoff.request(reason || '需要人工验证', jobId);
    state.verification.observation = 'watching';
    state.verification.observationEndsAt = new Date(Date.now() + MAX_VERIFICATION_WATCH_MS).toISOString();
    entry.feed?.stop().catch(() => {});
    entry.pageErrors?.stop();
    wakeTab(entry);
    beginVerificationObservation(entry, state.verification, args.watch);
    report(entry, { status: 'waiting', realtimeActive: false });
    const runningJobId = entry.activeJobId || jobId;
    if (runningJobId && backgroundOwns(entry.id)) await dispatch('stopJob', { jobId: runningJobId });
    return state;
  }
  if (action === 'waitHandoff') return entry.handoff.wait(args.after, args.timeoutMs);
  if (action === 'resumeVerification') {
    if (!entry.handoff.verification && args.userConfirmed === true) {
      const job = allJobs(entry.id).find(job => job.id === (args.jobId || entry.activeJobId) &&
        job.kind === 'crawl' && job.status === 'running' && job.verification?.state === 'expired');
      if (job) {
        if (!await crawlBrowser.confirmVerification(job.id)) throw Error('验证码仍然存在，请在验证窗口完成后再确认。');
        return { ready: true, resumedJobId: job.id };
      }
    }
    if (entry.privateLogin || !entry.handoff.verification || args.userConfirmed !== true) {
      throw Error('仅在用户明确确认此验证码已完成后才能恢复任务。');
    }
    if (!await completeVerification(entry)) throw Error('当前验证交接正在处理。');
    return entry.handoff.receipt;
  }
  if (action === 'requestCollection') {
    const profileName = profiles.get(entry.profileId)?.name || '当前资料';
    const instruction = `请打开「${profileName}」的工作模式设置，选择「批量采集」并点「保存工作模式」。`;
    if (!entry.collectionEnabled) {
      if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 400) throw Error('请简要说明采集范围。');
      if (!entry.collectionGate.verification) entry.collectionGate.request('批量采集');
      report(entry, { collectionRequest: { reason: args.reason.trim(), instruction, requestedAt: new Date().toISOString() } });
    }
    return { collectionEnabled: entry.collectionEnabled, requested: Boolean(entry.collectionRequest), id: entry.id,
      profileId: entry.profileId, profileName, mode: 'collection', after: entry.collectionGate.revision,
      ...(entry.collectionEnabled ? {} : { instruction }) };
  }
  if (action === 'waitCollection') {
    if (entry.collectionEnabled) {
      return { ready: true, collectionEnabled: true, after: entry.collectionGate.revision };
    }
    if (!entry.collectionGate.verification) entry.collectionGate.request('批量采集');
    const pending = await entry.collectionGate.wait(args.after, args.timeoutMs);
    if (pending.ready && !entry.collectionEnabled) return { ready: false, after: entry.collectionGate.revision };
    return pending;
  }
  if (source === 'external' && LIVE_FEEDBACK.has(action)) markRealtimeActivity(entry);
  if (action === 'submitJob' || action === 'resumeJob' || action === 'rerunScript' || action === 'crawl') {
    return withWindow(entry, async () => {
      if (profileChanges.has(entry.profileId)) throw Error('此 Profile 正在更新，请稍后启动采集任务。');
      const verifiedHandoff = source === 'human' && action === 'resumeJob' && entry.finishingVerification &&
        args.verification === entry.handoff.verification && args.verification?.jobId === args.jobId
        ? args.verification : undefined;
      if (backgroundOwns(entry.id) || (entry.handoff.verification && !verifiedHandoff)) {
        throw Error('请等当前任务结束，或先完成人工验证。');
      }
      if (action === 'crawl' && !entry.collectionEnabled) {
        const purpose = typeof args.project?.purpose === 'string' ? args.project.purpose.slice(0, 250) : '';
        const advisory = await dispatch('requestCollection', { id: entry.id, reason: purpose || 'Agent 请求运行持续采集。请先检查范围，再打开采集模式。' });
        throw Error(advisory.instruction);
      }
      if (action === 'crawl') return crawls.submit(args).then(crawlSummary);
      if (action === 'resumeJob' && isCrawl(args.jobId)) return crawls.resume(args, { priorApproval: true }).then(crawlSummary);
      if (action === 'rerunScript') return jobs.rerunScript(args);
      return action === 'submitJob' ? jobs.submit(args) : jobs.resume(args, { verifiedHandoff, priorApproval: true });
    });
  }
  if (action === 'observe') return readPage(() => entry.engine.observe(args));
  if (action === 'find') return readPage(() => entry.engine.find(args));
  if (action === 'extract') return readPage(() => entry.engine.extract(args));
  if (action === 'wait') {
    checkLogin();
    const wait = entry.agentPageWait ||= new AbortController();
    entry.pageWaits++;
    wakeTab(entry);
    try {
      const result = await entry.engine.wait(args, { signal: wait.signal });
      wait.signal.throwIfAborted();
      return result;
    } finally { entry.pageWaits--; }
  }
  if (action === 'feed') {
    return readPage(() => {
      if (entry.handoff.verification && args.mode !== 'stop') throw Error('人工验证期间已暂停数据流。');
      if (entry.jobFeed) throw Error('当前数据流由后台任务使用。');
      entry.feed ||= new NetworkJsonTap({ engine: entry.engine });
      return entry.feed.request(args);
    });
  }
  if (action === 'pageErrors') return readPage(() => {
    if (entry.handoff.verification && args.mode !== 'stop') throw Error('人工验证期间已暂停页面错误记录。');
    entry.pageErrors ||= new PageErrorTap(entry.view.webContents);
    return entry.pageErrors.request(args);
  });
  if (action === 'capture') return readPage(() => entry.engine.enqueue(async () => {
    const release = args.fullPage ? undefined : useParkedSurface(entry);
    try { return await captureRegion({ engine: entry.engine, options: { ...args, preferCDP: entry.offscreen && !release } }); }
    finally { release?.(); }
  }));
  if (action !== 'act' && action !== 'batch' && action !== 'setViewport') throw Error('未知浏览器指令。');
  checkLogin();
  const originalTask = entry.taskScope?.sessionId === sessionId ? entry.taskScope?.taskId : undefined;
  if (entry.temporaryProfile && args.taskId !== undefined && args.taskId !== originalTask) {
    throw Object.assign(Error('临时标签只属于创建它的任务。'), { code: 'temporary_task_mismatch' });
  }
  const writeTask = args.taskId ?? originalTask;
  const releaseWrite = acquireAgentWrite(entry, source === 'external' ? client : undefined, writeTask);
  const scope = sessionId ? { sessionId, taskId: writeTask } : undefined;
  const operation = readPage(async () => {
    checkAgentConnection(sessionId);
    if (backgroundOwns(entry.id)) throw Error('当前窗口有后台任务在运行。');
    if (entry.handoff.verification && source !== 'human') throw Error('需要人工验证。请等待用户交还，再读取最新页面。');
    if (entry.collectionEnabled && source !== 'human') throw Error('此 Profile 处于批量采集模式，请手动切换到实时看屏后再操作网页。');
    if (action === 'setViewport') return entry.engine.setViewport(args);
    const group = action === 'batch' ? args.steps : [args];
    if (!Array.isArray(group) || !group.length) throw Error('请发送一个实时动作，或一个连续填表动作组。');
    const act = { ...group[0] };
    if (act.type === 'navigate') act.url = webUrl(act.url);
    let result;
    entry.externalInput = source !== 'human';
    entry.actionTaskScope = scope;
    try {
      if (group.length > 1) result = await runFormBatch(entry, group);
      else if (act.type !== 'navigate') result = await entry.engine.act(act, entry.actionTaskScope);
      else if (source === 'human') result = { ...await loadBrowserPage(entry, act.url), type: act.type };
      else result = await navigationAdmission.run(entry.profileId, act.url, () => {
        checkAgentConnection(sessionId);
        return entry.engine.act(act, entry.actionTaskScope);
      });
    } finally {
      entry.externalInput = false;
      entry.actionTaskScope = undefined;
    }
    report(entry, { status: result?.ok === false ? 'failed' : 'ready',
      task: result?.error || (typeof result?.feedback === 'string' ? result.feedback : '') });
    return action === 'batch' && group.length === 1 ? { results: [result] } : result;
  });
  if (scope) (entry.pendingInputs ||= new Map()).set(operation, scope);
  try { return await operation; }
  finally {
    entry.pendingInputs?.delete(operation);
    releaseWrite();
  }
}
async function serveDemo() {
  const html = await readFile(path.join(__dirname, 'demo.html'));
  demo = createServer((req, res) => {
    if (req.url === '/sample/feed') {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ records: [{ name: '11 月公开样本', count: 12 }] }));
    }
    if (/^\/sample\/rendered(?:\?row=\d{1,2})?$/.test(req.url)) {
      const row = new URL(req.url, 'http://127.0.0.1').searchParams.get('row') || '0';
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end('<meta charset=utf-8><title>渲染样本</title><video preload="auto" src="/sample/media"></video><main></main><script>setTimeout(() => {const row=document.createElement("p");row.id="generated";row.textContent="Chromium 生成记录 ' +
        row + '";document.querySelector("main").append(row);},55);</script>');
    }
    if (req.url === '/sample/media') {
      demoStats.crawlerMediaRequests += 1;
      return res.writeHead(204).end();
    }
    const match = /^\/report\/(10|11|12)$/.exec(req.url);
    if (match) {
      const month = match[1];
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="sales-${month}.csv"` });
      return res.end('\ufeffmonth,channel,revenue\n' + month + ',Online,88000\n');
    }
    if (req.url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(html);
  });
  await new Promise(resolve => demo.listen(0, '127.0.0.1', resolve));
  demoBase = `http://127.0.0.1:${demo.address().port}/`;
}
async function surfaceInput(entry, input) {
  if (!entry.offscreen || !entry.screenLease || activeId !== entry.id || shellObscured ||
      !host.isVisible() || host.isMinimized()) return false;
  return forwardSurfaceInput(entry.engine, entry.view.getBounds(), input);
}

function stopVerificationObservation(entry) {
  entry.verificationWatch?.stop();
  entry.verificationWatch = undefined;
}

function beginVerificationObservation(entry, verification, watch) {
  const page = entry.view.webContents;
  const url = URL.parse(page.getURL());
  const origin = ['http:', 'https:'].includes(url?.protocol) ? url.origin : undefined;
  entry.verificationWatch = startVerificationWatch({
    maxWaitMs: Math.max(0, Date.parse(verification.observationEndsAt) - Date.now()),
    probe: () => !quitting && entry.handoff.verification === verification && !entry.privateLogin && !backgroundOwns(entry.id)
      ? observeVerification(entry, origin, watch) : undefined,
    onReady: () => {
      if (!quitting && entry.handoff.verification === verification && !entry.privateLogin) {
        void completeVerification(entry, { automatic: true }).catch(error => {
          report(entry, { status: 'failed', task: error.message });
        });
      }
    },
    onExpired: () => {
      if (entry.handoff.verification !== verification) return;
      stopVerificationObservation(entry);
      entry.agentPageWait?.abort(Error('验证观察已超时。'));
      entry.agentPageWait = undefined;
      entry.handoff.expireObservation();
      report(entry, { status: 'waiting', task: '验证观察已超时。验证后请在 Agent 对话中通知继续。' });
    },
  });
}

async function completeVerification(entry, details) {
  if (!entry.handoff.verification || entry.finishingVerification) return false;
  entry.finishingVerification = true;
  const verification = entry.handoff.verification;
  stopVerificationObservation(entry);
  try {
    const pendingJobId = verification.jobId;
    let resumedJobId, resumeError;
    if (pendingJobId) {
      try { resumedJobId = (await dispatch('resumeJob', { id: entry.id, jobId: pendingJobId, verification }, 'human')).id; }
      catch (error) { resumeError = error.message; }
    }
    if (entry.handoff.verification !== verification) return false;
    if (entry.privateLogin) {
      const browserSession = entry.view.webContents.session;
      browserSession.flushStorageData();
      void browserSession.cookies.flushStore().catch(() => {});
      entry.privateLogin = false;
    }
    entry.handoff.complete({ ...details, ...(resumedJobId ? { resumedJobId } : {}), ...(resumeError ? { resumeError } : {}) });
    report(entry, { status: resumeError ? 'failed' : 'ready', task: resumeError || '' });
    return true;
  } finally { entry.finishingVerification = false; }
}

const internalShellCalls = new Set(['init', 'layout', 'obscure', 'agentConnections', 'activityLogRecent',
  'defaultBrowserStatus', 'extensionStatus']);

async function shellRequest(action, args = {}) {
  if (internalShellCalls.has(action) ||
      (action === 'surfaceInput' && !['mouseReleased', 'keyDown', 'mouseWheel', 'text'].includes(args.event?.type))) {
    return handleShellRequest(action, args);
  }
  return loggedOperation('desktop', action, args, undefined, () => handleShellRequest(action, args));
}

async function handleShellRequest(action, args) {
  switch (action) {
    case 'init': return publicState();
    case 'defaultBrowserStatus': return defaultBrowserStatus();
    case 'openDefaultBrowserSettings': return openDefaultBrowserSettings();
    case 'uaLabPrepare': return userAgentLab.prepare(args);
    case 'uaLabVerify': return userAgentLab.verify(args);
    case 'uaLabOpen': return userAgentLab.open(args);
    case 'activityLogRecent': return { entries: await activityLog.recent({ limit: args.limit }), directory: activityLog.directory };
    case 'activityLogFolder': {
      await mkdir(activityLog.directory, { recursive: true, mode: 0o700 });
      const problem = await shell.openPath(activityLog.directory);
      if (problem) throw Error('无法在文件管理器中打开操作日志。');
      return { opened: true };
    }
    case 'agentConnection': return agentConnection();
    case 'agentConnections': return listAgentActivity();
    case 'copyAgentConnection': {
      const connection = agentConnection();
      if (!connection.available) throw Error(connection.message);
      const config = JSON.stringify({ mcpServers: { [connection.serverName]: connection.spec } }, null, 2);
      const text = args.format === 'setup' ? [
        '请帮我把这台电脑已安装的 TaskMaster Desktop 接到当前 Agent。下面是这台电脑的本机 MCP 配置。',
        '我授权你添加这一个本机连接。请识别当前 Agent 客户端，使用它支持的本地 MCP 添加命令或用户配置。保持原有配置和其他 MCP 连接。',
        '按原样保留 command、args 和 env，以 stdio 启动服务。如果 taskmaster 已经连接这份安装，使用现有条目。如果同名连接指向其他服务，保留它，使用 taskmaster-desktop 作为名称。',
        '添加后刷新工具列表，在当前 Agent 中实际调用 browser_profiles 验证，只需告诉我连接结果。如果需要重开对话或客户端，请告诉我具体的一步。如果当前对话无法访问本机配置或运行命令，请告诉我该用哪个本机入口。',
        '后续每次使用 TaskMaster Desktop 做任务时，打开标签用同一个 taskId，回答前用该 taskId 调用 browser_finish_task 回收这些标签。',
        '这台电脑保存采集任务的断点账本。用户要继续或取消时，先用 browser_jobs 查询。有多个匹配项时，列出任务名、Profile 和进度，请用户选择。',
        '', '```json', config, '```'
      ].join('\n') : config;
      clipboard.writeText(text);
      return true;
    }
    case 'new':
      if (profileChanges.has(args.profileId)) throw Error('此 Profile 正在打开或关闭。');
      return createWindow(args);
    case 'closeWindow': return closeWindow(args.id);
    case 'closeTabs': return closeTabs(args.profileId);
    case 'select': return selectWindow(args.id);
    case 'layout':
      if (activeId !== args.id) return;
      layout = args; updateView(); return;
    case 'obscure': {
      shellObscured = args.hidden === true;
      updateView();
      return;
    }
    case 'profiles': return publicProfiles();
    case 'profileProxy': {
      if (!args.id || !profiles.get(args.id)) throw Error('请选择有效的 Profile。');
      return profileProxies.status(args.id);
    }
    case 'profileProxySave': {
      if (!args.id || !profiles.get(args.id)) throw Error('请选择有效的 Profile。');
      return profileProxies.save({ ...args, profileId: args.id });
    }
    case 'profileMode': return setProfileMode(args.id, args.mode);
    case 'profileOpen': return changeProfile(args.id, () => openProfile(args.id));
    case 'profileClose': return changeProfile(args.id, () => closeProfile(args.id));
    case 'profileRestart': return changeProfile(args.id, async () => {
      await closeProfile(args.id);
      return openProfile(args.id);
    });
    case 'profileDelete': return changeProfile(args.id, () => deleteProfile(args.id));
    case 'cleanup': return cleanFiles(args.includeResults === true);
    case 'library': return library.state();
    case 'libraryCatalog': {
      void extensionCatalog.refresh().then(changed => {
        if (changed && !quitting) emit('libraryCatalogChanged', extensionCatalog.list());
      });
      return extensionCatalog.list();
    }
    case 'libraryInstallCatalog': return extensionCatalog.install(args.id);
    case 'libraryStoreInstall': return chromeStore.install(args);
    case 'libraryGitHubResolve': return extensionCatalog.resolveGitHub(args.url);
    case 'libraryGitHubInstall': return extensionCatalog.installGitHub(args.url, args.assetId);
    case 'chooseLibraryFile': {
      const result = await dialog.showOpenDialog(host, {
        title: args.folder ? '选择扩展文件夹' : '选择扩展包或书签文件',
        properties: [args.folder ? 'openDirectory' : 'openFile'],
        ...(args.folder ? {} : { filters: [{ name: '扩展和书签', extensions: ['zip', 'crx', 'html', 'htm', 'json'] }] }),
      });
      return result.canceled ? null : library.import(result.filePaths[0]);
    }
    case 'libraryImport': return library.import(args.file);
    case 'browserImportSources': {
      const sources = await discoverChromiumProfiles();
      for (const { directory } of sources) browserImportDirectories.add(directory);
      return sources;
    }
    case 'chooseBrowserImportFolder': {
      const choice = await dialog.showOpenDialog(host, { title: '选择 Chromium 浏览器资料文件夹', properties: ['openDirectory'] });
      const directory = choice.filePaths[0];
      if (choice.canceled || !directory) return null;
      browserImportDirectories.add(directory);
      return { directory, name: path.basename(directory) };
    }
    case 'importBrowserData': {
      if (!browserImportDirectories.has(args.directory) || typeof args.bookmarks !== 'boolean' || typeof args.history !== 'boolean' ||
          (!args.bookmarks && !args.history)) throw Error('请选择资料目录和要导入的数据。');
      const result = await importChromiumProfile(args.directory, { bookmarks: args.bookmarks, history: args.history });
      const [saved, visits] = await Promise.all([
        result.bookmarks.length ? library.importBookmarks(path.basename(args.directory) + ' · 已导入书签', result.bookmarks) : { count: 0 },
        result.history.length ? browserHistory.importVisits(result.history) : 0,
      ]);
      return { bookmarks: saved.count, history: visits, sites: result.sites, issues: result.issues, truncated: result.truncated };
    }
    case 'libraryRemoveExtension': return library.removeExtension(args.id);
    case 'libraryDetachExtension': return library.detachExtension(args.id, args.profileId);
    case 'libraryApply': {
      if (!['extension', 'bookmarks'].includes(args.kind) || !Array.isArray(args.targets) ||
          args.targets.some(id => !id || !profiles.get(id) || profileChanges.has(id)) ||
          (args.source && (!profiles.get(args.source) || profileChanges.has(args.source)))) {
        throw Error('请选择可用的 Profile。');
      }
      return library.apply({ ...args, targets: [...new Set(args.targets)] });
    }
    case 'libraryConfigure': {
      if (args.profileId !== undefined && (!profiles.get(args.profileId) || profileChanges.has(args.profileId))) {
        throw Error('请选择可用的 Profile。');
      }
      return library.configure(args, result => {
        activityLog?.record({ source: 'desktop', action: 'librarySync', phase: 'finished',
          status: result.failures.length ? 'partial' : 'completed', profileId: result.sourceProfileId,
          detail: 'settings=' + result.updatedKeys + ' · profiles=' + result.synced.length + ' · failed=' + result.failures.length });
        if (!quitting) emit('libraryConfigured', result);
      });
    }
    case 'librarySyncNow': {
      const result = await library.syncNow({ extensionId: args.extensionId });
      activityLog?.record({ source: 'desktop', action: 'librarySync', phase: 'finished',
        status: result.failures.length ? 'partial' : 'completed', profileId: result.sourceProfileId,
        detail: 'settings=' + result.updatedKeys + ' · profiles=' + result.synced.length + ' · failed=' + result.failures.length });
      return result;
    }
    case 'activeExtensions': return library.active(entryFor(args.id).profileId);
    case 'extensionPopup': return library.popup(args.extensionId, entryFor(args.id).profileId, profile => extensionWindow(profile, true));
    case 'extensionStatus': {
      const entry = windows.get(args.id);
      return entry ? library.extensionStatus(entry.profileId) : [];
    }
    case 'bookmarks': return library.bookmarks();
    case 'bookmarkAdd': {
      const entry = entryFor(args.id);
      if (entry.temporaryProfile) throw Error('临时资料无法添加书签。');
      await library.addBookmark(entry.title, entry.url);
      return true;
    }
    case 'bookmarkRemove': return library.removeBookmark(args.bookmarkId);
    case 'browserHistory': return browserHistory.list(args);
    case 'openNpcWebsite': return shell.openExternal('https://www.npctech.site/');
    case 'openExtensionSource': {
      const sources = {
        edge: 'https://microsoftedge.microsoft.com/addons/',
        chrome: 'https://chromewebstore.google.com/',
        greasyfork: 'https://greasyfork.org/zh-CN/scripts',
        openuserjs: 'https://openuserjs.org/',
      };
      if (!Object.hasOwn(sources, args.source)) throw Error('请选择有效的扩展来源。');
      return shell.openExternal(sources[args.source]);
    }
    case 'openAgentGuide':
      return shell.openExternal('https://github.com/npcworkspace-cmyk/TaskMaster-Desktop/blob/main/docs/connect-agent.md');
    case 'profileCreate':
    case 'profileRename':
    case 'profileDefault': {
      if (args.source && (!profiles.get(args.source) || profileChanges.has(args.source))) throw Error('找不到可用的来源 Profile。');
      const profile = action === 'profileCreate' ? await profiles.create(args.name)
        : action === 'profileRename' ? await profiles.rename(args.id, args.name) : await profiles.setDefault(args.id);
      if (action === 'profileCreate' && args.source) {
        try { await library.inherit(args.source, profile.id); }
        catch (error) {
          await library.removeProfile(profile.id);
          await profiles.remove(profile.id);
          throw error;
        }
      }
      emit('state', publicState());
      return profile;
    }
    case 'clearProfileCache': {
      if (!profiles.get(args.id) || !args.id) throw Error('请选择有效的 Profile。');
      if ([...windows.values()].some(entry => entry.profileId === args.id && backgroundOwns(entry.id))) {
        throw Error('此 Profile 正在运行任务，请等任务结束后清除缓存。');
      }
      const profileSession = session.fromPartition(profilePartition(args.id));
      await profileSession.clearCache();
      await profileSession.clearCodeCaches({});
      return { ok: true };
    }
    case 'passwordList':
    case 'passwordSave':
    case 'passwordRead':
    case 'passwordRemove': {
      const { profileId, id } = args;
      if (!profileId || !profiles.get(profileId)) throw Error('请选择有效的 Profile。');
      if (action === 'passwordList') return vault.list(profileId);
      if (action === 'passwordSave') return vault.save(args);
      if (action === 'passwordRead') return vault.read(profileId, id);
      return vault.remove(profileId, id);
    }
    case 'passwordFill': {
      const entry = entryFor(args.id);
      return withWindow(entry, async () => {
        if (activeId !== entry.id || backgroundOwns(entry.id)) throw Error('请先打开对应网页并结束当前任务。');
        const page = entry.view.webContents;
        const credential = await vault.read(entry.profileId, args.passwordId, page.getURL());
        if (!credential) throw Error('当前网站或 Profile 与这条登录资料不匹配。');
        const result = await fillSavedLogin(page, credential);
        if (!result.ok) throw Error('当前页面没有能安全识别的登录表单。');
        return { ok: true };
      });
    }
    case 'toggleCollection': {
      const entry = entryFor(args.id);
      return setProfileMode(entry.profileId, entry.collectionEnabled ? 'realtime' : 'collection');
    }
    case 'onePasswordLogin': {
      const entry = entryFor(args.id);
      return withWindow(entry, () => {
        if (activeId !== entry.id || !pageOrigin(entry.view.webContents.getURL())) throw Error('请先打开需要登录的网站。');
        if (backgroundOwns(entry.id) || entry.finishingVerification) throw Error('请先等当前任务结束。');
        if (entry.privateLogin) return { ready: true };
        stopVerificationObservation(entry);
        entry.privateLogin = true;
        entry.agentPageWait?.abort(Error('此标签正在等待你登录。'));
        entry.agentPageWait = undefined;
        diagnosticInputTabs.add(entry);
        entry.thumbnail = undefined;
        emit('previewCleared', { id: entry.id });
        entry.handoff.request('请在这个标签中登录，再交还给 Agent。');
        const feed = entry.feed;
        entry.feed = undefined;
        void feed?.stop().catch(() => {});
        entry.pageErrors?.stop();
        report(entry, { status: 'waiting', realtimeActive: false });
        return { ready: true };
      });
    }
    case 'manual': {
      const entry = entryFor(args.id);
      if (!entry.privateLogin && entry.handoff.verification?.observation === 'expired') return false;
      return completeVerification(entry);
    }
    case 'surfaceInput': {
      const entry = entryFor(args.id);
      if (['keyDown', 'text'].includes(args.event?.type)) diagnosticInputTabs.add(entry);
      return surfaceInput(entry, args.event);
    }
    case 'openDownload': {
      const download = entryFor(args.id).download;
      if (download) shell.showItemInFolder(download.path);
      return;
    }
    case 'address': return dispatch('act', { id: args.id, type: 'navigate', url: addressUrl(args.input) }, 'human');
    case 'act': return dispatch(action, args, 'human');
    case 'jobs':
    case 'scriptVersions':
    case 'rerunScript':
    case 'stopJob':
    case 'resumeJob':
    case 'status': return dispatch(action, args, 'human');
    default: throw Error('未知软件操作。');
  }
}

function revealHost() {
  if (!host || host.isDestroyed()) return;
  if (host.isMinimized()) host.restore();
  host.show();
  host.focus();
  updateView();
}

function defaultBrowserStatus() {
  const supported = ['win32', 'darwin'].includes(process.platform);
  const isDefault = supported && app.isPackaged && ['http', 'https'].every(protocol =>
    process.platform === 'win32'
      ? app.isDefaultProtocolClient(protocol, process.execPath, ['--open-url'])
      : app.isDefaultProtocolClient(protocol));
  return { supported, isDefault };
}

async function openDefaultBrowserSettings() {
  const state = defaultBrowserStatus();
  if (!state.supported || state.isDefault) return state;
  if (!app.isPackaged) throw Error('请先安装 TaskMaster Desktop，再把它设为默认浏览器。');
  if (process.platform === 'win32') {
    const settings = 'ms-settings:defaultapps';
    await shell.openExternal(settings + '?registeredAppUser=TaskMaster%20Desktop').catch(() => shell.openExternal(settings));
    return { ...state, instruction: '在系统设置中选择 TaskMaster Desktop，再点「设为默认值」。' };
  }
  await shell.openExternal('x-apple.systempreferences:com.apple.Desktop-Settings.extension')
    .catch(() => shell.openExternal('x-apple.systempreferences:'));
  return { ...state, instruction: '在「系统设置 → 桌面与程序坞 → 默认网页浏览器」中选择 TaskMaster Desktop。' };
}

function enqueueSystemLink(raw) {
  const url = systemWebLink(raw);
  if (!url || systemLinks.length >= 32) return false;
  systemLinks.push(url);
  void openSystemLinks();
  return true;
}

async function openSystemLinks() {
  if (!systemLinkReady || openingSystemLinks || quitting) return;
  openingSystemLinks = true;
  try {
    while (systemLinks.length && !quitting) {
      const url = systemLinks.shift();
      revealHost();
      try {
        const tab = await createWindow({ url, profileId: profiles.list().defaultId, waitForLoad: false });
        selectWindow(tab.id);
        emit('focusWindow', { id: tab.id });
      } catch {
        emit('error', '无法在默认 Profile 打开外部链接，请检查 Profile 的网络设置后重试。');
      }
    }
  } finally {
    openingSystemLinks = false;
  }
}

function startTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'app-icon.png'));
  tray = new Tray(icon);
  tray.setToolTip(app.getName());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `打开 ${app.getName()}`, click: revealHost },
    { type: 'separator' },
    { label: '退出并保存断点', click: () => app.quit() }
  ]));
  tray.on('click', revealHost);
}

async function start() {
  activityLog = createActivityLog(dataPath('activity-logs'));
  process.on('uncaughtExceptionMonitor', error => {
    activityLog.record({ source: 'system', action: 'uncaughtException', phase: 'event', status: 'failed',
      code: identifier(error?.code) || identifier(error?.name) || 'uncaught_exception', detail: errorLocation(error) });
  });
  activityLog.record({ source: 'system', action: 'startup', phase: 'started', status: 'started', detail: 'version=' + app.getVersion() });
  await mkdir(app.getPath('userData'), { recursive: true });
  if (isSmoke) {
    const testDownloads = dataPath('test-downloads');
    await mkdir(testDownloads, { recursive: true });
    app.setPath('downloads', testDownloads);
  }
  await serveDemo();
  profiles = await loadProfiles(dataPath('profiles.json'));
  profileProxies = await loadProfileProxies(dataPath('profile-proxies.json'), safeStorage, {
    sessionFor: profileSession, allowLoopback: isSmoke, requestExit: requestProfileExit,
    ...(isSmoke && { exitUrl: 'http://taskmaster-profile-proxy.test/exit-trace' }),
    onStatusChange: () => emit('profiles', publicProfiles()),
  });
  app.on('login', (event, contents, details, authInfo, respond) => {
    const credentials = profileProxies.credentialsFor(contents?.session, details, authInfo);
    if (!credentials) return;
    event.preventDefault();
    respond(credentials.username, credentials.password);
  });
  browserHistory = await loadBrowserHistory(dataPath('browser-history.json'), {
    onWriteError: error => activityLog.record({ source: 'system', action: 'browserHistory.save', phase: 'finished',
      status: 'failed', code: identifier(error?.code) }),
  });
  vault = await loadPasswordVault(dataPath('passwords.json'), safeStorage);
  extensionDebugger = createExtensionDebugger({ ipcMain, tabs: () => windows.values(),
    canControl: entry => windows.get(entry.id) === entry && !entry.closingTab && !entry.privateLogin &&
      !entry.handoff.verification && !backgroundOwns(entry.id),
    run: (entry, command) => withWindow(entry, () => {
      wakeTab(entry);
      return entry.engine.enqueue(command);
    }),
  });
  library = await openBrowserLibrary({ filename: dataPath('browser-library.json'), root: dataPath('extensions'),
    profileSession, isProfileOpen: id => [...windows.values()].some(entry => entry.profileId === id),
    createSettingsWindow: extensionWindow });
  extensionCatalog = createExtensionCatalog(library);
  chromeStore = createChromeStore(library);
  const saved = isSmoke ? undefined : await readJson(dataPath('windows.json'));
  const existing = (saved || []).filter(record => typeof record?.id === 'string' && /^[a-f\d-]{36}$/i.test(record.id));
  await profiles.ensureLegacy(existing);
  Menu.setApplicationMenu(null);
  host = new BrowserWindow({
    width: 1370, height: 900, minWidth: 900, minHeight: 640, show: false, backgroundColor: '#ffffff',
    paintWhenInitiallyHidden: true, icon: path.join(__dirname, 'app-icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false }
  });
  host.on('hide', updateView);
  host.on('minimize', updateView);
  host.on('show', updateView);
  host.on('restore', updateView);
  host.on('close', event => {
    if (!quitting && tray && !tray.isDestroyed()) {
      event.preventDefault();
      host.hide();
    }
  });
  if (!isSmoke) startTray();
  host.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  host.webContents.on('before-input-event', workspaceShortcut);
  host.webContents.on('will-navigate', event => event.preventDefault());
  ipcMain.handle('taskmaster:shell', (event, action, args = {}) => {
    if (event.sender !== host.webContents || event.senderFrame !== host.webContents.mainFrame) {
      throw Error('无效的软件请求。');
    }
    return shellRequest(action, args);
  });
  jobs = new JobManager({ root: dataPath('jobs'), getWindow: id => windows.get(id),
    openFeed: acquireJobFeed, onChange: backgroundChanged, onAction: ({ jobId, windowId, ...step }) => {
      const entry = windows.get(windowId);
      if (entry && privateDiagnosticAction(step.type)) diagnosticInputTabs.add(entry);
      failureDiagnostics.note('job:' + jobId, step);
    } });
  crawlBrowser = new CrawlBrowserPool();
  crawls = new CrawlManager({
    root: dataPath('crawler'), getWindow: id => windows.get(id), onChange: backgroundChanged,
    browserPage: details => crawlBrowser.page(details)
  });
  await host.loadFile(path.join(__dirname, 'index.html'));
  if (!saved) {
    try { await createWindow({ title: '销售报表演示', url: '@demo' }); }
    catch (error) {
      if (error.code !== 'profile_proxy_unavailable') throw error;
      emit('error', error.message);
    }
  }
  else {
    const unavailableProxies = new Set();
    for (const record of existing) {
      const tab = { ...record, profileId: record.profileId || record.id };
      if (tab.closed || unavailableProxies.has(tab.profileId)) { closedTabs.set(tab.id, { ...tab, closed: true }); continue; }
      try { await createWindow({ ...tab, restore: true }); }
      catch (error) {
        if (error.code !== 'profile_proxy_unavailable') throw error;
        unavailableProxies.add(tab.profileId);
        closedTabs.set(tab.id, { ...tab, closed: true });
        emit('error', error.message);
      }
    }
    if (unavailableProxies.size) saveWindows();
  }
  gateway = await startGateway({ dispatch, onClientActivity: recordAgentActivity, onRejected: logRejectedCommand,
    endpointFile: process.env.TASKMASTER_ENDPOINT_FILE || dataPath('endpoint.json') });
  activityLog.record({ source: 'system', action: 'startup', phase: 'finished', status: 'completed' });
  emit('state', publicState());
  systemLinkReady = true;
  void openSystemLinks();
  if (!isSmoke && !backgroundStart) host.show();
  setTimeout(() => refreshPreview(windows.values().next().value), 350);
  previewTimer = setInterval(() => {
    const idleBefore = performance.now() - BACKGROUND_IDLE_MS;
    for (const entry of windows.values()) {
      const page = entry.view.webContents;
      if (entry.id === activeId || entry.lastUsed >= idleBefore || entry.idleThrottled || entry.queuedOperations ||
          entry.pageWaits || entry.downloads || entry.handoff.verification || entry.surfaceLeases || backgroundOwns(entry.id) ||
          !page || page.isDestroyed() || page.isLoadingMainFrame()) continue;
      page.setBackgroundThrottling(true);
      entry.idleThrottled = true;
    }
    if (activeId) return;
    const items = [...windows.values()].filter(entry => !entry.temporaryProfile);
    if (items.length) refreshPreview(items[previewIndex++ % items.length]);
  }, 2200);
  previewTimer.unref();
  if (isSmoke) {
    const { smoke } = require('../test/desktop-smoke.cjs');
    host.showInactive();
    await smoke({ host, windows, dispatch, createWindow, shellRequest, demoBase, demoStats, gateway });
    app.quit();
  }
}
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  activityLog?.record({ source: 'system', action: 'shutdown', phase: 'started', status: 'started' });
  updateSuspendBlocker();
  tray?.destroy();
  userAgentLab.close();
  clearInterval(previewTimer);
  const feedStops = [];
  for (const entry of windows.values()) {
    clearTimeout(entry.activityTimer);
    stopVerificationObservation(entry);
    entry.handoff.close();
    entry.collectionGate.close();
    if (entry.feed) feedStops.push(entry.feed.stop());
    entry.pageErrors?.stop();
  }
  Promise.allSettled([jobs?.close(), crawls?.close(), gateway?.close(), library?.flush({ syncOpen: true }),
    browserHistory?.flush(), stateWrite, ...feedStops]).finally(async () => {
    crawlBrowser?.close();
    demo?.close();
    for (const entry of windows.values()) {
      const page = entry.view.webContents;
      if (page && !page.isDestroyed()) page.close();
      disposeQuietHost(entry);
    }
    for (const auxiliary of quietHosts) if (!auxiliary.isDestroyed()) auxiliary.destroy();
    if (activityLog) {
      activityLog.record({ source: 'system', action: 'shutdown', phase: 'finished', status: 'completed' });
      await Promise.race([activityLog.flush().catch(() => {}), new Promise(resolve => {
        setTimeout(resolve, 1500).unref();
      })]);
    }
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
const systemLinkArg = process.argv.indexOf('--open-url');
const startupLink = systemLinkArg === -1 ? undefined : systemWebLink(process.argv[systemLinkArg + 1]);
if (app.requestSingleInstanceLock({ startupLink })) {
  if (startupLink) enqueueSystemLink(startupLink);
  app.on('open-url', (event, url) => {
    event.preventDefault();
    enqueueSystemLink(url);
  });
  app.on('second-instance', (_event, argv, _workingDirectory, launch) => {
    if (!enqueueSystemLink(launch?.startupLink) && !argv.includes('--background')) revealHost();
  });
  app.whenReady().then(start).catch(async error => {
    activityLog?.record({ source: 'system', action: 'startup', phase: 'finished', status: 'failed',
      code: identifier(error?.code) || 'startup_failed' });
    await activityLog?.flush().catch(() => {});
    console.error(error);
    app.exit(1);
  });
} else app.quit();
