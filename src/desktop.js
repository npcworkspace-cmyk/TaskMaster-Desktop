'use strict';

const api = window.taskMaster;
const byId = name => document.getElementById(name);
const cards = new Map();
const tabs = new Map();
const windows = new Map();
const previews = new Map();
const lastTabs = new Map();
const pendingModes = new Set();
const modeChoices = [['realtime', '实时看屏'], ['collection', '批量采集']];
const proxyRegions = new Intl.DisplayNames(['zh-CN'], { type: 'region', fallback: 'none' });
const statusText = {
  ready: '就绪', thinking: 'Agent 判断中', acting: 'Agent 操作中', watching: '盯屏中', waiting: '等待你操作',
  done: '已完成', failed: '有异常', dialog: '网页弹窗', manual: '手动操作', running: '后台运行',
  stopping: '正在停止', stopped: '已停止', interrupted: '等待恢复', completed: '已完成', queued: '待执行',
  collecting: '采集中', 'collection-requested': '待开启采集', verification: '待验证', closed: '未打开'
};
let active, toastTimer, defaultProfileId, profilesKey, editPasswordId, confirmDelete;
let desktopPlatform;
let tabLayoutFrame, tabWindowProfile, tabPickerKey;
let tabWindowStart = 0, tabPickerOpening = false;
let extensionPickerOpening = false, extensionPickerKey, extensionStatusRequest;
let jobList = [], profiles = [], modalOpening = 0, passwordReadVersion = 0, passwordListVersion = 0;
let agentActivityVersion = 0, agentActivityTimer;
let profileToDelete, librarySelection;
let profileSettingsId, modeProfileId, extensionSettings, extensionRemoval;
let profileProxyEditor;
let uaLabProofOrigin;
let libraryLoadVersion = 0;
let libraryCatalog = [];
const extensionWork = new Set();
const openExtensionSettings = new Map();
const settingsStack = [];
let closingTabs = false;
let observedAgents = [];
const agentActionText = {
  list: '查看窗口列表', open: '打开窗口', profiles: '查看浏览资料', observe: '读取页面', find: '查找页面目标',
  act: '操作网页', extract: '提取页面数据', capture: '查看截图', requestCollection: '请求切换到采集',
  requestVerification: '请求人工验证', crawl: '提交采集', jobs: '查看任务', status: '查看状态', wait: '等待页面更新'
};
const agentPhaseText = { active: '处理中', running: '处理中', done: '已完成', completed: '已完成', failed: '请求失败', error: '请求失败' };
const logSources = { agent: 'Agent', cli: '命令行', desktop: '工作台', browser: '浏览器', job: '后台任务', system: '系统' };
const logActions = {
  ...agentActionText,
  startup: '启动应用', shutdown: '退出应用', error: '系统异常', activity_log_overflow: '日志容量提示',
  'act.click': '点击网页', 'act.fill': '填写表单', 'act.press': '按键', 'act.selectOption': '选择选项',
  'act.setChecked': '设置勾选状态', 'act.upload': '选择文件', 'act.uploadChooser': '打开文件选择',
  'act.scroll': '滚动页面', 'act.clickAt': '按截图点击', 'act.hoverAt': '按截图悬停', 'act.drag': '拖拽',
  'act.type': '在当前焦点输入', 'act.wheelAt': '按截图滚动', 'act.pasteImage': '粘贴图片',
  'act.dblclick': '双击', 'act.rightClick': '右键点击',
  'tab.opened': '打开标签页', 'tab.close': '关闭标签页', 'tab.closed': '关闭标签页', 'tab.load': '加载页面',
  'tab.navigate': '访问页面', 'tab.navigateInPage': '切换页面内地址', 'tab.rendererStopped': '网页进程异常退出',
  'input.click': '手动点击', 'input.key': '手动按键', 'input.scroll': '手动滚动',
  'dialog.alert': '网页提示弹窗', 'dialog.confirm': '网页确认弹窗', 'dialog.prompt': '网页输入弹窗',
  'dialog.beforeunload': '离开页面提示', download: '下载文件',
  'job.crawl': '批量采集', 'job.script': '脚本任务', activityLogFolder: '打开日志文件夹',
  uncaughtException: '主进程异常', libraryConfigure: '设置扩展', librarySync: '同步扩展设置', libraryInstallCatalog: '下载扩展',
  onePasswordLogin: '使用 1Password 登录'
};
const logStatuses = {
  ...statusText, started: '已开始', completed: '成功', failed: '失败', blocked: '已阻断', unverified: '待核验',
  partial: '部分完成', info: '已记录', dismissed: '已关闭弹窗', accepted: '已确认', cancelled: '已取消',
  interrupted: '已中断', pending: '等待处理'
};
const logDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function errorText(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

function announce(message, error = false) {
  const dialogs = [...document.querySelectorAll('dialog:modal')];
  const notice = dialogs.at(-1)?.querySelector('[data-notice]');
  if (notice) {
    notice.textContent = String(message);
    notice.toggleAttribute('data-error', error);
    notice.hidden = false;
    return;
  }
  const toast = byId('toast');
  toast.textContent = String(message);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4800);
}

function showError(error) { announce(errorText(error), true); }
function invoke(action, args) { return api.request(action, args).catch(showError); }

async function paintDefaultBrowser() {
  const state = await api.request('defaultBrowserStatus').catch(() => undefined);
  if (!state) return;
  const button = byId('setDefaultBrowser');
  button.hidden = !state.supported;
  button.disabled = state.isDefault;
  button.textContent = state.isDefault ? '已是默认浏览器' : '设为默认浏览器';
}

