const { app, BrowserWindow, WebContentsView, Menu, ipcMain, nativeImage, safeStorage, shell } = require('electron');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { readFile, writeFile, mkdir, rename } = require('node:fs/promises');
const path = require('node:path');
const { BrowserEngine } = require('./browser.cjs');
const { JobManager } = require('./jobs.cjs');
const { CrawlManager, crawlSummary } = require('./crawl.cjs');
const { CrawlBrowserPool } = require('./crawl-browser.cjs');
const { captureRegion } = require('./visual.cjs');
const { NetworkJsonTap } = require('./network-json.cjs');
const { startGateway } = require('./gateway.cjs');
const { runAgent } = require('./agent.cjs');

app.setName('TaskMaster Desktop');
const isSmoke = process.argv.includes('--smoke') && !!process.env.TASKMASTER_DATA_DIR;
if (process.argv.includes('--smoke') && !isSmoke) {
  console.error('Set TASKMASTER_DATA_DIR to an isolated test directory before using --smoke.');
  process.exit(2);
}
if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
const windows = new Map();
const demoStats = { crawlerMediaRequests: 0 };
let host, jobs, crawls, crawlBrowser, gateway, demo, demoBase, activeId, layout, previewTimer;
let settings = {};
let stateWrite = Promise.resolve();
let previewIndex = 0;
let quitting = false;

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
function saveWindows() {
  const state = [...windows.values()].map(({ id, title, url }) => ({
    id, title, url: url.startsWith(demoBase) ? '@demo' : url
  }));
  stateWrite = stateWrite.catch(() => {}).then(() => saveJson(dataPath('windows.json'), state));
  stateWrite.catch(error => emit('error', error.message));
}
function webUrl(raw) {
  if (raw === 'about:blank') return raw;
  const input = String(raw || '').trim();
  const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(input) ? input : 'https://' + input);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('请输入 HTTP 或 HTTPS 地址。');
  return url.href;
}
function entryFor(id) {
  const entry = windows.get(id);
  if (!entry) throw Error('找不到浏览器窗口。');
  return entry;
}
function publicWindow(entry) {
  const { id, title, url, batchEnabled, status, task, manual, download, performance } = entry;
  return { id, title, url, batchEnabled, status, task, manual, download, performance };
}
function report(entry, change = {}) {
  Object.assign(entry, change);
  emit('window', publicWindow(entry));
}
function updateView() {
  if (!host || host.isDestroyed()) return;
  const entry = activeId && windows.get(activeId);
  if (!entry || !layout || layout.width < 1 || layout.height < 1) return;
  const { width, height } = host.getContentBounds();
  const x = Math.max(0, Math.min(width, Math.round(layout.x)));
  const y = Math.max(0, Math.min(height, Math.round(layout.y)));
  entry.view.setBounds({
    x, y, width: Math.max(0, Math.min(width - x, Math.round(layout.width))),
    height: Math.max(0, Math.min(height - y, Math.round(layout.height)))
  });
  host.contentView.addChildView(entry.view);
  entry.parked = false;
  entry.engine.presented = true;
  entry.view.setVisible(true);
}
function parkView(entry) {
  entry.parked = true;
  entry.engine.presented = false;
  entry.view.setVisible(Boolean(entry.surfaceLeases));
  host.contentView.removeChildView(entry.view);
  host.contentView.addChildView(entry.view, 0);
}
function useParkedSurface(entry) {
  if (!entry.parked || activeId === entry.id || !host?.isVisible() || host.isMinimized()) return null;
  entry.surfaceLeases = (entry.surfaceLeases || 0) + 1;
  entry.view.setVisible(true);
  return () => {
    entry.surfaceLeases -= 1;
    if (!entry.surfaceLeases && entry.parked && activeId !== entry.id && !entry.view.webContents.isDestroyed()) {
      entry.view.setVisible(false);
    }
  };
}
function selectWindow(id) {
  if (activeId) {
    const previous = windows.get(activeId);
    if (previous) {
      parkView(previous);
      setImmediate(() => refreshPreview(previous));
    }
  }
  activeId = id ? entryFor(id).id : undefined;
  layout = undefined;
  return activeId;
}
async function refreshPreview(entry) {
  if (!entry || entry.previewing || entry.url === 'about:blank' || entry.view.webContents.isDestroyed()) return;
  if (entry.agent || backgroundOwns(entry.id)) return;
  entry.previewing = true;
  const release = useParkedSurface(entry);
  try {
    if (release) {
      await new Promise(resolve => setTimeout(resolve, 35));
    }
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
    release?.();
    entry.previewing = false;
  }
}
async function createWindow({ id = randomUUID(), title = '新浏览器窗口', url = 'about:blank' } = {}) {
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:taskmaster-' + id,
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  });
  view.setBounds({ x: 0, y: 0, width: 1120, height: 690 });
  const entry = {
    id, view, title, url: 'about:blank', engine: new BrowserEngine({ view, id }), batchEnabled: false,
    status: 'ready', task: '', manual: false, queue: Promise.resolve()
  };
  entry.engine.nativeSurface = () => useParkedSurface(entry);
  parkView(entry);
  windows.set(id, entry);
  const page = view.webContents;
  const onNavigation = (_event, target) => {
    try { webUrl(typeof target === 'string' ? target : target.url); }
    catch { _event.preventDefault(); }
  };
  page.on('will-navigate', onNavigation);
  page.on('will-redirect', onNavigation);
  page.setWindowOpenHandler(({ url: target }) => {
    try { createWindow({ url: webUrl(target) }).catch(error => emit('error', error.message)); }
    catch {}
    return { action: 'deny' };
  });
  page.on('page-title-updated', (_event, value) => { report(entry, { title: value || '浏览器窗口' }); saveWindows(); });
  const updated = () => { report(entry, { url: page.getURL() || 'about:blank' }); saveWindows(); };
  page.on('did-navigate', updated);
  page.on('did-navigate-in-page', updated);
  page.on('did-finish-load', () => { updated(); setTimeout(() => refreshPreview(entry), 180); });
  page.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  page.session.on('will-download', (_event, item, contents) => {
    if (contents !== page) return;
    const name = item.getFilename().replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 115).replace(/[ .]+$/, '') || 'download';
    const target = path.join(app.getPath('downloads'), 'TaskMaster', randomUUID().slice(0, 8), name);
    item.setSavePath(target);
    item.once('done', (_finished, state) => {
      if (state === 'completed') report(entry, { download: { name, path: target } });
      else report(entry, { task: '下载未完成' });
    });
  });
  report(entry);
  if (url !== 'about:blank') {
    try { await page.loadURL(url === '@demo' ? demoBase : webUrl(url)); }
    catch (error) { report(entry, { task: error.message, status: 'failed' }); }
  }
  saveWindows();
  return publicWindow(entry);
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
function backgroundChanged(job) {
  emit('jobs', allJobs());
  const entry = windows.get(job.windowId);
  if (entry) report(entry);
  if (isCrawl(job.id) && !['running', 'stopping', 'queued'].includes(job.status)) crawlBrowser?.closeJob(job.id);
}
function publicState() {
  return {
    windows: [...windows.values()].map(publicWindow), jobs: allJobs(),
    configured: Boolean(settings.endpoint && settings.model), demoUrl: demoBase,
    chromium: process.versions.chrome, activeId
  };
}
async function dispatch(action, args = {}, source = 'external') {
  if (action === 'list') return [...windows.values()].map(publicWindow);
  if (action === 'jobs') return allJobs(args.id);
  if (action === 'stopJob') return isCrawl(args.jobId) ? crawls.stop(args.jobId).then(crawlSummary) : jobs.stop(args.jobId);
  const entry = entryFor(args.id);
  if (action === 'status') return { ...publicWindow(entry), jobs: allJobs(args.id) };
  if (action === 'crawlRows') return crawls.rows(args);
  if (action === 'submitJob' || action === 'resumeJob' || action === 'crawl') {
    return withWindow(entry, () => {
      if ((entry.agent && source !== 'agent') || entry.manual || backgroundOwns(entry.id)) {
        throw Error('请等当前操作结束，或交回 Agent 控制。');
      }
      if (action === 'crawl') return crawls.submit(args).then(crawlSummary);
      if (action === 'resumeJob' && isCrawl(args.jobId)) return crawls.resume(args).then(crawlSummary);
      return action === 'submitJob' ? jobs.submit(args) : jobs.resume(args);
    });
  }
  if (action === 'observe') return withWindow(entry, () => entry.engine.observe(args));
  if (action === 'find') return withWindow(entry, () => entry.engine.find(args));
  if (action === 'extract') return withWindow(entry, () => entry.engine.extract(args));
  if (action === 'wait') return entry.engine.wait(args);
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
    const group = action === 'batch' ? args.steps : [args];
    if (!Array.isArray(group) || !group.length || group.length > 8) throw Error('每组允许 1 到 8 条短动作。');
    const results = [];
    for (const step of group) {
      const act = { ...step };
      if (act.type === 'navigate') act.url = webUrl(act.url);
      const result = await entry.engine.act(act);
      results.push(result);
      if (result.ok === false || result.verified === false) break;
    }
    if (source !== 'agent') {
      const result = results.at(-1);
      report(entry, { status: result?.ok === false ? 'failed' : 'ready',
        task: result?.error || (typeof result?.feedback === 'string' ? result.feedback : '') });
    }
    return action === 'batch' ? { results } : results[0];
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
async function agentStart(entry, task) {
  if (entry.agent || backgroundOwns(entry.id) || entry.manual) throw Error('请先结束当前操作。');
  if (typeof task !== 'string' || !task.trim() || task.length > 1200) throw Error('请输入有效指令，最多 1200 个字符。');
  const controller = new AbortController();
  entry.agent = controller;
  report(entry, { task, status: 'thinking', performance: undefined });
  try {
    return await runAgent({
      task, signal: controller.signal, demo: entry.url === demoBase,
      settings: { ...settings, key: settings.secret ? safeStorage.decryptString(Buffer.from(settings.secret, 'base64')) : '' },
      dispatch: (action, params) => dispatch(action, { ...params, id: entry.id }, 'agent'),
      update: change => report(entry, change)
    });
  } catch (error) {
    report(entry, { status: entry.manual ? 'manual' : controller.signal.aborted ? 'ready' : 'failed',
      task: entry.manual ? '当前窗口由你操作。' : controller.signal.aborted ? '已停止 Agent' : error.message });
    return { ok: false, error: error.message };
  } finally { entry.agent = undefined; }
}
async function shellRequest(action, args) {
  switch (action) {
    case 'init': return publicState();
    case 'new': return createWindow(args);
    case 'select': return selectWindow(args.id);
    case 'layout':
      if (activeId !== args.id) return;
      layout = args; updateView(); return;
    case 'obscure': {
      const entry = windows.get(activeId);
      if (entry && args.hidden) { entry.engine.presented = false; entry.view.setVisible(false); }
      else updateView();
      return;
    }
    case 'toggleBatch': {
      const entry = entryFor(args.id);
      report(entry, { batchEnabled: !entry.batchEnabled });
      return entry.batchEnabled;
    }
    case 'manual': {
      const entry = entryFor(args.id);
      if (backgroundOwns(args.id)) throw Error('请先停止该窗口的后台任务。');
      if (!entry.manual) entry.agent?.abort();
      report(entry, { manual: !entry.manual, status: entry.manual ? 'ready' : 'manual' });
      return entry.manual;
    }
    case 'agent': return agentStart(entryFor(args.id), args.task);
    case 'abort': entryFor(args.id).agent?.abort(); return;
    case 'settings': return { endpoint: settings.endpoint || '', model: settings.model || '', hasKey: Boolean(settings.secret) };
    case 'saveSettings': {
      const endpoint = modelEndpoint(String(args.endpoint || '').trim());
      const model = String(args.model || '').trim().slice(0, 200);
      if (Boolean(endpoint) !== Boolean(model)) throw Error('请同时填写模型地址和模型名称。');
      if (args.key && !safeStorage.isEncryptionAvailable()) throw Error('系统密钥加密不可用。');
      const secret = args.key ? safeStorage.encryptString(String(args.key)).toString('base64')
        : endpoint === settings.endpoint ? settings.secret : undefined;
      settings = { endpoint, model, secret: endpoint ? secret : undefined };
      await saveJson(dataPath('settings.json'), settings);
      emit('state', publicState());
      return;
    }
    case 'openDownload': {
      const download = entryFor(args.id).download;
      if (download) shell.showItemInFolder(download.path);
      return;
    }
    case 'act': return dispatch(action, args, 'human');
    case 'jobs':
    case 'stopJob':
    case 'resumeJob':
    case 'status': return dispatch(action, args, 'human');
    default: throw Error('未知软件操作。');
  }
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
  Menu.setApplicationMenu(null);
  host = new BrowserWindow({
    width: 1370, height: 900, minWidth: 900, minHeight: 640, show: false, backgroundColor: '#f3f5f8',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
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
  const existing = isSmoke ? [] : await readJson(dataPath('windows.json'), []);
  if (!existing.length) await createWindow({ title: '销售报表演示', url: '@demo' });
  else for (const record of existing) {
    if (typeof record.id === 'string' && /^[a-f\d-]{36}$/i.test(record.id)) await createWindow(record);
  }
  gateway = await startGateway({ dispatch,
    endpointFile: process.env.TASKMASTER_ENDPOINT_FILE || dataPath('endpoint.json') });
  emit('state', publicState());
  if (!isSmoke) host.show();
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
  clearInterval(previewTimer);
  const feedStops = [];
  for (const entry of windows.values()) {
    entry.agent?.abort();
    if (entry.feed) feedStops.push(entry.feed.stop());
  }
  Promise.allSettled([jobs?.close(), crawls?.close(), gateway?.close(), stateWrite, ...feedStops]).finally(() => {
    crawlBrowser?.close();
    demo?.close();
    for (const entry of windows.values()) if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
    app.quit();
  });
});
app.on('window-all-closed', () => app.quit());
app.whenReady().then(start).catch(error => { console.error(error); app.exit(1); });
