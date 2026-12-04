const { app, BrowserWindow, WebContentsView, Menu, Tray, clipboard, ipcMain, nativeImage, powerSaveBlocker, safeStorage, session, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { readFile, writeFile, mkdir, rename } = require('node:fs/promises');
const path = require('node:path');
const { BrowserEngine } = require('./browser.cjs');
const { JobManager } = require('./jobs.cjs');
const { CrawlManager, crawlSummary } = require('./crawl.cjs');
const { CrawlBrowserPool } = require('./crawl-browser.cjs');
const { captureRegion } = require('./visual.cjs');
const { NetworkJsonTap } = require('./network-json.cjs');
const { agentName, startGateway } = require('./gateway.cjs');
const { runAgent } = require('./agent.cjs');
const { loadProfiles } = require('./profiles.cjs');
const { loadPasswordVault } = require('./password-vault.cjs');
const { fillSavedLogin } = require('./login-fill.cjs');
const { forwardSurfaceInput } = require('./surface-input.cjs');
const { Handoff } = require('./handoff.cjs');
const { addressUrl, navigationFailure, webUrl } = require('./navigation.cjs');
const defaultModel = { endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-flash' };

app.setName('TaskMaster Desktop');
const isSmoke = process.argv.includes('--smoke') && !!process.env.TASKMASTER_DATA_DIR;
if (process.argv.includes('--smoke') && !isSmoke) {
  console.error('Set TASKMASTER_DATA_DIR to an isolated test directory before using --smoke.');
  process.exit(2);
}
if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
const windows = new Map();
const collectionProfiles = new Set();
const agentActivity = new Map();
const demoStats = { crawlerMediaRequests: 0 };
let host, jobs, crawls, crawlBrowser, gateway, demo, demoBase, activeId, layout, previewTimer;
let profiles, vault, tray;
let settings = {};
let stateWrite = Promise.resolve();
let previewIndex = 0;
let quitting = false;
let shellObscured = false;
let suspendBlocker;
const backgroundStart = process.argv.includes('--background');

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
  if (host && !host.isDestroyed()) host.webContents.send('taskmaster:update', { topic, data });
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

function agentConnection(name) {
  const serverName = 'taskmaster';
  if (!app.isPackaged) return { available: false, serverName, message: '请从安装版复制可自动唤醒应用的配置。' };
  const selected = agentName(name);
  const windowsPlatform = process.platform === 'win32';
  const args = [path.join(process.resourcesPath, 'app.asar', 'tools', 'taskmaster.cjs'), 'mcp',
    ...(selected ? ['--agent', selected] : [])];
  const spec = { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } };
  const quote = value => `'${value.replace(/'/g, windowsPlatform ? "''" : "'\\''")}'`;
  const codexCommand = `codex mcp add --env ELECTRON_RUN_AS_NODE=1 ${serverName} -- ${[spec.command, ...args].map(quote).join(' ')}`;
  return { available: true, serverName, spec, codexCommand,
    ...(windowsPlatform ? { launcher: path.join(process.resourcesPath, 'taskmaster.cmd') } : {}) };
}
function saveWindows() {
  const state = [...windows.values()].map(({ id, title, url, profileId, offscreen }) => ({
    id, title, profileId, offscreen, url: url.startsWith(demoBase) ? '@demo' : url
  }));
  stateWrite = stateWrite.catch(() => {}).then(() => saveJson(dataPath('windows.json'), state));
  stateWrite.catch(error => emit('error', error.message));
}
function entryFor(id) {
  const entry = windows.get(id);
  if (!entry) throw Error('找不到浏览器窗口。');
  return entry;
}
function publicWindow(entry) {
  const { id, title, url, profileId, offscreen, batchEnabled, collectionEnabled, collectionRequest, realtimeActive, status, task, manual, download, performance, navigation } = entry;
  return { id, title, url, profileId, profileName: profiles.get(profileId)?.name, batchEnabled, collectionEnabled,
    offscreen, collectionRequest, realtimeActive, verification: entry.handoff.verification, handoffRevision: entry.handoff.revision,
    agentRunning: Boolean(entry.agent), status, task, manual, download, performance, navigation };
}
function report(entry, change = {}) {
  Object.assign(entry, change);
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
function updateView() {
  if (!host || host.isDestroyed()) return;
  const entry = activeId && windows.get(activeId);
  if (!entry || !layout || layout.width < 1 || layout.height < 1 || shellObscured || !host.isVisible() || host.isMinimized()) {
    if (entry) {
      stopScreen(entry);
      parkView(entry);
    }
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
    entry.view.webContents.invalidate();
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
  if (entry.parked) return;
  entry.parked = true;
  entry.engine.presented = false;
  entry.view.setVisible(false);
  const { width, height } = entry.view.getBounds();
  // Background input can briefly show the view. Keep it outside the host's visible area.
  entry.view.setBounds({ x: -width - 1, y: 0, width, height });
  host.contentView.addChildView(entry.view, 0);
  if (entry.surfaceLeases) entry.view.setVisible(true);
}
function useParkedSurface(entry) {
  if (!entry.parked || !host || host.isDestroyed()) return null;
  if (!entry.offscreen && (!host.isVisible() || host.isMinimized())) return null;
  if (!entry.surfaceLeases) {
    if (entry.offscreen) {
      const { width, height } = entry.view.getBounds();
      entry.quietHost ||= new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, frame: false,
        useContentSize: true, enableLargerThanScreen: true, paintWhenInitiallyHidden: true, width, height,
        webPreferences: { sandbox: true, backgroundThrottling: false } });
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
  return (update = true) => {
    entry.surfaceLeases -= 1;
    if (entry.surfaceLeases || entry.view.webContents.isDestroyed()) return;
    entry.view.setVisible(false);
    if (entry.quietLease) {
      entry.quietLease = false;
      entry.quietHost.contentView.removeChildView(entry.view);
      const { width, height } = entry.view.getBounds();
      entry.view.setBounds({ x: -width - 1, y: 0, width, height });
      host.contentView.addChildView(entry.view, 0);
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
  layout = undefined;
  host?.webContents.focus();
  return activeId;
}
async function refreshPreview(entry) {
  const page = entry?.view.webContents;
  if (!page || page.isDestroyed() || !host?.isVisible() || host.isMinimized() || entry.previewing || entry.url === 'about:blank') return;
  if (entry.agent || backgroundOwns(entry.id)) return;
  entry.previewing = true;
  try {
    const image = await entry.engine.preview();
    if (image) {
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

async function loadBrowserPage(entry, url) {
  try {
    await entry.view.webContents.loadURL(url);
    return { ok: true, verified: true };
  } catch (error) {
    const message = navigationFailure(error);
    if (!message) {
      if (entry.navigation?.loading && entry.navigation.url === url) report(entry, { navigation: undefined });
      return { ok: false, verified: false, code: 'navigation_interrupted' };
    }
    if (!entry.navigation?.error) report(entry, { navigation: { url, error: message } });
    return { ok: false, verified: false, code: 'navigation_failed', error: message };
  }
}

async function createWindow({ id = randomUUID(), title = '新标签页', url = 'about:blank', profileId, restore = false, offscreen = false } = {}) {
  const profile = profiles.get(profileId);
  if (!profile) throw Error('找不到此 Profile。');
  if (windows.has(id)) throw Error('此窗口已存在。');
  const destination = url === '@demo' ? demoBase : webUrl(url);
  const view = new WebContentsView({
    webPreferences: {
      partition: profilePartition(profile.id),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: offscreen === true
    }
  });
  view.setBounds({ x: 0, y: 0, width: 1120, height: 690 });
  const entry = {
    id, view, title, profileId: profile.id, url: 'about:blank', engine: new BrowserEngine({ view, id }), offscreen: offscreen === true,
    batchEnabled: collectionProfiles.has(profile.id), collectionEnabled: collectionProfiles.has(profile.id),
    status: 'ready', task: '', manual: false, queue: Promise.resolve(), handoff: new Handoff(), collectionGate: new Handoff()
  };
  entry.engine.nativeSurface = () => useParkedSurface(entry);
  parkView(entry);
  windows.set(id, entry);
  const page = view.webContents;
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
    const url = details.url ?? target;
    report(entry, { navigation: url === 'about:blank' ? undefined : { url, loading: true } });
  });
  page.on('did-fail-load', (_event, _code, reason, url, mainFrame) => {
    if (!mainFrame) return;
    const error = navigationFailure(reason);
    if (error) report(entry, { navigation: { url, error } });
    else if (entry.navigation?.loading && entry.navigation.url === url) report(entry, { navigation: undefined });
  });
  page.setWindowOpenHandler(({ url: target }) => {
    try {
      const id = randomUUID();
      const url = webUrl(target);
      const loaded = createWindow({ id, url, profileId: profile.id, offscreen: entry.offscreen });
      loaded.catch(error => emit('error', error.message));
      const child = windows.get(id);
      if (child) {
        child.navigationReady = Promise.race([loaded, once(child.view.webContents, 'dom-ready',
          { signal: AbortSignal.timeout(1700) })]).catch(() => undefined);
        entry.engine.openedWindow({ id, url });
      }
    } catch {}
    return { action: 'deny' };
  });
  page.on('page-title-updated', (_event, value) => {
    report(entry, { title: page.getURL() === 'about:blank' ? '新标签页' : value || '浏览器窗口' });
    saveWindows();
  });
  const updated = () => { report(entry, { url: page.getURL() || 'about:blank' }); saveWindows(); };
  page.on('did-navigate', updated);
  page.on('did-navigate-in-page', updated);
  page.on('did-finish-load', () => {
    if (entry.navigation?.loading) report(entry, { navigation: undefined });
    updated();
    setTimeout(() => refreshPreview(entry), 180);
  });
  partitionSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const onDownload = (_event, item, contents) => {
    if (contents !== page) return;
    const name = item.getFilename().replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 115).replace(/[ .]+$/, '') || 'download';
    const target = path.join(app.getPath('downloads'), 'TaskMaster', randomUUID().slice(0, 8), name);
    item.setSavePath(target);
    item.once('done', (_finished, state) => {
      if (state === 'completed') report(entry, { download: { name, path: target } });
      else report(entry, { task: '下载未完成' });
    });
  };
  partitionSession.on('will-download', onDownload);
  page.once('destroyed', () => partitionSession.off('will-download', onDownload));
  report(entry);
  if (restore) entry.url = destination;
  const loaded = loadBrowserPage(entry, destination);
  if (!restore) await loaded;
  saveWindows();
  return publicWindow(entry);
}
async function closeWindow(id) {
  const entry = entryFor(id);
  return withWindow(entry, async () => {
    if (entry.agent || backgroundOwns(id)) throw Error('请先停止此窗口正在运行的任务。');
    if (allJobs(id).some(job => job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status))) {
      throw Error('此窗口有可恢复的断点，请先在「后台任务」处理它。');
    }
    if (activeId === id) selectWindow();
    windows.delete(id);
    clearTimeout(entry.activityTimer);
    entry.handoff.close();
    entry.collectionGate.close();
    await entry.feed?.stop();
    host.contentView.removeChildView(entry.view);
    entry.view.webContents.close();
    entry.quietHost?.destroy();
    saveWindows();
    emit('state', publicState());
  });
}
function withWindow(entry, callback) {
  const result = entry.queue.then(callback);
  entry.queue = result.catch(() => {});
  return result;
}
function allJobs(id) {
  return [...(jobs?.list(id) || []), ...(crawls?.summaries(id) || [])]
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
}
function backgroundOwns(id) {
  return jobs?.owns(id) || crawls?.owns(id);
}
function isCrawl(jobId) {
  return crawls?.has(jobId);
}
function updateSuspendBlocker() {
  const working = !quitting && [...windows.values()].some(entry =>
    (entry.agent && !entry.waitingForCollection && !entry.handoff.verification) || backgroundOwns(entry.id));
  if (working && suspendBlocker === undefined) suspendBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!working && suspendBlocker !== undefined) {
    powerSaveBlocker.stop(suspendBlocker);
    suspendBlocker = undefined;
  }
}
function backgroundChanged(job) {
  emit('jobs', allJobs());
  const entry = windows.get(job.windowId);
  if (entry) report(entry);
  if (isCrawl(job.id) && !['running', 'stopping', 'queued'].includes(job.status)) crawlBrowser?.closeJob(job.id);
  updateSuspendBlocker();
}
function publicState() {
  const { profiles: items, defaultId } = publicProfiles();
  return {
    windows: [...windows.values()].map(publicWindow), jobs: allJobs(),
    configured: modelConfigured(), demoUrl: demoBase,
    chromium: process.versions.chrome, activeId, profiles: items, defaultProfileId: defaultId
  };
}
function publicProfiles() {
  const { profiles: items, defaultId } = profiles.list();
  return { defaultId, profiles: items.map(profile => ({ ...profile,
    mode: collectionProfiles.has(profile.id) ? 'collection' : 'realtime' })) };
}

function setProfileMode(id, mode) {
  if (!id || !profiles.get(id) || !['realtime', 'collection'].includes(mode)) throw Error('请选择 Profile 和使用模式。');
  const collecting = mode === 'collection';
  const affected = [...windows.values()].filter(entry => entry.profileId === id);
  if (affected.some(entry => (entry.agent && !entry.waitingForCollection) || backgroundOwns(entry.id))) {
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

async function dispatch(action, args = {}, source = 'external') {
  if (action === 'list') return [...windows.values()].map(publicWindow);
  if (action === 'profiles') return publicProfiles();
  if (action === 'service') return { running: true, visible: host.isVisible() && !host.isMinimized(),
    version: app.getVersion(), browser: 'chromium', chromium: process.versions.chrome };
  if (action === 'open') {
    const url = args.url === undefined ? 'about:blank' : webUrl(args.url);
    const profile = args.newProfile === undefined ? profiles.resolve(args.profile) : await profiles.create(args.newProfile);
    if (!profile) throw Error('找不到此 Profile。');
    if (args.newProfile !== undefined) emit('state', publicState());
    return createWindow({ url, profileId: profile.id, offscreen: true });
  }
  if (action === 'jobs') return allJobs(args.id);
  if (action === 'stopJob') return isCrawl(args.jobId) ? crawls.stop(args.jobId).then(crawlSummary) : jobs.stop(args.jobId);
  const entry = entryFor(args.id);
  if (action === 'status') return { ...publicWindow(entry), jobs: allJobs(args.id) };
  if (action === 'scriptVersions') return jobs.scriptVersions(entry.id);
  if (action === 'requestVerification') {
    const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 400) : '';
    if (args.jobId && !allJobs(entry.id).some(job => job.id === args.jobId)) throw Error('此任务不属于当前窗口。');
    if (args.jobId && backgroundOwns(entry.id)) {
      await dispatch('stopJob', { jobId: args.jobId });
    }
    const state = entry.handoff.request(reason || '需要人工验证', args.jobId);
    report(entry, { status: 'waiting', realtimeActive: false });
    return state;
  }
  if (action === 'waitHandoff') return entry.handoff.wait(args.after, args.timeoutMs, source === 'agent' ? args.signal : undefined);
  if (action === 'requestCollection') {
    const profileName = profiles.get(entry.profileId)?.name || '当前资料';
    const instruction = `请在「${profileName}」的模式滑块上选择「批量采集」。`;
    if (!entry.collectionEnabled) {
      if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 400) throw Error('请简要说明采集范围。');
      if (source === 'agent') {
        entry.waitingForCollection = true;
        updateSuspendBlocker();
      }
      if (!entry.collectionGate.verification) entry.collectionGate.request('批量采集');
      report(entry, { collectionRequest: { reason: args.reason.trim(), instruction, requestedAt: new Date().toISOString() } });
    }
    return { collectionEnabled: entry.collectionEnabled, requested: Boolean(entry.collectionRequest), id: entry.id,
      profileId: entry.profileId, profileName, mode: 'collection', after: entry.collectionGate.revision,
      ...(entry.collectionEnabled ? {} : { instruction }) };
  }
  if (action === 'waitCollection') {
    if (entry.collectionEnabled) {
      if (source === 'agent') { entry.waitingForCollection = false; updateSuspendBlocker(); }
      return { ready: true, collectionEnabled: true, after: entry.collectionGate.revision };
    }
    if (!entry.collectionGate.verification) entry.collectionGate.request('批量采集');
    const pending = await entry.collectionGate.wait(args.after, args.timeoutMs, source === 'agent' ? args.signal : undefined);
    if (pending.ready && !entry.collectionEnabled) return { ready: false, after: entry.collectionGate.revision };
    if (pending.ready && source === 'agent') {
      entry.waitingForCollection = false;
      updateSuspendBlocker();
    }
    return pending;
  }
  if (action === 'crawlRows') return crawls.rows(args);
  if (source === 'external' && LIVE_FEEDBACK.has(action)) markRealtimeActivity(entry);
  if (action === 'submitJob' || action === 'resumeJob' || action === 'rerunScript' || action === 'crawl') {
    return withWindow(entry, async () => {
      if ((entry.agent && source !== 'agent') || entry.manual || backgroundOwns(entry.id)) {
        throw Error('请等当前操作结束，或交回 Agent 控制。');
      }
      if (action === 'crawl' && !entry.collectionEnabled) {
        const purpose = typeof args.project?.purpose === 'string' ? args.project.purpose.slice(0, 250) : '';
        const advisory = await dispatch('requestCollection', { id: entry.id, reason: purpose || 'Agent 请求运行持续采集。请先检查范围，再打开采集模式。' });
        throw Error(advisory.instruction);
      }
      if (action === 'crawl') return crawls.submit(args).then(crawlSummary);
      if (action === 'resumeJob' && isCrawl(args.jobId)) return crawls.resume(args).then(crawlSummary);
      if (action === 'rerunScript') return jobs.rerunScript(args);
      return action === 'submitJob' ? jobs.submit(args) : jobs.resume(args);
    });
  }
  if (action === 'observe') return withWindow(entry, () => entry.engine.observe(args));
  if (action === 'checkActionOutcome' && source === 'agent') {
    return withWindow(entry, () => entry.engine.checkActionOutcome(args.operationId, args.timeoutMs, args.expectedText, args.expectedField));
  }
  if (action === 'find') return withWindow(entry, () => entry.engine.find(args, source === 'agent' ? args.emptyOverviewLimit : undefined));
  if (action === 'extract') return withWindow(entry, () => entry.engine.extract(args));
  if (action === 'wait') return entry.engine.wait(args);
  if (action === 'watch' && source === 'agent') return entry.engine.wait(args, { watch: true, signal: args.signal });
  if (action === 'feed') {
    entry.feed ||= new NetworkJsonTap({ engine: entry.engine });
    return withWindow(entry, () => entry.feed.request(args));
  }
  if (action === 'capture') return withWindow(entry, () => entry.engine.enqueue(async () => {
    const release = useParkedSurface(entry);
    try { return await captureRegion({ engine: entry.engine, options: args }); }
    finally { release?.(); }
  }));
  if (action === 'image' && source === 'agent') return withWindow(entry, () => entry.engine.preview());
  if (action !== 'act' && action !== 'batch') throw Error('未知浏览器指令。');
  return withWindow(entry, async () => {
    if (backgroundOwns(entry.id)) throw Error('当前窗口有后台任务在运行。');
    if (entry.agent && source !== 'agent') throw Error('当前窗口有 Agent 正在操作。');
    if (entry.manual && source !== 'human') throw Error('当前窗口由用户接管。');
    if (entry.handoff.verification && source !== 'human') throw Error('需要人工验证。请等待用户交还，再读取最新页面。');
    if (entry.collectionEnabled && source !== 'human') throw Error('此 Profile 处于批量采集模式，请手动切换到实时看屏后再操作网页。');
    const group = action === 'batch' ? args.steps : [args];
    if (!Array.isArray(group) || group.length !== 1) throw Error('实时控制每次执行一个动作。请先读取当前动作的结果。');
    const act = { ...group[0] };
    if (act.type === 'navigate') act.url = webUrl(act.url);
    const result = source === 'human' && act.type === 'navigate'
      ? { ...await loadBrowserPage(entry, act.url), type: act.type }
      : await entry.engine.act(act);
    if (source !== 'agent') {
      report(entry, { status: result?.ok === false ? 'failed' : 'ready',
        task: result?.error || (typeof result?.feedback === 'string' ? result.feedback : '') });
    }
    return action === 'batch' ? { results: [result] } : result;
  });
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
      return res.end('<meta charset=utf-8><title>渲染样本</title><img src="/sample/media"><main></main><script>setTimeout(() => {const row=document.createElement("p");row.id="generated";row.textContent="Chromium 生成记录 ' +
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
function modelEndpoint(raw) {
  if (!raw) return '';
  const endpoint = new URL(raw);
  if (endpoint.username || endpoint.password || (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))) {
    throw Error('模型服务请使用 HTTPS，或同机 HTTP 地址。');
  }
  return endpoint.href.replace(/\/$/, '');
}
function modelConfigured() {
  return Boolean(settings.endpoint && settings.model &&
    (new URL(settings.endpoint).hostname !== 'api.deepseek.com' || settings.secret));
}
async function agentStart(entry, task) {
  if (entry.agent || backgroundOwns(entry.id) || entry.manual) throw Error('请先结束当前操作。');
  if (typeof task !== 'string' || !task.trim() || task.length > 1200) throw Error('请输入有效指令，最多 1200 个字符。');
  const demo = entry.url === demoBase;
  const configured = modelConfigured();
  if (!demo && !configured) throw Error('请先在「模型设置」填写 API Key。');
  const controller = new AbortController();
  const owned = new Set([entry]);
  let active = entry;
  entry.agent = controller;
  updateSuspendBlocker();
  report(entry, { task, status: 'thinking', performance: undefined });
  try {
    return await runAgent({
      task, signal: controller.signal, demo,
      settings: { ...(configured ? settings : {}), collectionMode: entry.collectionEnabled,
        key: configured && settings.secret ? safeStorage.decryptString(Buffer.from(settings.secret, 'base64')) : '' },
      dispatch: async (action, params) => {
        const result = await dispatch(action, { ...params, id: active.id }, 'agent');
        const next = result?.outcome?.state === 'opened_window' && windows.get(result.openedWindowId);
        if (next && next.profileId === entry.profileId && !next.agent && !next.manual && !backgroundOwns(next.id)) {
          active = next;
          active.agent = controller;
          owned.add(active);
          await next.navigationReady;
          return { ...result, followedWindow: true };
        }
        return result;
      },
      update: change => {
        report(entry, change);
        if (active !== entry) report(active, change);
        updateSuspendBlocker();
      }
    });
  } catch (error) {
    report(entry, { status: entry.manual ? 'manual' : controller.signal.aborted ? 'ready' : 'failed',
      task: entry.manual ? '当前窗口由你操作。' : controller.signal.aborted ? '已停止 Agent' : error.message });
    return { ok: false, error: error.message };
  } finally {
    for (const window of owned) {
      if (window.agent !== controller) continue;
      window.agent = undefined;
      window.waitingForCollection = false;
      report(window);
    }
    updateSuspendBlocker();
  }
}
async function surfaceInput(entry, input) {
  if (!entry.offscreen || !entry.screenLease || activeId !== entry.id || shellObscured ||
      !host.isVisible() || host.isMinimized()) return false;
  return forwardSurfaceInput(entry.engine, entry.view.getBounds(), input);
}

async function toggleManual(entry) {
  if (backgroundOwns(entry.id)) throw Error('请先停止该窗口的后台任务。');
  if (!entry.manual && !entry.handoff.verification) {
    entry.agent?.abort();
    report(entry, { manual: true, status: 'manual' });
  } else {
    const pendingJobId = entry.handoff.verification?.jobId;
    report(entry, { manual: false, status: 'ready' });
    let resumedJobId, resumeError;
    if (pendingJobId) {
      try {
        const job = await dispatch('resumeJob', { id: entry.id, jobId: pendingJobId }, entry.agent ? 'agent' : 'human');
        resumedJobId = job.id;
      } catch (error) { resumeError = error.message; }
    }
    entry.handoff.complete({ ...(resumedJobId ? { resumedJobId } : {}), ...(resumeError ? { resumeError } : {}) });
    report(entry, resumeError ? { status: 'waiting', task: resumeError } : {});
  }
  if (activeId === entry.id) {
    updateView();
    if (entry.manual && !entry.offscreen && !shellObscured) entry.view.webContents.focus();
    else host.webContents.focus();
  }
  return entry.manual;
}
async function shellRequest(action, args) {
  switch (action) {
    case 'init': return publicState();
    case 'agentConnection': return agentConnection(args.name);
    case 'agentConnections': return listAgentActivity();
    case 'copyAgentConnection': {
      const connection = agentConnection(args.name);
      if (!connection.available) throw Error(connection.message);
      if (args.format === 'mcp') clipboard.writeText(JSON.stringify({ mcpServers: { [connection.serverName]: connection.spec } }, null, 2));
      else if (args.format === 'codex') clipboard.writeText(connection.codexCommand);
      else throw Error('请选择要复制的 Agent 配置。');
      return true;
    }
    case 'new': return createWindow(args);
    case 'closeWindow': return closeWindow(args.id);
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
    case 'profileMode': return setProfileMode(args.id, args.mode);
    case 'profileCreate':
    case 'profileRename':
    case 'profileDefault': {
      const profile = action === 'profileCreate' ? await profiles.create(args.name)
        : action === 'profileRename' ? await profiles.rename(args.id, args.name) : await profiles.setDefault(args.id);
      emit('state', publicState());
      return profile;
    }
    case 'clearProfileCache': {
      if (!profiles.get(args.id) || !args.id) throw Error('请选择有效的 Profile。');
      if ([...windows.values()].some(entry => entry.profileId === args.id && (entry.agent || backgroundOwns(entry.id)))) {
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
        if (activeId !== entry.id || entry.agent || backgroundOwns(entry.id)) throw Error('请先打开对应网页并结束当前任务。');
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
    case 'manual': return toggleManual(entryFor(args.id));
    case 'agent': return agentStart(entryFor(args.id), args.task);
    case 'surfaceInput': return surfaceInput(entryFor(args.id), args.event);
    case 'abort': entryFor(args.id).agent?.abort(); return;
    case 'settings': return { endpoint: settings.endpoint || defaultModel.endpoint,
      model: settings.model || defaultModel.model, hasKey: Boolean(settings.secret) };
    case 'saveSettings': {
      const endpoint = modelEndpoint(String(args.endpoint || '').trim());
      const model = String(args.model || '').trim().slice(0, 200);
      if (Boolean(endpoint) !== Boolean(model)) throw Error('请同时填写模型地址和模型名称。');
      const key = String(args.key || '').trim();
      if (key && !safeStorage.isEncryptionAvailable()) throw Error('系统密钥加密不可用。');
      const secret = key ? safeStorage.encryptString(key).toString('base64')
        : endpoint === settings.endpoint ? settings.secret : undefined;
      if (endpoint && new URL(endpoint).hostname === 'api.deepseek.com' && !secret) throw Error('请填写 DeepSeek API Key。');
      const next = { endpoint, model, secret: endpoint ? secret : undefined };
      await saveJson(dataPath('settings.json'), next);
      settings = next;
      emit('state', publicState());
      return;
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
  await mkdir(app.getPath('userData'), { recursive: true });
  if (isSmoke) {
    const testDownloads = dataPath('test-downloads');
    await mkdir(testDownloads, { recursive: true });
    app.setPath('downloads', testDownloads);
  }
  await serveDemo();
  settings = await readJson(dataPath('settings.json'), {});
  profiles = await loadProfiles(dataPath('profiles.json'));
  vault = await loadPasswordVault(dataPath('passwords.json'), safeStorage);
  const saved = isSmoke ? [] : await readJson(dataPath('windows.json'), []);
  const existing = saved.filter(record => typeof record?.id === 'string' && /^[a-f\d-]{36}$/i.test(record.id));
  await profiles.ensureLegacy(existing);
  Menu.setApplicationMenu(null);
  host = new BrowserWindow({
    width: 1370, height: 900, minWidth: 900, minHeight: 640, show: false, backgroundColor: '#08090c',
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
  host.webContents.on('will-navigate', event => event.preventDefault());
  ipcMain.handle('taskmaster:shell', (event, action, args = {}) => {
    if (event.sender !== host.webContents || event.senderFrame !== host.webContents.mainFrame) {
      throw Error('无效的软件请求。');
    }
    return shellRequest(action, args);
  });
  jobs = new JobManager({ root: dataPath('jobs'), getWindow: id => windows.get(id), onChange: backgroundChanged });
  crawlBrowser = new CrawlBrowserPool();
  crawls = new CrawlManager({
    root: dataPath('crawler'), getWindow: id => windows.get(id), onChange: backgroundChanged,
    browserPage: details => crawlBrowser.page(details)
  });
  await host.loadFile(path.join(__dirname, 'index.html'));
  if (!existing.length) await createWindow({ title: '销售报表演示', url: '@demo' });
  else await Promise.all(existing.map(record => createWindow({ ...record, profileId: record.profileId || record.id, restore: true })));
  gateway = await startGateway({ dispatch, onClientActivity: recordAgentActivity,
    endpointFile: process.env.TASKMASTER_ENDPOINT_FILE || dataPath('endpoint.json') });
  emit('state', publicState());
  if (!isSmoke && !backgroundStart) host.show();
  setTimeout(() => refreshPreview(windows.values().next().value), 350);
  previewTimer = setInterval(() => {
    if (activeId) return;
    const items = [...windows.values()];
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
  updateSuspendBlocker();
  tray?.destroy();
  clearInterval(previewTimer);
  const feedStops = [];
  for (const entry of windows.values()) {
    entry.agent?.abort();
    clearTimeout(entry.activityTimer);
    entry.handoff.close();
    entry.collectionGate.close();
    if (entry.feed) feedStops.push(entry.feed.stop());
  }
  Promise.allSettled([jobs?.close(), crawls?.close(), gateway?.close(), stateWrite, ...feedStops]).finally(() => {
    crawlBrowser?.close();
    demo?.close();
    for (const entry of windows.values()) {
      if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
      entry.quietHost?.destroy();
    }
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes('--background')) revealHost();
  });
  app.whenReady().then(start).catch(error => { console.error(error); app.exit(1); });
} else app.quit();