function node(tag, className, text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

function control(text, handler, className = 'quiet') {
  const element = node('button', className, text);
  element.type = 'button';
  element.addEventListener('click', handler);
  return element;
}

function badge(element, status) {
  element.dataset.status = status;
  element.textContent = statusText[status] || status || '就绪';
}

function profileName(id) {
  return profiles.find(item => item.id === id)?.name;
}

function profileMode(id) {
  return profiles.find(item => item.id === id)?.mode || 'realtime';
}

function buildModeChoices(group) {
  group.append(node('legend', 'sr', '资料工作模式'));
  for (const [mode, label] of modeChoices) {
    const option = node('label', 'mode-segment');
    option.dataset.choice = mode;
    const input = node('input', 'mode-option');
    input.type = 'radio';
    input.name = 'profile-mode';
    input.value = mode;
    input.disabled = true;
    option.append(input, node('span', 'mode-name', label));
    group.append(option);
  }
  group.addEventListener('change', event => {
    group.dataset.mode = event.target.value;
    setNotice(byId('profileModeForm'), '有未保存的更改。');
  });
}

function paintMode(group, id, windowState) {
  const mode = windowState === undefined ? profileMode(id) : (windowState ? 'collection' : 'realtime');
  group.dataset.mode = mode;
  for (const option of group.querySelectorAll('.mode-option')) {
    option.checked = option.value === mode;
    option.disabled = !id;
  }
}

async function switchProfileMode(id, mode) {
  if (!id || pendingModes.has(id)) return false;
  pendingModes.add(id);
  try {
    await api.request('profileMode', { id, mode });
    return true;
  } catch (error) {
    showError(error);
    return false;
  } finally { pendingModes.delete(id); }
}

function paintModeLink(button, id) {
  const label = modeChoices.find(([mode]) => mode === profileMode(id))[1];
  button.textContent = label;
  button.setAttribute('aria-label', `工作模式 · ${label}`);
}

function parsedUrl(value) {
  try { return new URL(value); }
  catch { return null; }
}

function windowIdOf(job) { return job.windowId || job.browserId || job.idWindow; }

function runningJob(id) {
  return jobList.find(job => windowIdOf(job) === id && ['running', 'queued', 'stopping'].includes(job.status));
}

function crawlVerificationNotice(id) {
  if (!id) return '';
  const job = jobList.find(item => windowIdOf(item) === id && item.kind === 'crawl');
  if (job?.status === 'running' && job.verification?.state === 'watching') {
    return '需要人工验证 · 请在已打开的验证窗口完成';
  }
  if (job?.verification?.state === 'expired') {
    if (job.status === 'running') return '验证观察已结束 · 完成验证后请告诉 Agent 继续';
    if (job.status === 'interrupted') return '验证观察已结束';
  }
  return '';
}

function jobProgress(job) {
  if (typeof job?.progress === 'string') return job.progress;
  const { done, total, succeeded, failed, rowsPerSecond } = job?.progress || {};
  if (Number.isFinite(done) && Number.isFinite(total)) {
    if (job.kind === 'crawl' && Number.isFinite(rowsPerSecond)) {
      return job.status === 'completed'
        ? '已采集 ' + succeeded + ' 条' + (failed ? ' · ' + failed + ' 条失败' : '')
        : '采集 ' + done + ' 条 · ' + rowsPerSecond.toFixed(1) + ' 条/秒';
    }
    return done + ' / ' + total;
  }
  return job?.purpose || job?.project?.purpose || '';
}

function proxyExitText(exit) {
  if (exit?.state === 'checking') return '出口检查中…';
  if (exit?.state === 'unavailable') return '出口待确认';
  if (exit?.state !== 'verified') return '';
  if (!exit.ip) return '出口待确认';
  const region = /^[A-Z]{2}$/.test(exit.countryCode) ? proxyRegions.of(exit.countryCode) : undefined;
  return `${exit.ip} · ${region || '地区待确认'}`;
}

function proxyExitDetails(exit) {
  const value = proxyExitText(exit);
  return exit?.state === 'verified' && exit.ip ? `代理出口 ${value}` : value;
}

function paintProxyExitSettings() {
  if (!profileSettingsId) return;
  const profile = profiles.find(item => item.id === profileSettingsId);
  const text = proxyExitDetails(profile?.proxyExit);
  for (const id of ['profileSettingsProxyExit', 'profileProxyExit']) {
    const output = byId(id);
    if (output.textContent !== text) output.textContent = text;
    output.hidden = !text;
  }
}

function createCard(profileId) {
  const card = node('article', 'card');
  card.dataset.profileId = profileId;
  const edge = node('span', 'card-edge');
  edge.setAttribute('aria-hidden', 'true');
  const robot = node('span', 'activity-robot');
  robot.setAttribute('aria-hidden', 'true');
  const track = node('span', 'robot-track');
  track.append(node('span', 'robot-body'));
  robot.append(track);
  const preview = node('div', 'preview');
  const placeholder = node('span');
  const frame = document.createElement('img');
  frame.alt = '';
  frame.hidden = true;
  preview.append(placeholder, frame);
  const header = node('div', 'card-heading');
  const heading = node('h2');
  const open = control('', async () => {
    if (item.windowId) return selectWindow(item.windowId);
    open.disabled = true;
    try { await runProfileAction('profileOpen', profileId); }
    finally { open.disabled = false; }
  }, 'open-card');
  preview.addEventListener('click', () => open.click());
  heading.append(open);
  const description = node('p');
  const proxyExit = node('span', 'card-proxy-exit');
  proxyExit.hidden = true;
  preview.append(proxyExit);
  const detail = node('div', 'card-detail');
  const closeTabs = control('关闭全部标签', () => closeOpenTabs(profileId), 'quiet card-close-tabs');
  detail.append(description, closeTabs);
  const jobStatus = node('span', 'badge');
  const collection = control('', () => showModeSettings(profileId), 'quiet mode-link');
  const controls = node('div', 'card-controls');
  const lifecycle = control('打开', () => runProfileAction(item.windowId ? 'profileClose' : 'profileOpen', profileId));
  const restart = control('重启', () => runProfileAction('profileRestart', profileId));
  const settingsToggle = control('设置', () => showProfileSettings(profileId), 'card-settings-toggle');
  settingsToggle.setAttribute('aria-controls', 'profileSettingsPage');
  controls.append(collection, lifecycle, restart);
  header.append(heading, jobStatus, settingsToggle);
  card.append(preview, header, detail, controls, edge, robot);
  byId('grid').append(card);
  const item = { card, preview, placeholder, frame, open, description, proxyExit, jobStatus, closeTabs, collection, lifecycle };
  cards.set(profileId, item);
  return item;
}

function createTab(id) {
  const tab = node('div', 'tab');
  tab.setAttribute('role', 'listitem');
  const open = control('', () => selectWindow(id), 'tab-open');
  const dot = node('span', 'tab-dot');
  dot.setAttribute('aria-hidden', 'true');
  const label = node('span', 'tab-label');
  open.append(dot, label);
  const close = control('×', async () => {
    try {
      await api.request('closeWindow', { id });
      removeWindow(id);
      if (active === id) setActive(undefined);
    } catch (error) { showError(error); }
  }, 'tab-close');
  tab.append(open, close);
  byId('tabList').append(tab);
  const item = { tab, open, close, dot, label };
  tabs.set(id, item);
  return item;
}

function renderTabPicker() {
  const list = byId('tabPickerList');
  const profileId = windows.get(active)?.profileId;
  const entries = [...windows.values()].filter(entry => entry.profileId === profileId);
  const key = JSON.stringify([active, entries.map(({ id, title }) => [id, title])]);
  if (key === tabPickerKey) return;
  tabPickerKey = key;
  const focusId = list.contains(document.activeElement) ? document.activeElement.dataset.windowId : undefined;
  let restoreFocus;
  list.replaceChildren(...entries.map(entry => {
    const row = node('li');
    const button = control('', async () => {
      await selectWindow(entry.id);
      byId('tabPicker').hidePopover();
    }, 'tab-picker-item');
    button.dataset.windowId = entry.id;
    button.append(node('span', '', entry.title || '新标签页'));
    if (entry.id === active) button.setAttribute('aria-current', 'page');
    if (entry.id === focusId) restoreFocus = button;
    row.append(button);
    return row;
  }));
  if (focusId) (restoreFocus || list.querySelector('[aria-current]'))?.focus({ preventScroll: true });
}

function layoutTabs() {
  tabLayoutFrame = undefined;
  const strip = byId('tabStrip');
  const list = byId('tabList');
  const more = byId('tabMore');
  const picker = byId('tabPicker');
  if (strip.hidden || !strip.clientWidth) {
    picker.hidePopover();
    more.hidden = true;
    return;
  }
  const profile = windows.get(active)?.profileId;
  if (profile !== tabWindowProfile) tabWindowStart = 0;
  tabWindowProfile = profile;
  const visible = [...list.children].filter(tab => !tab.hidden);
  const listStyle = getComputedStyle(list);
  const gap = Number.parseFloat(listStyle.columnGap);
  const edge = Number.parseFloat(listStyle.paddingLeft) + Number.parseFloat(listStyle.paddingRight);
  const tabWidth = Number.parseFloat(listStyle.getPropertyValue('--tab-width'));
  const stripGap = Number.parseFloat(getComputedStyle(strip).columnGap);
  const buttonWidth = byId('tabNew').offsetWidth;
  const remaining = strip.clientWidth - buttonWidth - stripGap - edge;
  const overflow = visible.length * (tabWidth + gap) - gap > remaining;
  const room = Math.max(0, remaining - (overflow ? buttonWidth + stripGap : 0));
  list.style.setProperty('--tab-room', room + 'px');
  const capacity = overflow ? Math.max(1, Math.floor((room + gap) / (tabWidth + gap))) : visible.length;
  const current = visible.indexOf(tabs.get(active)?.tab);
  tabWindowStart = Math.min(tabWindowStart, Math.max(0, visible.length - capacity));
  if (current < tabWindowStart) tabWindowStart = Math.max(0, current);
  else if (current >= tabWindowStart + capacity) tabWindowStart = current - capacity + 1;
  const focused = document.activeElement?.closest('.tab');
  visible.forEach((tab, index) => tab.toggleAttribute('data-overflowed', index < tabWindowStart || index >= tabWindowStart + capacity));
  more.hidden = !overflow;
  if (overflow && focused?.hasAttribute('data-overflowed')) more.focus({ preventScroll: true });
  if (!overflow) picker.hidePopover();
  else if (picker.matches(':popover-open')) renderTabPicker();
}

function queueTabLayout() {
  if (tabLayoutFrame === undefined) tabLayoutFrame = requestAnimationFrame(layoutTabs);
}

async function toggleTabPicker() {
  const button = byId('tabMore');
  const picker = byId('tabPicker');
  if (picker.matches(':popover-open')) return picker.hidePopover();
  if (tabPickerOpening || button.hidden || currentSettings()) return;
  tabPickerOpening = true;
  try {
    await api.request('obscure', { hidden: true });
    if (!active || button.hidden || currentSettings() || document.querySelector('dialog:modal')) return;
    renderTabPicker();
    picker.showPopover({ source: button });
    (picker.querySelector('[aria-current]') || picker.querySelector('button'))?.focus();
  } catch (error) { showError(error); }
  finally {
    tabPickerOpening = false;
    if (!picker.matches(':popover-open')) void restorePage();
  }
}

function browserOverlayOpen() {
  return tabPickerOpening || extensionPickerOpening || Boolean(document.querySelector('#tabPicker:popover-open, #extensionPicker:popover-open'));
}

function extensionStatusColor(item) {
  if (item.loadError || item.workerError) return 'error';
  if (item.loaded && item.worker === 'running') return 'running';
  return '';
}

function paintExtensionToolbar(items) {
  const button = byId('extensionsLink');
  const states = items.map(extensionStatusColor);
  const state = states.includes('error') ? 'error' : states.includes('running') ? 'running' : '';
  const dot = byId('extensionToolbarDot');
  if (dot.dataset.state !== state) {
    dot.dataset.state = state;
    dot.hidden = !state;
  }
  const label = state === 'error' ? (items.some(item => item.workerError) ? '扩展，有扩展后台脚本异常' : '扩展，有扩展加载失败') :
    state === 'running' ? '扩展，有扩展后台正在运行' : '扩展';
  if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
}

function paintExtensionPicker(id, items, message) {
  const picker = byId('extensionPicker');
  if (!picker.matches(':popover-open')) return;
  const key = JSON.stringify([id, items, message]);
  if (extensionPickerKey === key) return;
  extensionPickerKey = key;
  const list = byId('extensionPickerList');
  const previouslyFocused = list.contains(document.activeElement) ? document.activeElement.dataset.extensionId : undefined;
  let restoreFocus;
  const status = byId('extensionPickerStatus');
  status.textContent = message || (items.length ? '' : '此 Profile 暂无启用的扩展。');
  status.hidden = !status.textContent;
  list.replaceChildren(...items.map(item => {
    const row = node('li');
    const info = node('div');
    const color = extensionStatusColor(item);
    const text = item.loadError ? '加载失败' : item.workerError ? '后台脚本异常' : !item.loaded ? '未加载' :
      item.worker === 'running' ? '后台运行中' : item.worker === 'idle' ? '已加载 · 后台空闲' :
        item.worker === 'unavailable' ? '已加载 · 后台状态不可用' : '已加载';
    const state = node('p', 'extension-picker-state helper');
    if (color) {
      const dot = node('span', 'extension-status-dot');
      dot.dataset.state = color;
      dot.setAttribute('aria-hidden', 'true');
      state.append(dot);
    }
    state.append(text);
    info.append(node('strong', '', item.name), state);
    row.append(info);
    if (item.loaded && (item.hasPopup || item.hasOptions)) {
      const label = item.hasPopup ? '打开' : '设置';
      const open = control(label, () => {
        if (active !== id) return;
        picker.hidePopover();
        void invoke('extensionPopup', { id, extensionId: item.id });
      });
      open.dataset.extensionId = item.id;
      open.setAttribute('aria-label', `${label} ${item.name}`);
      row.append(open);
      if (previouslyFocused === item.id) restoreFocus = open;
    }
    return row;
  }));
  if (previouslyFocused) (restoreFocus || byId('extensionPickerManage')).focus({ preventScroll: true });
}

async function refreshExtensionStatus() {
  const id = active;
  if (!id || currentSettings() || extensionStatusRequest?.id === id ||
      (document.hidden && !byId('extensionPicker').matches(':popover-open'))) return;
  const request = { id };
  extensionStatusRequest = request;
  try {
    const items = await api.request('extensionStatus', { id });
    if (extensionStatusRequest !== request || active !== id || currentSettings()) return;
    paintExtensionToolbar(items);
    paintExtensionPicker(id, items);
  } catch {
    if (extensionStatusRequest !== request || active !== id || currentSettings()) return;
    paintExtensionToolbar([]);
    paintExtensionPicker(id, [], '暂时无法读取扩展状态。');
  } finally {
    if (extensionStatusRequest === request) extensionStatusRequest = undefined;
  }
}

async function toggleExtensionPicker() {
  const picker = byId('extensionPicker');
  if (picker.matches(':popover-open')) return picker.hidePopover();
  const id = active;
  if (!id || extensionPickerOpening || currentSettings()) return;
  extensionPickerOpening = true;
  try {
    await api.request('obscure', { hidden: true });
    if (active !== id || currentSettings() || document.querySelector('dialog:modal')) return;
    byId('extensionPickerProfile').textContent = profileName(windows.get(id)?.profileId);
    picker.showPopover({ source: byId('extensionsLink') });
    paintExtensionPicker(id, [], '正在读取扩展状态…');
    void refreshExtensionStatus();
  } catch (error) { showError(error); }
  finally {
    extensionPickerOpening = false;
    if (!picker.matches(':popover-open')) void restorePage();
  }
}

function paintTabSelection() {
  const profileId = windows.get(active)?.profileId;
  for (const [id, item] of tabs) {
    item.tab.hidden = !profileId || windows.get(id)?.profileId !== profileId;
    if (id === active) item.open.setAttribute('aria-current', 'page');
    else item.open.removeAttribute('aria-current');
    item.tab.toggleAttribute('data-active', id === active);
  }
  if (active || currentSettings()) byId('overviewLink').removeAttribute('aria-current');
  else byId('overviewLink').setAttribute('aria-current', 'page');
  queueTabLayout();
}

function paintCardPreview(item, image) {
  item.placeholder.hidden = Boolean(image);
  item.frame.hidden = !image;
  if (!image) item.frame.removeAttribute('src');
  else if (item.frame.getAttribute('src') !== image) item.frame.src = image;
}

function realtimeRunning(entry) {
  return entry.realtimeActive === true || ['running', 'thinking', 'acting', 'watching'].includes(entry.status);
}

function paintProfileCard(profileId) {
  const profile = profiles.find(item => item.id === profileId);
  if (!profile) return;
  const candidates = [...windows.values()].filter(entry => entry.profileId === profileId)
    .map(entry => ({ entry, job: runningJob(entry.id) }));
  const collecting = candidates.find(({ job }) => job?.status === 'running');
  const selected = candidates.find(({ entry, job }) => entry.verification || job?.verification?.state === 'watching') || collecting ||
    candidates.find(({ entry, job }) => job || realtimeRunning(entry)) ||
    candidates.find(({ entry }) => entry.collectionRequest && !entry.collectionEnabled) ||
    candidates.find(({ entry }) => crawlVerificationNotice(entry.id)) ||
    candidates.find(({ entry }) => entry.id === lastTabs.get(profileId)) || candidates[0];
  const { entry, job } = selected || {};
  const item = cards.get(profileId) || createCard(profileId);
  const state = job?.status || entry?.status || 'closed';
  const needsVerification = Boolean(entry?.verification || job?.verification?.state === 'watching');
  item.windowId = entry?.id;
  item.closeTabs.disabled = closingTabs || !entry;
  item.closeTabs.setAttribute('aria-label', '关闭「' + profile.name + '」的全部标签');
  item.lifecycle.textContent = entry ? '关闭' : '打开';
  item.lifecycle.setAttribute('aria-label', item.lifecycle.textContent + ' ' + profile.name);
  if (entry) item.card.dataset.windowId = entry.id;
  else delete item.card.dataset.windowId;
  item.card.dataset.status = state;
  item.card.toggleAttribute('data-collection-mode', profile.mode === 'collection');
  item.card.toggleAttribute('data-collecting', Boolean(collecting));
  item.card.toggleAttribute('data-realtime-active', candidates.some(({ entry }) => realtimeRunning(entry)));
  item.card.toggleAttribute('data-verification', needsVerification);
  if (needsVerification && !item.verification) {
    item.verification = node('div', 'preview-verification');
    const label = node('span', '', '需要人工验证');
    label.setAttribute('role', 'status');
    item.verification.append(label);
    item.preview.append(item.verification);
  }
  if (item.verification) item.verification.hidden = !needsVerification;
  item.open.textContent = profile.name;
  if (defaultProfileId === profileId) item.open.title = '默认 Profile';
  else item.open.removeAttribute('title');
  item.open.setAttribute('aria-label', '打开 ' + profile.name + (needsVerification ? ' · 需要人工验证' : ''));
  item.placeholder.textContent = entry ? '浏览器预览' : '点击打开';
  const page = entry?.url === 'about:blank' ? '等待输入网页地址' : entry?.title;
  const tabCount = candidates.length > 1 ? candidates.length + ' 个标签页' :
    !entry && profile.savedTabs ? profile.savedTabs + ' 个标签页已保留' : '';
  item.description.textContent = [crawlVerificationNotice(entry?.id) || jobProgress(job) || entry?.task || page, tabCount]
    .filter(Boolean).join(' · ');
  const proxyExit = proxyExitText(profile.proxyExit);
  if (item.proxyExit.textContent !== proxyExit) item.proxyExit.textContent = proxyExit;
  item.proxyExit.hidden = !proxyExit;
  item.proxyExit.title = proxyExit;
  const displayStatus = needsVerification ? 'verification' : collecting ? 'collecting'
    : entry?.collectionRequest && !entry.collectionEnabled && !job ? 'collection-requested' : state;
  badge(item.jobStatus, displayStatus);
  paintModeLink(item.collection, profileId);
  paintCardPreview(item, previews.get(entry?.id));
}

function paintTab(entry) {
  const tab = tabs.get(entry.id) || createTab(entry.id);
  const job = runningJob(entry.id);
  const state = job?.status || entry.status;
  const needsVerification = Boolean(entry.verification || job?.verification?.state === 'watching');
  const title = entry.title || '新标签页';
  const profile = profileName(entry.profileId) || entry.profileName;
  tab.tab.hidden = !active || entry.profileId !== windows.get(active)?.profileId;
  tab.label.textContent = title;
  tab.dot.dataset.status = needsVerification ? 'verification' : state;
  tab.open.title = [title, profile, needsVerification ? '需要人工验证' : statusText[state]].filter(Boolean).join(' · ');
  tab.open.setAttribute('aria-label', tab.open.title);
  tab.close.setAttribute('aria-label', '关闭标签页 ' + title);
  queueTabLayout();
}

function paintWindow(entry) {
  windows.set(entry.id, entry);
  byId('closeAllTabs').disabled = closingTabs;
  paintTab(entry);
  paintProfileCard(entry.profileId);
  if (entry.id === active) paintFocused(entry);
}

function removeWindow(id) {
  const profileId = windows.get(id)?.profileId;
  windows.delete(id);
  byId('closeAllTabs').disabled = closingTabs || !windows.size;
  previews.delete(id);
  if (lastTabs.get(profileId) === id) lastTabs.delete(profileId);
  tabs.get(id)?.tab.remove();
  tabs.delete(id);
  if (profileId) paintProfileCard(profileId);
  queueTabLayout();
}

function paintFocused(entry) {
  window.surfaceUI?.select(entry);
  const running = runningJob(entry.id);
  const activity = entry.verification || running?.verification?.state === 'watching' ? 'verification' :
    running?.status === 'running' ? 'collection' : realtimeRunning(entry) ? 'realtime' : '';
  if (activity) byId('focused').dataset.activity = activity;
  else delete byId('focused').dataset.activity;
  if (document.activeElement !== byId('address')) {
    const url = entry.navigation?.url || entry.url;
    byId('address').value = url === 'about:blank' ? '' : url;
  }
  const error = byId('navigationError');
  error.textContent = entry.navigation?.error || '';
  error.hidden = !entry.navigation?.error;
  byId('addressGo').textContent = entry.navigation?.loading ? '打开中' : '前往';
  byId('bookmarkCurrent').disabled = !/^https?:\/\//.test(entry.url) || Boolean(entry.navigation?.loading);
  const profile = profiles.find(item => item.id === entry.profileId);
  const profileButton = byId('activeProfile');
  profileButton.textContent = profile?.name || entry.profileName || 'Profile';
  const exitDetails = proxyExitDetails(profile?.proxyExit);
  profileButton.title = exitDetails ? `管理 Profile · ${exitDetails}` : '管理 Profile';
  if (exitDetails) profileButton.setAttribute('aria-description', exitDetails);
  else profileButton.removeAttribute('aria-description');
  paintModeLink(byId('collectionMode'), entry.profileId);
  byId('onePassword').disabled = !/^https?:\/\//.test(entry.url) || Boolean(entry.privateLogin || running);
  const verificationExpired = entry.verification?.observation === 'expired';
  byId('manual').hidden = !entry.verification || (verificationExpired && !entry.privateLogin);
  byId('manual').disabled = Boolean(running);
  byId('manual').textContent = entry.privateLogin ? '登录完成，继续' : '验证完成，继续';
  const verificationNotice = byId('verificationNotice');
  const instructions = desktopPlatform === 'darwin'
    ? (entry.offscreen
      ? '确认地址栏的网站后，用 1Password 快速访问选择登录项，再将它填入当前网页。'
      : '确认地址栏的网站后，点账号栏，再按 ⌘ + 反斜杠调用 1Password。')
    : '确认地址栏的网站后，点账号栏，再按 Ctrl + Shift + 空格，在 1Password 中选择登录项并使用 Auto-Type。';
  const notice = entry.privateLogin ? instructions + ' 登录后点「登录完成，继续」。' : verificationExpired
    ? '观察已停止。完成验证后，在 Agent 对话里通知继续。'
    : entry.verification ? '请在此页完成人工验证。检测到页面恢复后会自动继续，最长观察 30 分钟。'
      : crawlVerificationNotice(entry.id);
  if (verificationNotice.textContent !== notice) verificationNotice.textContent = notice;
  verificationNotice.hidden = !notice;
  const reason = entry.collectionRequest?.reason;
  byId('collectionAdvice').hidden = !reason || entry.collectionEnabled;
  byId('collectionReason').textContent = reason ? [entry.collectionRequest?.instruction, reason].filter(Boolean).join(' · ') : '';
  const message = jobProgress(running) || entry.task || '';
  byId('currentTask').textContent = message;
  byId('windowNotice').hidden = !message && !entry.download;
  byId('download').hidden = !entry.download;
  byId('download').textContent = entry.download ? '查看下载 · ' + entry.download.name : '';
}

 function applyPreview({ id, image }) {
  const entry = windows.get(id);
  if (!entry || !/^data:image\/(?:png|jpeg);base64,/.test(image)) return;
  previews.set(id, image);
  const item = cards.get(entry.profileId);
  if (item?.windowId === id) paintCardPreview(item, image);
}

function positionPage() {
  if (!active || currentSettings() || browserOverlayOpen() || modalOpening || document.querySelector('dialog:modal')) return;
  const { x, y, width, height } = byId('browserPanel').getBoundingClientRect();
  if (width > 0 && height > 0) invoke('layout', { id: active, x, y, width, height });
}

function setActive(id, userInitiated = false) {
  const previous = active;
  active = windows.has(id) ? id : undefined;
  if (active !== previous) {
    extensionStatusRequest = undefined;
    if (byId('extensionPicker').matches(':popover-open')) byId('extensionPicker').hidePopover();
    paintExtensionToolbar([]);
    void refreshExtensionStatus();
  }
  paintScene();
  if (active) {
    const entry = windows.get(active);
    if (active !== previous) {
      lastTabs.set(entry.profileId, active);
      paintProfileCard(entry.profileId);
    }
    paintFocused(entry);
    requestAnimationFrame(positionPage);
    if (userInitiated && !currentSettings()) {
      if (entry.url === 'about:blank') byId('address').focus();
    }
  } else {
    window.surfaceUI?.select(null);
    if (userInitiated && previous && !currentSettings()) cards.get(windows.get(previous)?.profileId)?.open.focus();
  }
}

async function selectWindow(id) {
  try {
    await api.request('select', { id });
    setActive(id, true);
  } catch (error) { showError(error); }
}

async function createWindow(profileId, url) {
  if (!profileId) return;
  const entry = await invoke('new', { profileId, url });
  if (entry) {
    paintWindow(entry);
    await selectWindow(entry.id);
  }
}

function applyJobs(list) {
  jobList = list || [];
  for (const entry of windows.values()) paintTab(entry);
  for (const profile of profiles) paintProfileCard(profile.id);
  if (active && windows.has(active)) paintFocused(windows.get(active));
}

function profileOption(value, text) {
  const option = node('option', '', text);
  option.value = value;
  return option;
}

function paintPasswordProfilePicker() {
  const passwordPicker = byId('passwordProfile');
  const previous = passwordPicker.value;
  passwordPicker.replaceChildren(...profiles.map(item => profileOption(item.id,
    item.name + (item.id === defaultProfileId ? '（默认）' : ''))));
  passwordPicker.value = profileName(previous) ? previous : defaultProfileId || '';
  byId('passwordAdd').disabled = !passwordPicker.value;
}

function applyProfiles(data) {
  if (!data || !Array.isArray(data.profiles)) return;
  const nextDefault = data.defaultProfileId || data.defaultId;
  const key = JSON.stringify([nextDefault, data.profiles]);
  if (key === profilesKey) return;
  profilesKey = key;
  profiles = data.profiles;
  defaultProfileId = nextDefault;
  paintPasswordProfilePicker();
  const source = byId('newProfileSource');
  const chosen = source.value;
  source.replaceChildren(profileOption('', '创建空白 Profile'),
    ...profiles.map(item => profileOption(item.id, '沿用 ' + item.name)));
  source.value = profiles.some(item => item.id === chosen) ? chosen : '';
  const ids = new Set(profiles.map(profile => profile.id));
  for (const [id, item] of cards) {
    if (ids.has(id)) continue;
    item.card.remove();
    cards.delete(id);
  }
  for (const profile of profiles) paintProfileCard(profile.id);
  paintProxyExitSettings();
  byId('profileCount').textContent = profiles.length + ' 个 Profile';
  byId('emptyProfiles').hidden = profiles.length !== 0;
  for (const entry of windows.values()) paintTab(entry);
  if (active && windows.has(active)) paintFocused(windows.get(active));
}

function applyState(state) {
  if (!state) return;
  desktopPlatform = state.platform || desktopPlatform;
  applyProfiles(state);
  const present = new Set(state.windows.map(entry => entry.id));
  for (const id of windows.keys()) if (!present.has(id)) removeWindow(id);
  state.windows.forEach(paintWindow);
  applyJobs(state.jobs);
  setActive(Object.hasOwn(state, 'activeId') ? state.activeId : active);
}

async function restorePage() {
  if (modalOpening || document.querySelector('dialog:modal')) return;
  await invoke('obscure', { hidden: Boolean(currentSettings()) || browserOverlayOpen() });
  requestAnimationFrame(positionPage);
}

async function openDialog(dialog) {
  if (dialog.open) return;
  modalOpening += 1;
  try {
    await api.request('obscure', { hidden: true });
    const notice = dialog.querySelector('[data-notice]');
    if (notice) notice.hidden = true;
    if (!dialog.open) dialog.showModal();
  } catch (error) { showError(error); }
  finally {
    modalOpening -= 1;
    if (!document.querySelector('dialog:modal')) void restorePage();
  }
}

function paintObservedAgents() {
  const rows = observedAgents.map(agent => {
    const item = node('li', 'record');
    const head = node('div', 'agent-activity-head');
    const label = node('strong', '', agent.name || '未命名 Agent');
    const meta = node('div', 'agent-activity-meta');
    head.append(label, meta);
    if (agent.id) head.title = '连接标识 ' + agent.id;
    if (agentPhaseText[agent.phase]) {
      const stage = node('span', 'badge', agentPhaseText[agent.phase]);
      stage.dataset.status = agent.phase;
      meta.append(stage);
    }
    const seen = new Date(agent.lastSeen);
    if (!Number.isNaN(seen.getTime())) {
      const time = node('time', '', seen.toLocaleString('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
      }));
      time.dateTime = seen.toISOString();
      meta.append(time);
    }
    const location = [agent.profileName, agent.windowTitle].filter(Boolean).join(' · ');
    const action = typeof agent.action === 'string' ? agent.action.replace(/^browser_/, '') : '';
    const detail = [location, agentActionText[action] || action].filter(Boolean).join(' · ');
    item.append(head, node('small', '', detail || '已收到请求'));
    return item;
  });
  if (!rows.length) rows.push(node('li', 'helper', '外部 Agent 发出请求后会出现在这里。'));
  byId('observedAgents').replaceChildren(...rows);
}

