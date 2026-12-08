'use strict';

const {
  app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain,
  nativeImage, powerMonitor, powerSaveBlocker, safeStorage, screen, shell,
} = require('electron');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { readFile, mkdir, rm } = require('node:fs/promises');
const path = require('node:path');
const { freemem, totalmem } = require('node:os');

const { BrowserEngine } = require('./browser.cjs');
const { JobManager } = require('./jobs.cjs');
const { CrawlManager, crawlSummary } = require('./crawl.cjs');
const { ChromeCrawlBrowserPool } = require('./crawl-chrome.cjs');
const { runAuthenticatedFanout, runMultiProfileFanout, FanoutJobManager, MAX_BG_URLS, MAX_BG_PROFILES } = require('./fanout.cjs');
const { applyResourcePolicy } = require('./crawl-speed.cjs');
const { captureRegion } = require('./visual.cjs');
const { NetworkJsonTap } = require('./network-json.cjs');
const { PageErrorTap } = require('./page-errors.cjs');
const { startGateway } = require('./gateway.cjs');
const { loadProfiles } = require('./profiles.cjs');
const { loadProfileCredentials, generateTotp, normalizeOrigin, originMatchScore, fillLoginFieldsInDocument } = require('./profile-credentials.cjs');
const { openSiteSkills, buildSampleSkillTemplate } = require('./site-skills.cjs');
const { writeJson } = require('./profile-data.cjs');
const { loadProfileProxies, parseStaticProxyLines } = require('./profile-proxies.cjs');
const { probeBridgeExit } = require('./proxy-bridge.cjs');
const { locateChrome } = require('./chrome-locator.cjs');
const { NativeChromeProvider } = require('./chrome-runtime.cjs');
const { BitBrowserProvider, detectLocalBitBrowserConfig, isBitBuiltinUrl } = require('./bitbrowser-provider.cjs');
const { buildCodexTomlBlock, inspectAgentClients, installAgentClientConfig } = require('./agent-config-installer.cjs');
const { FloatingMacroHud } = require('./floating-hud.cjs');
const { scanInstalledBitKernels, buildKernelDiagnosisReport, runTenPointCdpProbe } = require('./cdp-compat-probe.cjs');
const { PasswordCsvImportManager, wipeAndUnlink } = require('./password-csv-import.cjs');
const { checkProfileSessions, clearSingleSiteData } = require('./session-watchdog.cjs');
const { MacroRecorderManager } = require('./macro-recorder.cjs');
const { createTemporaryProfiles } = require('./temporary-profiles.cjs');
const { createAgentProfileLeases, PROFILE_LEASE_ACTIONS } = require('./agent-profile-leases.cjs');
const { validFormBatch } = require('./form-batch.cjs');
const { createNavigationAdmission, loadWithinDeadline } = require('./navigation-admission.cjs');
const { Handoff } = require('./handoff.cjs');
const { MAX_VERIFICATION_WATCH_MS, validVerificationWatch, observeVerification, startVerificationWatch } = require('./verification-watch.cjs');
const { addressUrl, navigationFailure, webUrl } = require('./navigation.cjs');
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

const BIT_PREFIX = 'bit:';
const ASSET_DIET_PATTERNS = ['*.mp4', '*.webm', '*.mov', '*.avi', '*.m3u8', '*.woff2', '*.woff', '*.ttf', '*.otf'];
const AGENT_WRITE_LEASE_MS = 2400;
const TAB_CLOSE_TIMEOUT_MS = 4000;
const LIVE_FEEDBACK = new Set(['observe', 'find', 'extract', 'wait', 'capture', 'act', 'batch']);
const mib = 1024 ** 2;
const externalTabLimit = Math.min(64, Math.max(20, Math.floor(totalmem() / (420 * mib))));
const profileTabLimit = Math.min(32, externalTabLimit);

const windows = new Map();          // windowId -> entry
const targetToWindow = new Map();   // cdp targetId -> entry
const closedTabs = new Map();
const profileChanges = new Set();
const jobWaiters = new Map();
const collectionProfiles = new Set();
const agentActivity = new Map();
const taskTouchedBitProfiles = new Map(); // `${sessionId}:${taskId || ''}` -> Set<rawBitId>
const liveFeed = [];                      // bounded ring buffer (max 500) for real-time action tab
const MAX_LIVE_FEED = 500;
const demoStats = { crawlerMediaRequests: 0 };
const failureDiagnostics = createFailureDiagnostics();
const diagnosticInputTabs = new WeakSet();
const wiredConnections = new WeakSet();
const agentProfileLeases = createAgentProfileLeases();
const navigationAdmission = createNavigationAdmission();

let host, jobs, crawls, fanoutJobs, crawlBrowser, gateway, demo, demoBase, tray, floatingHud;
let profiles, profileProxies, profileCredentials, siteSkills, library, extensionCatalog, chromeStore, activityLog;
let chromeProvider, bitBrowser, macroRecorder;
let bitProfiles = [];
let bitReachable = false;
let bitConfig = { enabled: false, baseUrl: 'http://127.0.0.1:54345', hasToken: false, maxConcurrentWindows: 8, keepOpenIds: [], keepOpenGroups: [] };
let appSettings = { customChromePath: '', defaultLaunchMode: 'behind', copilotOverlay: false, allowAgentReadSecrets: true, siteSkillAutoApply: true };
const sessionVisitedHosts = new Map(); // sessionId -> Set<hostname>

function recordSessionHost(sessionId, rawUrl) {
  if (!sessionId || typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) return;
  let host = '';
  try { host = new URL(rawUrl).hostname.toLowerCase(); } catch { return; }
  if (!host) return;
  let set = sessionVisitedHosts.get(sessionId);
  if (!set) {
    set = new Set();
    sessionVisitedHosts.set(sessionId, set);
    while (sessionVisitedHosts.size > 64) sessionVisitedHosts.delete(sessionVisitedHosts.keys().next().value);
  }
  set.add(host);
  if (set.size > 128) set.delete(set.values().next().value);
}

const MULTI_LABEL_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.cn', 'net.cn', 'org.cn', 'gov.cn',
  'com.au', 'net.au', 'org.au', 'co.jp', 'ne.jp', 'or.jp', 'com.br', 'com.hk',
  'com.tw', 'org.tw', 'co.kr', 'co.in', 'com.sg', 'com.my', 'co.nz', 'com.mx',
]);

function registrableSiteForHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const last2 = parts.slice(-2).join('.');
  if (MULTI_LABEL_TLDS.has(last2) && parts.length >= 3) return parts.slice(-3).join('.');
  return last2;
}