function updateObservedAgents(list) {
  if (!Array.isArray(list)) return;
  agentActivityVersion += 1;
  observedAgents = list.filter(item => item && typeof item === 'object');
  if (agentActivityTimer !== undefined || byId('agentGuidePanel').hidden) return;
  agentActivityTimer = setTimeout(() => {
    agentActivityTimer = undefined;
    if (!byId('agentGuidePanel').hidden) paintObservedAgents();
  }, 80);
}

function logLabel(labels, field) {
  return Object.hasOwn(labels, field) ? labels[field] : field || '—';
}

function logRow(entry) {
  const row = node('tr');
  const timestamp = node('th');
  timestamp.scope = 'row';
  const time = node('time', '', logDateTime.format(new Date(entry.at)));
  time.dateTime = entry.at;
  timestamp.append(time);

  const source = node('td', '', logLabel(logSources, entry.source));
  if (entry.agent) source.append(node('small', 'activity-log-detail', entry.agent));

  const action = node('td', '', logLabel(logActions, entry.action));
  action.title = entry.action;
  const target = [entry.profile, entry.title || entry.windowId, entry.origin].filter(Boolean).join(' · ');
  if (target) {
    const location = node('small', 'activity-log-detail', target);
    if (entry.windowId) location.title = '标签标识 ' + entry.windowId;
    action.append(location);
  }
  if (entry.detail) action.append(node('small', 'activity-log-detail', entry.detail));
  if (entry.taskId) action.append(node('small', 'activity-log-detail', '任务 ' + entry.taskId));

  const status = entry.status || entry.phase;
  const result = node('td', 'activity-log-result', logLabel(logStatuses, status));
  if (status) result.dataset.status = status;
  const reason = [entry.code, entry.message || entry.error].filter(Boolean).join(' · ');
  if (reason) result.append(node('small', 'activity-log-detail', reason));

  const duration = Number.isFinite(entry.elapsedMs) ? `${entry.elapsedMs} ms` : '—';
  row.append(timestamp, source, action, result, node('td', 'activity-log-duration', duration));
  return row;
}

function setActivityLogStatus(text, error = false) {
  const status = byId('activityLogStatus');
  status.textContent = text;
  status.classList.toggle('form-error', error);
}

async function refreshActivityLog() {
  const button = byId('activityLogRefresh');
  if (button.disabled) return;
  button.disabled = true;
  setActivityLogStatus('正在读取操作日志…');
  try {
    const { entries, directory } = await api.request('activityLogRecent', { limit: 100 });
    byId('activityLogEntries').replaceChildren(...entries.map(logRow));
    const scroll = byId('activityLogScroll');
    scroll.hidden = !entries.length;
    scroll.scrollTop = 0;
    const location = byId('activityLogDirectory');
    location.textContent = directory ? `保存位置 ${directory}` : '';
    location.hidden = !directory;
    setActivityLogStatus(entries.length ? `最近 ${entries.length} 条记录` : '暂无操作记录');
  } catch (error) {
    setActivityLogStatus(`读取操作日志失败。${errorText(error)}`, true);
  } finally { button.disabled = false; }
}

function clearPasswordDetail() {
  passwordReadVersion += 1;
  editPasswordId = undefined;
  byId('passwordForm').reset();
  byId('revealedValue').value = '';
}

async function mutateProfile(action, args, message) {
  try {
    const result = await api.request(action, args);
    if (action !== 'clearProfileCache') applyProfiles(await api.request('profiles'));
    announce(message);
    return result;
  } catch (error) { showError(error); }
}

function currentSettings() {
  return settingsStack.at(-1)?.page;
}

function paintScene() {
  const page = currentSettings();
  if (page !== 'profileProxyPage' && profileProxyEditor) {
    byId('profileProxyForm').reset();
    profileProxyEditor = undefined;
  }
  byId('settings').hidden = !page;
  byId('overview').hidden = Boolean(active || page);
  byId('focused').hidden = !active || Boolean(page);
  if ((!active || page) && byId('extensionPicker').matches(':popover-open')) byId('extensionPicker').hidePopover();
  byId('tabStrip').hidden = !active || Boolean(page);
  byId('tabList').hidden = !active || Boolean(page);
  byId('tabNew').hidden = !active || Boolean(page);
  for (const section of byId('settings').querySelectorAll('[data-settings-page]')) section.hidden = section.id !== page;
  byId('settingsBackText').textContent = settingsStack.length > 1 ? '返回上一页' : active ? '返回浏览器' : '返回主页';
  paintTabSelection();
}

function focusSettingsPage() {
  const title = byId(currentSettings())?.querySelector('h1');
  if (!title) return;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

function openSettings(page, opener = document.activeElement) {
  if (currentSettings() === page) return;
  clearTimeout(toastTimer);
  byId('toast').hidden = true;
  settingsStack.push({ page, opener, scroll: window.scrollY });
  paintScene();
  window.scrollTo(0, 0);
  focusSettingsPage();
  void restorePage();
}

function backSettings() {
  const previous = settingsStack.pop();
  if (!previous) return;
  if (['passwordPage', 'passwordEditPage', 'passwordReveal'].includes(previous.page)) clearPasswordDetail();
  paintScene();
  window.scrollTo(0, previous.scroll);
  if (previous.opener?.isConnected && previous.opener.getClientRects().length) {
    previous.opener.focus({ preventScroll: true });
  } else if (currentSettings()) focusSettingsPage();
  else (active ? byId('activeProfile') : byId('overviewLink')).focus({ preventScroll: true });
  void restorePage();
}

async function goOverview() {
  settingsStack.length = 0;
  clearPasswordDetail();
  clearTimeout(toastTimer);
  byId('toast').hidden = true;
  paintScene();
  await selectWindow();
  await restorePage();
  byId('overviewLink').focus({ preventScroll: true });
}

function setNotice(scope, message, error = false) {
  const notice = scope.querySelector('[data-notice]');
  if (!notice) return;
  notice.textContent = message;
  notice.classList.toggle('form-error', error);
  notice.hidden = !message;
}

const uaLabPresets = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1'
};

function paintUaLabProof(proof) {
  uaLabProofOrigin = proof?.origin;
  byId('uaLabProof').hidden = !proof;
  byId('uaLabProofUrl').textContent = proof?.proofUrl || '';
  byId('uaLabProofText').textContent = proof?.proofText || '';
  byId('uaLabSubmit').textContent = proof ? '验证并预览' : '打开预览';
}

function uaLabNotice(message, error = false) {
  const notice = byId('uaLabNotice');
  notice.textContent = message;
  notice.toggleAttribute('data-error', error);
}

function paintUaLabResult(result) {
  const verdict = result.serverUserAgent == null ? '未收到网站回显，无法确认。' :
    result.serverStatus === 'match' ? '服务器收到的 UA 与所选 UA 一致。' : '服务器收到的 UA 与所选 UA 不一致。';
  byId('uaLabResultUrl').textContent = result.url;
  byId('uaLabSelectedUserAgent').textContent = result.selectedUserAgent;
  byId('uaLabRequestUserAgent').textContent = result.requestUserAgent ?? '未观察到';
  byId('uaLabPageUserAgent').textContent = result.pageUserAgent ?? '未读取到';
  byId('uaLabServerUserAgent').textContent = result.serverUserAgent ?? '未收到';
  const hints = Object.entries(result.clientHints || {}).map(([name, value]) => `${name} ${value}`);
  byId('uaLabClientHints').textContent = hints.join('\n') || '未观察到';
  const status = byId('uaLabServerStatus');
  status.textContent = verdict;
  status.classList.toggle('form-error', result.serverStatus === 'mismatch');
  byId('uaLabResult').hidden = false;
  uaLabNotice('预览已打开。');
}