function isFrameOriginAuthorizedForCredential(frameUrl, credOrigin) {
  if (!frameUrl || !credOrigin) return false;
  let fUrl, cUrl;
  try {
    fUrl = new URL(frameUrl);
    cUrl = new URL(/^https?:\/\//i.test(credOrigin) ? credOrigin : `https://${credOrigin}`);
  } catch { return false; }
  if (!['http:', 'https:'].includes(fUrl.protocol) || !['http:', 'https:'].includes(cUrl.protocol)) return false;
  if (fUrl.origin === cUrl.origin) return true;
  const fh = fUrl.hostname.toLowerCase();
  const ch = cUrl.hostname.toLowerCase();
  if (fh === 'localhost' || ch === 'localhost' || /^[\d.]+$/.test(fh) || /^[\d.]+$/.test(ch) || fh.includes(':') || ch.includes(':')) {
    return false;
  }
  return registrableSiteForHost(fh) === registrableSiteForHost(ch);
}

function collectVisitedHostsForSession(sessionId, authorizedWindowId) {
  const hosts = new Set(sessionVisitedHosts.get(sessionId) || []);
  for (const win of windows.values()) {
    const owned = !sessionId || win.taskScope?.sessionId === sessionId || (authorizedWindowId && win.id === authorizedWindowId);
    if (!owned) continue;
    const liveUrl = win.view?.webContents?.getURL?.() || win.url || '';
    if (/^https?:\/\//i.test(liveUrl)) {
      try { hosts.add(new URL(liveUrl).hostname.toLowerCase()); } catch {}
    }
  }
  return hosts;
}
let chromeDetection = { available: false, selected: null, candidates: [] };
const passwordCsvImporter = new PasswordCsvImportManager();
let cleaning, suspendBlocker;
let stateWrite = Promise.resolve();
let quitting = false;
const backgroundStart = process.argv.includes('--background');

// Ephemeral incognito temporary profile leases backed by NativeChromeProvider BrowserContexts.
const temporaryProfiles = createTemporaryProfiles(partition => ({
  partition,
  async closeAllConnections() {},
  async clearData() { await chromeProvider?.releaseEphemeralContext(partition); },
  async clearAuthCache() {},
}));

function dataPath(name) { return path.join(app.getPath('userData'), name); }
function isBitProfileId(id) { return typeof id === 'string' && id.startsWith(BIT_PREFIX); }
function rawBitId(id) { return isBitProfileId(id) ? id.slice(BIT_PREFIX.length) : id; }
function setBitProfileRunning(rawId, running) {
  if (!rawId) return;
  const clean = rawBitId(rawId);
  const bp = bitProfiles.find(item => item.id === clean);
  if (bp) bp.running = Boolean(running);
}

async function readJson(filename, fallback) {
  try { return JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function saveJson(filename, data) {
  await writeJson(filename, data);
}

function encryptSecret(plain) {
  if (!plain) return '';
  try {
    if (safeStorage?.isEncryptionAvailable?.()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64');
    }
  } catch {}
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64');
}

function decryptSecret(stored) {
  if (!stored || typeof stored !== 'string') return '';
  try {
    if (stored.startsWith('enc:') && safeStorage?.isEncryptionAvailable?.()) {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
    }
    if (stored.startsWith('b64:')) {
      return Buffer.from(stored.slice(4), 'base64').toString('utf8');
    }
  } catch {}
  return '';
}

function emit(topic, data) {
  if (topic === 'error') {
    activityLog?.record({ source: 'system', action: 'error', phase: 'event', status: 'failed', code: 'desktop_error' });
  }
  if (host && !host.isDestroyed()) host.webContents.send('taskmaster:update', { topic, data });
}

function getWorkAreaForHost() {
  try {
    const display = host && !host.isDestroyed()
      ? screen.getDisplayMatching(host.getBounds())
      : screen.getPrimaryDisplay();
    const wa = display.workArea;
    return { x: wa.x, y: wa.y, left: wa.x, top: wa.y, width: wa.width, height: wa.height, scaleFactor: display.scaleFactor || 1 };
  } catch {
    return { x: 0, y: 0, left: 0, top: 0, width: 1440, height: 900, scaleFactor: 1 };
  }
}

function getManagerBoundsForChrome() {
  try {
    if (host && !host.isDestroyed()) {
      const b = host.getBounds();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    }
  } catch {}
  return null;
}

function findProfileMeta(profileId) {
  if (isBitProfileId(profileId)) {
    const raw = rawBitId(profileId);
    const bit = bitProfiles.find(p => p.id === raw);
    if (bit) return { ...bit, id: profileId, rawBitId: raw, provider: 'bitbrowser' };
    return { id: profileId, rawBitId: raw, name: `比特 ${raw.slice(0, 8)}`, provider: 'bitbrowser' };
  }
  const local = profiles?.get(profileId);
  return local ? { ...local, provider: 'chrome' } : null;
}

function resolveAnyProfile(value) {
  if (value === undefined || value === null || value === '') {
    const def = profiles.get();
    return def ? { ...def, provider: 'chrome' } : null;
  }
  if (typeof value === 'string' && isBitProfileId(value)) {
    const raw = rawBitId(value);
    const bit = bitProfiles.find(p => p.id === raw);
    if (!bit) return { id: value, rawBitId: raw, name: `比特 ${raw.slice(0, 8)}`, provider: 'bitbrowser' };
    return { ...bit, id: value, rawBitId: raw, provider: 'bitbrowser' };
  }
  const local = profiles.resolve(value);
  if (local) return { ...local, provider: 'chrome' };

  if (typeof value === 'string') {
    const byRawBit = bitProfiles.find(p => p.id === value);
    if (byRawBit) return { ...byRawBit, id: BIT_PREFIX + byRawBit.id, rawBitId: byRawBit.id, provider: 'bitbrowser' };
    const key = value.normalize('NFKC').trim().toLowerCase();
    const matches = bitProfiles.filter(p => p.name.normalize('NFKC').trim().toLowerCase() === key);
    if (matches.length > 1) throw Error('这组名称对应多个比特 Profile，请使用 bit:<id> 标识。');
    if (matches.length === 1) {
      return { ...matches[0], id: BIT_PREFIX + matches[0].id, rawBitId: matches[0].id, provider: 'bitbrowser' };
    }
  }
  return null;
}

function logWindow(entry) {
  if (!entry) return {};
  return {
    windowId: entry.id,
    profileId: entry.profileId,
    profile: findProfileMeta(entry.profileId)?.name,
    origin: entry.temporaryProfile ? undefined : pageOrigin(entry.url),
  };
}

function operationWindow(args, result) {
  const entry = windows.get(args.id) || windows.get(result?.id);
  if (entry) return logWindow(entry);
  const profile = findProfileMeta(args.profileId || args.id);
  return profile ? { profileId: profile.id, profile: profile.name } : {};
}

function shortUrlLabel(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw === 'about:blank') return '';
  try {
    const u = new URL(raw);
    const tail = u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 32) : '';
    return `${u.host}${tail}`;
  } catch {
    return raw.slice(0, 42);
  }
}

function describeLiveAction(action, args = {}) {
  const actType = action === 'act' ? args.type : action;
  const hostLabel = shortUrlLabel(args.url);
  switch (actType) {
    case 'open':
      return { verb: '打开环境', detail: hostLabel ? `访问 ${hostLabel}` : '打开空白标签页' };
    case 'close':
      return { verb: '关闭窗口', detail: args.profile ? `强制关闭 ${args.profile}` : '关闭当前标签' };
    case 'finishTask':
      return { verb: '结束任务', detail: args.taskId ? `回收任务 ${args.taskId}` : '回收会话标签与窗口' };
    case 'profiles':
      return { verb: '查询环境', detail: args.group ? `分组「${args.group}」` : args.refresh ? '实时刷新全部环境' : '获取环境列表' };
    case 'updateProfile':
      return { verb: '更新标签', detail: [args.group && `分组→${args.group}`, args.notes !== undefined && '更新备注'].filter(Boolean).join(' · ') };
    case 'credentials': {
      const opLabel = {
        list: '查看环境凭据清单',
        get: '读取凭据详情',
        save: '保存/更新加密凭据',
        delete: '删除已存凭据',
        fill: '自动回填登录框与 2FA',
        totp: '生成实时 2FA 动态码',
      }[args.action] || '凭据操作';
      return { verb: '凭据管理', detail: opLabel };
    }
    case 'observe':
      return { verb: '读取页面', detail: args.since ? '读取页面增量变化' : '扫描页面可交互元素' };
    case 'find':
      return { verb: '查找元素', detail: args.query ? `搜索「${String(args.query).slice(0, 28)}」` : '定位页面控件' };
    case 'extract':
      return { verb: '提取数据', detail: args.mode ? `模式：${args.mode}` : '结构化提取' };
    case 'capture':
      return { verb: '页面截图', detail: args.annotate ? '带数字标注截图 (SoM)' : '截取当前视口' };
    case 'click':
    case 'dblclick':
    case 'rightClick':
    case 'clickAt':
      return { verb: '点击操作', detail: args.match?.name ? `点击「${args.match.name}」` : args.ref ? `元素 ${args.ref}` : '坐标点击' };
    case 'fill':
    case 'type':
      return { verb: '填写输入', detail: args.match?.name ? `输入「${args.match.name}」` : '写入内容（敏感值已脱敏）' };
    case 'selectOption':
      return { verb: '下拉选择', detail: args.option?.label || args.option?.value || '选择选项' };
    case 'setChecked':
      return { verb: '勾选切换', detail: args.match?.name ? `${args.checked ? '勾选' : '取消'}「${args.match.name}」` : '切换复选框' };
    case 'press':
      return { verb: '按键', detail: args.key || '' };
    case 'navigate':
      return { verb: '跳转页面', detail: hostLabel || '导航新地址' };
    case 'reload':
      return { verb: '刷新页面', detail: '' };
    case 'back':
      return { verb: '后退页面', detail: '' };
    case 'scroll':
    case 'scrollIntoView':
    case 'scrollContainer':
      return { verb: '滚动页面', detail: args.direction || '' };
    case 'batch':
      return { verb: '连续操作', detail: `执行 ${args.steps?.length || 0} 步微流水线` };
    case 'wait':
      return { verb: '等待条件', detail: typeof args.condition === 'string' ? args.condition.slice(0, 28) : '等待页面就绪' };
    case 'fanout':
      return Array.isArray(args.profiles)
        ? { verb: '批量巡检', detail: `${args.profiles.length} 个环境 → ${hostLabel}` }
        : { verb: '并发提取', detail: `${args.urls?.length || 0} 个页面` };
    case 'crawl':
      return { verb: '后台采集', detail: args.project?.purpose || `${args.project?.seeds?.length || 0} 个入口` };
    case 'requestVerification':
      return { verb: '触发验证', detail: String(args.reason || '等待人工完成人机验证').slice(0, 60) };
    case 'resumeVerification':
      return { verb: '验证完成', detail: '恢复自动化执行' };
    case 'feed':
      return { verb: '接口监听', detail: `${args.mode || ''} ${args.prefix || ''}`.trim() };
    default:
      return { verb: action, detail: '' };
  }
}

function summarizeLiveResult(action, result) {
  if (!result || typeof result !== 'object') return '';
  if (action === 'profiles' && Array.isArray(result.profiles)) {
    return `返回 ${result.profiles.length}/${result.total ?? result.profiles.length} 个环境`;
  }
  if (action === 'observe' && Array.isArray(result.elements)) {
    return `识别 ${result.elements.length} 个元素`;
  }
  if (action === 'fanout' && Number.isInteger(result.total)) {
    return `完成 ${result.succeeded}/${result.total}${result.failed ? ` · 失败 ${result.failed}` : ''}`;
  }
  if (action === 'finishTask') {
    const autoClosed = result.bitBrowserAutoClosed?.length || 0;
    return `关闭 ${result.closed || 0} 标签${autoClosed ? ` · 回收 ${autoClosed} 个比特窗` : ''}`;
  }
  if (action === 'close' && result.bitBrowserClosed) {
    return '已关闭并回收比特窗';
  }
  if (action === 'updateProfile' && Number.isInteger(result.updated)) {
    return `已更新 ${result.updated} 个环境`;
  }
  if (action === 'credentials') {
    if (Array.isArray(result.filled) && result.filled.length) return `已安全填入 ${result.filled.join(' / ')}`;
    if (result.saved) return result.syncedToProvider ? '已保存并同步到比特档案' : '已加密保存到凭据库';
    if (result.deleted) return '已删除凭据';
    if (result.totpCode) return '已生成 6 位动态码';
    if (Array.isArray(result.credentials)) return `共 ${result.credentials.length} 条凭据`;
  }
  if (result.ok === false && result.error) return String(result.error).slice(0, 80);
  if (result.verified === false && result.error) return String(result.error).slice(0, 80);
  return '';
}

function channelForLive(source, client) {
  return source !== 'external' ? 'desktop' : client?.id?.startsWith('cli-') ? 'cli' : 'agent';
}

function pushLiveEvent(event) {
  if (quitting) return;
  const now = new Date().toISOString();
  const existingIdx = event.opId ? liveFeed.findIndex(item => item.opId === event.opId) : -1;
  const record = {
    opId: event.opId || randomUUID(),
    at: existingIdx >= 0 ? liveFeed[existingIdx].at : now,
    updatedAt: now,
    source: event.source || 'agent',
    agent: event.agent || '',
    action: event.action || '',
    verb: event.verb || event.action || '',
    detail: event.detail || '',
    outcome: event.outcome || '',
    profileId: event.profileId || '',
    profileName: event.profileName || '',
    windowId: event.windowId || '',
    status: event.status || 'ok', // 'running' | 'ok' | 'warn' | 'error'
    elapsedMs: event.elapsedMs,
    progress: event.progress,
  };
  if (existingIdx >= 0) {
    liveFeed[existingIdx] = { ...liveFeed[existingIdx], ...record };
  } else {
    liveFeed.push(record);
    if (liveFeed.length > MAX_LIVE_FEED) liveFeed.splice(0, liveFeed.length - MAX_LIVE_FEED);
  }
  emit('liveEvent', record);
}

function recordTaskBitProfile(taskScope, rawId) {
  if (!taskScope?.sessionId || !rawId) return;
  const key = `${taskScope.sessionId}:${taskScope.taskId || ''}`;
  let set = taskTouchedBitProfiles.get(key);
  if (!set) {
    set = new Set();
    taskTouchedBitProfiles.set(key, set);
  }
  set.add(rawId);
}

function consumeTaskBitProfiles(sessionId, taskId, disconnect) {
  const found = new Set();
  for (const [key, set] of [...taskTouchedBitProfiles.entries()]) {
    if (!key.startsWith(`${sessionId}:`)) continue;
    const keyTask = key.slice(sessionId.length + 1);
    if (disconnect || keyTask === (taskId || '')) {
      for (const rawId of set) found.add(rawId);
      taskTouchedBitProfiles.delete(key);
    }
  }
  return found;
}

const SILENT_LIVE_ACTIONS = new Set(['list', 'service', 'status', 'waitHandoff', 'waitCollection', 'disconnectTaskSession', 'siteSkills']);

function loggedOperation(source, action, args, client, run) {
  const privateTab = args.ephemeral === true || windows.get(args.id)?.temporaryProfile;
  const shouldBroadcast = source !== 'desktop' && !SILENT_LIVE_ACTIONS.has(action);
  const opId = shouldBroadcast ? randomUUID() : null;
  const startedAt = Date.now();
  const winInfoBefore = shouldBroadcast ? operationWindow(args) : {};
  let targetMeta = null;
  if (shouldBroadcast && !winInfoBefore.profileId && args.profile) {
    try { targetMeta = resolveAnyProfile(args.profile); } catch { targetMeta = null; }
  }
  const baseProfileId = winInfoBefore.profileId || targetMeta?.id || '';
  const baseProfileName = winInfoBefore.profile || targetMeta?.name || '';
  const desc = shouldBroadcast ? describeLiveAction(action, args) : null;

  if (shouldBroadcast) {
    pushLiveEvent({
      opId,
      source,
      agent: client?.name || (source === 'cli' ? 'CLI' : 'Agent'),
      action,
      verb: desc.verb,
      detail: desc.detail,
      profileId: baseProfileId,
      profileName: baseProfileName,
      windowId: winInfoBefore.windowId || '',
      status: action === 'requestVerification' ? 'warn' : 'running',
    });
  }

  const exec = async () => {
    try {
      const result = await run();
      if (shouldBroadcast) {
        const winInfoAfter = operationWindow(args, result);
        const failed = result?.ok === false || result?.verified === false;
        const status = action === 'requestVerification' ? 'warn'
          : failed ? 'warn'
          : 'ok';
        pushLiveEvent({
          opId,
          source,
          agent: client?.name || (source === 'cli' ? 'CLI' : 'Agent'),
          action,
          verb: desc.verb,
          detail: desc.detail,
          outcome: summarizeLiveResult(action, result),
          profileId: winInfoAfter.profileId || baseProfileId,
          profileName: winInfoAfter.profile || baseProfileName,
          windowId: winInfoAfter.windowId || winInfoBefore.windowId || '',
          status,
          elapsedMs: Date.now() - startedAt,
        });
      }
      return result;
    } catch (error) {
      if (shouldBroadcast) {
        pushLiveEvent({
          opId,
          source,
          agent: client?.name || (source === 'cli' ? 'CLI' : 'Agent'),
          action,
          verb: desc.verb,
          detail: desc.detail,
          outcome: String(error?.message || error).slice(0, 100),
          profileId: baseProfileId,
          profileName: baseProfileName,
          windowId: winInfoBefore.windowId || '',
          status: 'error',
          elapsedMs: Date.now() - startedAt,
        });
      }
      throw error;
    }
  };

  const safeLogArgs = { ...args };
  if (privateTab) safeLogArgs.url = undefined;
  if (Object.hasOwn(safeLogArgs, 'password')) safeLogArgs.password = '[redacted]';
  if (Object.hasOwn(safeLogArgs, 'totpSecret')) safeLogArgs.totpSecret = '[redacted]';
  return activityLog ? trackOperation(activityLog, {
    source, action, args: safeLogArgs, client,
    windowDetails: result => operationWindow(args, result),
  }, exec) : exec();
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
      catch {}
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
  activityLog?.record({
    source: 'browser', action, phase: 'event', status, ...logWindow(entry), ...fields,
    ...(entry.temporaryProfile && { origin: undefined }),
  });
}

function logRejectedCommand({ action, args, client, code, message }) {
  activityLog?.record({
    source: client?.id?.startsWith('cli-') ? 'cli' : 'agent',
    action: actionName(action, args), phase: 'finished', status: 'failed',
    ...operationWindow(args), agent: client?.name, agentId: client?.id, code, message, detail: operationDetail(args),
  });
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
  const details = {
    action: event.action,
    phase: event.phase,
    profileName: entry && findProfileMeta(entry.profileId)?.name,
    windowTitle: entry?.title,
  };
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
  return { id, title, profileId, offscreen, url: demoBase && url.startsWith(demoBase) ? '@demo' : url };
}

function saveWindows() {
  const state = [...windows.values()]
    .filter(entry => !entry.temporaryProfile && !isBitProfileId(entry.profileId))
    .map(storedWindow)
    .concat([...closedTabs.values()]);
  stateWrite = stateWrite.catch(() => {}).then(() => saveJson(dataPath('windows.json'), state));
  stateWrite.catch(error => emit('error', error.message));
}

function entryFor(id) {
  const entry = windows.get(id);
  if (!entry) throw Error('找不到浏览器窗口。');
  return entry;
}

function proxyExitFor(profileId) {
  if (isBitProfileId(profileId)) return;
  const status = profileProxies?.status(profileId);
  if (!status || status.egressStatus === 'inactive') return;
  if (status.egressStatus === 'ready' && status.egress) {
    return { state: 'verified', ip: status.egress.ip, countryCode: status.egress.country };
  }
  if (['checking', 'unavailable'].includes(status.egressStatus)) return { state: status.egressStatus };
}

function publicWindow(entry) {
  const {
    id, title, url, profileId, provider, offscreen, batchEnabled, collectionEnabled,
    collectionRequest, realtimeActive, status, task, download, navigation, humanLock, staleTabsWarning,
  } = entry;
  const meta = entry.temporaryProfile ? null : findProfileMeta(profileId);
  const browserDialog = entry.engine.nativeDialogs?.last;
  const proxyExit = !entry.temporaryProfile && proxyExitFor(profileId);
  const boundTaskId = entry.taskScope?.taskId || '';
  return {
    id, title, url, profileId,
    provider: provider || (isBitProfileId(profileId) ? 'bitbrowser' : 'chrome'),
    profileName: entry.temporaryProfile ? '临时隐身资料' : meta?.name,
    ...(meta?.group && { profileGroup: meta.group }),
    ...(meta?.notes && { profileNotes: meta.notes }),
    ...(entry.temporaryProfile && { ephemeral: true }),
    ...(humanLock && { humanLock: true }),
    ...(staleTabsWarning ? { staleTabsWarning } : {}),
    batchEnabled, collectionEnabled,
    ...(proxyExit && { proxyExit }),
    mode: collectionEnabled ? 'collection' : 'realtime',
    offscreen, collectionRequest, realtimeActive,
    verification: entry.handoff.verification,
    handoffRevision: entry.handoff.revision,
    ...(entry.privateLogin && { privateLogin: true }),
    status: browserDialog ? 'dialog' : humanLock ? 'locked' : status,
    ...(boundTaskId && { taskId: boundTaskId }),
    task: boundTaskId || task || '',
    ...(entry.lastActionFeedback && { lastActionFeedback: entry.lastActionFeedback }),
    download, navigation,
    ...(browserDialog && { dialog: browserDialog }),
  };
}

function agentWindow(entry) {
  const win = publicWindow(entry);
  if (!entry.privateLogin) return win;
  const { title, url, navigation, dialog: dlg, download, task, ...state } = win;
  return { ...state, title: '等待你登录', url: pageOrigin(url) || 'about:blank', status: 'waiting' };
}

function report(entry, change = {}) {
  Object.assign(entry, change);
  if (windows.get(entry.id) !== entry || entry.temporaryProfile || quitting) return;
  emit('window', publicWindow(entry));
}

function markRealtimeActivity(entry) {
  if (entry.manual || entry.collectionEnabled || entry.handoff.verification) return;
  clearTimeout(entry.activityTimer);
  if (!entry.realtimeActive) report(entry, { realtimeActive: true });
  entry.activityTimer = setTimeout(() => report(entry, { realtimeActive: false }), 2400);
  entry.activityTimer.unref();
}

function checkExternalTabCapacity(profileId) {
  if (windows.size >= externalTabLimit || [...windows.values()].filter(e => e.profileId === profileId).length >= profileTabLimit) {
    throw Object.assign(Error('已达到并发标签上限，请结束一个任务释放标签。'), { code: 'tab_capacity' });
  }
  if (windows.size >= 12 && freemem() < 640 * mib) {
    throw Object.assign(Error('当前可用内存不足，请结束空闲任务后重试。'), { code: 'memory_pressure' });
  }
}

async function applyAssetDiet(page, enabled) {
  if (!page || page.isDestroyed()) return;
  try {
    if (enabled) {
      await page.acquireNetworkDomain();
      await page.sendCommand('Network.setBlockedURLs', { urls: ASSET_DIET_PATTERNS });
      page._assetDietActive = true;
    } else if (page._assetDietActive) {
      await page.sendCommand('Network.setBlockedURLs', { urls: [] }).catch(() => {});
      await page.releaseNetworkDomain().catch(() => {});
      page._assetDietActive = false;
    }
  } catch {}
}

function wireInstancePopups(conn, profileId, provider) {
  if (!conn || wiredConnections.has(conn)) return;
  wiredConnections.add(conn);

  conn.on('target-created', async info => {
    if (quitting || !info?.targetId) return;
    if (targetToWindow.has(info.targetId)) return;
    let openerEntry = info.openerId ? targetToWindow.get(info.openerId) : undefined;
    // BitBrowser & rel="noopener" cross-site target="_blank" tabs often omit info.openerId (#F2):
    // match the unique window in the same profile actively dispatching a popup-capable click/Enter when not created by openTab().
    if (!openerEntry && !conn.creatingTargets) {
      const candidates = [...windows.values()].filter(e =>
        e.profileId === profileId &&
        !e.closingTab &&
        !e.temporaryProfile?.closing &&
        Boolean(e.engine?.popupEvidence));
      if (candidates.length === 1) openerEntry = candidates[0];
    }
    if (!openerEntry || windows.get(openerEntry.id) !== openerEntry) return;
    if (openerEntry.closingTab || profileChanges.has(openerEntry.profileId)) return;
    if (openerEntry.temporaryProfile?.closing) return;

    try {
      const childPage = await conn.attachTarget(info);
      if (targetToWindow.has(childPage.targetId)) return;
      const triggeredBy = openerEntry.actionTaskScope;
      const child = attachPageEntry({
        page: childPage,
        profileId: openerEntry.profileId,
        provider,
        offscreen: openerEntry.offscreen,
        taskScope: triggeredBy || openerEntry.taskScope,
        familyId: openerEntry.familyId,
        openedForJob: openerEntry.activeJobId || openerEntry.openedForJob,
        temporaryProfile: openerEntry.temporaryProfile,
        external: openerEntry.external || openerEntry.externalInput,
        openerWindowId: openerEntry.id,
      });
      openerEntry.engine.openedWindow({ id: child.id, url: info.url || 'about:blank' }, {
        read: async () => {
          const signal = AbortSignal.timeout(1200);
          while (!signal.aborted && !childPage.isDestroyed() &&
            (childPage.isLoadingMainFrame() || childPage.getURL() === 'about:blank')) {
            await once(childPage, 'did-stop-loading', { signal }).catch(() => undefined);
          }
          if (windows.get(child.id) !== child || childPage.isDestroyed()) return undefined;
          await childPage.refreshTitle?.().catch(() => {});
          const loaded = childPage.getURL();
          const title = childPage.getTitle() || child.title;
          const childTaskId = (triggeredBy || child.taskScope)?.taskId;
          return {
            id: child.id,
            url: loaded && loaded !== 'about:blank' ? loaded : (info.url || 'about:blank'),
            title,
            ...(childTaskId ? { taskId: childTaskId } : {}),
          };
        },
        claim: () => {
          if (triggeredBy && !child.temporaryProfile && windows.get(child.id) === child) {
            child.taskScope = triggeredBy;
          }
        },
      });
      if (!child.temporaryProfile) saveWindows();
    } catch {}
  });
}

function attachPageEntry({
  id = randomUUID(),
  page,
  title = '新标签页',
  profileId,
  provider = 'chrome',
  offscreen = false,
  taskScope,
  familyId = id,
  openedForJob,
  temporaryProfile,
  external = false,
  openerWindowId = null,
  staleTabsWarning = 0,
}) {
  if (windows.has(id)) throw Error('此窗口已存在。');
  const view = { webContents: page };
  const entry = {
    id, view, page, title: page.getTitle() || title, profileId, provider,
    url: page.getURL() || 'about:blank',
    engine: new BrowserEngine({ view, id }),
    offscreen: offscreen === true,
    batchEnabled: collectionProfiles.has(profileId),
    collectionEnabled: collectionProfiles.has(profileId),
    status: 'ready', task: '', queue: Promise.resolve(),
    handoff: new Handoff(), collectionGate: new Handoff(),
    downloads: 0, taskScope, familyId, openedForJob, temporaryProfile,
    external, navigationVersion: 0, lastUsed: performance.now(),
    pageWaits: 0, humanLock: false, openerWindowId, staleTabsWarning,
  };
  windows.set(id, entry);
  if (page.targetId) targetToWindow.set(page.targetId, entry);

  entry.engine.nativeDialogs = new NativeDialogs(page, {
    offscreen: entry.offscreen,
    canKeepOpen: () => !quitting && !entry.closingTab && !entry.offscreen && !entry.externalInput && !backgroundOwns(id),
    onChange: () => {
      const dlg = entry.engine.nativeDialogs?.last;
      if (dlg) logWindowEvent(entry, 'dialog.' + dlg.type, dlg.state);
      report(entry);
    },
  });

  logWindowEvent(entry, 'tab.opened', 'info', { detail: `provider=${provider}` });

  const meta = !temporaryProfile && findProfileMeta(profileId);
  if (meta?.assetDiet) void applyAssetDiet(page, true);

  page.on('did-start-navigation', (details, target, sameDocument, mainFrame) => {
    if (!(details?.isMainFrame ?? mainFrame) || (details?.isSameDocument ?? sameDocument)) return;
    entry.navigationVersion++;
    const url = details?.url ?? target;
    report(entry, { navigation: url === 'about:blank' ? undefined : { url, loading: true } });
  });

  page.on('did-fail-load', (_event, _code, reason, url, mainFrame) => {
    if (!mainFrame) return;
    const error = navigationFailure(reason);
    if (error) {
      logWindowEvent(entry, 'tab.load', 'failed', { code: identifier(reason), origin: pageOrigin(url) });
      report(entry, { navigation: { url, error } });
    } else if (entry.navigation?.loading && entry.navigation.url === url) {
      report(entry, { navigation: undefined });
    }
  });

  page.on('page-title-updated', (_event, value) => {
    report(entry, { title: page.getURL() === 'about:blank' ? '新标签页' : (value || '浏览器窗口') });
    if (!entry.temporaryProfile) saveWindows();
  });

  const updated = () => {
    report(entry, { url: page.getURL() || 'about:blank' });
    if (!entry.temporaryProfile) saveWindows();
  };

  page.on('did-navigate', (_event, url, status) => {
    if (status === 429) navigationAdmission.backOff(profileId, url);
    if (entry.taskScope?.sessionId) recordSessionHost(entry.taskScope.sessionId, url);
    if (Number.isInteger(status) && status >= 200 && status < 400 && entry.navigation?.error) {
      report(entry, { navigation: undefined });
    }
    updated();
    logWindowEvent(entry, 'tab.navigate', 'completed');
  });

  page.on('did-navigate-in-page', (_event, _url, mainFrame) => {
    updated();
    if (mainFrame) {
      entry.navigationVersion++;
      logWindowEvent(entry, 'tab.navigateInPage', 'completed');
    }
  });

  page.on('did-finish-load', () => {
    if (entry.navigation?.loading || entry.navigation?.error) report(entry, { navigation: undefined });
    const liveTitle = page.getTitle();
    if (liveTitle && liveTitle !== entry.title) report(entry, { title: liveTitle });
    updated();
  });

  page.on('did-stop-loading', () => {
    const liveUrl = page.getURL();
    if (entry.navigation?.error && liveUrl && /^https?:\/\//i.test(liveUrl) && !page.isLoadingMainFrame?.()) {
      report(entry, { navigation: undefined });
    }
    const liveTitle = page.getTitle();
    if (liveTitle && liveTitle !== entry.title) report(entry, { title: liveTitle });
  });

  page.on('download-will-begin', () => {
    entry.downloads += 1;
    logWindowEvent(entry, 'download', 'started');
  });

  page.on('download-progress', rec => {
    if (rec?.state !== 'completed' && rec?.state !== 'canceled') return;
    entry.downloads = Math.max(0, entry.downloads - 1);
    if (rec.state === 'completed') {
      const finalPath = rec.savedPath
        || (page.downloadDir && rec.suggestedFilename ? path.join(page.downloadDir, rec.suggestedFilename) : rec.suggestedFilename);
      const finalName = rec.savedName || rec.suggestedFilename || 'download';
      const finalBytes = Number.isSafeInteger(rec.bytes) ? rec.bytes : (rec.receivedBytes || 0);
      report(entry, { download: { name: finalName, path: finalPath, bytes: finalBytes } });
    } else {
      report(entry, { task: '下载未完成' });
    }
    logWindowEvent(entry, 'download', rec.state, { detail: 'bytes=' + (rec.bytes ?? rec.receivedBytes ?? 0) });
    if (!entry.downloads && entry.reclaimAfterDownload && !quitting && windows.get(id) === entry) {
      entry.reclaimAfterDownload = false;
      void closeWindow(id).catch(() => {});
    }
  });

  page.once('destroyed', () => {
    stopVerificationObservation(entry);
    if (page.targetId && targetToWindow.get(page.targetId) === entry) targetToWindow.delete(page.targetId);
    if (quitting || windows.get(id) !== entry) return;
    windows.delete(id);
    logWindowEvent(entry, 'tab.closed', 'completed');
    clearTimeout(entry.activityTimer);
    entry.agentPageWait?.abort();
    entry.handoff.close();
    entry.collectionGate.close();
    entry.feed?.stop().catch(() => {});
    entry.pageErrors?.stop();

    // Popup closed -> notify opener so Agent returns cleanly to the parent tab (#11).
    if (entry.openerWindowId && windows.has(entry.openerWindowId)) {
      const opener = windows.get(entry.openerWindowId);
      logWindowEvent(opener, 'popup_closed_return_to_opener', 'info', { detail: `popup=${id}` });
    }

    if (entry.temporaryProfile) {
      if (entry.temporaryProfile.closing && !entry.temporaryProfile.pending.size &&
          ![...windows.values()].some(other => other.profileId === profileId)) {
        void temporaryProfiles.release(entry.temporaryProfile);
      }
      return;
    }
    saveWindows();
    if (!quitting) emit('state', publicState());
  });

  report(entry);
  return entry;
}

async function loadBrowserPage(entry, url, timeoutMs) {
  if (!entry.temporaryProfile && !isBitProfileId(entry.profileId) && chromeProvider?.getInstance(entry.profileId)?.proxyRestartRequired) {
    throw Object.assign(Error('该 Profile 的代理模式已切换，请先重启 Profile 使新路由生效。'), { code: 'profile_proxy_restart_required' });
  }
  try {
    const page = entry.view.webContents;
    if (entry.external) await loadWithinDeadline(page, url, timeoutMs);
    else await page.loadURL(url, timeoutMs ? { timeoutMs } : undefined);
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

async function resolveProxyOptionsForLocalProfile(profileId) {
  const status = profileProxies?.status(profileId);
  if (!status || status.mode === 'system') return { proxyUpstream: null, requireProxy: false };
  const upstream = await profileProxies.resolveUpstream(profileId);
  return { proxyUpstream: upstream, requireProxy: true };
}

async function createWindow({ url = 'about:blank', profileId, restore = false, waitForLoad = !restore, launchMode, timeoutMs, ...options } = {}) {
  const isTemp = Boolean(options.temporaryProfile);
  const profile = isTemp ? options.temporaryProfile : findProfileMeta(profileId || profiles.get()?.id);
  if (!profile) throw Error('找不到此 Profile。');
  const destination = url === '@demo' ? demoBase : webUrl(url);

  async function open() {
    if (options.external) {
      checkAgentConnection(options.taskScope?.sessionId);
      if (options.temporaryProfile?.closing) throw Object.assign(Error('此任务正在回收临时 Profile。'), { code: 'task_closing' });
      if (!isTemp && profileChanges.has(profile.id)) throw Error('此 Profile 正在打开或关闭。');
      checkExternalTabCapacity(profile.id);
    }

    let page;
    let provider = 'chrome';
    let staleTabsWarning = 0;
    let launchedNewBitId = null;

    if (isTemp) {
      const opened = await chromeProvider.openEphemeralTab(options.temporaryProfile.slot.partition, {
        url: 'about:blank',
        headless: true,
      });
      page = opened.page;
      wireInstancePopups(opened.instance.conn, profile.id, 'chrome');
    } else if (isBitProfileId(profile.id)) {
      provider = 'bitbrowser';
      const rawId = rawBitId(profile.id);
      const wasConnected = Boolean(bitBrowser.getConnection(rawId));
      const opened = await bitBrowser.openTab(rawId, { url: 'about:blank', background: true });
      setBitProfileRunning(rawId, true);
      if (!wasConnected && !opened.instance.openedByUser) launchedNewBitId = rawId;
      recordTaskBitProfile(options.taskScope, rawId);
      page = opened.page;
      staleTabsWarning = opened.staleTabsWarning || 0;
      wireInstancePopups(opened.instance.conn, profile.id, 'bitbrowser');
    } else {
      const existingInst = chromeProvider.getInstance(profile.id);
      if (existingInst?.proxyRestartRequired) {
        throw Object.assign(Error('该 Profile 的代理模式已切换，请先重启 Profile 使新路由生效。'), { code: 'profile_proxy_restart_required' });
      }
      const { proxyUpstream, requireProxy } = await resolveProxyOptionsForLocalProfile(profile.id);
      const effectiveMode = launchMode || (isSmoke ? 'headless' : (profile.launchMode || appSettings.defaultLaunchMode || 'behind'));
      const extensionDirs = library?.extensionDirsForProfile(profile.id) || [];
      const opened = await chromeProvider.openTab(profile.id, {
        url: 'about:blank',
        background: effectiveMode !== 'foreground',
        launchMode: effectiveMode,
        proxyUpstream,
        requireProxy,
        extensionDirs,
        enableExtensionDebugging: true,
        windowBounds: profile.windowBounds || null,
        lang: profile.lang || '',
        timezone: profile.timezone || '',
        muted: profile.muted === true,
      });
      page = opened.page;
      wireInstancePopups(opened.instance.conn, profile.id, 'chrome');
      void profiles.touch(profile.id).catch(() => {});
      if (requireProxy && opened.instance.bridge) {
        profileProxies.attachBridge?.(profile.id, proxyUpstream);
        void probeBridgeExit(opened.instance.bridge.port, { allowLoopback: isSmoke })
          .then(egress => {
            if (egress?.ok) profileProxies.recordBridgeEgress?.(profile.id, egress);
            emit('profiles', publicProfiles());
          })
          .catch(() => {});
      }
    }

    let entry;
    try {
      entry = attachPageEntry({
        ...options,
        page,
        profileId: profile.id,
        provider,
        offscreen: (launchMode || profile.launchMode) === 'headless' || isTemp || options.offscreen === true,
        staleTabsWarning,
      });
      if (restore) entry.url = destination;
      if (destination && destination !== 'about:blank') {
        const loaded = loadBrowserPage(entry, destination, timeoutMs);
        if (waitForLoad) await loaded;
      }
      if (!entry.temporaryProfile) saveWindows();
      if (entry.taskScope?.sessionId) recordSessionHost(entry.taskScope.sessionId, entry.url || destination);
      const matchedSkill = siteSkills?.matchUrl(entry.url || destination);
      return { ...publicWindow(entry), ...(matchedSkill && { siteSkill: matchedSkill }) };
    } catch (error) {
      // Prevent half-open orphan BitBrowser windows if setup threw before returning to caller.
      if (entry && windows.has(entry.id)) {
        await closeWindow(entry.id, false, true, true).catch(() => {});
      }
      if (launchedNewBitId && !bitBrowser.shouldKeepOpen(launchedNewBitId)) {
        const stillHasTabs = [...windows.values()].some(e => e.profileId === BIT_PREFIX + launchedNewBitId);
        if (!stillHasTabs) await bitBrowser.closeProfileViaApi(launchedNewBitId).catch(() => {});
      }
      throw error;
    }
  }

  return options.external ? navigationAdmission.run(profile.id, destination, open) : open();
}

function canClose(entry, keepTabs) {
  if (backgroundOwns(entry.id) || entry.downloads) throw Error('请先等此窗口的任务或下载结束。');
  if (entry.handoff.verification) throw Error('此窗口正在等待人工验证。');
  if (!keepTabs && allJobs(entry.id).some(job => job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status))) {
    throw Error('此窗口有可恢复的断点。请让 Agent 继续原任务。');
  }
}

function tabCloseError(code) {
  const message = {
    beforeunload: '网页阻止了关闭。请检查是否有未保存的内容，再关闭标签。',
    close_busy: '此窗口的操作尚未结束，请稍后重试关闭。',
    close_timeout: '浏览器未在时限内确认关闭，请刷新窗口列表后重试。',
  }[code];
  return Object.assign(new Error(message), { code });
}

async function closeWindow(id, keepTabs = false, discardTemporary = false, forceDiscardBeforeUnload = false) {
  const entry = entryFor(id);
  const discard = forceDiscardBeforeUnload || (discardTemporary && Boolean(entry.temporaryProfile));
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
    if (discard && entry.view.webContents?._openDialog) {
      canClose(entry, keepTabs);
      await entry.view.webContents.dismissOpenDialog?.({ acceptBeforeUnload: true, timeoutMs: 800 });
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
        if (discard) await page.dismissOpenDialog?.({ acceptBeforeUnload: true, timeoutMs: 800 });
        if (page.isDestroyed()) return { id, closed: true };
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw tabCloseError('close_timeout');
        if (keepTabs && !entry.temporaryProfile && !isBitProfileId(entry.profileId)) {
          closedTabs.set(id, { ...storedWindow(entry), closed: true });
          savedTab = true;
        }
        await new Promise((resolve, reject) => {
          let settled = false;
          const finish = error => {
            if (settled) return;
            settled = true;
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
          try {
            Promise.resolve(page.close({ waitForBeforeUnload: !discard, timeoutMs: remaining })).then(res => {
              if (!res) return;
              if (res.closed === true) finish();
              else if (res.reason === 'beforeunload') finish(tabCloseError('beforeunload'));
              else if (res.closed === false) finish(tabCloseError('close_timeout'));
            }, err => finish(err));
          } catch (error) { finish(error); }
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
      code: error.code || 'close_failed', elapsedMs: Math.round(performance.now() - started),
    });
    throw error;
  }
}

async function closeSelectedTabs(entries, mayClose, reclaim = false, forceDiscardBeforeUnload = false) {
  try {
    const results = await Promise.all(entries.map(async entry => {
      const { id } = entry;
      if (!mayClose(entry)) return { id, reason: '此 Profile 正在打开或关闭。' };
      try {
        if (windows.has(id)) await closeWindow(id, false, reclaim, forceDiscardBeforeUnload);
        return null;
      } catch (error) {
        if (reclaim && entry.downloads) entry.reclaimAfterDownload = true;
        return { id, reason: error.message, ...(error.code && { code: error.code }) };
      }
    }));
    const skipped = results.filter(Boolean);
    return { closed: entries.length - skipped.length, skipped };
  } finally {
    emit('state', publicState());
  }
}

async function closeTabs(profileId) {
  if (profileId !== undefined && !findProfileMeta(profileId)) throw Error('请选择有效的 Profile。');
  const entries = [...windows.values()].filter(entry => profileId === undefined || entry.profileId === profileId);
  const closable = new Set(entries.map(e => e.profileId).filter(id => !profileChanges.has(id)));
  for (const id of closable) profileChanges.add(id);
  try {
    return await closeSelectedTabs(entries, entry => closable.has(entry.profileId));
  } finally {
    for (const id of closable) profileChanges.delete(id);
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
    if (page && !page.isDestroyed() && page.isLoadingMainFrame()) {
      try { page.stop?.(); } catch {}
    }
  }
  await Promise.allSettled([...temporary.flatMap(lease => [...lease.pending]), ...persistent.flatMap(lease => lease.pending)]);
  const producing = [...windows.values()].flatMap(entry => [...(entry.pendingInputs ?? [])]
    .filter(([, scope]) => belongs(scope) || belongs(entry.taskScope)).map(([operation]) => operation));
  await Promise.allSettled(producing);

  const entries = [...windows.values()].filter(entry => belongs(entry.taskScope) || temporary.includes(entry.temporaryProfile));
  const touchedBitProfiles = new Set([
    ...entries.filter(e => isBitProfileId(e.profileId)).map(e => rawBitId(e.profileId)),
    ...consumeTaskBitProfiles(sessionId, taskId, disconnect),
  ]);

  const result = await closeSelectedTabs(entries, entry => !profileChanges.has(entry.profileId), true, true);
  for (const entry of windows.values()) {
    const lease = entry.writeLease;
    if (lease?.owner === sessionId && !lease.active && (disconnect || lease.taskId === taskId)) entry.writeLease = undefined;
  }

  // BitBrowser default auto-close via official POST /browser/close after task finishes (#3, #N9)
  // (protects user-opened windows & keepOpenAfterTask Ads whitelist automatically;
  //  force-reclaims zombie tabs when all remaining tabs on the profile belong to this finishTask).
  const bitBrowserAutoClosed = [];
  for (const rawId of touchedBitProfiles) {
    const fullId = BIT_PREFIX + rawId;
    const remaining = [...windows.values()].filter(e => e.profileId === fullId);
    const hasPendingVerification = remaining.some(e => Boolean(e.handoff.verification));
    const hasBackgroundJob = remaining.some(e => backgroundOwns(e.id));
    const hasActiveDownloads = remaining.some(e => e.downloads > 0);
    const allRemainingInFinishScope = remaining.length > 0 && remaining.every(e => entries.includes(e));
    const bitConn = bitBrowser.getConnection(rawId);
    const canForceReclaimBit = allRemainingInFinishScope
      && !hasPendingVerification
      && !hasBackgroundJob
      && !hasActiveDownloads
      && !bitConn?.openedByUser
      && !bitBrowser.shouldKeepOpen(rawId);

    if (canForceReclaimBit) {
      try {
        await bitBrowser.closeProfileViaApi(rawId);
        const recoveredIds = new Set();
        for (const zombie of remaining) {
          recoveredIds.add(zombie.id);
          zombie.page?.markDestroyed?.('task_force_closed');
          windows.delete(zombie.id);
          if (zombie.page?.targetId && targetToWindow.get(zombie.page.targetId) === zombie) {
            targetToWindow.delete(zombie.page.targetId);
          }
        }
        const beforeSkipped = result.skipped.length;
        result.skipped = result.skipped.filter(s => !recoveredIds.has(s.id));
        result.closed += Math.max(0, beforeSkipped - result.skipped.length);
        bitBrowserAutoClosed.push(fullId);
        continue;
      } catch {}
    }

    const hasRemainingWork = remaining.length > 0 || hasBackgroundJob;
    const skippedBeforeUnload = result.skipped.some(s => s.code === 'beforeunload' && entries.find(e => e.id === s.id)?.profileId === fullId);
    try {
      const outcome = await bitBrowser.handleTaskFinished(rawId, {
        hasRemainingWork, hasPendingVerification, skippedBeforeUnload,
      });
      if (outcome.action === 'closed_via_api') bitBrowserAutoClosed.push(fullId);
    } catch {}
  }

  const completed = temporary.filter(lease => ![...windows.values()].some(entry => entry.temporaryProfile === lease));
  const released = await Promise.all(completed.map(lease => temporaryProfiles.release(lease)));
  for (const lease of persistent) {
    lease.release(() => entries.some(entry => entry.profileId === lease.profileId && windows.get(entry.id) === entry &&
      (!disconnect || backgroundOwns(entry.id))));
  }
  for (const fullId of bitBrowserAutoClosed) {
    if (![...windows.values()].some(e => e.profileId === fullId)) {
      const owner = agentProfileLeases.owner(fullId);
      if (!owner || owner.sessionId === sessionId) agentProfileLeases.forceRelease(fullId);
    }
  }
  if (bitBrowserAutoClosed.length) emit('state', publicState());

  return {
    ...result,
    ...(bitBrowserAutoClosed.length && { bitBrowserAutoClosed }),
    ...(temporary.length ? {
      temporaryProfilesReleased: released.filter(Boolean).length,
      ...(released.some(success => !success) && { temporaryProfileCleanupFailed: true }),
    } : {}),
  };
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
  if (!validFormBatch(steps)) throw Error('连续操作只接受 2 至 8 个合法的微流水线动作。');
  const results = [];
  const navigationVersion = entry.navigationVersion;
  const page = entry.view.webContents;
  const originalUrl = page.getURL();
  let completed = 0;
  let code;
  let navigated = false;
  let pendingMutations;
  for (const step of steps) {
    if (entry.humanLock) { code = 'human_locked'; break; }
    if (entry.handoff.verification || entry.engine.nativeDialogs?.current) { code = 'dialog'; break; }
    if (entry.navigationVersion !== navigationVersion || page.getURL() !== originalUrl) { code = 'navigation_changed'; break; }
    const result = step.type === 'waitFor'
      ? await entry.engine.wait({ condition: step.condition, timeoutMs: step.timeoutMs })
      : await entry.engine.act(step, entry.actionTaskScope, { formBatch: true });
    results.push(result);
    if (result.ok !== true || result.verified !== true) {
      const stepPending = result.pendingMutations?.length ? result.pendingMutations : result.outcome?.pendingMutations;
      code = result.code || (stepPending?.length ? 'pending_async' : 'unverified_step');
      if (stepPending?.length) pendingMutations = stepPending;
      break;
    }
    completed++;
    // Only interrupt on NEW dialogs that appeared during this step (#B5), not pre-existing open modals!
    if (result.blocker || result.dialog || result.diff?.addedDialogs?.length || entry.engine.nativeDialogs?.current) {
      code = 'dialog';
      break;
    }
    const didNavigate = entry.navigationVersion !== navigationVersion || page.getURL() !== originalUrl || Boolean(result.openedWindow);
    if (didNavigate) {
      // Allow expected navigation on the FINAL step (#B16, e.g. [fill, press Enter]).
      if (completed === steps.length) {
        navigated = true;
        break;
      }
      code = 'navigation_changed';
      break;
    }
  }
  const verified = completed === steps.length && !code;
  return {
    microBatch: true,
    ok: verified,
    verified,
    completed,
    requested: steps.length,
    results,
    ...(navigated && { navigated: true, url: page.getURL(), title: page.getTitle() }),
    ...(pendingMutations?.length && { pendingMutations }),
    ...(code && { code }),
  };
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
  if (!id || !findProfileMeta(id)) throw Error('请选择有效的 Profile。');
  if (profileChanges.has(id)) throw Error('此 Profile 正在打开或关闭。');
  profileChanges.add(id);
  try { return await work(); }
  finally {
    profileChanges.delete(id);
    saveWindows();
    emit('state', publicState());
  }
}

async function openProfile(id, options = {}) {
  if (isBitProfileId(id)) {
    const existing = [...windows.values()].find(e => e.profileId === id);
    if (existing) {
      await existing.page.bringToFront().catch(() => {});
      return publicWindow(existing);
    }
    return createWindow({ profileId: id, url: options.url || 'about:blank' });
  }
  let selected = [...windows.values()].find(entry => entry.profileId === id);
  if (selected) {
    await chromeProvider.bringProfileToFront(id).catch(() => {});
    return publicWindow(selected);
  }
  const savedForProfile = [...closedTabs.values()].filter(entry => entry.profileId === id);
  for (const record of savedForProfile) {
    closedTabs.delete(record.id);
    try { selected = await createWindow({ ...record, restore: true, launchMode: options.launchMode }); }
    catch (error) { closedTabs.set(record.id, record); throw error; }
  }
  if (selected) return publicWindow(windows.get(selected.id));
  const meta = profiles.get(id);
  const firstUrl = options.url || meta?.startupUrls?.[0] || 'about:blank';
  return createWindow({ profileId: id, url: firstUrl, launchMode: options.launchMode });
}

async function closeProfile(id) {
  if (isBitProfileId(id)) {
    const entries = [...windows.values()].filter(e => e.profileId === id);
    for (const entry of entries) canClose(entry, false);
    await bitBrowser.closeProfileViaApi(rawBitId(id));
    for (const entry of entries) {
      if (windows.has(entry.id)) {
        entry.page.markDestroyed('bitbrowser_closed');
      }
    }
    return { closed: entries.length, closedViaApi: true };
  }
  const entries = [...windows.values()].filter(entry => entry.profileId === id);
  for (const entry of entries) canClose(entry, true);
  for (const entry of entries) {
    if (!entry.temporaryProfile) closedTabs.set(entry.id, { ...storedWindow(entry), closed: true });
  }
  await chromeProvider.closeProfile(id);
  await profileProxies.release(id);
  return { closed: entries.length };
}

async function deleteProfile(id) {
  if (isBitProfileId(id)) throw Error('比特浏览器 Profile 为只读托管，请在比特客户端内删除。');
  const affected = [...windows.values(), ...closedTabs.values()].filter(entry => entry.profileId === id);
  if (affected.some(entry => allJobs(entry.id).some(job =>
    job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status)))) {
    throw Error('此 Profile 有可恢复的任务。请让 Agent 继续原任务。');
  }
  await closeProfile(id);
  await profileProxies.save({ profileId: id, mode: 'system' });
  await profileCredentials?.removeForProfile(id).catch(() => {});
  await library.removeProfile(id);
  collectionProfiles.delete(id);
  for (const record of affected) closedTabs.delete(record.id);
  await rm(chromeProvider.profileUserDataDir(id), { recursive: true, force: true }).catch(() => {});
  saveWindows();
  await stateWrite;
  await profiles.remove(id);
  return { deleted: true };
}

function cleanFiles(includeResults) {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    failureDiagnostics.clear();
    const scripted = await jobs.cleanup(includeResults);
    const crawled = await crawls.cleanup(includeResults);
    const fanned = fanoutJobs ? await fanoutJobs.cleanup(includeResults) : { temporary: 0, outputs: 0 };
    const legacy = await removeManagedFile(dataPath(''), 'settings.json');
    emit('jobs', allJobs().map(ledgerJob));
    return {
      screenshots: 0, caches: 0, skipped: 0,
      scripts: scripted.scripts,
      temporary: scripted.temporary + crawled.temporary + fanned.temporary + Number(legacy),
      outputs: scripted.outputs + crawled.outputs + fanned.outputs,
    };
  })().finally(() => { cleaning = undefined; });
  return cleaning;
}