function editUaLabForm() {
  const custom = byId('uaLabPreset').value === 'custom';
  byId('uaLabCustom').hidden = !custom;
  const input = byId('uaLabUserAgent');
  input.disabled = !custom;
  input.required = custom;
  input.setCustomValidity('');
  if (uaLabProofOrigin !== URL.parse(byId('uaLabUrl').value)?.origin) paintUaLabProof();
  byId('uaLabUrl').setCustomValidity('');
  byId('uaLabResult').hidden = true;
  uaLabNotice('');
}

async function submitUaLab(event) {
  event.preventDefault();
  const button = byId('uaLabSubmit');
  if (button.disabled) return;
  const urlField = byId('uaLabUrl');
  const url = urlField.value;
  if (URL.parse(url)?.protocol !== 'https:') {
    urlField.setCustomValidity('请输入线上 HTTPS 页面的网址。');
    urlField.reportValidity();
    return;
  }
  const preset = byId('uaLabPreset').value;
  const input = byId('uaLabUserAgent');
  const userAgent = preset === 'custom' ? input.value.trim() : uaLabPresets[preset] || '';
  if (preset === 'custom' && !/^[\x20-\x7e]{1,512}$/.test(userAgent)) {
    input.setCustomValidity('请输入 1 到 512 个可见 ASCII 字符，可包含普通空格。');
    input.reportValidity();
    return;
  }
  const fields = byId('uaLabFields');
  fields.disabled = true;
  button.disabled = true;
  byId('uaLabResult').hidden = true;
  uaLabNotice(uaLabProofOrigin ? '正在验证网站归属…' : '正在准备预览…');
  try {
    if (uaLabProofOrigin) await api.request('uaLabVerify', { url });
    else {
      const proof = await api.request('uaLabPrepare', { url });
      if (!proof.approved) {
        paintUaLabProof(proof);
        uaLabNotice('');
        if (currentSettings() === 'uaLabPage') byId('uaLabProofTitle').focus();
        return;
      }
    }
    paintUaLabProof();
    uaLabNotice('正在加载预览…');
    paintUaLabResult(await api.request('uaLabOpen', preset === 'chromium' ? { url, preset } : { url, userAgent }));
  } catch (error) {
    uaLabNotice(errorText(error), true);
  } finally {
    fields.disabled = false;
    button.disabled = false;
  }
}

function showProfileSettings(profileId) {
  if (!profileName(profileId)) return;
  profileSettingsId = profileId;
  byId('profileSettingsName').textContent = profileName(profileId);
  paintProxyExitSettings();
  openSettings('profileSettingsPage');
}

function showModeSettings(profileId) {
  if (!profileName(profileId)) return;
  modeProfileId = profileId;
  byId('profileModeName').textContent = profileName(profileId);
  paintMode(byId('profileModeChoices'), profileId);
  setNotice(byId('profileModeForm'), '');
  openSettings('profileModePage');
}

function paintProxyFields() {
  const mode = byId('profileProxyMode').value;
  const source = byId('profileProxySource');
  const fields = byId('profileProxyFields');
  fields.hidden = fields.disabled = mode === 'system';
  const previous = profileProxyEditor?.settings;
  const keepsSource = Boolean(previous?.configured && previous.mode === mode);
  source.required = !fields.hidden && !keepsSource;
  byId('profileProxySourceLabel').textContent = mode === 'extract' ? 'Kookeey HTTPS 提取链接' : '代理主机和端口';
  const example = mode === 'extract' ? '粘贴控制台生成的完整 HTTPS 提取链接。' : '输入主机和端口，例如 proxy.example.com:8080。';
  byId('profileProxyHint').textContent = keepsSource ? '已保存地址。留空保留，填写新地址即可替换。' : example;
  byId('profileProxyClear').hidden = !previous?.hasCredentials;
}

async function openProxySettings() {
  const id = profileSettingsId;
  const settings = await invoke('profileProxy', { id });
  if (!settings || id !== profileSettingsId || currentSettings() !== 'profileSettingsPage') return;
  profileProxyEditor = { id, settings };
  const form = byId('profileProxyForm');
  form.reset();
  byId('profileProxyName').textContent = profileName(id);
  byId('profileProxyMode').value = settings.mode;
  byId('profileProxyProtocol').value = settings.protocol;
  byId('profileProxyStatus').textContent = settings.restartRequired ? '下次打开此 Profile 时使用已保存的设置。' :
    settings.inUse ? '当前工作区已启用代理。' : '打开 Profile 时建立连接，同一 Profile 的标签共用它。';
  paintProxyFields();
  paintProxyExitSettings();
  setNotice(form, '');
  openSettings('profileProxyPage');
}

function onSave(form, callback) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    if (button.disabled) return;
    button.disabled = true;
    try { await callback(form); }
    catch (error) { showError(error); }
    finally { button.disabled = false; }
  });
}

function finishSettingsSave(page) {
  if (currentSettings() === page) backSettings();
}

function setLinkedProfiles(item) {
  const names = item.profiles.map(profileName).filter(Boolean);
  byId('libraryLinkedProfiles').textContent = names.length ? names.join('、') : '尚未关联 Profile';
}

async function showLibraryPage() {
  openSettings('libraryPanel');
  const version = ++libraryLoadVersion;
  const [state, catalog] = await Promise.all([invoke('library'), invoke('libraryCatalog')]);
  if (version !== libraryLoadVersion) return;
  if (catalog) libraryCatalog = catalog.extensions || [];
  renderLibrary(state);
}

async function refreshProfileExtensions(profileId) {
  const state = await invoke('library');
  if (!state || profileSettingsId !== profileId) return;
  const extensions = state.extensions.filter(item => item.profiles.includes(profileId));
  byId('extensionItems').replaceChildren(...(extensions.length ? extensions.map(item => {
    const row = node('article', 'record library-record');
    row.append(node('strong', '', item.name));
    const actions = node('div', 'record-controls');
    if (item.options || item.popup) actions.append(control('设置', () => showExtensionSettings(item, { profileId })));
    const detach = control('从此 Profile 移除', () => askExtensionRemoval(item, profileId), 'quiet warning-text');
    detach.dataset.extensionDetach = item.id;
    actions.append(detach);
    row.append(actions);
    return row;
  }) : [node('p', 'empty-state', '此 Profile 暂无已关联的扩展。')]));
}

async function showProfileExtensions(profileId) {
  if (!profileName(profileId)) return;
  profileSettingsId = profileId;
  byId('extensionsContext').textContent = profileName(profileId);
  byId('extensionItems').replaceChildren();
  openSettings('profileExtensionsPage');
  await refreshProfileExtensions(profileId);
}

function askExtensionRemoval(item, profileId) {
  extensionRemoval = { item, profileId };
  byId('removeExtensionTitle').textContent = profileId ? '移除扩展关联' : '删除扩展';
  byId('removeExtensionDetails').textContent = profileId
    ? `从「${profileName(profileId)}」移除「${item.name}」。其他 Profile 仍可使用此扩展。`
    : `从扩展库删除「${item.name}」，并解除它与所有 Profile 的关联。`;
  const form = byId('removeExtensionForm');
  form.querySelector('[type=submit]').textContent = profileId ? '保存移除' : '确认删除';
  setNotice(form, '');
  openSettings('removeExtensionPage');
}

function forgetExtensionSettings(id, profileId) {
  if (!profileId || openExtensionSettings.get(id) === profileId) {
    openExtensionSettings.delete(id);
    extensionWork.delete(id);
  }
}

async function runProfileAction(action, id) {
  const result = await invoke(action, { id });
  if (result?.id) {
    paintWindow(result);
    await selectWindow(result.id);
  } else if (result && action === 'profileClose') announce('已关闭 Profile，标签页已保留');
}

async function closeOpenTabs(profileId) {
  if (closingTabs) return;
  const updateControls = () => {
    byId('closeAllTabs').disabled = closingTabs || !windows.size;
    byId('closeProfileTabs').disabled = closingTabs;
    for (const item of cards.values()) item.closeTabs.disabled = closingTabs || !item.windowId;
  };
  closingTabs = true;
  updateControls();
  try {
    const result = await invoke('closeTabs', { profileId });
    if (!result) return;
    const { closed, skipped } = result;
    if (skipped.length) {
      const reasons = [...new Set(skipped.map(tab => tab.reason))].join(' ');
      announce('已关闭 ' + closed + ' 个标签，保留 ' + skipped.length + ' 个。' + reasons);
    } else {
      announce(closed ? '已关闭 ' + closed + ' 个标签' : '当前没有打开的标签');
    }
  } finally {
    closingTabs = false;
    updateControls();
  }
}

function askProfileDeletion(id) {
  if (!id) return;
  profileToDelete = id;
  byId('deleteProfileDetails').textContent = '将删除「' + profileName(id) + '」的标签页、登录状态和本地设置。';
  openSettings('deleteProfilePage');
}

function renderLibrary(state) {
  if (!state) return;
  const items = [
    ...state.extensions.map(item => ({ ...item, kind: 'extension' })),
    ...state.collections.map(item => ({ ...item, kind: 'bookmarks' })),
  ];
  byId('libraryItems').replaceChildren(...items.map(item => {
    const row = node('article', 'record library-record');
    const summary = node('div');
    summary.append(node('strong', '', item.name), node('small', '',
      item.kind === 'extension' ? '扩展 · ' + item.version : item.count + ' 条书签'),
    node('small', '', item.kind === 'bookmarks' ? '所有 Profile 共享' :
      item.profiles.map(profileName).filter(Boolean).join('、') || '尚未关联 Profile'));
    const compatibility = {
      sidePanel: '侧栏', optionalHostPermissions: '临时站点授权', identity: '扩展账号登录',
    };
    const restricted = (item.compatibility || []).map(key => compatibility[key]).filter(Boolean);
    if (restricted.length) summary.append(node('small', 'helper', '兼容性待核验 · ' + restricted.join('、')));
    if (item.hasTemplate) summary.append(node('small', 'helper', '已保存默认配置'));
    const actions = node('div', 'record-controls');
    if (item.kind === 'extension' && (item.options || item.popup) && item.profiles.length) {
      const configure = control('设置', () => showExtensionSettings(item));
      configure.dataset.extensionConfigure = item.id;
      actions.append(configure);
    }
    const details = item.kind === 'extension' ? control('详情', () => chooseLibraryTargets(item)) :
      control('查看书签', openSharedBookmarks);
    details.dataset.extensionDetails = item.id;
    actions.append(details);
    if (item.kind === 'extension') {
      const remove = control('删除', () => askExtensionRemoval(item), 'quiet warning-text');
      remove.dataset.extensionRemove = item.id;
      actions.append(remove);
    }
    row.append(summary, actions);
    return row;
  }));
  const installed = new Set(state.extensions.map(item => item.catalogId));
  byId('catalogItems').replaceChildren(...libraryCatalog.map(item => {
    const row = node('article', 'record library-record');
    const summary = node('div');
    summary.append(node('strong', '', item.name), node('small', '', item.version + ' · ' + item.description));
    const button = control(installed.has(item.id) ? '已下载' : '下载安装', async () => {
      button.disabled = true;
      button.textContent = '下载中…';
      try { await importLibrary('libraryInstallCatalog', { id: item.id }); }
      finally { button.disabled = false; button.textContent = '下载安装'; }
    });
    button.disabled = installed.has(item.id);
    button.dataset.catalogInstall = item.id;
    row.append(summary, button);
    return row;
  }));
}

function showLibraryNotice(message, error = false) {
  setNotice(byId('libraryPanel'), message, error);
}

function paintExtensionOptions() {
  if (!extensionSettings) return;
  const { item, profileId, windowId } = extensionSettings;
  byId('extensionSettingsName').textContent = [item.name, profileName(profileId)].filter(Boolean).join(' · ');
  byId('extensionSettingsHint').textContent = profileId
    ? (windowId ? '在扩展窗口中保存，这份设置只应用于当前 Profile。' : '打开此 Profile 的浏览器标签后，可以编辑扩展设置。')
    : '先在扩展窗口中保存，再点击本页底部的「保存并同步」。';
  byId('extensionOptionsOpen').disabled = extensionWork.has(item.id) || Boolean(profileId && !windowId);
  byId('extensionOptionsDebug').hidden = Boolean(profileId);
  byId('extensionOptionsDebug').disabled = extensionWork.has(item.id);
  byId('extensionOptionsSync').hidden = Boolean(profileId);
  byId('extensionOptionsSync').disabled = !openExtensionSettings.has(item.id);
  byId('extensionOptionsSync').dataset.extensionSync = item.id;
}

function showExtensionSettings(item, { profileId } = {}) {
  const windowId = profileId && [...windows.values()].find(entry => entry.profileId === profileId)?.id;
  extensionSettings = { item, profileId, windowId };
  setNotice(byId('extensionSettingsPage'), '');
  paintExtensionOptions();
  openSettings('extensionSettingsPage');
}

async function configureLibraryExtension(debug = false) {
  const context = extensionSettings;
  if (!context) return;
  const { item, profileId, windowId } = context;
  if (extensionWork.has(item.id) || (profileId && !windowId)) return;
  extensionWork.add(item.id);
  paintExtensionOptions();
  try {
    if (profileId) await api.request('extensionPopup', { id: windowId, extensionId: item.id });
    else {
      const result = await api.request('libraryConfigure', { extensionId: item.id, debug });
      openExtensionSettings.set(item.id, result.sourceProfileId);
    }
    if (context === extensionSettings) setNotice(byId('extensionSettingsPage'), '扩展设置窗口已打开。');
  } catch (error) {
    if (context === extensionSettings) setNotice(byId('extensionSettingsPage'), errorText(error), true);
  } finally {
    extensionWork.delete(item.id);
    paintExtensionOptions();
  }
}

function showLibrarySync({ extensionId, synced, failures, updatedKeys, skippedAreas }) {
  const problems = (failures || []).map(item => (profileName(item.profileId) || '当前资料') + ' · ' + item.error);
  const message = synced?.length ? `设置已同步到 ${synced.length} 个其他 Profile。` : updatedKeys ? '设置已保存。' : '设置没有变化。';
  const skipped = [
    ...(skippedAreas?.some(item => item.reason === 'unavailable') ? ['部分存储区域无法同步。'] : []),
    ...(skippedAreas?.some(item => item.reason === 'private') ? ['目标 Profile 的私密设置已保留。'] : []),
  ].join('');
  const notice = message + skipped + (problems.length ? '同步遇到问题。' + problems.join('。') : '');
  showLibraryNotice(notice, Boolean(problems.length));
  if (extensionSettings?.item.id === extensionId) setNotice(byId('extensionSettingsPage'), notice, Boolean(problems.length));
}

async function syncLibraryExtension() {
  const id = extensionSettings?.item.id;
  const button = byId('extensionOptionsSync');
  if (!id || button.disabled) return;
  button.disabled = true;
  try {
    const result = await api.request('librarySyncNow', { extensionId: id });
    showLibrarySync(result);
    renderLibrary(await invoke('library'));
  } catch (error) { setNotice(byId('extensionSettingsPage'), errorText(error), true); }
  finally { paintExtensionOptions(); }
}

async function libraryConfigured(result) {
  extensionWork.delete(result.extensionId);
  openExtensionSettings.delete(result.extensionId);
  paintExtensionOptions();
  showLibrarySync(result);
  renderLibrary(await invoke('library'));
}

function githubExtensionStatus(message, error = false) {
  const status = byId('githubExtensionStatus');
  status.hidden = !message;
  status.textContent = message;
  status.classList.toggle('form-error', error);
}

async function inspectGitHubExtension(event) {
  event.preventDefault();
  const button = byId('githubExtensionResolve');
  const assets = byId('githubExtensionAssets');
  button.disabled = true;
  assets.replaceChildren();
  githubExtensionStatus('正在读取 GitHub 发布信息…');
  try {
    const resolved = await api.request('libraryGitHubResolve', { url: byId('githubExtensionUrl').value.trim() });
    githubExtensionStatus(resolved.assets.length ? [resolved.repository, resolved.tag, resolved.prerelease ? '预发行版' : ''].filter(Boolean).join(' · ') :
      '这个版本没有可安装并校验的 ZIP 或 CRX。');
    assets.replaceChildren(...resolved.assets.map(asset => {
      const row = node('article', 'record library-record');
      const summary = node('div');
      const size = new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'megabyte', maximumFractionDigits: 2 }).format(asset.bytes / 1048576);
      summary.append(node('strong', '', asset.name), node('small', '', size));
      const install = control(asset.installedId ? '查看已下载项' : '下载安装', async () => {
        install.disabled = true;
        try { await importLibrary('libraryGitHubInstall', { url: resolved.sourceUrl, assetId: asset.id }); }
        finally { install.disabled = false; }
      });
      install.dataset.githubAsset = String(asset.id);
      row.append(summary, install);
      return row;
    }));
  } catch (error) { githubExtensionStatus(errorText(error), true); }
  finally { button.disabled = false; }
}

async function installOfficialExtension(event) {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type=submit]');
  const status = byId('officialExtensionStatus');
  button.disabled = true;
  status.hidden = false;
  status.classList.remove('form-error');
  status.textContent = '正在下载并校验扩展签名…';
  try {
    const imported = await api.request('libraryStoreInstall', { source: 'chrome', value: byId('officialExtensionId').value.trim() });
    await showImportedLibraryItem(imported);
    status.textContent = '安装包已校验，请选择应用到哪些 Profile。';
  } catch (error) {
    status.textContent = errorText(error);
    status.classList.add('form-error');
  } finally { button.disabled = false; }
}

function chooseLibraryTargets(item) {
  librarySelection = item;
  byId('applyLibraryTitle').textContent = item.kind === 'extension' ? '扩展详情' : '书签关联';
  byId('applyLibraryName').textContent = item.name;
  byId('libraryTargetsStatus').hidden = true;
  setLinkedProfiles(item);
  openSettings('applyLibraryPanel');
  void openLibraryTargets();
}

async function openLibraryTargets() {
  const item = librarySelection;
  if (!item || currentSettings() !== 'applyLibraryPanel') return;
  byId('libraryTargetsName').textContent = item.name;
  const choices = profiles.map(profile => {
    const label = node('label', 'check-row');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'target';
    input.value = profile.id;
    input.checked = item.profiles.includes(profile.id);
    label.append(input, profile.name);
    return label;
  });
  byId('applyProfiles').replaceChildren(...choices);
  const sources = profiles.filter(profile => item.profiles.includes(profile.id));
  byId('extensionSourceField').hidden = item.kind !== 'extension' || !sources.length;
  byId('extensionSource').replaceChildren(profileOption('', item.hasTemplate ? '新应用的 Profile 使用默认配置' : '保留各 Profile 当前设置'),
    ...sources.map(profile => profileOption(profile.id, profile.name)));
  await openDialog(byId('libraryTargetsDialog'));
  if (byId('libraryTargetsDialog').open) byId('applyProfiles').querySelector('input')?.focus();
}

async function importLibrary(action, args) {
  const imported = await invoke(action, args);
  if (imported) await showImportedLibraryItem(imported);
}

async function showImportedLibraryItem(imported) {
  const state = await invoke('library');
  renderLibrary(state);
  const entries = imported.kind === 'extension' ? state?.extensions : state?.collections;
  const item = entries?.find(entry => entry.id === imported.id);
  if (!item || !['libraryPanel', 'extensionCatalog'].includes(currentSettings())) return;
  if (imported.kind === 'extension') chooseLibraryTargets({ ...item, ...imported });
  else announce('书签已导入，所有 Profile 均可使用');
}

async function openSavedPage(url, profileId = windows.get(active)?.profileId || defaultProfileId) {
  await createWindow(profileId, url);
}

async function paintBookmarks() {
  const links = await invoke('bookmarks');
  if (!links || currentSettings() !== 'bookmarksPage') return;
  byId('bookmarkAdd').disabled = !active || byId('bookmarkCurrent').disabled;
  const items = links.map(link => {
    const row = node('article', 'record library-record');
    const open = control(link.title, () => openSavedPage(link.url), 'text-action');
    open.title = link.url;
    row.append(open);
    if (link.personal) row.append(control('移除', async () => {
      await invoke('bookmarkRemove', { bookmarkId: link.id });
      await paintBookmarks();
    }));
    return row;
  });
  byId('bookmarkItems').replaceChildren(...(items.length ? items : [node('p', 'empty-state', '还没有书签。')]));
}

function openSharedBookmarks() {
  openSettings('bookmarksPage');
  void paintBookmarks();
}

const historyTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let historySearchTimer;
let historySearchVersion = 0;
async function paintBrowserHistory() {
  const version = ++historySearchVersion;
  const query = byId('historyQuery').value.trim();
  const visits = await invoke('browserHistory', { query, limit: 150 });
  if (!visits || version !== historySearchVersion || currentSettings() !== 'historyPage') return;
  const rows = visits.map(visit => {
    const row = node('article', 'record library-record');
    const description = node('div');
    const open = control(visit.title || new URL(visit.url).hostname, () => openSavedPage(visit.url), 'text-action');
    open.title = visit.url;
    description.append(open, node('small', 'helper', new URL(visit.url).hostname));
    row.append(description, node('small', 'helper', historyTime.format(new Date(visit.visitedAt))));
    return row;
  });
  byId('historyItems').replaceChildren(...(rows.length ? rows : [node('p', 'empty-state', query ? '没有找到匹配的记录。' : '还没有浏览记录。')]));
}

function openBrowserHistory() {
  openSettings('historyPage');
  byId('historyQuery').focus();
  void paintBrowserHistory();
}

async function chooseBrowserImport() {
  openSettings('browserImportPage');
  const select = byId('browserImportSource');
  if (select.options.length > 1 || select.value) return;
  const sources = await invoke('browserImportSources');
  if (!sources || currentSettings() !== 'browserImportPage') return;
  select.replaceChildren(profileOption('', '请选择浏览器资料或文件夹'),
    ...sources.map(source => profileOption(source.directory, `${source.browser} · ${source.name}`)));
}