function allJobs(id) {
  return [...(jobs?.list(id) || []), ...(crawls?.summaries(id) || []), ...(fanoutJobs?.summaries(id) || [])]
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
  const profileName = profileId && findProfileMeta(profileId)?.name;
  const recoverable = ['stopped', 'interrupted', 'failed'].includes(job.status);
  const isFanout = isFanoutJob(job.id);
  const isCrawlJob = isCrawl(job.id);
  const canResumeFanout = Boolean(isFanout && recoverable && job.hasCheckpoint);
  const canCancelFanout = Boolean(isFanout && (recoverable || ['queued', 'running', 'stopping'].includes(job.status)));
  const canRetryFailed = Boolean((isCrawlJob || isFanout) && !['queued', 'running', 'stopping'].includes(job.status) && (job.progress?.failed || 0) > 0);
  const canExport = Boolean(job.resultFile || job.rowsFile);
  return {
    ...job,
    ...(profileId && { profileId }),
    ...(profileName && { profileName }),
    ...(profileId && { provider: isBitProfileId(profileId) ? 'bitbrowser' : 'chrome' }),
    canResume: canResumeFanout || Boolean(profileName && recoverable && job.hasCheckpoint),
    canCancel: canCancelFanout || Boolean(profileName && (recoverable || ['queued', 'running', 'stopping'].includes(job.status))),
    ...(canRetryFailed && { canRetryFailed: true }),
    ...(canExport && { canExport: true }),
  };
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

function backgroundOwns(id) { return jobs?.owns(id) || crawls?.owns(id) || fanoutJobs?.owns(id); }
function isCrawl(jobId) { return crawls?.has(jobId); }
function isFanoutJob(jobId) { return Boolean(fanoutJobs?.has(jobId)); }

function updateSuspendBlocker() {
  const anyFanoutActive = Boolean(fanoutJobs && [...fanoutJobs.runs.values()].length > 0);
  const working = !quitting && (anyFanoutActive || [...windows.values()].some(entry => backgroundOwns(entry.id)));
  if (working && suspendBlocker === undefined) suspendBlocker = powerSaveBlocker.start('prevent-app-suspension');
  if (!working && suspendBlocker !== undefined) {
    powerSaveBlocker.stop(suspendBlocker);
    suspendBlocker = undefined;
  }
}

function backgroundChanged(job) {
  const activeJob = ['queued', 'running', 'stopping'].includes(job.status);
  const entry = windows.get(job.windowId);
  const crawl = isCrawl(job.id);
  const fanout = isFanoutJob(job.id);
  if (job.status === 'failed' && !quitting) {
    let capture;
    if (!crawl && !fanout && job.diagnostics === true && entry) {
      try { capture = captureFailureImage(entry, 'click', { privateInput: () => diagnosticInputTabs.has(entry) }); }
      catch {}
    }
    failureDiagnostics.failure('job:' + job.id, { jobId: job.id, capture, kind: crawl ? 'crawl' : fanout ? 'fanout' : 'job' });
  }
  if (!activeJob || job.verification?.state === 'expired') {
    const waiters = jobWaiters.get(job.id);
    if (waiters) for (const finish of waiters) finish(!activeJob, jobDiagnostic(crawl ? crawlSummary(job) : job));
  }
  emit('jobs', allJobs().map(ledgerJob));
  const progress = job.progress || {};
  // Stream crystal-clear real-time progress into the dedicated「执行动作」tab (in-place per jobId).
  const pId = jobProfileId(job);
  const pMeta = pId ? findProfileMeta(pId) : null;
  const verbLabel = crawl
    ? (job.project?.authenticated ? '登录态采集' : '批量抓取')
    : fanout
      ? (job.kind === 'fanout_profiles' ? '多环境巡检' : '并行提取')
      : '脚本采集';
  const countText = Number.isFinite(progress.done)
    ? `${progress.done}${Number.isFinite(progress.total) && progress.total > 0 ? '/' + progress.total : ''}`
    : (Number.isFinite(job.emittedRows) ? `已产出 ${job.emittedRows} 条` : '');
  const rateText = Number.isFinite(progress.rowsPerSecond) && progress.rowsPerSecond > 0 ? ` · ${progress.rowsPerSecond}/s` : '';
  const stepDetail = progress.step || progress.activeLabel || (progress.activeUrl ? shortUrlLabel(progress.activeUrl) : '') || job.purpose || '';
  const liveStatus = job.verification?.state === 'waiting' ? 'warn'
    : activeJob ? 'running'
      : job.status === 'completed' ? ((progress.failed || 0) > 0 ? 'warn' : 'ok')
        : (job.status === 'stopped' || job.status === 'cancelled') ? 'warn' : 'error';
  const liveOutcome = job.verification?.state === 'waiting'
    ? '等待人工通过验证码'
    : job.error
      ? String(job.error).slice(0, 80)
      : (Number.isFinite(progress.succeeded)
          ? `成功 ${progress.succeeded} · 失败 ${progress.failed || 0}${rateText}`
          : (Number.isFinite(job.emittedRows) ? `流式写入 ${job.emittedRows} 条` : job.status));
  pushLiveEvent({
    opId: 'job-' + job.id,
    source: 'job',
    agent: verbLabel,
    action: crawl ? 'crawl' : fanout ? 'fanout' : 'submitJob',
    verb: `${verbLabel}${countText ? ' ' + countText : ''}`,
    detail: stepDetail,
    outcome: liveOutcome,
    profileId: pId || '',
    profileName: pMeta?.name || '',
    windowId: job.windowId || '',
    status: liveStatus,
    ...(Number.isFinite(progress.done) && Number.isFinite(progress.total) && progress.total > 0
      ? { progress: { done: progress.done, total: progress.total, succeeded: progress.succeeded || 0, failed: progress.failed || 0 } }
      : {}),
  });
  activityLog?.record({
    source: 'job', action: crawl ? 'job.crawl' : fanout ? 'job.fanout' : 'job.script',
    phase: activeJob ? 'event' : 'finished', status: job.status, ...logWindow(entry), windowId: job.windowId,
    detail: ['job=' + job.id, Number.isFinite(progress?.done) ? 'done=' + progress.done : '',
      Number.isFinite(progress?.total) ? 'total=' + progress.total : ''].filter(Boolean).join(' · '),
  });
  if (entry) {
    entry.activeJobId = activeJob ? job.id : undefined;
    report(entry);
  }
  if (crawl && !activeJob) crawlBrowser?.closeJob(job.id);
  if (!quitting && job.status === 'completed') {
    const completedTask = [...windows.values()].filter(tab => tab.openedForJob === job.id ||
      (entry?.offscreen && tab.familyId === entry.familyId) ||
      (entry?.taskScope?.taskId && sameTask(entry.taskScope, tab.taskScope)));
    if (completedTask.length && !completedTask.some(tab => backgroundOwns(tab.id))) {
      const bitProfileIds = [...new Set(completedTask.map(t => t.profileId).filter(isBitProfileId))];
      void closeSelectedTabs(completedTask, tab => !profileChanges.has(tab.profileId), true)
        .then(async () => {
          for (const pid of bitProfileIds) {
            if (![...windows.values()].some(e => e.profileId === pid)) {
              await bitBrowser?.handleTaskFinished(rawBitId(pid), { hasRemainingWork: false }).catch(() => {});
            }
          }
        })
        .catch(error => emit('error', error.message));
    }
  }
  updateSuspendBlocker();
}

function publicProfiles(sessionId) {
  const { profiles: items, defaultId } = profiles.list();
  const localMapped = items.map(profile => {
    const owner = agentProfileLeases.owner(profile.id);
    const proxyStatus = profileProxies?.status(profile.id);
    const proxyExit = (!sessionId || !owner || owner.sessionId === sessionId) && proxyExitFor(profile.id);
    const running = Boolean(chromeProvider?.getInstance(profile.id)) || [...windows.values()].some(e => e.profileId === profile.id);
    const tabCount = [...windows.values()].filter(e => e.profileId === profile.id).length;
    return {
      ...profile,
      provider: 'chrome',
      open: running,
      tabCount,
      proxyMode: proxyStatus?.mode || 'system',
      ...(proxyExit && { proxyExit }),
      savedTabs: [...closedTabs.values()].filter(e => e.profileId === profile.id).length,
      mode: collectionProfiles.has(profile.id) ? 'collection' : 'realtime',
      occupancy: owner
        ? { state: 'occupied', agentName: owner.name, ownedByCaller: owner.sessionId === sessionId }
        : { state: 'idle' },
    };
  });

  const bitMapped = bitProfiles.map(bp => {
    const fullId = BIT_PREFIX + bp.id;
    const owner = agentProfileLeases.owner(fullId);
    const connected = Boolean(bitBrowser?.getConnection(bp.id));
    const tabCount = [...windows.values()].filter(e => e.profileId === fullId).length;
    return {
      id: fullId,
      rawBitId: bp.id,
      provider: 'bitbrowser',
      seq: bp.seq,
      name: bp.name,
      ...(bp.group && { group: bp.group }),
      ...(bp.notes && { notes: bp.notes }),
      coreProduct: bp.coreProduct,
      coreVersion: bp.coreVersion,
      coreMajor: bp.coreMajor,
      keepOpenAfterTask: bitBrowser.shouldKeepOpen(bp.id, bp.group),
      open: Boolean(bp.running || connected || tabCount > 0),
      connected,
      tabCount,
      savedTabs: 0,
      mode: collectionProfiles.has(fullId) ? 'collection' : 'realtime',
      occupancy: owner
        ? { state: 'occupied', agentName: owner.name, ownedByCaller: owner.sessionId === sessionId }
        : { state: 'idle' },
    };
  });

  return { defaultId, profiles: [...localMapped, ...bitMapped] };
}

async function runFanoutWithProfileLease(target, fn, { external = false, sessionId = '', fanOpId = '', scopeFor } = {}) {
  if (profileChanges.has(target.id)) {
    throw Object.assign(Error('此 Profile 正在打开或关闭。'), { code: 'profile_busy' });
  }
  if (external && sessionId && typeof scopeFor === 'function') {
    checkAgentConnection(sessionId);
    const fanTaskKey = `fanout:${fanOpId}:${target.id}`;
    try {
      return await agentProfileLeases.run(target.id, scopeFor(fanTaskKey), fn);
    } finally {
      for (const lease of agentProfileLeases.prepareFinish(sessionId, fanTaskKey, false)) {
        lease.release(() => false);
      }
    }
  }
  return fn();
}

async function openProfileFanoutTab(target, url, { timeoutMs = 15_000, waitUntil = 'domcontentloaded', resourcePolicy = 'turbo', feedConfig = null } = {}) {
  const attachFeedAndLoad = async (page, engine) => {
    if (resourcePolicy && resourcePolicy !== 'none') {
      await applyResourcePolicy(page, resourcePolicy).catch(() => {});
    }
    let feedTap = null;
    if (feedConfig?.prefix) {
      feedTap = new NetworkJsonTap({ engine });
      await feedTap.request({
        mode: 'start',
        prefix: feedConfig.prefix,
        ...(feedConfig.allowSubdomains && { allowSubdomains: true }),
        ...(Array.isArray(feedConfig.pick) && feedConfig.pick.length && { pick: feedConfig.pick }),
        ...(feedConfig.graphqlOperation && { graphqlOperation: feedConfig.graphqlOperation }),
        maxBodyBytes: 262144,
      }).catch(() => { feedTap = null; });
    }
    await page.loadURL(url, { timeoutMs, waitUntil });
    return feedTap;
  };

  if (isBitProfileId(target.id)) {
    const rawId = rawBitId(target.id);
    const connEntry = await bitBrowser.ensureProfileConnected(rawId);
    setBitProfileRunning(rawId, true);
    let page = null;
    try {
      page = await connEntry.conn.createPage({ url: 'about:blank', background: true });
      const engine = new BrowserEngine({ view: { webContents: page }, id: 'mpf-' + randomUUID().slice(0, 8) });
      const feedTap = await attachFeedAndLoad(page, engine);
      return {
        profileId: target.id,
        profileName: target.name,
        provider: 'bitbrowser',
        rawBitId: rawId,
        conn: connEntry.conn,
        page,
        engine,
        feedTap,
      };
    } catch (error) {
      if (page) {
        await connEntry.conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
      }
      const remaining = [...windows.values()].filter(e => e.profileId === target.id);
      if (!remaining.length) {
        await bitBrowser.handleTaskFinished(rawId, { hasRemainingWork: false }).catch(() => {});
      }
      throw error;
    }
  }
  const existingInst = chromeProvider.getInstance(target.id);
  if (existingInst?.proxyRestartRequired) {
    throw Object.assign(Error('该 Profile 的代理模式已切换，请先重启 Profile 使新路由生效。'), { code: 'profile_proxy_restart_required' });
  }
  const { proxyUpstream, requireProxy } = await resolveProxyOptionsForLocalProfile(target.id);
  const extensionDirs = library?.extensionDirsForProfile(target.id) || [];
  const wasRunning = Boolean(existingInst);
  const opened = await chromeProvider.openTab(target.id, {
    url: 'about:blank',
    background: true,
    launchMode: isSmoke ? 'headless' : (target.launchMode || 'behind'),
    proxyUpstream,
    requireProxy,
    extensionDirs,
    enableExtensionDebugging: true,
    lang: target.lang || '',
    timezone: target.timezone || '',
    muted: true,
  });
  try {
    const engine = new BrowserEngine({ view: { webContents: opened.page }, id: 'mpf-' + randomUUID().slice(0, 8) });
    const feedTap = await attachFeedAndLoad(opened.page, engine);
    return {
      profileId: target.id,
      profileName: target.name,
      provider: 'chrome',
      wasRunning,
      conn: opened.instance.conn,
      page: opened.page,
      engine,
      feedTap,
    };
  } catch (error) {
    await opened.instance.conn.send('Target.closeTarget', { targetId: opened.page.targetId }).catch(() => {});
    if (!wasRunning && ![...windows.values()].some(e => e.profileId === target.id)) {
      await chromeProvider.closeProfile(target.id).catch(() => {});
    }
    throw error;
  }
}

async function closeProfileFanoutTab(handle) {
  await handle.conn?.send('Target.closeTarget', { targetId: handle.page.targetId }).catch(() => {});
  const remaining = [...windows.values()].filter(e => e.profileId === handle.profileId);
  if (handle.provider === 'bitbrowser') {
    if (!remaining.length) {
      await bitBrowser.handleTaskFinished(handle.rawBitId, { hasRemainingWork: false }).catch(() => {});
    }
  } else if (!handle.wasRunning && !remaining.length) {
    await chromeProvider.closeProfile(handle.profileId).catch(() => {});
  }
}

async function capSyncFanoutResponse(rawRes, { saveToFile = false, windowId = '', profileId = '', kind = 'fanout', purpose = '并行提取' } = {}) {
  const SAFE_INLINE_BYTES = 460 * 1024;
  const fullBytes = Buffer.byteLength(JSON.stringify(rawRes));
  if (!saveToFile && fullBytes <= SAFE_INLINE_BYTES) return rawRes;
  const saved = fanoutJobs
    ? await fanoutJobs.saveSyncSnapshot({ windowId, profileId, purpose, kind, rows: rawRes.results || [], summary: rawRes })
    : null;
  if (fullBytes <= SAFE_INLINE_BYTES) {
    return { ...rawRes, ...(saved ? { jobId: saved.id, resultFile: saved.resultFile } : {}) };
  }
  const bounded = [];
  let used = 0;
  for (const row of rawRes.results || []) {
    const b = Buffer.byteLength(JSON.stringify(row));
    if (bounded.length && used + b > SAFE_INLINE_BYTES - 8192) break;
    bounded.push(row);
    used += b;
  }
  return {
    ...rawRes,
    results: bounded,
    truncatedInline: true,
    inlineCount: bounded.length,
    ...(saved ? { jobId: saved.id, resultFile: saved.resultFile } : {}),
    hint: '结果体积较大，完整结果已自动落盘；可用 browser_crawl_rows 分页读取或传 exportFormat:"csv" 一键导出。',
  };
}

async function executeFanoutBackgroundJob({ record, spec, signal, onRow }) {
  if (record.kind === 'fanout_profiles') {
    const resolvedTargets = (spec.targets || []).map(item => {
      const ref = typeof item.profile === 'object' ? item.profile.id : item.profile;
      const found = resolveAnyProfile(ref);
      return { target: found || { id: String(ref), name: String(ref) }, url: item.url };
    });
    return runMultiProfileFanout({
      targets: resolvedTargets,
      concurrency: spec.concurrency,
      mode: spec.mode || 'article',
      selector: spec.selector,
      fields: spec.fields,
      readySelector: spec.readySelector,
      scrollSteps: spec.scrollSteps || 0,
      scrollDelayMs: spec.scrollDelayMs || 250,
      feedPrefix: spec.feedPrefix || '',
      feedAllowSubdomains: spec.feedAllowSubdomains === true,
      feedPick: spec.feedPick,
      feedGraphqlOperation: spec.feedGraphqlOperation || '',
      fastLoad: spec.fastLoad !== false,
      resourcePolicy: spec.resourcePolicy || 'turbo',
      retries: spec.retries ?? 1,
      timeoutMs: spec.timeoutMs,
      maxChars: spec.maxChars,
      maxProfiles: MAX_BG_PROFILES,
      signal,
      runWithProfile: (target, fn) => runFanoutWithProfileLease(target, fn),
      openProfileTab: openProfileFanoutTab,
      closeProfileTab: closeProfileFanoutTab,
      onRow,
    });
  }
  const profileId = record.profileId;
  let conn;
  if (isBitProfileId(profileId)) {
    const bitEntry = await bitBrowser.ensureProfileConnected(rawBitId(profileId));
    setBitProfileRunning(rawBitId(profileId), true);
    conn = bitEntry.conn;
  } else {
    const inst = chromeProvider.getInstance(profileId);
    if (!inst?.conn?.isOpen()) throw new Error('目标环境浏览器已关闭，请先打开该环境后再续跑。');
    conn = inst.conn;
  }
  return runAuthenticatedFanout({
    urls: spec.urls,
    concurrency: spec.concurrency,
    mode: spec.mode || 'article',
    selector: spec.selector,
    fields: spec.fields,
    readySelector: spec.readySelector,
    scrollSteps: spec.scrollSteps || 0,
    scrollDelayMs: spec.scrollDelayMs || 250,
    feedPrefix: spec.feedPrefix || '',
    feedAllowSubdomains: spec.feedAllowSubdomains === true,
    feedPick: spec.feedPick,
    feedGraphqlOperation: spec.feedGraphqlOperation || '',
    fastLoad: spec.fastLoad !== false,
    resourcePolicy: spec.resourcePolicy || 'turbo',
    retries: spec.retries ?? 1,
    timeoutMs: spec.timeoutMs,
    maxChars: spec.maxChars,
    maxUrls: MAX_BG_URLS,
    signal,
    onRow,
    async acquireWorkerTab() {
      const page = await conn.createPage({ url: 'about:blank', background: true });
      return { page, engine: new BrowserEngine({ view: { webContents: page }, id: 'fanout-bg-' + randomUUID().slice(0, 8) }) };
    },
    async releaseWorkerTab({ page }) {
      await conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
    },
  });
}

function publicState() {
  const { profiles: items, defaultId } = publicProfiles();
  return {
    windows: [...windows.values()].filter(entry => !entry.temporaryProfile).map(publicWindow),
    jobs: allJobs().map(ledgerJob),
    demoUrl: demoBase,
    chromium: chromeDetection.selected?.version || process.versions.chrome,
    chrome: {
      available: chromeDetection.available,
      selected: chromeDetection.selected,
      candidates: chromeDetection.candidates,
    },
    bitbrowser: {
      enabled: bitConfig.enabled,
      reachable: bitReachable,
      baseUrl: bitConfig.baseUrl,
      hasToken: bitConfig.hasToken,
      maxConcurrentWindows: bitConfig.maxConcurrentWindows,
      keepOpenIds: bitConfig.keepOpenIds,
      keepOpenGroups: bitConfig.keepOpenGroups,
      syncedCount: bitProfiles.length,
      connectedCount: bitBrowser ? bitBrowser.listConnectedProfileIds().length : 0,
    },
    settings: { ...appSettings },
    siteSkills: siteSkills ? siteSkills.list() : [],
    platform: process.platform,
    profiles: items,
    defaultProfileId: defaultId,
    memory: { freeMB: Math.round(freemem() / mib), totalMB: Math.round(totalmem() / mib) },
  };
}

async function collectProfileCredentials(profileId, { origin, includeSecrets = false } = {}) {
  const canReveal = Boolean(includeSecrets && appSettings.allowAgentReadSecrets !== false);
  const vaultItems = profileCredentials ? profileCredentials.list(profileId, { origin, includeSecrets: canReveal }) : [];
  const merged = [...vaultItems];

  if (isBitProfileId(profileId) && bitConfig.enabled && bitBrowser) {
    try {
      const detail = await bitBrowser.getProfileDetail(rawBitId(profileId));
      const c = detail?.credential;
      if (c && (c.username || c.password || c.totpSecret)) {
        const alreadyInVault = merged.some(v =>
          v.source === 'bitbrowser' ||
          (c.username && v.username && v.username.toLowerCase() === c.username.toLowerCase() &&
            (!c.origin || !v.origin || originMatchScore(v.origin, c.origin) > 0)));
        if (!alreadyInVault) {
          const totp = c.totpSecret ? generateTotp(c.totpSecret) : null;
          const cleanOrigin = normalizeOrigin(c.origin) || normalizeOrigin(c.platform) || '';
          const record = {
            credentialId: c.credentialId,
            profileId,
            origin: cleanOrigin,
            ...(c.rawUrl && c.rawUrl !== cleanOrigin ? { rawUrl: c.rawUrl } : {}),
            platform: c.platform || '',
            username: c.username || '',
            hasPassword: Boolean(c.password),
            hasTotp: Boolean(c.totpSecret),
            source: 'bitbrowser',
            ...(canReveal && c.password ? { password: c.password } : {}),
            ...(canReveal && c.totpSecret ? { totpSecret: c.totpSecret } : {}),
            ...(canReveal && totp ? { totpCode: totp.code, totpRemainingSeconds: totp.remainingSeconds } : {}),
          };
          if (!origin || !record.origin || originMatchScore(record.origin, origin) > 0) {
            merged.push(record);
          }
        }
      }
    } catch {}
  }
  return merged;
}

async function resolveProfileCredentialSecrets(profileId, { credentialId, origin } = {}) {
  const rawVault = profileCredentials ? profileCredentials.list(profileId, { includeSecrets: true }) : [];
  const candidates = [...rawVault];
  if (isBitProfileId(profileId) && bitConfig.enabled && bitBrowser) {
    try {
      const detail = await bitBrowser.getProfileDetail(rawBitId(profileId));
      const c = detail?.credential;
      if (c && (c.username || c.password || c.totpSecret)) {
        candidates.push({
          credentialId: c.credentialId,
          profileId,
          origin: normalizeOrigin(c.origin) || normalizeOrigin(c.platform) || '',
          ...(c.rawUrl ? { rawUrl: c.rawUrl } : {}),
          platform: c.platform || '',
          username: c.username || '',
          password: c.password || '',
          totpSecret: c.totpSecret || '',
          hasPassword: Boolean(c.password),
          hasTotp: Boolean(c.totpSecret),
          source: 'bitbrowser',
        });
      }
    } catch {}
  }
  if (!candidates.length) return null;
  if (credentialId) return candidates.find(c => c.credentialId === credentialId) || null;
  if (origin) {
    const scored = candidates
      .map(c => ({ c, score: originMatchScore(c.origin || c.platform, origin) }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length) return scored[0].c;
  }
  if (candidates.length === 1) return candidates[0];
  return candidates.find(c => c.source === 'bitbrowser') || candidates[0];
}

async function buildProfileDetail(target, { includeSecrets = false } = {}) {
  const canReveal = Boolean(includeSecrets && appSettings.allowAgentReadSecrets !== false);
  const credentials = await collectProfileCredentials(target.id, { includeSecrets: canReveal });
  const runningTabs = [...windows.values()].filter(e => e.profileId === target.id).length;
  if (isBitProfileId(target.id)) {
    let detail = null;
    if (bitConfig.enabled && bitBrowser) {
      detail = await bitBrowser.getProfileDetail(rawBitId(target.id)).catch(() => null);
    }
    const { credential: _rawCred, ...rest } = detail || {};
    return {
      id: target.id,
      rawBitId: rawBitId(target.id),
      provider: 'bitbrowser',
      name: detail?.name || target.name,
      group: detail?.group ?? target.group ?? '',
      platform: detail?.platform || '',
      url: detail?.url || '',
      notes: detail?.notes ?? target.notes ?? '',
      coreProduct: detail?.coreProduct || target.coreProduct || 'chrome',
      coreVersion: detail?.coreVersion || target.coreVersion || null,
      coreMajor: detail?.coreMajor || target.coreMajor || null,
      open: Boolean(bitBrowser?.getConnection(rawBitId(target.id)) || runningTabs > 0 || target.running),
      tabCount: runningTabs,
      keepOpenAfterTask: bitBrowser ? bitBrowser.shouldKeepOpen(rawBitId(target.id), detail?.group || target.group) : false,
      proxySummary: detail?.proxySummary || { mode: 'provider_managed' },
      browserFlags: detail?.browserFlags || {},
      extra: detail?.extra || {},
      allowAgentReadSecrets: appSettings.allowAgentReadSecrets !== false,
      credentials,
      ...rest,
      id: target.id,
      credentials,
    };
  }
  const meta = profiles.get(target.id) || target;
  const proxyStatus = profileProxies?.status(target.id);
  const extensions = library?.extensionStatus(target.id) || [];
  return {
    id: target.id,
    provider: 'chrome',
    name: meta.name,
    group: meta.group || '',
    notes: meta.notes || '',
    tags: meta.tags || [],
    color: meta.color || '',
    launchMode: meta.launchMode || appSettings.defaultLaunchMode || 'behind',
    lang: meta.lang || '',
    timezone: meta.timezone || '',
    muted: meta.muted === true,
    assetDiet: meta.assetDiet === true,
    startupUrls: meta.startupUrls || [],
    open: Boolean(chromeProvider?.getInstance(target.id) || runningTabs > 0),
    tabCount: runningTabs,
    mode: collectionProfiles.has(target.id) ? 'collection' : 'realtime',
    proxySummary: proxyStatus ? {
      mode: proxyStatus.mode || 'system',
      protocol: proxyStatus.protocol || undefined,
      egressStatus: proxyStatus.egressStatus || 'inactive',
      ...(proxyStatus.egress && { egress: proxyStatus.egress }),
      ...(proxyStatus.restartRequired && { restartRequired: true }),
    } : { mode: 'system' },
    browserFlags: {
      muted: meta.muted === true,
      assetDiet: meta.assetDiet === true,
      launchMode: meta.launchMode || appSettings.defaultLaunchMode || 'behind',
    },
    extensions: extensions.map(ext => ({ id: ext.id, name: ext.name, version: ext.version })),
    allowAgentReadSecrets: appSettings.allowAgentReadSecrets !== false,
    credentials,
  };
}

function checkAgentProfile(profileId, sessionId) {
  const owner = agentProfileLeases.owner(profileId);
  if (!owner || owner.sessionId === sessionId) return;
  const { profiles: items, defaultId } = publicProfiles(sessionId);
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
  if (!id || !findProfileMeta(id) || !['realtime', 'collection'].includes(mode)) throw Error('请选择 Profile 和使用模式。');
  const collecting = mode === 'collection';
  const affected = [...windows.values()].filter(entry => entry.profileId === id);
  if (affected.some(entry => backgroundOwns(entry.id))) throw Error('请先等此 Profile 的任务结束。');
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
    const selected = profile === undefined ? undefined : resolveAnyProfile(profile);
    if (profile !== undefined && !selected) throw Error('找不到此 Profile。');
    if (external && selected) checkAgentProfile(selected.id, sessionId);
    return [...windows.values()].filter(entry => accessible(entry) && (!selected || selected.id === entry.profileId))
      .slice(offset, limit === undefined ? undefined : offset + limit).map(agentWindow);
  }
  if (action === 'profiles') {
    if (args.refresh === true && bitConfig.enabled) {
      try {
        bitProfiles = await bitBrowser.listProfiles();
        bitReachable = true;
      } catch (error) {
        bitReachable = false;
        emit('state', publicState());
        throw error;
      }
      emit('state', publicState());
    }
    if (args.detail === true || args.profile) {
      const target = resolveAnyProfile(args.profile);
      if (!target) throw Error(`找不到环境：${args.profile || '默认资料'}`);
      if (external) checkAgentProfile(target.id, sessionId);
      if (args.includeSecrets === true && appSettings.allowAgentReadSecrets === false) {
        throw Object.assign(Error('当前设置已关闭「允许 Agent 读取凭据明文」，请改用 browser_credentials(action:"fill") 免明文回填，或在设置中开启。'), { code: 'secret_read_disabled' });
      }
      return buildProfileDetail(target, { includeSecrets: args.includeSecrets === true });
    }
    const base = publicProfiles(sessionId);
    const allItems = base.profiles;
    const allGroups = [...new Set(allItems.map(p => p.group).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const hasFilters = Object.keys(args).length > 0;
    let list = allItems;
    if (args.provider && args.provider !== 'all') {
      list = list.filter(p => p.provider === args.provider);
    }
    if (typeof args.group === 'string' && args.group.trim()) {
      const targetGroup = args.group.trim().toLowerCase();
      const exact = list.filter(p => (p.group || '').toLowerCase() === targetGroup);
      list = exact.length ? exact : list.filter(p => (p.group || '').toLowerCase().includes(targetGroup));
    }
    if (args.openOnly === true) {
      list = list.filter(p => p.open === true);
    }
    if (typeof args.search === 'string' && args.search.trim()) {
      const q = args.search.trim().toLowerCase();
      list = list.filter(p => `${p.name} ${p.group || ''} ${p.notes || ''} ${p.id} ${p.seq ?? ''}`.toLowerCase().includes(q));
    }
    const filteredCount = list.length;
    const offset = Number.isInteger(args.offset) ? args.offset : 0;
    const limit = Number.isInteger(args.limit) ? args.limit : undefined;
    const paged = limit === undefined ? list.slice(offset) : list.slice(offset, offset + limit);

    // Protect LLM context & credentials: when returning >30 profiles without explicit includeNotes, omit notes.
    const includeNotes = args.includeNotes !== undefined ? args.includeNotes : paged.length <= 30;
    const finalItems = includeNotes
      ? paged
      : paged.map(({ notes: _omitted, ...rest }) => rest);

    if (!hasFilters && includeNotes) {
      return { defaultId: base.defaultId, total: allItems.length, groups: allGroups, profiles: finalItems };
    }
    return {
      defaultId: base.defaultId,
      total: allItems.length,
      filtered: filteredCount,
      returned: finalItems.length,
      ...(offset > 0 && { offset }),
      ...(!includeNotes && { notesOmitted: true }),
      groups: allGroups,
      profiles: finalItems,
    };
  }
  if (action === 'updateProfile') {
    const targets = Array.isArray(args.profiles) ? args.profiles : [args.profile];
    const resolved = targets.map(ref => {
      const found = resolveAnyProfile(ref);
      if (!found) throw Error(`找不到环境：${ref}`);
      if (external) checkAgentProfile(found.id, sessionId);
      return found;
    });
    const localIds = resolved.filter(p => p.provider !== 'bitbrowser').map(p => p.id);
    const bitRawIds = resolved.filter(p => p.provider === 'bitbrowser').map(p => rawBitId(p.id));
    const patch = {
      ...(args.notes !== undefined && { notes: args.notes }),
      ...(args.group !== undefined && { group: args.group }),
    };

    for (const lid of localIds) {
      await profiles.updateMeta(lid, patch);
    }
    if (bitRawIds.length) {
      if (!bitConfig.enabled) throw Error('比特浏览器桥接未启用，无法更新比特环境标签。');
      await bitBrowser.updateProfileMeta(bitRawIds, {
        remark: args.notes,
        groupName: args.group,
      });
      // Sync updated remark/group into in-memory bitProfiles cache immediately.
      for (const bp of bitProfiles) {
        if (!bitRawIds.includes(bp.id)) continue;
        if (args.notes !== undefined) bp.notes = args.notes.slice(0, 300);
        if (args.group !== undefined) {
          const meta = bitBrowser.profileMeta.get(bp.id);
          bp.group = meta?.group || args.group;
          bp.keepOpenAfterTask = bitBrowser.shouldKeepOpen(bp.id, bp.group);
        }
      }
    }
    emit('state', publicState());
    return {
      ok: true,
      updated: resolved.length,
      profileIds: resolved.map(p => p.id),
      ...(args.notes !== undefined && { notes: args.notes }),
      ...(args.group !== undefined && { group: args.group }),
    };
  }
  if (action === 'siteSkills') {
    if (!siteSkills) throw Object.assign(Error('站点技能库尚未初始化。'), { code: 'site_skill_unavailable' });
    if (args.mode === 'list') return siteSkills.list();
    if (args.mode === 'read') {
      let targetId = args.id;
      if (!targetId && (args.url || args.domain)) {
        const probeUrl = args.url || (/^https?:\/\//i.test(args.domain) ? args.domain : `https://${args.domain}/`);
        targetId = siteSkills.matchUrl(probeUrl)?.id;
      }
      const text = targetId ? siteSkills.renderMarkdown(targetId) : null;
      if (!text) throw Object.assign(Error(`找不到 Site Skill：${args.id || args.domain || args.url}`), { code: 'site_skill_not_found' });
      return { id: targetId, text };
    }
    // Always authorize any supplied windowId before using it as visited-host evidence (#DB-P1-5).
    let authorizedWindow = null;
    if (args.windowId) {
      authorizedWindow = entryFor(args.windowId);
      checkEntry(authorizedWindow);
      const winUrl = authorizedWindow.view?.webContents?.getURL?.() || authorizedWindow.url || '';
      if (sessionId && winUrl) recordSessionHost(sessionId, winUrl);
    }
    const visitedHosts = external && sessionId
      ? collectVisitedHostsForSession(sessionId, authorizedWindow?.id)
      : null;

    if (args.mode === 'learn') {
      const inferredUrl = args.url || (authorizedWindow ? (authorizedWindow.view?.webContents?.getURL?.() || authorizedWindow.url || '') : '');
      const autoApply = appSettings.siteSkillAutoApply !== false;
      const learned = await siteSkills.learn({
        id: args.id,
        domain: args.domain,
        url: inferredUrl,
        name: args.name,
        when: args.when,
        doText: args.do,
        sourceAgent: client?.name || (source === 'human' ? 'User' : 'Agent'),
        autoApply,
        visitedHosts,
      });
      emit('state', publicState());
      pushLiveEvent({
        source: source === 'human' ? 'desktop' : 'agent',
        agent: client?.name || 'Agent',
        action: 'siteSkillLearn',
        verb: learned.applied ? '沉淀站点经验' : '提议站点经验',
        detail: `${learned.skillName} · ${args.when}`,
        outcome: learned.applied ? `已自动生效（共 ${learned.learnedCount} 条 · 可回滚）` : '等待桌面端采纳',
        status: 'ok',
      });
      return learned;
    }
    if (args.mode === 'forget') {
      const removed = await siteSkills.forget({
        id: args.id,
        ruleId: args.ruleId,
        when: args.when,
        actor: client?.name || 'Agent',
        visitedHosts,
      });
      emit('state', publicState());
      pushLiveEvent({
        source: source === 'human' ? 'desktop' : 'agent',
        agent: client?.name || 'Agent',
        action: 'siteSkillForget',
        verb: '移除站点经验',
        detail: `${args.id} · ${removed.rule?.when || args.ruleId || ''}`,
        outcome: `剩余 ${removed.learnedCount} 条（可回滚）`,
        status: 'ok',
      });
      return removed;
    }
    if (args.mode === 'rollback') {
      const rolled = await siteSkills.rollback(args.id, args.versionId, { visitedHosts });
      emit('state', publicState());
      pushLiveEvent({
        source: source === 'human' ? 'desktop' : 'agent',
        agent: client?.name || 'Agent',
        action: 'siteSkillRollback',
        verb: '回滚站点技能',
        detail: rolled.skillName,
        outcome: rolled.prunedEmptySkill
          ? `已回滚至版本 ${rolled.restoredVersionId} 并自动清理空壳技能`
          : `已回滚至版本 ${rolled.restoredVersionId}（剩余 ${rolled.learnedCount} 条）`,
        status: 'ok',
      });
      return rolled;
    }
    if (args.mode === 'delete') {
      const deleted = await siteSkills.remove(args.id, { visitedHosts });
      emit('state', publicState());
      pushLiveEvent({
        source: source === 'human' ? 'desktop' : 'agent',
        agent: client?.name || 'Agent',
        action: 'siteSkillDelete',
        verb: '删除站点技能',
        detail: deleted.name || deleted.id,
        outcome: '已清理自定义技能',
        status: 'ok',
      });
      return deleted;
    }
    throw Object.assign(Error(`未知的 siteSkills 模式：${args.mode}`), { code: 'invalid_arguments' });
  }
  if (action === 'credentials') {
    const op = args.action;
    const winEntry = args.id ? entryFor(args.id) : null;
    if (winEntry) checkEntry(winEntry);
    const isEphemeralWindow = Boolean(winEntry?.temporaryProfile);
    let target = null;
    if (isEphemeralWindow) {
      if (args.profile) {
        target = resolveAnyProfile(args.profile);
      } else if (args.credentialId && op !== 'save') {
        const ownerProfileId = await profileCredentials?.findProfileIdByCredentialId?.(args.credentialId);
        if (ownerProfileId) target = findProfileMeta(ownerProfileId);
      }
      if (!target) {
        if (args.profile) throw Error(`找不到环境：${args.profile}`);
        throw Object.assign(
          Error(op === 'save'
            ? '隐身临时标签页（ephemeral）无持久化环境，无法直接保存凭据；请显式传入持久化 profile 参数（如默认资料或具体环境名/ID）。'
            : '隐身临时标签页（ephemeral）无绑定持久化环境；请显式传入 profile 或 credentialId 以安全回填/读取凭据。'),
          { code: 'ephemeral_profile_not_persistent' },
        );
      }
      if (external) checkAgentProfile(target.id, sessionId);
    } else {
      target = winEntry
        ? (args.profile ? resolveAnyProfile(args.profile) : findProfileMeta(winEntry.profileId))
        : resolveAnyProfile(args.profile);
      if (!target) throw Error(`找不到环境：${args.profile || '默认资料'}`);
      if (external && (!winEntry || (args.profile && target.id !== winEntry.profileId))) {
        checkAgentProfile(target.id, sessionId);
      }
    }
    const effectiveOrigin = args.origin || (winEntry?.url && /^https?:\/\//i.test(winEntry.url) ? winEntry.url : '');

    if (op === 'list') {
      const wantSecrets = args.includeSecrets === true;
      if (wantSecrets && appSettings.allowAgentReadSecrets === false) {
        throw Object.assign(Error('当前设置已关闭「允许 Agent 读取凭据明文」，请改用 action:"fill" 免明文回填或在设置中开启。'), { code: 'secret_read_disabled' });
      }
      const credentials = await collectProfileCredentials(target.id, { origin: effectiveOrigin || undefined, includeSecrets: wantSecrets });
      return {
        profileId: target.id,
        profileName: target.name,
        provider: target.provider,
        allowAgentReadSecrets: appSettings.allowAgentReadSecrets !== false,
        credentials,
      };
    }
    if (op === 'get') {
      if (appSettings.allowAgentReadSecrets === false) {
        throw Object.assign(Error('当前设置已关闭「允许 Agent 读取凭据明文」，请改用 action:"fill" 免明文回填或在设置中开启。'), { code: 'secret_read_disabled' });
      }
      const found = await resolveProfileCredentialSecrets(target.id, { credentialId: args.credentialId, origin: effectiveOrigin || undefined });
      if (!found) throw Object.assign(Error('该环境未找到匹配的已保存凭据。'), { code: 'credential_not_found' });
      const totp = found.totpSecret ? generateTotp(found.totpSecret) : null;
      return {
        ...found,
        ...(totp ? { totpCode: totp.code, totpRemainingSeconds: totp.remainingSeconds } : {}),
      };
    }
    if (op === 'totp') {
      const found = await resolveProfileCredentialSecrets(target.id, { credentialId: args.credentialId, origin: effectiveOrigin || undefined });
      if (!found?.totpSecret) throw Object.assign(Error('该凭据未配置 2FA / TOTP 密钥。'), { code: 'totp_not_configured' });
      const totp = generateTotp(found.totpSecret);
      if (!totp) throw Object.assign(Error('2FA / TOTP 密钥格式无效。'), { code: 'invalid_totp_secret' });
      return {
        credentialId: found.credentialId,
        profileId: target.id,
        username: found.username || '',
        origin: found.origin || '',
        totpCode: totp.code,
        remainingSeconds: totp.remainingSeconds,
        period: totp.period,
      };
    }
    if (op === 'save') {
      const saved = await profileCredentials.save(target.id, {
        credentialId: args.credentialId,
        origin: effectiveOrigin || undefined,
        platform: args.platform,
        username: args.username,
        password: args.password,
        totpSecret: args.totpSecret,
        email: args.email,
        phone: args.phone,
        recoveryNotes: args.recoveryNotes,
        source: 'tmd_vault',
      });
      let syncedToProvider = false;
      if (args.syncToProvider === true && isBitProfileId(target.id) && bitConfig.enabled) {
        const res = await bitBrowser.syncCredentialToProfile(rawBitId(target.id), {
          username: args.username,
          password: args.password,
          totpSecret: args.totpSecret,
          platform: args.platform,
          url: args.origin || effectiveOrigin || undefined,
        });
        syncedToProvider = Boolean(res?.synced);
      }
      return { ok: true, saved: true, syncedToProvider, credential: saved };
    }
    if (op === 'delete') {
      return profileCredentials.remove(target.id, args.credentialId);
    }
    if (op === 'fill') {
      if (!winEntry) throw Error('自动回填凭据需要提供目标窗口 id。');
      if (winEntry.humanLock && source !== 'human') {
        throw Object.assign(Error('用户正在手动操作此窗口（人工接管锁已开启），请等待解锁后再继续。'), { code: 'human_locked' });
      }
      // If caller explicitly selected a child frameId, inspect topology first so origin lookup binds to that frame (#DB-P1-1).
      let explicitFrame = null;
      let frameTopology = null;
      if (args.frameId) {
        frameTopology = await winEntry.engine.frameSessions.read().catch(() => null);
        explicitFrame = (frameTopology?.frames || []).find(f => f && f.id === args.frameId && !String(f.url || '').startsWith('chrome-extension://')) || null;
        if (!explicitFrame) {
          throw Object.assign(Error(`找不到目标子帧：${args.frameId}`), { code: 'frame_unavailable' });
        }
      }
      const fillLookupOrigin = args.origin || (explicitFrame?.url && /^https?:\/\//i.test(explicitFrame.url) ? explicitFrame.url : effectiveOrigin);
      const found = await resolveProfileCredentialSecrets(target.id, { credentialId: args.credentialId, origin: fillLookupOrigin || undefined });
      if (!found) throw Object.assign(Error('当前环境与站点未找到可回填的凭据，请先用 action:"save" 保存或检查档案账密。'), { code: 'credential_not_found' });
      const totp = found.totpSecret ? generateTotp(found.totpSecret) : null;
      const loginName = found.username || found.email || '';

      const settleAfterCredentialFill = async () => {
        const SUBMIT_RE = /(?:log\s*in|sign\s*in|continue|submit|next|登录|登入|继续|提交|下一步)/i;
        const waitFrames = () => winEntry.page.sendCommand?.('Runtime.evaluate', {
          expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
          awaitPromise: true,
          returnByValue: true,
        }).catch(() => {});

        await new Promise(r => setTimeout(r, 220));
        await waitFrames();

        let lastSnap = await winEntry.engine.observe({ scope: 'visible' }).catch(() => null);
        const deadline = performance.now() + 650;
        while (performance.now() < deadline && lastSnap && !winEntry.page.isDestroyed?.()) {
          const hasDisabledSubmit = Array.isArray(lastSnap.elements) && lastSnap.elements.some(el =>
            el.role === 'button' && el.state?.disabled === true && SUBMIT_RE.test(el.name || '')
          );
          await new Promise(r => setTimeout(r, 90));
          if (winEntry.page.isDestroyed?.()) break;
          await waitFrames();
          const nextSnap = await winEntry.engine.observe({ scope: 'visible' }).catch(() => null);
          if (!nextSnap) break;
          const sameRevision = nextSnap.revision === lastSnap.revision;
          lastSnap = nextSnap;
          if (!hasDisabledSubmit && sameRevision) break;
        }
        return lastSnap;
      };

      // Explicit ref mode (supports both fast fill & character-by-character type)
      if (args.usernameRef || args.passwordRef || args.totpRef) {
        const filled = [];
        const fillOne = async (refName, label, value) => {
          if (!refName || !value) return;
          const snap = await winEntry.engine.observe({ scope: 'all' });
          if (args.mode === 'type') {
            await winEntry.engine.act({ type: 'click', ref: refName, revision: snap.revision });
            const focused = await winEntry.engine.observe({ focus: true });
            if (focused.focus?.focusId) {
              const r = await winEntry.engine.act({ type: 'type', focusId: focused.focus.focusId, text: value });
              if (r?.ok) filled.push(label);
              return;
            }
          }
          const r = await winEntry.engine.act({ type: 'fill', ref: refName, revision: snap.revision, text: value });
          if (r?.ok) filled.push(label);
        };
        await fillOne(args.usernameRef, 'username', loginName);
        await fillOne(args.passwordRef, 'password', found.password);
        await fillOne(args.totpRef, 'totp', totp?.code);
        // Settle reactive form validation & delayed submit unlock before capturing final revision (#F13, #F13.2).
        const afterSnap = await settleAfterCredentialFill();
        return {
          ok: filled.length > 0,
          verified: filled.length > 0,
          filled,
          credentialId: found.credentialId,
          username: loginName,
          hasTotpUsed: filled.includes('totp'),
          protected: true,
          ...(afterSnap?.revision && { revision: afterSnap.revision }),
        };
      }

      // Universal Shadow-DOM + Origin-Bound Cross-Origin iframe (OOPIF) login field auto-fill (#B7, #H2, #DB-P1-1, #v132-5)
      // (never leaks plaintext password in result, prefers email on <input type="email">, and never fills unauthorized third-party iframes!)
      const fillPayload = {
        username: found.username || '',
        email: found.email || '',
        password: found.password || '',
        totpCode: totp?.code || '',
      };
      const makeFillCode = payload => `(${fillLoginFieldsInDocument.toString()})(${JSON.stringify(payload)})`;
      const topLiveUrl = winEntry.view?.webContents?.getURL?.() || winEntry.url || '';
      const boundCredOrigin = found.origin || '';
      const topAuthorized = !explicitFrame && (!boundCredOrigin || isFrameOriginAuthorizedForCredential(topLiveUrl, boundCredOrigin));
      let fillRes = topAuthorized
        ? await winEntry.page.executeJavaScriptInIsolatedWorld(1024, [{ code: makeFillCode(fillPayload) }]).catch(() => ({
            ok: false, filled: [], skipped: [], detectedFields: {},
          }))
        : { ok: false, filled: [], skipped: [], detectedFields: {} };
      const filledSet = new Set(fillRes?.filled || []);
      const detected = { ...(fillRes?.detectedFields || {}) };
      let filledInChildFrame = false;

      let usedEmail = Boolean(fillRes?.usedEmail);
      const missingUsername = Boolean((fillPayload.username || fillPayload.email) && !filledSet.has('username'));
      const missingPassword = Boolean(fillPayload.password && !filledSet.has('password'));
      const missingTotp = Boolean(fillPayload.totpCode && !filledSet.has('totp'));
      if (missingUsername || missingPassword || missingTotp) {
        const topo = frameTopology || await winEntry.engine.frameSessions.read().catch(() => null);
        const candidateFrames = explicitFrame
          ? [explicitFrame]
          : (topo?.frames || []).filter(f => f && f.parentId && !String(f.url || '').startsWith('chrome-extension://'));
        const allowedOriginAnchor = boundCredOrigin || topLiveUrl;
        const authorizedFrames = candidateFrames.filter(f => {
          if (explicitFrame && !boundCredOrigin) return true;
          return isFrameOriginAuthorizedForCredential(f.url, allowedOriginAnchor);
        });
        if (explicitFrame && !authorizedFrames.length) {
          throw Object.assign(
            Error('安全护栏：所选凭据的所属域名与目标 iframe 来源不匹配，已阻止跨站凭据回填。请为该 iframe 域名保存独立凭据后再回填。'),
            { code: 'credential_frame_origin_mismatch' }
          );
        }
        for (const frame of authorizedFrames) {
          const remainPayload = {
            username: filledSet.has('username') ? '' : fillPayload.username,
            email: filledSet.has('username') ? '' : fillPayload.email,
            password: filledSet.has('password') ? '' : fillPayload.password,
            totpCode: filledSet.has('totp') ? '' : fillPayload.totpCode,
          };
          if (!remainPayload.username && !remainPayload.email && !remainPayload.password && !remainPayload.totpCode) break;
          try {
            const { executionContextId } = await winEntry.engine.command('Page.createIsolatedWorld', {
              frameId: frame.id,
              worldName: 'TaskMaster.isolated.1024',
              grantUniveralAccess: false,
            }, frame.sessionId);
            const ev = await winEntry.engine.command('Runtime.evaluate', {
              contextId: executionContextId,
              expression: makeFillCode(remainPayload),
              awaitPromise: true,
              returnByValue: true,
            }, frame.sessionId);
            const subRes = ev?.result?.value;
            if (subRes && typeof subRes === 'object') {
              for (const k of subRes.filled || []) {
                filledSet.add(k);
                filledInChildFrame = true;
              }
              if (subRes.usedEmail) usedEmail = true;
              if (subRes.detectedFields?.username) detected.username = true;
              if (subRes.detectedFields?.password) detected.password = true;
              if (subRes.detectedFields?.totp) detected.totp = true;
            }
          } catch {}
        }
      }
      const finalFilled = [...filledSet];
      const finalSkipped = [];
      if ((fillPayload.username || fillPayload.email) && !filledSet.has('username')) finalSkipped.push('username');
      if (fillPayload.password && !filledSet.has('password')) finalSkipped.push('password');
      if (fillPayload.totpCode && !filledSet.has('totp')) finalSkipped.push('totp');

      // Settle reactive form validation & delayed submit unlock before capturing final revision (#F13, #F13.2).
      const afterSnap = await settleAfterCredentialFill();
      return {
        ok: finalFilled.length > 0,
        verified: finalFilled.length > 0,
        filled: finalFilled,
        skipped: finalSkipped,
        detectedFields: detected,
        ...(filledInChildFrame && { filledInChildFrame: true }),
        ...(usedEmail && { usedEmail: true }),
        credentialId: found.credentialId,
        username: usedEmail && found.email ? found.email : loginName,
        hasTotpUsed: filledSet.has('totp'),
        protected: true,
        ...(afterSnap?.revision && { revision: afterSnap.revision }),
      };
    }
    throw Error('未知的凭据操作类型。');
  }
  if (action === 'service') {
    return {
      running: true,
      visible: Boolean(host && !host.isDestroyed() && host.isVisible() && !host.isMinimized()),
      version: app.getVersion(),
      browser: 'native-chrome-cdp',
      chromium: chromeDetection.selected?.version || process.versions.chrome,
      chromeAvailable: chromeDetection.available,
      bitbrowserEnabled: bitConfig.enabled,
      electron: process.versions.electron,
    };
  }
  if (action === 'open') {
    checkAgentConnection(sessionId);
    const url = args.url === undefined ? 'about:blank' : webUrl(args.url);
    const taskScope = sessionId ? { sessionId, taskId: args.taskId } : undefined;
    if (args.ephemeral === true) {
      return temporaryProfiles.open(taskScope, lease => createWindow({
        url, profileId: lease.id, offscreen: true, taskScope, temporaryProfile: lease, external: true, timeoutMs: args.timeoutMs,
      }));
    }
    const profile = args.newProfile === undefined ? resolveAnyProfile(args.profile) : await profiles.create(args.newProfile);
    if (!profile) throw Error('找不到此 Profile。');
    if (profileChanges.has(profile.id)) throw Error('此 Profile 正在打开或关闭。');
    if (external) checkAgentProfile(profile.id, sessionId);
    if (args.newProfile !== undefined) emit('state', publicState());
    const open = () => createWindow({ url, profileId: profile.id, taskScope, external: true, timeoutMs: args.timeoutMs });
    return external && sessionId ? agentProfileLeases.run(profile.id, scopeFor(args.taskId), open) : open();
  }
  if (action === 'finishTask' || action === 'disconnectTaskSession') {
    if (!sessionId) throw Error('此操作只清理当前 MCP 连接创建的标签。');
    if (action === 'disconnectTaskSession') sessionVisitedHosts.delete(sessionId);
    return finishTask(sessionId, args.taskId, action === 'disconnectTaskSession');
  }
  if (action === 'close') {
    // Support explicit orphan profile force-close by profile name/ID (e.g. browser_close({ profile: 'bit:xxx' }))
    if (args.profile && !args.id) {
      const target = resolveAnyProfile(args.profile);
      if (!target) throw Error(`找不到环境：${args.profile}`);
      if (external) checkAgentProfile(target.id, sessionId);
      const matchingTabs = [...windows.values()].filter(e => e.profileId === target.id);
      const tabResult = matchingTabs.length
        ? await closeSelectedTabs(matchingTabs, () => !profileChanges.has(target.id), true, true)
        : { closed: 0, skipped: [] };
      const skippedEntries = tabResult.skipped.map(s => windows.get(s.id)).filter(Boolean);
      const onlyRecoverableTimeout = tabResult.skipped.length > 0
        && tabResult.skipped.every(s => s.code === 'close_timeout' || s.code === 'close_busy')
        && skippedEntries.every(e => !backgroundOwns(e.id) && !e.handoff.verification && !e.downloads);
      const canCloseProfile = tabResult.skipped.length === 0 && !profileChanges.has(target.id);
      const canForceRecoverBit = onlyRecoverableTimeout && !profileChanges.has(target.id) && isBitProfileId(target.id);
      let bitBrowserClosed = false;
      if ((canCloseProfile || canForceRecoverBit) && isBitProfileId(target.id)) {
        const rawId = rawBitId(target.id);
        await bitBrowser.closeProfileViaApi(rawId);
        bitBrowserClosed = true;
        if (onlyRecoverableTimeout) {
          for (const zombie of skippedEntries) {
            zombie.page?.markDestroyed?.('force_close_recovery');
            windows.delete(zombie.id);
            if (zombie.page?.targetId && targetToWindow.get(zombie.page.targetId) === zombie) {
              targetToWindow.delete(zombie.page.targetId);
            }
          }
          tabResult.closed += tabResult.skipped.length;
          tabResult.skipped = [];
        }
      } else if (canCloseProfile) {
        await chromeProvider.closeProfile(target.id).catch(() => {});
      }
      if (![...windows.values()].some(e => e.profileId === target.id)) {
        const owner = agentProfileLeases.owner(target.id);
        if (!owner || owner.sessionId === sessionId) agentProfileLeases.forceRelease(target.id);
      }
      emit('state', publicState());
      return { profileId: target.id, closed: tabResult.closed, skipped: tabResult.skipped, bitBrowserClosed };
    }

    const entry = entryFor(args.id);
    checkEntry(entry);
    const targetProfileId = entry.profileId;
    let closed;
    let bitBrowserClosed = false;
    let forcedRecovery = false;
    try {
      closed = await closeWindow(args.id, false, true, true);
    } catch (error) {
      const recoverable = error?.code === 'close_timeout' || error?.code === 'close_busy';
      const remainingOnProfile = [...windows.values()].filter(e => e.profileId === targetProfileId);
      const isOnlyTab = remainingOnProfile.length === 1 && remainingOnProfile[0] === entry;
      const rawId = isBitProfileId(targetProfileId) ? rawBitId(targetProfileId) : null;
      const bitConn = rawId ? bitBrowser.getConnection(rawId) : null;
      if (recoverable && rawId && isOnlyTab && args.keepProfileOpen !== true
          && !backgroundOwns(entry.id) && !entry.handoff.verification && !entry.downloads
          && !bitConn?.openedByUser && !bitBrowser.shouldKeepOpen(rawId)) {
        await bitBrowser.closeProfileViaApi(rawId);
        entry.page?.markDestroyed?.('force_close_recovery');
        windows.delete(entry.id);
        if (entry.page?.targetId && targetToWindow.get(entry.page.targetId) === entry) {
          targetToWindow.delete(entry.page.targetId);
        }
        closed = { id: args.id, closed: true };
        bitBrowserClosed = true;
        forcedRecovery = true;
      } else {
        throw error;
      }
    }
    if (!bitBrowserClosed && isBitProfileId(targetProfileId) && args.keepProfileOpen !== true) {
      const remaining = [...windows.values()].filter(e => e.profileId === targetProfileId);
      if (remaining.length === 0) {
        try {
          const outcome = await bitBrowser.handleTaskFinished(rawBitId(targetProfileId), {
            hasRemainingWork: false,
            hasPendingVerification: false,
            skippedBeforeUnload: false,
          });
          bitBrowserClosed = outcome.action === 'closed_via_api';
        } catch {}
      }
    }
    if (![...windows.values()].some(e => e.profileId === targetProfileId)) {
      const owner = agentProfileLeases.owner(targetProfileId);
      if (!owner || owner.sessionId === sessionId) agentProfileLeases.forceRelease(targetProfileId);
    }
    emit('state', publicState());
    return { ...closed, ...(bitBrowserClosed && { bitBrowserClosed }), ...(forcedRecovery && { forcedRecovery }) };
  }
  const isMultiProfileFanout = action === 'fanout' && (
    Array.isArray(args.profiles) ||
    Array.isArray(args.targets) ||
    (typeof args.group === 'string' && args.group.trim().length > 0)
  );
  if (isMultiProfileFanout) {
    const seenIds = new Set();
    const resolveTargetProfile = ref => {
      const found = resolveAnyProfile(ref);
      if (!found) throw Error(`找不到环境：${ref}`);
      if (external) checkAgentProfile(found.id, sessionId);
      return found;
    };

    let resolvedProfiles = null;
    let resolvedTargets = null;
    if (Array.isArray(args.targets) && args.targets.length) {
      resolvedTargets = args.targets.map(item => {
        const found = resolveTargetProfile(item.profile);
        return { target: found, profile: found.id, url: item.url };
      });
    } else if (Array.isArray(args.profiles) && args.profiles.length) {
      resolvedProfiles = [];
      for (const ref of args.profiles) {
        const found = resolveTargetProfile(ref);
        if (seenIds.has(found.id)) continue;
        seenIds.add(found.id);
        resolvedProfiles.push(found);
      }
    } else if (typeof args.group === 'string' && args.group.trim()) {
      const q = args.group.trim().toLowerCase();
      const providerFilter = args.provider && args.provider !== 'all' ? args.provider : null;
      const allP = publicProfiles(sessionId).profiles.filter(p => !providerFilter || p.provider === providerFilter);
      const exact = allP.filter(p => (p.group || '').toLowerCase() === q);
      const matched = exact.length ? exact : allP.filter(p => (p.group || '').toLowerCase().includes(q));
      if (!matched.length) throw Error(`找不到分组「${args.group.trim()}」下的任何环境。`);
      resolvedProfiles = [];
      for (const p of matched) {
        const found = resolveAnyProfile(p.id);
        if (!found || seenIds.has(found.id)) continue;
        seenIds.add(found.id);
        if (external) checkAgentProfile(found.id, sessionId);
        resolvedProfiles.push(found);
      }
    }

    if (args.background === true) {
      const specTargets = resolvedTargets
        ? resolvedTargets.map(t => ({ profile: t.profile, url: t.url }))
        : resolvedProfiles.map(p => ({ profile: p.id, url: args.url }));
      return fanoutJobs.submit({
        windowId: args.id || '',
        profileId: specTargets.length === 1 ? specTargets[0].profile : '',
        kind: 'fanout_profiles',
        purpose: args.purpose || (args.group ? `分组巡检：${args.group} (${specTargets.length} 环境)` : `多环境巡检 (${specTargets.length} 环境)`),
        spec: {
          targets: specTargets,
          concurrency: args.concurrency,
          mode: args.mode || 'article',
          selector: args.selector,
          fields: args.fields,
          readySelector: args.readySelector,
          scrollSteps: args.scrollSteps || 0,
          scrollDelayMs: args.scrollDelayMs || 250,
          feedPrefix: args.feedPrefix || '',
          feedAllowSubdomains: args.feedAllowSubdomains === true,
          feedPick: args.feedPick,
          feedGraphqlOperation: args.feedGraphqlOperation || '',
          fastLoad: args.fastLoad !== false,
          resourcePolicy: args.resourcePolicy || 'turbo',
          retries: args.retries ?? 1,
          timeoutMs: args.timeoutMs,
          maxChars: args.maxChars,
        },
      });
    }

    const fanOpId = randomUUID();
    const fanAgent = client?.name || 'Agent';
    const rawRes = await runMultiProfileFanout({
      ...(resolvedTargets ? { targets: resolvedTargets } : { profiles: resolvedProfiles, url: args.url }),
      concurrency: args.concurrency,
      mode: args.mode,
      selector: args.selector,
      fields: args.fields,
      readySelector: args.readySelector,
      scrollSteps: args.scrollSteps || 0,
      scrollDelayMs: args.scrollDelayMs || 250,
      feedPrefix: args.feedPrefix || '',
      feedAllowSubdomains: args.feedAllowSubdomains === true,
      feedPick: args.feedPick,
      feedGraphqlOperation: args.feedGraphqlOperation || '',
      fastLoad: args.fastLoad !== false,
      resourcePolicy: args.resourcePolicy || 'turbo',
      retries: args.retries ?? 0,
      timeoutMs: args.timeoutMs,
      maxChars: args.maxChars,
      runWithProfile: (target, fn) => runFanoutWithProfileLease(target, fn, { external, sessionId, fanOpId, scopeFor }),
      onProgress(progress) {
        pushLiveEvent({
          opId: fanOpId,
          source: channelForLive(source, client),
          agent: fanAgent,
          action: 'fanout',
          verb: `批量巡检 ${progress.done}/${progress.total}`,
          detail: progress.profileName || '',
          outcome: progress.ok
            ? `成功 ${progress.succeeded} · 失败 ${progress.failed}`
            : `${progress.profileName}：${String(progress.error || '失败').slice(0, 60)}`,
          profileId: progress.profileId,
          profileName: progress.profileName,
          status: progress.done >= progress.total
            ? (progress.failed ? 'warn' : 'ok')
            : (progress.ok ? 'running' : 'warn'),
          elapsedMs: progress.elapsedMs,
          progress: { done: progress.done, total: progress.total, succeeded: progress.succeeded, failed: progress.failed },
        });
      },
      openProfileTab: openProfileFanoutTab,
      closeProfileTab: closeProfileFanoutTab,
    });
    return capSyncFanoutResponse(rawRes, {
      saveToFile: args.saveToFile === true,
      kind: 'fanout_profiles',
      purpose: args.purpose || (args.group ? `分组巡检：${args.group}` : `多环境巡检 (${rawRes.total} 环境)`),
    });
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
    if (action === 'jobResult') return jobs.result(args);
    if (args.exportFormat) {
      if (isCrawl(args.jobId)) return crawls.exportResults({ jobId: args.jobId, format: args.exportFormat, outputPath: args.exportPath });
      if (isFanoutJob(args.jobId)) return fanoutJobs.exportResults({ jobId: args.jobId, format: args.exportFormat, outputPath: args.exportPath });
      return jobs.exportResults({ jobId: args.jobId, format: args.exportFormat, outputPath: args.exportPath });
    }
    if (isFanoutJob(args.jobId)) return fanoutJobs.rows(args);
    if (isCrawl(args.jobId)) return crawls.rows(args);
    return jobs.rows(args);
  }
  if (action === 'stopJob') {
    checkJob(args.jobId);
    if (isCrawl(args.jobId)) return crawls.stop(args.jobId).then(crawlSummary);
    if (isFanoutJob(args.jobId)) return fanoutJobs.stop(args.jobId);
    return jobs.stop(args.jobId);
  }
  if (action === 'cancelJob') {
    if (args.userConfirmed !== true) throw Error('请先确认用户要取消这一项任务。');
    const job = checkJob(args.jobId);
    if (!job) throw Error('找不到要取消的任务。');
    const profileId = jobProfileId(job);
    const cancel = () => isCrawl(job.id)
      ? crawls.cancel(job.id).then(crawlSummary).then(ledgerJob)
      : isFanoutJob(job.id)
        ? fanoutJobs.cancel(job.id).then(ledgerJob)
        : jobs.cancel(job.id).then(ledgerJob);
    if (!external || !sessionId || !profileId) return cancel();
    checkAgentConnection(sessionId);
    const scope = windows.get(job.windowId)?.taskScope;
    return agentProfileLeases.run(profileId, scopeFor(scope?.sessionId === sessionId ? scope.taskId : undefined), cancel);
  }
  if (action === 'resumeJob') {
    const job = allJobs().find(item => item.id === args.jobId);
    if (!job || (args.id && job.windowId && args.id !== job.windowId)) throw Error('找不到该窗口可恢复的任务。');
    if (isFanoutJob(job.id)) {
      if (job.status === 'running') return job;
      return fanoutJobs.resume({ jobId: job.id, retryFailed: args.retryFailed === true });
    }
    const id = job.windowId;
    const previous = windows.get(id) || closedTabs.get(id);
    const profileId = job.profileId || previous?.profileId;
    if (!profileId || !findProfileMeta(profileId) || (previous && previous.profileId !== profileId)) {
      throw Error('任务原来的 Profile 已不可用，请检查原 Profile。');
    }
    if (external) checkAgentProfile(profileId, sessionId);
    if (job.status === 'running') return job;
    const canRetryCrawl = isCrawl(job.id) && args.retryFailed === true && !['running', 'stopping'].includes(job.status);
    if (!canRetryCrawl && (!job.hasCheckpoint || !['stopped', 'interrupted', 'failed'].includes(job.status))) {
      throw Error('这项任务没有可用的续跑断点。');
    }
    const resume = async () => {
      let entry = windows.get(id);
      if (!entry) {
        const saved = closedTabs.get(id);
        if (!saved && job.kind !== 'crawl') throw Error('找不到任务原来的标签页，无法从这里恢复脚本。');
        await createWindow({
          id, profileId, url: saved?.url, title: saved?.title, offscreen: true,
          openedForJob: job.id, external, ...(sessionId && { taskScope: { sessionId, taskId: args.taskId } }),
        });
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
  const taskId = args.taskId ?? (entry.taskScope?.sessionId === sessionId ? entry.taskScope.taskId : undefined);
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
    entry.lastUsed = performance.now();
    return callback();
  });

  if (action === 'status') {
    if (!entry.privateLogin && entry.page && !entry.page.isDestroyed?.()) {
      await entry.page.refreshTitle?.().catch(() => {});
      const liveUrl = entry.page.getURL?.();
      const liveTitle = entry.page.getTitle?.();
      const patch = {};
      if (liveUrl && liveUrl !== entry.url) patch.url = liveUrl;
      if (liveTitle && liveTitle !== entry.title) patch.title = liveTitle;
      if (entry.navigation?.error && liveUrl && /^https?:\/\//i.test(liveUrl) && !entry.page.isLoadingMainFrame?.()) {
        if (liveTitle || entry.navigation.url !== liveUrl) patch.navigation = undefined;
      }
      if (Object.keys(patch).length) report(entry, patch);
    }
    return { ...(source === 'human' ? publicWindow(entry) : agentWindow(entry)), jobs: allJobs(args.id) };
  }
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
    const profileName = findProfileMeta(entry.profileId)?.name || '当前资料';
    const instruction = `请在「${profileName}」中将工作模式切换为「批量采集」。`;
    if (!entry.collectionEnabled) {
      if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 400) throw Error('请简要说明采集范围。');
      if (!entry.collectionGate.verification) entry.collectionGate.request('批量采集');
      report(entry, { collectionRequest: { reason: args.reason.trim(), instruction, requestedAt: new Date().toISOString() } });
    }
    return {
      collectionEnabled: entry.collectionEnabled,
      requested: Boolean(entry.collectionRequest),
      id: entry.id,
      profileId: entry.profileId,
      profileName,
      mode: 'collection',
      after: entry.collectionGate.revision,
      ...(entry.collectionEnabled ? {} : { instruction }),
    };
  }
  if (action === 'waitCollection') {
    if (entry.collectionEnabled) return { ready: true, collectionEnabled: true, after: entry.collectionGate.revision };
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
  if (action === 'observe') {
    return readPage(async () => {
      const snap = await entry.engine.observe(args);
      const matchedSkill = siteSkills?.matchUrl(snap?.url || entry.url);
      return matchedSkill ? { ...snap, siteSkill: matchedSkill } : snap;
    });
  }
  if (action === 'find') return readPage(() => entry.engine.find(args));
  if (action === 'extract') return readPage(() => entry.engine.extract(args));
  if (action === 'fanout') {
    checkLogin();
    if (entry.temporaryProfile) throw Object.assign(Error('请在持久 Profile 中运行登录态多标签并行提取。'), { code: 'persistent_profile_required' });
    if (args.background === true) {
      if (!entry.collectionEnabled) {
        const advisory = await dispatch('requestCollection', { id: entry.id, reason: args.purpose || 'Agent 请求运行后台批量并行提取。请先切换至「批量采集」模式。' });
        throw Error(advisory.instruction);
      }
      return fanoutJobs.submit({
        windowId: entry.id,
        profileId: entry.profileId,
        kind: 'fanout',
        purpose: args.purpose || `并行提取 (${args.urls?.length || 0} 页)`,
        spec: {
          urls: args.urls,
          concurrency: args.concurrency,
          mode: args.mode || 'article',
          selector: args.selector,
          fields: args.fields,
          readySelector: args.readySelector,
          scrollSteps: args.scrollSteps || 0,
          scrollDelayMs: args.scrollDelayMs || 250,
          feedPrefix: args.feedPrefix || '',
          feedAllowSubdomains: args.feedAllowSubdomains === true,
          feedPick: args.feedPick,
          feedGraphqlOperation: args.feedGraphqlOperation || '',
          fastLoad: args.fastLoad !== false,
          resourcePolicy: args.resourcePolicy || 'turbo',
          retries: args.retries ?? 1,
          timeoutMs: args.timeoutMs,
          maxChars: args.maxChars,
        },
      });
    }
    const conn = isBitProfileId(entry.profileId)
      ? bitBrowser.getConnection(rawBitId(entry.profileId))?.conn
      : chromeProvider.getInstance(entry.profileId)?.conn;
    if (!conn || !conn.isOpen()) throw Error('当前 Profile 连接未就绪，无法并行提取。');
    const rawRes = await runAuthenticatedFanout({
      urls: args.urls,
      concurrency: args.concurrency,
      mode: args.mode,
      selector: args.selector,
      fields: args.fields,
      readySelector: args.readySelector,
      scrollSteps: args.scrollSteps || 0,
      scrollDelayMs: args.scrollDelayMs || 250,
      feedPrefix: args.feedPrefix || '',
      feedAllowSubdomains: args.feedAllowSubdomains === true,
      feedPick: args.feedPick,
      feedGraphqlOperation: args.feedGraphqlOperation || '',
      fastLoad: args.fastLoad !== false,
      resourcePolicy: args.resourcePolicy || 'turbo',
      retries: args.retries ?? 0,
      timeoutMs: args.timeoutMs,
      maxChars: args.maxChars,
      onProgress(progress) {
        pushLiveEvent({
          opId: 'fanout-url-' + entry.id,
          source: channelForLive(source, client),
          agent: client?.name || 'Agent',
          action: 'fanout',
          verb: `并发提取 ${progress.done}/${progress.total}`,
          detail: shortUrlLabel(progress.url),
          outcome: `成功 ${progress.succeeded} · 失败 ${progress.failed}`,
          profileId: entry.profileId,
          profileName: findProfileMeta(entry.profileId)?.name || '',
          windowId: entry.id,
          status: progress.done >= progress.total ? (progress.failed ? 'warn' : 'ok') : 'running',
          elapsedMs: progress.elapsedMs,
          progress: { done: progress.done, total: progress.total, succeeded: progress.succeeded, failed: progress.failed },
        });
      },
      async acquireWorkerTab() {
        const page = await conn.createPage({ url: 'about:blank', background: true });
        return { page, engine: new BrowserEngine({ view: { webContents: page }, id: 'fanout-' + randomUUID().slice(0, 8) }) };
      },
      async releaseWorkerTab({ page }) {
        await conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
      },
    });
    return capSyncFanoutResponse(rawRes, {
      saveToFile: args.saveToFile === true,
      windowId: entry.id,
      profileId: entry.profileId,
      kind: 'fanout',
      purpose: args.purpose || `并行提取 (${rawRes.total} 页)`,
    });
  }
  if (action === 'wait') {
    checkLogin();
    const waitCtrl = entry.agentPageWait ||= new AbortController();
    entry.pageWaits++;
    entry.lastUsed = performance.now();
    try {
      const result = await entry.engine.wait(args, { signal: waitCtrl.signal });
      waitCtrl.signal.throwIfAborted();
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
  if (action === 'pageErrors') {
    return readPage(() => {
      if (entry.handoff.verification && args.mode !== 'stop') throw Error('人工验证期间已暂停页面错误记录。');
      entry.pageErrors ||= new PageErrorTap(entry.view.webContents);
      return entry.pageErrors.request(args);
    });
  }
  if (action === 'capture') {
    const prevCapture = entry.captureQueue || Promise.resolve();
    const runCapture = prevCapture.catch(() => {}).then(() =>
      readPage(() => entry.engine.enqueue(async () => {
        const res = await captureRegion({
          engine: entry.engine,
          options: { ...args, preferCDP: true },
        });
        if (args.fullPage === true) {
          // Wait one animation frame after captureBeyondViewport so concurrent captures never see transient layout shift (#F12).
          await entry.engine.command('Runtime.evaluate', {
            expression: 'new Promise(r => requestAnimationFrame(() => r(true)))',
            awaitPromise: true,
            returnByValue: true,
          }).catch(() => null);
        }
        return res;
      })),
    );
    entry.captureQueue = runCapture.catch(() => {});
    return runCapture;
  }
  if (action !== 'act' && action !== 'batch' && action !== 'setViewport') throw Error('未知浏览器指令。');

  checkLogin();
  if (entry.humanLock && source !== 'human') {
    throw Object.assign(Error('用户正在手动操作此窗口（人工接管锁已开启），请等待解锁后再继续。'), { code: 'human_locked' });
  }
  const originalTask = entry.taskScope?.sessionId === sessionId ? entry.taskScope?.taskId : undefined;
  if (entry.temporaryProfile && args.taskId !== undefined && args.taskId !== originalTask) {
    throw Object.assign(Error('临时标签只属于创建它的任务。'), { code: 'temporary_task_mismatch' });
  }
  const writeTask = args.taskId ?? originalTask;
  const releaseWrite = acquireAgentWrite(entry, source === 'external' ? client : undefined, writeTask);
  const scope = sessionId ? { sessionId, taskId: writeTask } : undefined;
  const operation = readPage(async () => {
    checkAgentConnection(sessionId);
    if (entry.humanLock && source !== 'human') {
      throw Object.assign(Error('用户正在手动操作此窗口（人工接管锁已开启），请等待解锁后再继续。'), { code: 'human_locked' });
    }
    if (backgroundOwns(entry.id)) throw Error('当前窗口有后台任务在运行。');
    if (entry.handoff.verification && source !== 'human') throw Error('需要人工验证。请等待用户交还，再读取最新页面。');
    if (entry.collectionEnabled && source !== 'human') throw Error('此 Profile 处于批量采集模式，请手动切换到实时模式后再操作网页。');
    if (action === 'setViewport') return entry.engine.setViewport(args);
    const group = action === 'batch' ? args.steps : [args];
    if (!Array.isArray(group) || !group.length) throw Error('请发送一个实时动作，或一个连续填表动作组。');
    const act = { ...group[0] };
    if (act.type === 'navigate') {
      act.url = webUrl(act.url);
    }
    if (['navigate', 'reload', 'back'].includes(act.type) && !entry.temporaryProfile && !isBitProfileId(entry.profileId) &&
        chromeProvider?.getInstance(entry.profileId)?.proxyRestartRequired) {
      throw Object.assign(Error('该 Profile 的代理模式已切换，请先重启 Profile 使新路由生效。'), { code: 'profile_proxy_restart_required' });
    }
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
    report(entry, {
      status: result?.ok === false ? 'failed' : 'ready',
      lastActionFeedback: result?.error || (typeof result?.feedback === 'string' ? result.feedback : ''),
    });
    const landedUrl = (act.type === 'navigate' ? entry.view.webContents.getURL() : result?.diff?.urlChanged) || '';
    if (sessionId && landedUrl) recordSessionHost(sessionId, landedUrl);
    const matchedSkill = landedUrl ? siteSkills?.matchUrl(landedUrl) : null;
    if (matchedSkill && result && typeof result === 'object') {
      result = { ...result, siteSkill: matchedSkill };
    }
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
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="sales-${month}.csv"`,
      });
      return res.end('\ufeffmonth,channel,revenue\n' + month + ',Online,88000\n');
    }
    if (req.url !== '/') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(html);
  });
  await new Promise(resolve => demo.listen(0, '127.0.0.1', resolve));
  demoBase = `http://127.0.0.1:${demo.address().port}/`;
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
    entry.privateLogin = false;
    entry.handoff.complete({ ...details, ...(resumedJobId ? { resumedJobId } : {}), ...(resumeError ? { resumeError } : {}) });
    report(entry, { status: resumeError ? 'failed' : 'ready', task: resumeError || '' });
    pushLiveEvent({
      source: details?.automatic ? 'system' : 'desktop',
      agent: details?.automatic ? '自动检测' : '人工交接',
      action: 'verificationCompleted',
      verb: '验证完成',
      detail: details?.automatic ? '页面自动通过验证' : '人工确认完成并交还',
      outcome: resumeError || '已恢复 Agent 执行',
      profileId: entry.profileId,
      profileName: findProfileMeta(entry.profileId)?.name || '',
      windowId: entry.id,
      status: resumeError ? 'error' : 'ok',
    });
    return true;
  } finally { entry.finishingVerification = false; }
}

async function saveBitBrowserConfig(patch = {}) {
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : bitConfig.enabled,
    baseUrl: patch.baseUrl !== undefined ? String(patch.baseUrl).trim() || 'http://127.0.0.1:54345' : bitConfig.baseUrl,
    maxConcurrentWindows: Number.isInteger(patch.maxConcurrentWindows) ? patch.maxConcurrentWindows : bitConfig.maxConcurrentWindows,
    keepOpenIds: Array.isArray(patch.keepOpenIds) ? [...new Set(patch.keepOpenIds)] : bitConfig.keepOpenIds,
    keepOpenGroups: Array.isArray(patch.keepOpenGroups) ? [...new Set(patch.keepOpenGroups)] : bitConfig.keepOpenGroups,
  };
  let plainToken = bitBrowser.apiToken;
  if (typeof patch.apiToken === 'string') {
    plainToken = patch.apiToken.trim();
  }
  bitBrowser.configure({
    baseUrl: next.baseUrl,
    apiToken: plainToken,
    maxConcurrentWindows: next.maxConcurrentWindows,
    keepOpenIds: next.keepOpenIds,
    keepOpenGroups: next.keepOpenGroups,
  });
  bitConfig = { ...next, hasToken: Boolean(plainToken) };
  if (!next.enabled) bitReachable = false;
  await saveJson(dataPath('bitbrowser-config.json'), {
    ...next,
    encryptedToken: plainToken ? encryptSecret(plainToken) : '',
  });
  emit('state', publicState());
  return { ...bitConfig };
}

const internalShellCalls = new Set(['init', 'agentConnections', 'agentClients', 'activityLogRecent', 'liveFeedRecent', 'extensionStatus', 'chromeStatus']);

async function shellRequest(action, args = {}) {
  if (internalShellCalls.has(action)) return handleShellRequest(action, args);
  return loggedOperation('desktop', action, args, undefined, () => handleShellRequest(action, args));
}

async function handleShellRequest(action, args) {
  switch (action) {
    case 'init': return publicState();
    case 'chromeStatus': {
      chromeDetection = await locateChrome({ customPath: appSettings.customChromePath || undefined });
      return chromeDetection;
    }
    case 'settingsSave': {
      if (typeof args.customChromePath === 'string') {
        appSettings.customChromePath = args.customChromePath.trim();
        chromeProvider.setCustomChromePath(appSettings.customChromePath || undefined);
        chromeDetection = await locateChrome({ customPath: appSettings.customChromePath || undefined });
      }
      if (['behind', 'foreground', 'headless'].includes(args.defaultLaunchMode)) {
        appSettings.defaultLaunchMode = args.defaultLaunchMode;
      }
      if (typeof args.copilotOverlay === 'boolean') appSettings.copilotOverlay = args.copilotOverlay;
      if (typeof args.allowAgentReadSecrets === 'boolean') appSettings.allowAgentReadSecrets = args.allowAgentReadSecrets;
      if (typeof args.siteSkillAutoApply === 'boolean') appSettings.siteSkillAutoApply = args.siteSkillAutoApply;
      await saveJson(dataPath('app-settings.json'), appSettings);
      emit('state', publicState());
      return { settings: { ...appSettings }, chrome: chromeDetection };
    }
    case 'siteSkillsList': return siteSkills ? siteSkills.list() : [];
    case 'siteSkillRollback': {
      const rolled = await siteSkills.rollback(args.id, args.versionId);
      emit('state', publicState());
      return rolled;
    }
    case 'siteSkillApproveSuggestion': {
      const approved = await siteSkills.approveSuggestion(args.id, args.suggestionId);
      emit('state', publicState());
      return approved;
    }
    case 'siteSkillDismissSuggestion': {
      const dismissed = await siteSkills.dismissSuggestion(args.id, args.suggestionId);
      emit('state', publicState());
      return dismissed;
    }
    case 'siteSkillForgetRule': {
      const removed = await siteSkills.forget({ id: args.id, ruleId: args.ruleId, actor: 'User' });
      emit('state', publicState());
      return removed;
    }
    case 'siteSkillImportDialog': {
      const choice = await dialog.showOpenDialog(host, {
        title: '导入 Site Skill（JSON 说明文件或 ZIP 压缩包）',
        properties: ['openFile'],
        filters: [{ name: 'Site Skill (JSON / ZIP)', extensions: ['json', 'zip'] }],
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      const imported = await siteSkills.importFromFile(choice.filePaths[0]);
      emit('state', publicState());
      return imported;
    }
    case 'siteSkillImportFile': {
      const imported = await siteSkills.importFromFile(args.filePath);
      emit('state', publicState());
      return imported;
    }
    case 'siteSkillToggle': {
      const toggled = await siteSkills.setEnabled(args.id, Boolean(args.enabled));
      emit('state', publicState());
      return toggled;
    }
    case 'siteSkillDelete': {
      const deleted = await siteSkills.remove(args.id);
      emit('state', publicState());
      return deleted;
    }
    case 'siteSkillExport': {
      const jsonText = siteSkills.exportJson(args.id);
      const choice = await dialog.showSaveDialog(host, {
        title: '导出并共享 Site Skill (JSON)',
        defaultPath: `${args.id || 'site-skill'}.json`,
        filters: [{ name: 'Site Skill JSON', extensions: ['json'] }],
      });
      if (choice.canceled || !choice.filePath) return null;
      await saveJson(choice.filePath, JSON.parse(jsonText));
      return { exported: true, path: choice.filePath };
    }
    case 'siteSkillExportTemplate': {
      const tpl = buildSampleSkillTemplate();
      if (args.copy === true) {
        clipboard.writeText(JSON.stringify(tpl, null, 2) + '\n');
        return { copied: true };
      }
      const choice = await dialog.showSaveDialog(host, {
        title: '保存 Site Skill JSON 说明模板',
        defaultPath: 'site-skill-template.json',
        filters: [{ name: 'Site Skill JSON', extensions: ['json'] }],
      });
      if (choice.canceled || !choice.filePath) return null;
      await saveJson(choice.filePath, tpl);
      return { saved: true, path: choice.filePath };
    }
    case 'chooseChromeExecutable': {
      const choice = await dialog.showOpenDialog(host, {
        title: '选择 Chrome / Edge 浏览器可执行文件',
        properties: ['openFile'],
        ...(process.platform === 'win32' ? { filters: [{ name: '可执行文件', extensions: ['exe'] }] } : {}),
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      return handleShellRequest('settingsSave', { customChromePath: choice.filePaths[0] });
    }
    case 'tileRunningWindows': return chromeProvider.tileRunningWindows(getWorkAreaForHost(), { bringToFront: args.bringToFront !== false });
    case 'minimizeRunningWindows': return chromeProvider.minimizeRunningWindows();
    case 'focusRunningWindow': {
      const focusEntry = async entry => {
        if (!entry?.page || entry.page.isDestroyed?.()) return false;
        const conn = entry.page.conn;
        if (conn?.setWindowBoundsForTarget && entry.page.targetId) {
          await conn.setWindowBoundsForTarget(entry.page.targetId, { windowState: 'normal' }).catch(() => {});
        }
        await entry.page.bringToFront().catch(() => {});
        return true;
      };
      if (args.windowId && windows.has(args.windowId)) {
        return { focused: await focusEntry(windows.get(args.windowId)) };
      }
      if (args.profileId) {
        if (isBitProfileId(args.profileId)) {
          const entry = [...windows.values()].find(e => e.profileId === args.profileId);
          if (entry) return { focused: await focusEntry(entry) };
          const bitConn = bitBrowser.getConnection(rawBitId(args.profileId))?.conn;
          const anyPage = bitConn && [...bitConn.pages.values()].find(p => !p.isDestroyed());
          if (anyPage) {
            await bitConn.setWindowBoundsForTarget(anyPage.targetId, { windowState: 'normal' }).catch(() => {});
            await anyPage.bringToFront().catch(() => {});
            return { focused: true };
          }
          return { focused: false };
        }
        return { focused: await chromeProvider.bringProfileToFront(args.profileId) };
      }
      return { focused: false };
    }
    case 'toggleHumanLock': {
      const entry = entryFor(args.id);
      entry.humanLock = args.locked !== undefined ? Boolean(args.locked) : !entry.humanLock;
      report(entry);
      return { id: entry.id, humanLock: entry.humanLock };
    }
    case 'releaseProfileLease': {
      if (!args.profileId) throw Error('请指定要强制释放的 Profile。');
      agentProfileLeases.forceRelease?.(args.profileId);
      emit('state', publicState());
      return { released: true };
    }
    case 'activityLogRecent': return { entries: await activityLog.recent({ limit: args.limit }), directory: activityLog.directory };
    case 'activityLogFolder': {
      await mkdir(activityLog.directory, { recursive: true, mode: 0o700 });
      const problem = await shell.openPath(activityLog.directory);
      if (problem) throw Error('无法在文件管理器中打开操作日志。');
      return { opened: true };
    }
    case 'themeSet': {
      const dark = args.theme === 'dark';
      if (host && !host.isDestroyed() && process.platform === 'win32' && typeof host.setTitleBarOverlay === 'function') {
        try {
          host.setTitleBarOverlay({
            color: dark ? '#111214' : '#ffffff',
            symbolColor: dark ? '#f5f5f7' : '#1d1d1f',
            height: 46,
          });
        } catch {}
      }
      return { theme: dark ? 'dark' : 'light' };
    }
    case 'liveFeedRecent': return { entries: liveFeed.slice(-(args.limit || 300)) };
    case 'liveFeedClear': {
      liveFeed.length = 0;
      return { cleared: true };
    }
    case 'hudAttach': {
      if (!floatingHud) throw Error('悬浮宏助手尚未初始化。');
      const winId = args.windowId || [...windows.values()].find(e => e.profileId === args.profileId)?.id;
      if (!winId || !windows.has(winId)) throw Error('请先启动该环境后再开启悬浮宏助手。');
      return floatingHud.attach(winId);
    }
    case 'hudClose': {
      floatingHud?.close();
      return { closed: true };
    }
    case 'agentConnection': return agentConnection();
    case 'agentConnections': return listAgentActivity();
    case 'agentClients': {
      const connection = agentConnection();
      return {
        available: connection.available,
        message: connection.message,
        serverName: connection.serverName || 'taskmaster',
        toml: connection.available ? buildCodexTomlBlock(connection.serverName, connection.spec) : '',
        json: connection.available ? JSON.stringify({ mcpServers: { [connection.serverName]: connection.spec } }, null, 2) : '',
        clients: inspectAgentClients(connection),
      };
    }
    case 'agentClientInstall': {
      const connection = agentConnection();
      const installed = await installAgentClientConfig(args.clientId, connection);
      return { ...installed, clients: inspectAgentClients(connection) };
    }
    case 'copyAgentConnection': {
      const connection = agentConnection();
      if (!connection.available) throw Error(connection.message);
      const config = JSON.stringify({ mcpServers: { [connection.serverName]: connection.spec } }, null, 2);
      const toml = buildCodexTomlBlock(connection.serverName, connection.spec);
      const text = args.format === 'toml' ? toml : args.format === 'setup' ? [
        '请帮我把这台电脑已安装的 TaskMaster Desktop 接到当前 Agent。下面是这台电脑的本机 MCP 配置。',
        '我授权你添加这一个本机连接。请识别当前 Agent 客户端，使用它支持的本地 MCP 添加命令或用户配置。保持原有配置和其他 MCP 连接。',
        '按原样保留 command、args 和 env，以 stdio 启动服务。如果 taskmaster 已经连接这份安装，使用现有条目。',
        '添加后刷新工具列表，在当前 Agent 中实际调用 browser_profiles 验证，只需告诉我连接结果。',
        '后续每次使用 TaskMaster Desktop 做任务时，打开标签用同一个 taskId，回答前用该 taskId 调用 browser_finish_task 回收这些标签。',
        '', '```json', config, '```',
      ].join('\n') : config;
      clipboard.writeText(text);
      return true;
    }
    case 'new':
      if (profileChanges.has(args.profileId)) throw Error('此 Profile 正在打开或关闭。');
      return createWindow(args);
    case 'closeWindow': return closeWindow(args.id);
    case 'closeTabs': return closeTabs(args.profileId);
    case 'profiles': return publicProfiles();
    case 'profileMetaUpdate': {
      if (!args.id || !profiles.get(args.id)) throw Error('请选择有效的本机 Profile。');
      const updated = await profiles.updateMeta(args.id, args.patch || args);
      if (args.patch?.assetDiet !== undefined || args.assetDiet !== undefined) {
        const enabled = updated.assetDiet === true;
        for (const entry of windows.values()) {
          if (entry.profileId === args.id) void applyAssetDiet(entry.page, enabled);
        }
      }
      emit('state', publicState());
      return updated;
    }
    case 'profileCloneClean': {
      const src = profiles.get(args.sourceId);
      if (!src) throw Error('找不到要复制的源 Profile。');
      const created = await profiles.create(args.name || `${src.name} 副本`);
      await profiles.updateMeta(created.id, {
        group: src.group, tags: src.tags, color: src.color, launchMode: src.launchMode,
        lang: src.lang, timezone: src.timezone, muted: src.muted, assetDiet: src.assetDiet,
        startupUrls: src.startupUrls,
      });
      await library.inherit(src.id, created.id).catch(() => {});
      emit('state', publicState());
      return created;
    }
    case 'profileBatchAction': {
      const ids = Array.isArray(args.ids) ? [...new Set(args.ids)] : [];
      const results = [];
      for (const id of ids) {
        try {
          if (args.op === 'open') results.push({ id, ok: true, data: await openProfile(id, { launchMode: args.launchMode }) });
          else if (args.op === 'close') results.push({ id, ok: true, data: await closeProfile(id) });
          else if (args.op === 'group') results.push({ id, ok: true, data: await profiles.updateMeta(id, { group: args.group }) });
          else if (args.op === 'delete') results.push({ id, ok: true, data: await deleteProfile(id) });
        } catch (error) {
          results.push({ id, ok: false, error: error.message });
        }
      }
      emit('state', publicState());
      return { results };
    }
    case 'profileProxy': {
      if (!args.id || !profiles.get(args.id)) throw Error('请选择有效的本机 Profile。');
      return profileProxies.status(args.id);
    }
    case 'profileProxySave': {
      if (!args.id || !profiles.get(args.id)) throw Error('请选择有效的本机 Profile。');
      const saved = await profileProxies.save({ ...args, profileId: args.id });
      const inst = chromeProvider.getInstance(args.id);
      let restartRequired = Boolean(saved.restartRequired);
      if (inst) {
        const wantsProxy = saved.mode !== 'system';
        const hasBridge = Boolean(inst.bridge);
        if (hasBridge && wantsProxy) {
          // Proxy-to-proxy hot-swap on the existing local bridge without restarting Chrome.
          const upstream = await profileProxies.resolveUpstream(args.id).catch(() => null);
          chromeProvider.updateProfileProxy(args.id, upstream);
          inst.proxyRestartRequired = false;
          profileProxies.attachBridge?.(args.id, upstream);
          restartRequired = false;
        } else if (hasBridge !== wantsProxy) {
          // Switching between system route and bridged proxy requires restarting Chrome; fail-closed on old bridge if any.
          if (hasBridge) chromeProvider.updateProfileProxy(args.id, null);
          inst.proxyRestartRequired = true;
          profileProxies.markBridgeRestartRequired?.(args.id, true);
          restartRequired = true;
        }
      }
      emit('profiles', publicProfiles());
      return { ...saved, restartRequired };
    }
    case 'profileProxyRotate': {
      if (!args.id || !profiles.get(args.id)) throw Error('请选择有效的本机 Profile。');
      const rotated = await profileProxies.rotateDynamicProxy(args.id, chromeProvider, { allowLoopback: isSmoke });
      emit('profiles', publicProfiles());
      return rotated;
    }
    case 'proxyParseLines': return parseStaticProxyLines(args.text || '');
    case 'proxyBatchSave': {
      const savedBatch = await profileProxies.saveBatchStatic(args.entries || [], chromeProvider);
      emit('profiles', publicProfiles());
      return savedBatch;
    }
    case 'profileMode': return setProfileMode(args.id, args.mode);
    case 'profileOpen': return changeProfile(args.id, () => openProfile(args.id, args));
    case 'profileClose': return changeProfile(args.id, () => closeProfile(args.id));
    case 'profileRestart': return changeProfile(args.id, async () => {
      await closeProfile(args.id);
      return openProfile(args.id, args);
    });
    case 'profileDelete': return changeProfile(args.id, () => deleteProfile(args.id));

    // --- BitBrowser Pure-Execution Bridge & Kernel Scanner/Probe ---
    case 'bitbrowserConfig': return { ...bitConfig };
    case 'bitbrowserSaveConfig': return saveBitBrowserConfig(args);
    case 'bitbrowserHealth': {
      const health = await bitBrowser.healthCheck();
      bitReachable = Boolean(health.ok);
      emit('state', publicState());
      return health;
    }
    case 'bitbrowserAutoDetect': {
      const detected = detectLocalBitBrowserConfig();
      if (!detected.found) {
        throw Error('未在本机默认目录检测到比特浏览器配置文件，请先打开比特客户端或在高级设置手动填写。');
      }
      await saveBitBrowserConfig({
        enabled: true,
        baseUrl: detected.baseUrl,
        apiToken: detected.enableAuth ? detected.apiToken : '',
      });
      const health = await bitBrowser.healthCheck();
      bitReachable = Boolean(health.ok);
      if (health.ok) {
        bitProfiles = await bitBrowser.listProfiles();
      }
      emit('state', publicState());
      return { ...detected, apiToken: undefined, hasToken: Boolean(detected.enableAuth && detected.apiToken), health, syncedCount: bitProfiles.length };
    }
    case 'bitbrowserCleanupIdle': {
      const activeBitIds = new Set(
        [...windows.values()]
          .filter(e => isBitProfileId(e.profileId) && (backgroundOwns(e.id) || Boolean(e.handoff.verification) || e.downloads > 0))
          .map(e => rawBitId(e.profileId)),
      );
      const result = await bitBrowser.cleanupIdleProfiles({ activeProfileIds: activeBitIds });
      for (const rawId of result.closedIds) {
        setBitProfileRunning(rawId, false);
        agentProfileLeases.forceRelease(BIT_PREFIX + rawId);
      }
      if (result.closedIds.length) {
        pushLiveEvent({
          source: 'desktop',
          agent: '桌面端',
          action: 'bitbrowserCleanupIdle',
          verb: '清理残留窗',
          detail: `回收 ${result.closedIds.length} 个空闲比特窗口`,
          outcome: result.keptIds.length ? `保留 ${result.keptIds.length} 个活跃/白名单窗` : '全部清理完成',
          status: 'ok',
        });
      }
      bitProfiles = await bitBrowser.listProfiles().then(list => { bitReachable = true; return list; }).catch(() => bitProfiles);
      emit('state', publicState());
      return result;
    }
    case 'bitbrowserSync': {
      try {
        bitProfiles = await bitBrowser.listProfiles();
        bitReachable = true;
      } catch (error) {
        bitReachable = false;
        emit('state', publicState());
        throw error;
      }
      emit('state', publicState());
      return { count: bitProfiles.length, profiles: publicProfiles().profiles.filter(p => p.provider === 'bitbrowser') };
    }
    case 'bitbrowserSetKeepOpen': {
      const nextIds = new Set(bitConfig.keepOpenIds);
      const nextGroups = new Set(bitConfig.keepOpenGroups);
      if (args.bitId) {
        const raw = rawBitId(args.bitId);
        if (args.keepOpen) nextIds.add(raw);
        else nextIds.delete(raw);
      }
      if (args.group) {
        if (args.keepOpen) nextGroups.add(args.group);
        else nextGroups.delete(args.group);
      }
      return saveBitBrowserConfig({ keepOpenIds: [...nextIds], keepOpenGroups: [...nextGroups] });
    }
    case 'bitbrowserScanKernels': {
      const [scanned, synced] = await Promise.all([
        scanInstalledBitKernels({ customKernelDirs: args.chromeBinDir ? [args.chromeBinDir] : [] }),
        bitConfig.enabled || bitBrowser.apiToken ? bitBrowser.listProfiles().catch(() => bitProfiles) : Promise.resolve(bitProfiles),
      ]);
      if (synced.length) bitProfiles = synced;
      const reportData = buildKernelDiagnosisReport({ profiles: bitProfiles, installedKernels: scanned.installedKernels });
      emit('state', publicState());
      return { ...reportData, scannedDirs: scanned.scannedDirs };
    }
    case 'bitbrowserProbeKernels': {
      // Deduplicated 10-point live CDP compatibility probe: opens AT MOST 1 representative profile per unique kernel version,
      // and ALWAYS closes via official POST /browser/close if we launched it!
      if (!bitProfiles.length) bitProfiles = await bitBrowser.listProfiles();
      const byCore = new Map();
      for (const p of bitProfiles) {
        if (p.coreProduct && p.coreProduct !== 'chrome') continue;
        const key = String(p.coreMajor || p.coreVersion || 'unknown');
        if (!byCore.has(key)) byCore.set(key, p);
      }
      const targetCores = Array.isArray(args.cores) && args.cores.length
        ? [...byCore.entries()].filter(([k]) => args.cores.includes(k))
        : [...byCore.entries()];
      const results = [];
      for (const [coreKey, sample] of targetCores) {
        const wasConnected = Boolean(bitBrowser.getConnection(sample.id));
        const wasAlive = wasConnected || Boolean(await bitBrowser.checkAlivePid(sample.id));
        let connectedHere = false;
        try {
          const entry = await bitBrowser.ensureProfileConnected(sample.id);
          connectedHere = true;
          const probe = await runTenPointCdpProbe(entry.conn);
          results.push({ core: coreKey, sampleProfileId: sample.id, sampleProfileName: sample.name, ...probe });
        } catch (error) {
          results.push({ core: coreKey, sampleProfileId: sample.id, sampleProfileName: sample.name, ok: false, error: error.message });
        } finally {
          if (!wasAlive && connectedHere) {
            await bitBrowser.closeProfileViaApi(sample.id).catch(() => {});
          }
        }
      }
      return { probedCores: results.length, results };
    }
    case 'bitbrowserAttachExisting': {
      const raw = rawBitId(args.id);
      const pages = await bitBrowser.attachExistingTabs(raw);
      const attached = [];
      for (const page of pages) {
        if (targetToWindow.has(page.targetId)) {
          attached.push(publicWindow(targetToWindow.get(page.targetId)));
          continue;
        }
        const entry = attachPageEntry({ page, profileId: BIT_PREFIX + raw, provider: 'bitbrowser' });
        attached.push(publicWindow(entry));
      }
      emit('state', publicState());
      return { attached };
    }

    // --- Site-by-site Password CSV Migration (#22) ---
    case 'passwordCsvChoose': {
      const choice = await dialog.showOpenDialog(host, {
        title: '选择 Chrome / Edge / 1Password 导出的密码 CSV',
        properties: ['openFile'],
        filters: [{ name: 'CSV 密码文件', extensions: ['csv'] }],
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      return passwordCsvImporter.loadFromFile(choice.filePaths[0]);
    }
    case 'passwordCsvExportToProfile': {
      const targetProfile = args.profileId && profiles.get(args.profileId);
      if (!targetProfile) throw Error('请选择目标本机 Chrome Profile。');
      const written = await passwordCsvImporter.writeSubsetCsv(args.sessionId, {
        domains: args.domains,
        recordIds: args.recordIds,
      });
      try {
        const { proxyUpstream, requireProxy } = await resolveProxyOptionsForLocalProfile(targetProfile.id);
        const extensionDirs = library?.extensionDirsForProfile(targetProfile.id) || [];
        // Trusted desktop-only internal Chrome navigation (bypasses external HTTP(S)-only webUrl validator).
        const opened = await chromeProvider.openTab(targetProfile.id, {
          url: 'chrome://password-manager/settings',
          background: false,
          launchMode: 'foreground',
          proxyUpstream,
          requireProxy,
          extensionDirs,
          enableExtensionDebugging: true,
          windowBounds: targetProfile.windowBounds || null,
          lang: targetProfile.lang || '',
          timezone: targetProfile.timezone || '',
          muted: targetProfile.muted === true,
        });
        wireInstancePopups(opened.instance.conn, targetProfile.id, 'chrome');
        attachPageEntry({ page: opened.page, profileId: targetProfile.id, provider: 'chrome', offscreen: false });
        await chromeProvider.bringProfileToFront(targetProfile.id).catch(() => {});
        shell.showItemInFolder(written.filePath);
        emit('state', publicState());
        return written;
      } catch (error) {
        await wipeAndUnlink(written.filePath).catch(() => {});
        throw error;
      }
    }
    case 'passwordCsvDispose': return passwordCsvImporter.disposeSession(args.sessionId);

    // --- Session Watchdog & Single-Site Precision Clear ---
    case 'sessionWatchdogCheck': {
      const conn = isBitProfileId(args.profileId)
        ? bitBrowser.getConnection(rawBitId(args.profileId))?.conn
        : chromeProvider.getInstance(args.profileId)?.conn;
      if (!conn) throw Error('请先启动该 Profile 再执行登录态巡检。');
      return checkProfileSessions(conn, args.urls || []);
    }
    case 'clearSiteData': {
      const conn = isBitProfileId(args.profileId)
        ? bitBrowser.getConnection(rawBitId(args.profileId))?.conn
        : chromeProvider.getInstance(args.profileId)?.conn;
      if (!conn) throw Error('请先启动该 Profile 再清理单站缓存。');
      return clearSingleSiteData(conn, args.origin, args.storageTypes);
    }

    // --- Manual Per-Window Macro Recorder (Desktop-only, OFF by default, #23) ---
    case 'macroList': return macroRecorder.list();
    case 'macroStart': {
      const entry = entryFor(args.windowId);
      if (backgroundOwns(entry.id)) throw Error('后台任务运行期间无法录制宏。');
      const prevLock = entry.humanLock;
      return macroRecorder.startRecording({
        windowId: entry.id,
        page: entry.page,
        setLock: () => {
          entry.humanLock = true;
          report(entry);
          return () => {
            entry.humanLock = prevLock;
            report(entry);
          };
        },
      });
    }
    case 'macroStop': return macroRecorder.stopAndSave({ name: args.name });
    case 'macroDelete': return macroRecorder.deleteMacro(args.id);
    case 'macroReplay': {
      const entry = entryFor(args.windowId);
      if (backgroundOwns(entry.id)) throw Error('后台任务运行期间无法回放宏。');
      const prevLock = entry.humanLock;
      return macroRecorder.replay({
        id: args.id,
        page: entry.page,
        setLock: () => {
          entry.humanLock = true;
          report(entry);
          return () => {
            entry.humanLock = prevLock;
            report(entry);
          };
        },
      });
    }

    // --- Non-sensitive Config Export / Import ---
    case 'exportConfig': {
      const choice = await dialog.showSaveDialog(host, {
        title: '导出非敏感配置（不含密码、代理密钥与 Cookie）',
        defaultPath: 'taskmaster-config.json',
        filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      });
      if (choice.canceled || !choice.filePath) return null;
      const payload = {
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        settings: { defaultLaunchMode: appSettings.defaultLaunchMode, copilotOverlay: appSettings.copilotOverlay },
        profiles: profiles.list().profiles.map(({ id, ...rest }) => rest),
        bitbrowser: {
          enabled: bitConfig.enabled,
          baseUrl: bitConfig.baseUrl,
          maxConcurrentWindows: bitConfig.maxConcurrentWindows,
          keepOpenGroups: bitConfig.keepOpenGroups,
        },
      };
      await saveJson(choice.filePath, payload);
      return { saved: true, path: choice.filePath, profileCount: payload.profiles.length };
    }
    case 'importConfig': {
      const choice = await dialog.showOpenDialog(host, {
        title: '导入非敏感配置 JSON',
        properties: ['openFile'],
        filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      const raw = JSON.parse(await readFile(choice.filePaths[0], 'utf8'));
      if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.profiles)) throw Error('配置文件格式不受支持。');
      const existingNames = new Set(profiles.list().profiles.map(p => p.name.toLowerCase()));
      let importedProfiles = 0;
      for (const p of raw.profiles) {
        if (typeof p?.name !== 'string' || !p.name.trim()) continue;
        if (existingNames.has(p.name.trim().toLowerCase())) continue;
        const created = await profiles.create(p.name.trim());
        await profiles.updateMeta(created.id, p);
        existingNames.add(p.name.trim().toLowerCase());
        importedProfiles++;
      }
      if (raw.bitbrowser) {
        await saveBitBrowserConfig({
          enabled: raw.bitbrowser.enabled,
          baseUrl: raw.bitbrowser.baseUrl,
          maxConcurrentWindows: raw.bitbrowser.maxConcurrentWindows,
          keepOpenGroups: raw.bitbrowser.keepOpenGroups,
        });
      }
      emit('state', publicState());
      return { importedProfiles };
    }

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
    case 'libraryRemoveExtension': return library.removeExtension(args.id);
    case 'libraryDetachExtension': return library.detachExtension(args.id, args.profileId);
    case 'libraryBatchAssign': return library.batchAssign(args);
    case 'libraryApply': {
      if (!['extension', 'bookmarks'].includes(args.kind) || !Array.isArray(args.targets) ||
          args.targets.some(id => !id || !profiles.get(id) || profileChanges.has(id)) ||
          (args.source && (!profiles.get(args.source) || profileChanges.has(args.source)))) {
        throw Error('请选择可用的本机 Profile。');
      }
      return library.apply({ ...args, targets: [...new Set(args.targets)] });
    }
    case 'extensionStatus': {
      const pid = args.profileId || windows.get(args.id)?.profileId;
      return pid && !isBitProfileId(pid) ? library.extensionStatus(pid) : [];
    }
    case 'bookmarks': return library.bookmarks();
    case 'bookmarkAdd': {
      const entry = entryFor(args.id);
      if (entry.temporaryProfile) throw Error('临时资料无法添加书签。');
      await library.addBookmark(entry.title, entry.url);
      return true;
    }
    case 'bookmarkRemove': return library.removeBookmark(args.bookmarkId);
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
      if (action === 'profileCreate' && args.patch) {
        await profiles.updateMeta(profile.id, args.patch);
      }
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
    case 'toggleCollection': {
      const entry = entryFor(args.id);
      return setProfileMode(entry.profileId, entry.collectionEnabled ? 'realtime' : 'collection');
    }
    case 'manual': {
      const entry = entryFor(args.id);
      if (!entry.privateLogin && entry.handoff.verification?.observation === 'expired') return false;
      return completeVerification(entry);
    }
    case 'openDownload': {
      const dl = entryFor(args.id).download;
      if (dl?.path) shell.showItemInFolder(dl.path);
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
    case 'cancelJob': return dispatch('cancelJob', { jobId: args.jobId, userConfirmed: true }, 'human');
    case 'retryFailedJob': return dispatch('resumeJob', { jobId: args.jobId, retryFailed: true }, 'human');
    case 'exportJob': {
      const job = allJobs().find(j => j.id === args.jobId);
      if (!job) throw Error('找不到该采集任务。');
      const fmt = ['csv', 'jsonl', 'json'].includes(args.format) ? args.format : 'csv';
      const safeName = String(job.purpose || job.kind || 'collection').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'collection';
      const defaultPath = path.join(app.getPath('downloads'), `${safeName}_${job.id.slice(0, 8)}.${fmt}`);
      let targetPath = args.outputPath;
      if (!targetPath && !isSmoke) {
        const picked = await dialog.showSaveDialog(host, {
          title: `导出采集结果 (${fmt.toUpperCase()})`,
          defaultPath,
          filters: fmt === 'csv'
            ? [{ name: 'CSV 表格 (Excel 兼容)', extensions: ['csv'] }]
            : fmt === 'jsonl'
              ? [{ name: 'JSONL (NDJSON)', extensions: ['jsonl', 'ndjson'] }]
              : [{ name: 'JSON', extensions: ['json'] }],
        });
        if (picked.canceled || !picked.filePath) return { canceled: true };
        targetPath = picked.filePath;
      } else if (!targetPath) {
        targetPath = defaultPath;
      }
      const res = isCrawl(job.id)
        ? await crawls.exportResults({ jobId: job.id, format: fmt, outputPath: targetPath })
        : isFanoutJob(job.id)
          ? await fanoutJobs.exportResults({ jobId: job.id, format: fmt, outputPath: targetPath })
          : await jobs.exportResults({ jobId: job.id, format: fmt, outputPath: targetPath });
      if (!isSmoke && res?.outputPath) shell.showItemInFolder(res.outputPath);
      return res;
    }
    case 'openJobFolder': {
      const job = allJobs().find(j => j.id === args.jobId);
      const file = job?.rowsFile || job?.resultFile;
      if (!file) throw Error('该任务尚无结果目录。');
      shell.showItemInFolder(file);
      return { opened: true };
    }
    default: throw Error('未知软件操作。');
  }
}

function revealHost() {
  if (!host || host.isDestroyed()) return;
  if (host.isMinimized()) host.restore();
  host.show();
  host.focus();
}

function startTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'app-icon.png'));
  tray = new Tray(icon);
  tray.setToolTip(app.getName());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `打开 ${app.getName()}`, click: revealHost },
    { label: '铺排全部运行窗口', click: () => void chromeProvider?.tileRunningWindows(getWorkAreaForHost()) },
    { type: 'separator' },
    { label: '退出并保存断点', click: () => app.quit() },
  ]));
  tray.on('click', revealHost);
}

async function start() {
  activityLog = createActivityLog(dataPath('activity-logs'));
  process.on('uncaughtExceptionMonitor', error => {
    activityLog.record({
      source: 'system', action: 'uncaughtException', phase: 'event', status: 'failed',
      code: identifier(error?.code) || identifier(error?.name) || 'uncaught_exception', detail: errorLocation(error),
    });
  });
  activityLog.record({ source: 'system', action: 'startup', phase: 'started', status: 'started', detail: 'version=' + app.getVersion() });
  await mkdir(app.getPath('userData'), { recursive: true });
  if (isSmoke) {
    const testDownloads = dataPath('test-downloads');
    await mkdir(testDownloads, { recursive: true });
    app.setPath('downloads', testDownloads);
  }

  appSettings = { ...appSettings, ...(await readJson(dataPath('app-settings.json'), {})) };
  const storedBit = await readJson(dataPath('bitbrowser-config.json'), {});
  const bitToken = decryptSecret(storedBit.encryptedToken);
  bitConfig = {
    enabled: Boolean(storedBit.enabled),
    baseUrl: storedBit.baseUrl || 'http://127.0.0.1:54345',
    hasToken: Boolean(bitToken),
    maxConcurrentWindows: Number.isInteger(storedBit.maxConcurrentWindows) ? storedBit.maxConcurrentWindows : 8,
    keepOpenIds: Array.isArray(storedBit.keepOpenIds) ? storedBit.keepOpenIds : [],
    keepOpenGroups: Array.isArray(storedBit.keepOpenGroups) ? storedBit.keepOpenGroups : [],
  };

  chromeDetection = await locateChrome({ customPath: appSettings.customChromePath || undefined });
  chromeProvider = new NativeChromeProvider({
    userDataRoot: app.getPath('userData'),
    downloadsRoot: path.join(app.getPath('downloads'), 'TaskMaster'),
    customChromePath: appSettings.customChromePath || undefined,
    getManagerBounds: getManagerBoundsForChrome,
    getWorkArea: getWorkAreaForHost,
    allowLoopbackProxy: isSmoke,
  });
  chromeProvider.on('profile-closed', ({ profileId } = {}) => {
    if (profileId) void profileProxies?.release(profileId).catch(() => {});
    if (!quitting) emit('state', publicState());
  });

  bitBrowser = new BitBrowserProvider({
    baseUrl: bitConfig.baseUrl,
    apiToken: bitToken,
    maxConcurrentWindows: bitConfig.maxConcurrentWindows,
  });
  bitBrowser.configure({
    keepOpenIds: bitConfig.keepOpenIds,
    keepOpenGroups: bitConfig.keepOpenGroups,
  });
  bitBrowser.on('profile-closed', ({ profileId } = {}) => {
    setBitProfileRunning(profileId, false);
    if (!quitting) emit('state', publicState());
  });
  bitBrowser.on('lifecycle', info => {
    if (quitting || !info) return;
    const fullId = BIT_PREFIX + info.profileId;
    const pName = findProfileMeta(fullId)?.name || info.profileId;
    if (info.type === 'launch_queued') {
      pushLiveEvent({
        source: 'system', agent: '引擎调度', action: 'bitbrowser_queue',
        verb: '排队开窗', detail: `比特并发保护（当前 ${info.activeLaunches} 个正在拉起）`,
        profileId: fullId, profileName: pName, status: 'running',
      });
    } else if (info.type === 'orphan_reclaimed') {
      pushLiveEvent({
        source: 'system', agent: '引擎自愈', action: 'bitbrowser_reclaim',
        verb: '自动回收', detail: '开窗超时残留的后台孤儿窗已自动关闭',
        profileId: fullId, profileName: pName, status: 'warn',
      });
    }
  });

  await serveDemo();
  profiles = await loadProfiles(dataPath('profiles.json'));
  profileCredentials = await loadProfileCredentials(dataPath('profile-credentials.json'), safeStorage);
  siteSkills = await openSiteSkills({
    builtinDir: path.join(__dirname, 'site-skills'),
    userDir: dataPath('site-skills'),
  });
  profileProxies = await loadProfileProxies(dataPath('profile-proxies.json'), safeStorage, {
    allowLoopback: isSmoke,
    allowAuthenticatedSocks5: true,
    onStatusChange: () => emit('profiles', publicProfiles()),
  });

  library = await openBrowserLibrary({
    filename: dataPath('browser-library.json'),
    root: dataPath('extensions'),
    chromeProvider,
    isProfileOpen: id => Boolean(chromeProvider.getInstance(id)),
  });
  macroRecorder = await MacroRecorderManager.open(dataPath('macros.json'));
  extensionCatalog = createExtensionCatalog(library);
  chromeStore = createChromeStore(library);

  const saved = isSmoke ? undefined : await readJson(dataPath('windows.json'));
  const existing = (saved || []).filter(record => typeof record?.id === 'string' && /^[a-f\d-]{36}$/i.test(record.id));
  await profiles.ensureLegacy(existing);
  for (const record of existing) {
    closedTabs.set(record.id, { ...record, profileId: record.profileId || record.id, closed: true });
  }

  Menu.setApplicationMenu(null);
  const windowChromeOpts = process.platform === 'darwin'
    ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 } }
    : process.platform === 'win32'
      ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#ffffff', symbolColor: '#1d1d1f', height: 46 } }
      : {};
  host = new BrowserWindow({
    width: 1280, height: 840, minWidth: 920, minHeight: 620, show: false, backgroundColor: '#ffffff',
    icon: path.join(__dirname, 'app-icon.png'),
    ...windowChromeOpts,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });

  floatingHud = new FloatingMacroHud({
    getWindowEntry: id => windows.get(id),
    getProfileName: pid => findProfileMeta(pid)?.name || '',
    getMacros: () => macroRecorder?.list(),
    startRecording: winId => handleShellRequest('macroStart', { windowId: winId }),
    stopRecording: name => handleShellRequest('macroStop', { name }),
    replayMacro: (id, winId) => handleShellRequest('macroReplay', { id, windowId: winId }),
    toggleLock: winId => handleShellRequest('toggleHumanLock', { id: winId }),
  });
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

  jobs = new JobManager({
    root: dataPath('jobs'),
    getWindow: id => windows.get(id),
    openFeed: acquireJobFeed,
    onChange: backgroundChanged,
    onAction: ({ jobId, windowId, ...step }) => {
      const entry = windows.get(windowId);
      if (entry && privateDiagnosticAction(step.type)) diagnosticInputTabs.add(entry);
      failureDiagnostics.note('job:' + jobId, step);
    },
  });

  crawlBrowser = new ChromeCrawlBrowserPool({
    chromeProvider,
    async profileConnProvider({ profileId }) {
      if (isBitProfileId(profileId)) {
        const rawId = rawBitId(profileId);
        const bitEntry = await bitBrowser.ensureProfileConnected(rawId);
        setBitProfileRunning(rawId, true);
        return { conn: bitEntry.conn, provider: 'bitbrowser', profileId };
      }
      const inst = chromeProvider.getInstance(profileId);
      if (inst?.conn?.isOpen()) return { conn: inst.conn, provider: 'chrome', profileId };
      const { proxyUpstream, requireProxy } = await resolveProxyOptionsForLocalProfile(profileId);
      const extensionDirs = library?.extensionDirsForProfile(profileId) || [];
      const meta = profiles.get(profileId);
      const launched = await chromeProvider.ensureProfileRunning(profileId, {
        launchMode: isSmoke ? 'headless' : (meta?.launchMode || 'behind'),
        proxyUpstream,
        requireProxy,
        extensionDirs,
        enableExtensionDebugging: true,
        lang: meta?.lang || '',
        timezone: meta?.timezone || '',
        muted: true,
      });
      return { conn: launched.conn, provider: 'chrome', profileId };
    },
    async presentVerification({ page, profileId }) {
      if (profileId && isBitProfileId(profileId)) {
        const bitConn = bitBrowser.getConnection(rawBitId(profileId))?.conn;
        if (bitConn?.setWindowBoundsForTarget && page?.targetId) {
          await bitConn.setWindowBoundsForTarget(page.targetId, { windowState: 'normal' }).catch(() => {});
        }
      }
      await page?.bringToFront?.().catch(() => {});
    },
  });
  crawls = new CrawlManager({
    root: dataPath('crawler'),
    getWindow: id => windows.get(id),
    onChange: backgroundChanged,
    onJobEnd: jobId => crawlBrowser?.closeJob(jobId),
    async resolveHttpProxy(profileId) {
      if (!profileId || isBitProfileId(profileId)) return null;
      const inst = chromeProvider.getInstance(profileId);
      if (inst?.bridge?.url) return inst.bridge.url;
      const up = await profileProxies?.resolveUpstream(profileId).catch(() => null);
      if (up && /^https?:\/\//i.test(up)) return up;
      return null;
    },
    browserPage: details => crawlBrowser.page(details),
  });
  fanoutJobs = new FanoutJobManager({
    root: dataPath('fanout-jobs'),
    onChange: backgroundChanged,
    executeJob: executeFanoutBackgroundJob,
  });

  // OS sleep/unlock resilience (#18): probe all active CDP sessions after system resume.
  powerMonitor.on('resume', () => {
    void chromeProvider.probeAllConnections().then(() => {
      if (!quitting) emit('state', publicState());
    }).catch(() => {});
  });

  await host.loadFile(path.join(__dirname, 'index.html'));

  // Auto-sync BitBrowser read-only profile catalog in background if enabled.
  if (bitConfig.enabled && !isSmoke) {
    void bitBrowser.listProfiles().then(list => {
      bitProfiles = list;
      bitReachable = true;
      if (!quitting) emit('state', publicState());
    }).catch(() => {
      bitReachable = false;
      if (!quitting) emit('state', publicState());
    });
  }

  gateway = await startGateway({
    dispatch,
    onClientActivity: recordAgentActivity,
    onRejected: logRejectedCommand,
    endpointFile: process.env.TASKMASTER_ENDPOINT_FILE || dataPath('endpoint.json'),
  });
  activityLog.record({ source: 'system', action: 'startup', phase: 'finished', status: 'completed' });
  emit('state', publicState());
  if (!isSmoke && !backgroundStart) host.show();

  if (isSmoke) {
    const { smoke } = require('../test/desktop-smoke.cjs');
    await smoke({ host, windows, dispatch, createWindow, shellRequest, demoBase, demoStats, gateway, chromeProvider, bitBrowser });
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
  floatingHud?.close();

  const feedStops = [];
  for (const entry of windows.values()) {
    clearTimeout(entry.activityTimer);
    stopVerificationObservation(entry);
    entry.handoff.close();
    entry.collectionGate.close();
    if (entry.feed) feedStops.push(entry.feed.stop());
    entry.pageErrors?.stop();
  }

  // IMPORTANT (#3): detach BitBrowser CDP sockets cleanly WITHOUT killing user's BitBrowser windows!
  bitBrowser?.detachAll();

  Promise.allSettled([
    macroRecorder?.abortRecording(),
    passwordCsvImporter.disposeAll(),
    jobs?.close(),
    crawls?.close(),
    fanoutJobs?.close(),
    gateway?.close(),
    library?.flush?.({ syncOpen: true }),
    stateWrite,
    ...feedStops,
  ]).finally(async () => {
    crawlBrowser?.close();
    demo?.close();
    await chromeProvider?.shutdownAll().catch(() => {});
    if (activityLog) {
      activityLog.record({ source: 'system', action: 'shutdown', phase: 'finished', status: 'completed' });
      await Promise.race([
        activityLog.flush().catch(() => {}),
        new Promise(resolve => { setTimeout(resolve, 1500).unref(); }),
      ]);
    }
    app.quit();
  });
});

app.on('window-all-closed', () => app.quit());

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes('--background')) revealHost();
  });
  app.whenReady().then(start).catch(async error => {
    activityLog?.record({
      source: 'system', action: 'startup', phase: 'finished', status: 'failed',
      code: identifier(error?.code) || 'startup_failed',
    });
    await activityLog?.flush().catch(() => {});
    console.error(error);
    app.exit(1);
  });
} else {
  app.quit();
}