function showBrowserImportSites(sites) {
  const target = byId('browserImportProfile');
  target.replaceChildren(...profiles.map(item => profileOption(item.id, item.name)));
  target.value = windows.get(active)?.profileId || defaultProfileId || '';
  const rows = sites.map(({ origin }) => {
    const row = node('article', 'record library-record');
    row.append(node('strong', '', new URL(origin).hostname), control('打开网站', () => openSavedPage(origin, target.value)));
    return row;
  });
  byId('browserImportSites').replaceChildren(...rows);
  byId('browserImportSignIn').hidden = rows.length === 0;
}

async function saveCurrentBookmark() {
  if (!active || byId('bookmarkCurrent').disabled) return;
  if (await invoke('bookmarkAdd', { id: active })) {
    if (currentSettings() === 'bookmarksPage') await paintBookmarks();
    announce('书签已保存');
  }
}

function passwordProfileId() { return byId('passwordProfile').value; }

function startPasswordEdit(record = {}) {
  clearPasswordDetail();
  editPasswordId = record.id;
  byId('passwordEditTitle').textContent = record.id ? '编辑密码' : '新增密码';
  byId('passwordOrigin').value = record.origin || '';
  byId('passwordUsername').value = record.username || '';
  byId('passwordValue').value = record.password || '';
  openSettings('passwordEditPage');
  byId('passwordOrigin').focus();
}

async function inspectPassword(record, edit) {
  clearPasswordDetail();
  const request = passwordReadVersion;
  const result = await invoke('passwordRead', { profileId: passwordProfileId(), id: record.id });
  if (!result || request !== passwordReadVersion || currentSettings() !== 'passwordPage') return;
  if (edit) startPasswordEdit(result);
  else {
    byId('revealedValue').value = result.password;
    openSettings('passwordReveal');
    byId('revealedValue').focus();
  }
}

function askPasswordDeletion(record) {
  confirmDelete = { id: record.id, profileId: passwordProfileId() };
  byId('deletePasswordDetails').textContent = record.origin + ' · ' + (record.username || '未设置账号');
  openSettings('deletePasswordPage');
}

async function fillPassword(record, windowId) {
  try {
    const result = await api.request('passwordFill', { id: windowId, passwordId: record.id });
    if (result?.ok === false) {
      announce(result.code === 'site_changed' ? '当前窗口的网站已变化。' : '找不到唯一可填入的登录表单。', true);
      return;
    }
    clearPasswordDetail();
    finishSettingsSave('passwordPage');
    announce('已填入当前页面');
  } catch (error) { showError(error); }
}

async function paintPasswords() {
  const requestedProfile = passwordProfileId();
  const version = ++passwordListVersion;
  const records = requestedProfile ? await invoke('passwordList', { profileId: requestedProfile }) : [];
  if (version !== passwordListVersion || requestedProfile !== passwordProfileId()) return;
  if (!Array.isArray(records)) {
    byId('passwordList').replaceChildren(node('p', 'helper', '暂时无法读取这份资料的密码。'));
    return;
  }
  const current = windows.get(active);
  const items = records.map(record => {
    const article = node('article', 'record');
    article.append(node('strong', '', record.origin), node('small', '', record.username || '未设置账号'));
    const row = node('div', 'record-controls');
    row.append(control('查看', () => inspectPassword(record, false)), control('编辑', () => inspectPassword(record, true)));
    if (current?.profileId === requestedProfile && parsedUrl(current.url)?.origin === record.origin) {
      const fill = control('填入网页', () => fillPassword(record, current.id));
      fill.disabled = Boolean(runningJob(current.id)) || ['thinking', 'acting'].includes(current.status);
      if (fill.disabled) fill.title = '等当前任务结束后可填入';
      row.append(fill);
    }
    row.append(control('删除', () => askPasswordDeletion(record)));
    article.append(row);
    return article;
  });
  byId('passwordList').replaceChildren(...(items.length ? items : [node('p', 'helper', '此资料尚未保存账号密码。')]));
}

async function showPasswords() {
  const entry = windows.get(active);
  if (profileName(entry?.profileId)) byId('passwordProfile').value = entry.profileId;
  else if (!byId('passwordProfile').value) byId('passwordProfile').value = defaultProfileId || '';
  clearPasswordDetail();
  byId('passwordList').replaceChildren(node('p', 'helper', '正在读取密码列表…'));
  openSettings('passwordPage');
  await paintPasswords();
}

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => dialog.close()));
  dialog.addEventListener('close', restorePage);
}
byId('settingsBack').addEventListener('click', backSettings);
byId('settingsClose').addEventListener('click', goOverview);
for (const button of document.querySelectorAll('[data-settings-back]')) button.addEventListener('click', backSettings);
document.addEventListener('keydown', event => {
  if (!currentSettings() || event.defaultPrevented || document.querySelector('dialog:modal')) return;
  if (event.key !== 'Escape' && !(event.altKey && event.key === 'ArrowLeft')) return;
  event.preventDefault();
  backSettings();
});
onSave(byId('deletePasswordPage').querySelector('form'), async () => {
  const operation = confirmDelete;
  if (!operation) return;
  await api.request('passwordRemove', operation);
  await paintPasswords();
  finishSettingsSave('deletePasswordPage');
  announce('已删除密码');
});
byId('createProfile').addEventListener('click', () => {
  openSettings('newProfilePage');
  byId('newProfileName').focus();
});
byId('tabNew').addEventListener('click', () => createWindow(windows.get(active)?.profileId));
byId('tabMore').addEventListener('click', toggleTabPicker);
byId('tabPicker').addEventListener('toggle', ({ newState }) => {
  byId('tabMore').setAttribute('aria-expanded', String(newState === 'open'));
  if (newState === 'closed') void restorePage();
});
byId('tabPicker').addEventListener('keydown', event => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const buttons = [...byId('tabPickerList').querySelectorAll('button')];
  if (!buttons.length) return;
  const current = buttons.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
});
byId('npcWebsite').addEventListener('click', event => {
  event.preventDefault();
  invoke('openNpcWebsite');
});
byId('overviewLink').addEventListener('click', goOverview);
byId('minimize').addEventListener('click', goOverview);
byId('back').addEventListener('click', () => invoke('act', { id: active, type: 'back' }));
byId('reload').addEventListener('click', () => invoke('act', { id: active, type: 'reload' }));
byId('addressForm').addEventListener('submit', event => {
  event.preventDefault();
  const address = byId('address');
  const input = address.value.trim();
  if (!active || !input) return;
  address.blur();
  invoke('address', { id: active, input });
});
byId('activeProfile').addEventListener('click', () => showProfileSettings(windows.get(active)?.profileId));
byId('deleteActiveProfile').addEventListener('click', () => askProfileDeletion(windows.get(active)?.profileId));
onSave(byId('deleteProfilePage').querySelector('form'), async () => {
  const id = profileToDelete;
  if (!id || !await mutateProfile('profileDelete', { id }, '已删除 Profile')) return;
  if (currentSettings() === 'deleteProfilePage') await goOverview();
});
onSave(byId('newProfileForm'), async form => {
  const profile = await api.request('profileCreate', {
    name: byId('newProfileName').value, source: byId('newProfileSource').value || undefined
  });
  form.reset();
  if (currentSettings() !== 'newProfilePage') return;
  backSettings();
  await createWindow(profile.id);
  announce('Profile 已保存');
});
byId('passwordLink').addEventListener('click', showPasswords);
byId('passwordProfile').addEventListener('change', () => { clearPasswordDetail(); void paintPasswords(); });
byId('passwordAdd').addEventListener('click', () => startPasswordEdit());
byId('passwordEditCancel').addEventListener('click', backSettings);
byId('passwordHide').addEventListener('click', backSettings);
onSave(byId('passwordForm'), async () => {
  await api.request('passwordSave', {
    profileId: passwordProfileId(), id: editPasswordId, origin: byId('passwordOrigin').value,
    username: byId('passwordUsername').value, password: byId('passwordValue').value
  });
  await paintPasswords();
  finishSettingsSave('passwordEditPage');
  announce('已保存密码');
});
buildModeChoices(byId('profileModeChoices'));
byId('collectionMode').addEventListener('click', () => showModeSettings(windows.get(active)?.profileId));
byId('profileModeLink').addEventListener('click', () => showModeSettings(profileSettingsId));
byId('profileProxyLink').addEventListener('click', openProxySettings);
byId('profileProxyMode').addEventListener('change', paintProxyFields);
onSave(byId('profileProxyForm'), async form => {
  const current = profileProxyEditor;
  if (!current) return;
  const input = new FormData(form);
  try {
    const settings = await api.request('profileProxySave', { id: current.id, mode: input.get('mode'),
      protocol: input.get('protocol'), source: input.get('source') || '', username: input.get('username') || '',
      password: input.get('password') || '', clearCredentials: input.has('clearCredentials') });
    if (profileProxyEditor !== current) return;
    finishSettingsSave('profileProxyPage');
    announce(settings.restartRequired ? '代理已保存，下次打开此 Profile 时生效。' : '代理设置已保存。');
  } catch (error) {
    if (profileProxyEditor === current) setNotice(form, errorText(error), true);
  }
});
onSave(byId('profileModeForm'), async form => {
  const id = modeProfileId;
  const mode = new FormData(form).get('profile-mode');
  if (!mode || !await switchProfileMode(id, mode)) return;
  if (id === modeProfileId && currentSettings() === 'profileModePage') {
    const label = modeChoices.find(([value]) => value === mode)[1];
    setNotice(form, `已保存 · ${label}`);
  }
});
byId('profileRenameLink').addEventListener('click', () => {
  byId('profileRenameName').value = profileName(profileSettingsId);
  openSettings('profileRenamePage');
  byId('profileRenameName').focus();
});
onSave(byId('profileRenameForm'), async () => {
  const id = profileSettingsId;
  const name = byId('profileRenameName').value;
  if (!await mutateProfile('profileRename', { id, name }, '已保存名称')) return;
  if (profileSettingsId === id) byId('profileSettingsName').textContent = profileName(id);
  finishSettingsSave('profileRenamePage');
});
byId('profileDefaultLink').addEventListener('click', () => {
  const choice = byId('defaultProfileChoice');
  choice.replaceChildren(...profiles.map(profile => profileOption(profile.id, profile.name)));
  choice.value = profileSettingsId || defaultProfileId;
  openSettings('profileDefaultPage');
});
onSave(byId('profileDefaultForm'), async () => {
  if (await mutateProfile('profileDefault', { id: byId('defaultProfileChoice').value }, '已保存默认 Profile')) finishSettingsSave('profileDefaultPage');
});
byId('profileCacheLink').addEventListener('click', () => {
  byId('profileCacheName').textContent = profileName(profileSettingsId);
  openSettings('profileCachePage');
});
onSave(byId('profileCacheForm'), async () => {
  if (await mutateProfile('clearProfileCache', { id: profileSettingsId }, '已清除该 Profile 的缓存')) finishSettingsSave('profileCachePage');
});
byId('profileDeleteLink').addEventListener('click', () => askProfileDeletion(profileSettingsId));
byId('profileExtensionsLink').addEventListener('click', () => showProfileExtensions(profileSettingsId));
byId('manual').addEventListener('click', () => invoke('manual', { id: active }));
byId('onePassword').addEventListener('click', () => invoke('onePasswordLogin', { id: active }));
byId('closeAllTabs').addEventListener('click', () => closeOpenTabs());
byId('closeProfileTabs').addEventListener('click', () => {
  const entry = windows.get(active);
  if (entry) void closeOpenTabs(entry.profileId);
});
byId('copyAgentSetup').addEventListener('click', async () => {
  if (await invoke('copyAgentConnection', { format: 'setup' })) announce('已复制，粘贴到 Agent 对话框并发送');
});
byId('copyAgentMcp').addEventListener('click', async () => {
  if (await invoke('copyAgentConnection')) announce('已复制 MCP 配置');
});
byId('connectAgentLink').addEventListener('click', async () => {
  openSettings('agentGuidePanel');
  paintObservedAgents();
  const version = agentActivityVersion;
  const current = await invoke('agentConnections');
  if (version === agentActivityVersion && current) updateObservedAgents(current);
});
for (const button of document.querySelectorAll('[data-agent-guide]')) {
  button.addEventListener('click', () => {
    byId('agentClientTitle').textContent = button.textContent;
    byId('agentClientSteps').replaceChildren(byId('agentClientGuide' + button.dataset.agentGuide).content.cloneNode(true));
    openSettings('agentClientPage', button);
  });
}
byId('agentGuide').addEventListener('click', () => invoke('openAgentGuide'));
byId('download').addEventListener('click', () => invoke('openDownload', { id: active }));
byId('activityLogLink').addEventListener('click', () => {
  openSettings('activityLogPanel');
  void refreshActivityLog();
});
byId('activityLogRefresh').addEventListener('click', refreshActivityLog);
byId('activityLogFolder').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await api.request('activityLogFolder'); }
  catch (error) { setActivityLogStatus(errorText(error), true); }
  finally { button.disabled = false; }
});
byId('cleanupLink').addEventListener('click', () => openSettings('cleanupPanel'));
byId('cleanupConfirm').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await api.request('cleanup', { includeResults: byId('cleanupOutputs').checked });
    const notice = byId('cleanupPanel').querySelector('[data-notice]');
    notice.textContent = `已清理 ${result.screenshots} 张预览、${result.scripts} 份旧脚本、${result.temporary} 个临时文件和 ${result.caches} 份网页缓存` +
      (result.outputs ? `、${result.outputs} 份任务结果` : '') + (result.skipped ? `。有 ${result.skipped} 个 Profile 待空闲后再清理。` : '。');
    notice.hidden = false;
    byId('cleanupOutputs').checked = false;
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
});
byId('libraryLink').addEventListener('click', showLibraryPage);
byId('extensionStoreLink').addEventListener('click', () => openSettings('extensionCatalog'));
byId('libraryFile').addEventListener('click', () => importLibrary('chooseLibraryFile'));
byId('libraryFolder').addEventListener('click', () => importLibrary('chooseLibraryFile', { folder: true }));
byId('githubExtensionForm').addEventListener('submit', inspectGitHubExtension);
byId('officialExtensionForm').addEventListener('submit', installOfficialExtension);
for (const button of document.querySelectorAll('[data-extension-source]')) {
  button.addEventListener('click', () => invoke('openExtensionSource', { source: button.dataset.extensionSource }));
}
const allowLibraryDrop = event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
};
const dropIntoLibrary = async event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const paths = api.droppedFiles([...event.dataTransfer.files]);
  if (!paths.length) return;
  await showLibraryPage();
  for (const file of paths) await importLibrary('libraryImport', { file });
};
for (const target of [byId('overview'), byId('libraryPanel')]) {
  target.addEventListener('dragover', allowLibraryDrop);
  target.addEventListener('drop', dropIntoLibrary);
}
byId('manageLibraryTargets').addEventListener('click', openLibraryTargets);
byId('applyLibraryForm').addEventListener('change', event => {
  if (event.target.name === 'target' || event.target.id === 'extensionSource') {
    setNotice(byId('applyLibraryForm'), '有未保存的关联更改。');
  }
});
onSave(byId('applyLibraryForm'), async form => {
  const selection = librarySelection;
  if (!selection) return;
  try {
    const result = await api.request('libraryApply', { id: selection.id, kind: selection.kind,
      targets: new FormData(form).getAll('target'), source: byId('extensionSource').value || undefined });
    const state = await invoke('library');
    renderLibrary(state);
    for (const id of selection.profiles.filter(id => !result.applied.includes(id))) forgetExtensionSettings(selection.id, id);
    if (librarySelection !== selection) return;
    const items = selection.kind === 'extension' ? state?.extensions : state?.collections;
    const saved = items?.find(item => item.id === selection.id);
    librarySelection = { ...selection, ...saved, profiles: result.applied };
    setLinkedProfiles(librarySelection);
    if (result.failures.length) {
      setNotice(form, result.failures.map(item => (profileName(item.profileId) || 'Profile') + ' · ' + item.error).join('；'), true);
    } else {
      if (byId('libraryTargetsDialog').open) byId('libraryTargetsDialog').close();
      const message = `已保存关联 · ${result.applied.length} 个 Profile`;
      const status = byId('libraryTargetsStatus');
      status.textContent = message;
      status.hidden = false;
      byId('manageLibraryTargets').focus();
    }
  } catch (error) { setNotice(form, errorText(error), true); }
});
byId('extensionOptionsOpen').addEventListener('click', () => configureLibraryExtension());
byId('extensionOptionsDebug').addEventListener('click', () => configureLibraryExtension(true));
byId('extensionOptionsSync').addEventListener('click', syncLibraryExtension);
onSave(byId('removeExtensionForm'), async form => {
  if (!extensionRemoval) return;
  const { item, profileId } = extensionRemoval;
  try {
    const result = profileId
      ? await api.request('libraryDetachExtension', { id: item.id, profileId })
      : await api.request('libraryRemoveExtension', { id: item.id });
    forgetExtensionSettings(item.id, profileId);
    renderLibrary(await invoke('library'));
    if (profileId) await refreshProfileExtensions(profileId);
    finishSettingsSave('removeExtensionPage');
    announce(result.cleanupPending ? '扩展已卸载，剩余文件将在稍后清理。'
      : profileId ? '已保存，此 Profile 与扩展的关联已解除。' : '扩展已删除。');
  } catch (error) { setNotice(form, errorText(error), true); }
});
byId('bookmarksLink').addEventListener('click', openSharedBookmarks);
byId('sharedBookmarksLink').addEventListener('click', openSharedBookmarks);
byId('historyLink').addEventListener('click', openBrowserHistory);
byId('historySearch').addEventListener('submit', event => {
  event.preventDefault();
  clearTimeout(historySearchTimer);
  void paintBrowserHistory();
});
byId('historyQuery').addEventListener('input', event => {
  if (event.isComposing) return;
  clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(paintBrowserHistory, 140);
});
byId('setDefaultBrowser').addEventListener('click', async () => {
  const state = await invoke('openDefaultBrowserSettings');
  if (state?.instruction) announce(state.instruction);
});
window.addEventListener('focus', () => void paintDefaultBrowser());
void paintDefaultBrowser();
byId('browserImportLink').addEventListener('click', chooseBrowserImport);
byId('uaLabLink').addEventListener('click', () => openSettings('uaLabPage'));
byId('uaLabForm').addEventListener('submit', submitUaLab);
byId('uaLabUrl').addEventListener('input', editUaLabForm);
byId('uaLabUserAgent').addEventListener('input', editUaLabForm);
byId('uaLabPreset').addEventListener('change', editUaLabForm);
byId('uaLabRefreshProof').addEventListener('click', () => {
  paintUaLabProof();
  byId('uaLabForm').requestSubmit();
});
byId('browserImportFolder').addEventListener('click', async () => {
  const selected = await invoke('chooseBrowserImportFolder');
  if (!selected) return;
  const source = byId('browserImportSource');
  if (![...source.options].some(option => option.value === selected.directory)) {
    source.append(profileOption(selected.directory, selected.name));
  }
  source.value = selected.directory;
});
onSave(byId('browserImportForm'), async form => {
  const fields = new FormData(form);
  if (!fields.has('bookmarks') && !fields.has('history')) return setNotice(form, '请至少选择一种数据。', true);
  try {
    const result = await api.request('importBrowserData', { directory: fields.get('source'),
      bookmarks: fields.has('bookmarks'), history: fields.has('history') });
    setNotice(form, `已导入 ${result.bookmarks} 条书签、${result.history} 条浏览记录。` +
      (result.issues.length ? ' 部分源文件未能读取。' : '') +
      (result.truncated.bookmarks || result.truncated.history ? ' 本次已达到导入上限。' : ''));
    showBrowserImportSites(result.sites);
    renderLibrary(await invoke('library'));
  } catch (error) { setNotice(form, errorText(error), true); }
});
byId('bookmarkAdd').addEventListener('click', saveCurrentBookmark);
byId('bookmarkCurrent').addEventListener('click', saveCurrentBookmark);
byId('extensionsLink').addEventListener('click', toggleExtensionPicker);
byId('extensionPicker').addEventListener('toggle', ({ newState }) => {
  byId('extensionsLink').setAttribute('aria-expanded', String(newState === 'open'));
  if (newState === 'closed') void restorePage();
});
byId('extensionPickerManage').addEventListener('click', () => {
  byId('extensionPicker').hidePopover();
  void showProfileExtensions(windows.get(active)?.profileId);
});
document.addEventListener('visibilitychange', () => void refreshExtensionStatus());
setInterval(refreshExtensionStatus, 2000);

new ResizeObserver(positionPage).observe(byId('browserPanel'));
new ResizeObserver(queueTabLayout).observe(byId('tabStrip'));
api.subscribe(({ topic, data }) => {
  if (topic === 'window') paintWindow(data);
  else if (topic === 'workspaceShortcut') {
    if (data === 'saveBookmark') void saveCurrentBookmark();
    if (data === 'bookmarks') openSharedBookmarks();
    if (data === 'history') openBrowserHistory();
  }
  else if (topic === 'preview') applyPreview(data);
  else if (topic === 'previewsCleared') {
    previews.clear();
    for (const item of cards.values()) paintCardPreview(item);
  }
  else if (topic === 'previewCleared') {
    previews.delete(data.id);
    const item = cards.get(windows.get(data.id)?.profileId);
    if (item?.windowId === data.id) paintCardPreview(item);
  }
  else if (topic === 'focusWindow') setActive(data.id, true);
  else if (topic === 'state') applyState(data);
  else if (topic === 'profiles') applyProfiles(data);
  else if (topic === 'jobs') applyJobs(data);
  else if (topic === 'agents') updateObservedAgents(data);
  else if (topic === 'libraryCatalogChanged') {
    libraryCatalog = data.extensions || [];
    if (['libraryPanel', 'extensionCatalog'].includes(currentSettings())) void invoke('library').then(renderLibrary);
  }
  else if (topic === 'libraryConfigured') void libraryConfigured(data);
  else if (topic === 'error') showError(data);
});
api.request('init').then(applyState).catch(showError);
