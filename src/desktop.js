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
const statusText = {
  ready: '就绪', thinking: 'Agent 判断中', acting: 'Agent 操作中', watching: '盯屏中', waiting: '等待你操作',
  done: '已完成', failed: '有异常', dialog: '网页弹窗', manual: '手动操作', running: '后台运行',
  stopping: '正在停止', stopped: '已停止', interrupted: '等待恢复', completed: '已完成', queued: '待执行',
  collecting: '采集中', 'collection-requested': '待开启采集', verification: '待验证', closed: '未打开'
};
let modeSequence = 0;
let active, toastTimer, defaultProfileId, profilesKey, editPasswordId, confirmDelete;
let desktopPlatform;
let jobList = [], profiles = [], modalOpening = 0, passwordReadVersion = 0, passwordListVersion = 0;
let agentActivityVersion = 0, agentActivityTimer;
let profileToDelete, librarySelection;
let libraryCatalog = [];
const extensionWork = new Set();
const openExtensionSettings = new Set();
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

function modeSwitch(onSwitch, group = node('fieldset', 'mode-switch')) {
  const name = 'profile-mode-' + (++modeSequence);
  group.append(node('legend', 'sr', '资料工作模式'));
  for (const [mode, label] of modeChoices) {
    const option = node('label', 'mode-segment');
    option.dataset.choice = mode;
    const input = node('input', 'mode-option');
    input.type = 'radio';
    input.name = name;
    input.value = mode;
    input.disabled = true;
    option.append(input, node('span', 'mode-name', label));
    group.append(option);
  }
  group.addEventListener('change', async event => {
    const choice = event.target;
    if (!choice.matches('.mode-option:checked')) return;
    const switched = await onSwitch(choice.value);
    const current = group.querySelector(`.mode-option[value="${group.dataset.mode}"]`);
    if (!switched && current) current.checked = true;
  });
  return group;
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

function switchWindowMode(id, mode) {
  return switchProfileMode(windows.get(id)?.profileId, mode);
}

function parsedUrl(value) {
  try { return new URL(value); }
  catch { return null; }
}

function windowIdOf(job) { return job.windowId || job.browserId || job.idWindow; }

function runningJob(id) {
  return jobList.find(job => windowIdOf(job) === id && ['running', 'queued', 'stopping'].includes(job.status));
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
  const detail = node('div', 'card-detail');
  const closeTabs = control('关闭全部标签', () => closeOpenTabs(profileId), 'quiet card-close-tabs');
  detail.append(description, closeTabs);
  const jobStatus = node('span', 'badge');
  const collection = modeSwitch(mode => switchProfileMode(profileId, mode));
  const controls = node('div', 'card-controls');
  const lifecycle = control('打开', () => runProfileAction(item.windowId ? 'profileClose' : 'profileOpen', profileId));
  const restart = control('重启', () => runProfileAction('profileRestart', profileId));
  const settings = node('div', 'card-settings');
  settings.hidden = true;
  settings.id = 'profile-settings-' + profileId;
  const settingsToggle = control('设置', () => {
    settings.hidden = !settings.hidden;
    settingsToggle.setAttribute('aria-expanded', String(!settings.hidden));
  }, 'card-settings-toggle');
  settingsToggle.setAttribute('aria-controls', settings.id);
  settingsToggle.setAttribute('aria-expanded', 'false');
  const rename = node('form', 'card-name');
  const name = document.createElement('input');
  name.maxLength = 80;
  name.required = true;
  name.setAttribute('aria-label', 'Profile 名称');
  const saveName = node('button', 'quiet', '保存');
  rename.append(name, saveName);
  rename.addEventListener('submit', event => {
    event.preventDefault();
    void mutateProfile('profileRename', { id: profileId, name: name.value }, '已保存名称');
  });
  const defaultButton = control('设为默认', () => mutateProfile('profileDefault', { id: profileId }, '已设为默认'));
  const purge = control('清除缓存', () => mutateProfile('clearProfileCache', { id: profileId }, '已清除该 Profile 的缓存'));
  const remove = control('删除', () => askProfileDeletion(profileId), 'text-action warning-text');
  const settingsActions = node('div', 'record-controls');
  settingsActions.append(defaultButton, purge, remove);
  settings.append(rename, settingsActions);
  controls.append(collection, lifecycle, restart);
  header.append(heading, jobStatus, settingsToggle);
  card.append(preview, header, detail, controls, settings, edge, robot);
  byId('grid').append(card);
  const item = { card, preview, placeholder, frame, open, description, jobStatus, closeTabs, collection, lifecycle, settings, settingsToggle, name, defaultButton };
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

function paintTabSelection() {
  const profileId = windows.get(active)?.profileId;
  for (const [id, item] of tabs) {
    item.tab.hidden = !profileId || windows.get(id)?.profileId !== profileId;
    if (id === active) item.open.setAttribute('aria-current', 'page');
    else item.open.removeAttribute('aria-current');
    item.tab.toggleAttribute('data-active', id === active);
  }
  if (active) byId('overviewLink').removeAttribute('aria-current');
  else byId('overviewLink').setAttribute('aria-current', 'page');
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
  const selected = candidates.find(({ entry }) => entry.verification) || collecting ||
    candidates.find(({ entry, job }) => job || realtimeRunning(entry)) ||
    candidates.find(({ entry }) => entry.collectionRequest && !entry.collectionEnabled) ||
    candidates.find(({ entry }) => entry.id === lastTabs.get(profileId)) || candidates[0];
  const { entry, job } = selected || {};
  const item = cards.get(profileId) || createCard(profileId);
  const state = job?.status || entry?.status || 'closed';
  const needsVerification = Boolean(entry?.verification);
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
  if (document.activeElement !== item.name) item.name.value = profile.name;
  item.defaultButton.disabled = defaultProfileId === profileId;
  item.defaultButton.textContent = item.defaultButton.disabled ? '默认 Profile' : '设为默认';
  item.open.setAttribute('aria-label', '打开 ' + profile.name + (needsVerification ? ' · 需要人工验证' : ''));
  item.placeholder.textContent = entry ? '浏览器预览' : '点击打开';
  const page = entry?.url === 'about:blank' ? '等待输入网页地址' : entry?.title;
  const tabCount = candidates.length > 1 ? candidates.length + ' 个标签页' :
    !entry && profile.savedTabs ? profile.savedTabs + ' 个标签页已保留' : '';
  item.description.textContent = [jobProgress(job) || entry?.task || page, tabCount].filter(Boolean).join(' · ');
  const displayStatus = needsVerification ? 'verification' : collecting ? 'collecting'
    : entry?.collectionRequest && !entry.collectionEnabled && !job ? 'collection-requested' : state;
  badge(item.jobStatus, displayStatus);
  paintMode(item.collection, profileId);
  paintCardPreview(item, previews.get(entry?.id));
}

function paintTab(entry) {
  const tab = tabs.get(entry.id) || createTab(entry.id);
  const state = runningJob(entry.id)?.status || entry.status;
  const needsVerification = Boolean(entry.verification);
  const title = entry.title || '新标签页';
  const profile = profileName(entry.profileId) || entry.profileName;
  tab.tab.hidden = !active || entry.profileId !== windows.get(active)?.profileId;
  tab.label.textContent = title;
  tab.dot.dataset.status = needsVerification ? 'verification' : state;
  tab.open.title = [title, profile, needsVerification ? '需要人工验证' : statusText[state]].filter(Boolean).join(' · ');
  tab.open.setAttribute('aria-label', tab.open.title);
  tab.close.setAttribute('aria-label', '关闭标签页 ' + title);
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
}

function paintFocused(entry) {
  window.surfaceUI?.select(entry);
  const running = runningJob(entry.id);
  const activity = entry.verification ? 'verification' :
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
  byId('activeProfile').textContent = profileName(entry.profileId) || entry.profileName || 'Profile';
  paintMode(byId('collectionMode'), entry.profileId, entry.collectionEnabled);
  byId('onePassword').disabled = !/^https?:\/\//.test(entry.url) || Boolean(entry.privateLogin || running);
  byId('manual').hidden = !entry.verification;
  byId('manual').disabled = Boolean(running);
  byId('manual').textContent = entry.privateLogin ? '登录完成，继续' : '验证完成，继续';
  const verificationNotice = byId('verificationNotice');
  const instructions = desktopPlatform === 'darwin'
    ? (entry.offscreen
      ? '确认地址栏的网站后，用 1Password 快速访问选择登录项，再将它填入当前网页。'
      : '确认地址栏的网站后，点账号栏，再按 ⌘ + 反斜杠调用 1Password。')
    : '确认地址栏的网站后，点账号栏，再按 Ctrl + Shift + 空格，在 1Password 中选择登录项并使用 Auto-Type。';
  const notice = entry.privateLogin ? instructions + ' 登录后点「登录完成，继续」。' :
    '需要人工验证。完成后点击「验证完成，继续」。';
  if (verificationNotice.textContent !== notice) verificationNotice.textContent = notice;
  verificationNotice.hidden = !entry.verification;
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
  if (!active || modalOpening || document.querySelector('dialog:modal')) return;
  const { x, y, width, height } = byId('browserPanel').getBoundingClientRect();
  if (width > 0 && height > 0) invoke('layout', { id: active, x, y, width, height });
}

function setActive(id, userInitiated = false) {
  const previous = active;
  active = windows.has(id) ? id : undefined;
  byId('overview').hidden = Boolean(active);
  byId('focused').hidden = !active;
  byId('tabList').hidden = !active;
  byId('tabNew').hidden = !active;
  paintTabSelection();
  if (active) {
    const entry = windows.get(active);
    if (active !== previous) {
      lastTabs.set(entry.profileId, active);
      paintProfileCard(entry.profileId);
    }
    paintFocused(entry);
    requestAnimationFrame(positionPage);
    if (userInitiated) {
      tabs.get(active)?.tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (entry.url === 'about:blank') byId('address').focus();
    }
  } else {
    window.surfaceUI?.select(null);
    if (userInitiated && previous) cards.get(windows.get(previous)?.profileId)?.open.focus();
  }
}

async function selectWindow(id) {
  try {
    await api.request('select', { id });
    setActive(id, true);
  } catch (error) { showError(error); }
}

async function createWindow(profileId) {
  if (!profileId) return;
  const entry = await invoke('new', { profileId });
  if (entry) {
    paintWindow(entry);
    await selectWindow(entry.id);
  }
}

function paintJobs(list) {
  jobList = list || [];
  const area = byId('jobList');
  const items = jobList.map(job => {
    const block = node('article', 'job');
    const id = job.jobId || job.id;
    const label = job.purpose || job.project?.purpose || (job.kind === 'crawl' ? '页面采集' : '批量脚本');
    const state = (job.kind === 'crawl' ? '采集 · ' : '脚本 · ') + (statusText[job.status] || job.status);
    block.append(node('strong', '', label), node('p', 'helper', state));
    if (job.error) block.append(node('p', 'form-error', job.error));
    else if (jobProgress(job) && job.progress) block.append(node('p', '', jobProgress(job)));
    const canResume = job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status);
    if (['running', 'queued'].includes(job.status) || canResume) {
      const footer = node('footer');
      footer.append(control(canResume ? '继续任务' : '停止任务', () => invoke(canResume ? 'resumeJob' : 'stopJob', {
        id: windowIdOf(job), jobId: id
      })));
      block.append(footer);
    }
    return block;
  });
  area.replaceChildren(...(items.length ? items : [node('p', 'helper', '暂无后台任务。')]));
  for (const entry of windows.values()) paintTab(entry);
  for (const profile of profiles) paintProfileCard(profile.id);
  if (active && windows.has(active)) paintFocused(windows.get(active));
}

async function paintScriptHistory() {
  const select = byId('scriptWindow');
  const area = byId('scriptVersions');
  const id = select.value;
  if (!id) { area.replaceChildren(node('p', 'helper', '暂无窗口。')); return; }
  const list = await invoke('scriptVersions', { id });
  if (!list || select.value !== id) return;
  const items = list.workflows.flatMap(workflow => workflow.versions.map(version => {
    const item = node('article', 'job');
    item.append(node('strong', '', workflow.purpose), node('p', 'helper',
      `${version.filename} · ${new Date(version.createdAt).toLocaleString()} · ${version.hash.slice(0, 8)}`));
    const run = control('从这版重新运行', async () => {
      if (await invoke('rerunScript', { id, jobId: version.jobId })) announce('已按选定版本启动。');
    });
    run.disabled = !windows.get(id)?.collectionEnabled;
    if (run.disabled) run.title = '切到批量采集后可以运行';
    item.append(run);
    return item;
  }));
  area.replaceChildren(...(items.length ? items : [node('p', 'helper', '此 Profile 暂无可用的脚本版本。')]));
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
  paintJobs(state.jobs);
  setActive(Object.hasOwn(state, 'activeId') ? state.activeId : active);
}

async function restorePage() {
  if (modalOpening || document.querySelector('dialog:modal')) return;
  await invoke('obscure', { hidden: false });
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
  byId('passwordForm').hidden = true;
  byId('passwordReveal').hidden = true;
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

function toggleHomePanel(buttonId, open) {
  const button = byId(buttonId);
  const panel = byId(button.getAttribute('aria-controls'));
  const shown = open ?? panel.hidden;
  panel.hidden = !shown;
  button.setAttribute('aria-expanded', String(shown));
  return shown;
}

async function showProfileSettings(profileId) {
  if (active) await selectWindow();
  const card = cards.get(profileId);
  if (card) {
    card.settings.hidden = false;
    card.settingsToggle.setAttribute('aria-expanded', 'true');
    card.name.focus();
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
  return openDialog(byId('deleteProfileDialog'));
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
      (item.kind === 'extension' ? '插件 · ' + item.version : item.count + ' 条书签') + ' · ' + item.profiles.length + ' 个 Profile'));
    const compatibility = {
      sidePanel: '侧栏', optionalHostPermissions: '临时站点授权', identity: '扩展账号登录',
    };
    const restricted = (item.compatibility || []).map(key => compatibility[key]).filter(Boolean);
    if (restricted.length) summary.append(node('small', 'helper', '兼容性待核验 · ' + restricted.join('、')));
    if (item.hasTemplate) summary.append(node('small', 'helper', '已保存默认配置'));
    const actions = node('div', 'record-controls');
    if (item.kind === 'extension' && (item.options || item.popup) && item.profiles.length) {
      const configure = control('打开设置', () => configureLibraryExtension(item));
      configure.dataset.extensionConfigure = item.id;
      configure.disabled = extensionWork.has(item.id);
      const debug = control('调试', () => configureLibraryExtension(item, true));
      debug.dataset.extensionConfigure = item.id;
      debug.disabled = configure.disabled;
      actions.append(configure, debug);
      if (openExtensionSettings.has(item.id)) {
        const sync = control('保存并同步', () => syncLibraryExtension(item));
        sync.dataset.extensionSync = item.id;
        actions.append(sync);
      }
    }
    actions.append(control('应用到 Profile', () => chooseLibraryTargets(item)));
    row.append(summary, actions);
    return row;
  }));
  const installed = new Set(state.extensions.map(item => item.catalogId));
  byId('extensionCatalog').hidden = libraryCatalog.length === 0;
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
  const notice = byId('libraryPanel').querySelector('[data-notice]');
  notice.textContent = message;
  notice.classList.toggle('form-error', error);
  notice.hidden = false;
}

async function configureLibraryExtension(item, debug = false) {
  if (extensionWork.has(item.id)) return;
  extensionWork.add(item.id);
  const buttons = byId('libraryItems').querySelectorAll(`[data-extension-configure="${CSS.escape(item.id)}"]`);
  for (const button of buttons) button.disabled = true;
  try {
    await api.request('libraryConfigure', { extensionId: item.id, debug });
    openExtensionSettings.add(item.id);
    renderLibrary(await invoke('library'));
    showLibraryNotice('在扩展中保存设置后，可以立即同步。关闭设置窗口时也会同步。');
  } catch (error) {
    extensionWork.delete(item.id);
    for (const button of buttons) button.disabled = false;
    showLibraryNotice(errorText(error), true);
  }
}

function showLibrarySync({ synced, failures, updatedKeys, skippedAreas }) {
  const problems = (failures || []).map(item => (profileName(item.profileId) || '当前资料') + ' · ' + item.error);
  const message = synced?.length ? `设置已同步到 ${synced.length} 个其他 Profile。` : updatedKeys ? '设置已保存。' : '设置没有变化。';
  const skipped = [
    ...(skippedAreas?.some(item => item.reason === 'unavailable') ? ['部分存储区域无法同步。'] : []),
    ...(skippedAreas?.some(item => item.reason === 'private') ? ['目标 Profile 的私密设置已保留。'] : []),
  ].join('');
  showLibraryNotice(message + skipped + (problems.length ? '同步遇到问题。' + problems.join('。') : ''), Boolean(problems.length));
}

async function syncLibraryExtension(item) {
  const button = byId('libraryItems').querySelector(`[data-extension-sync="${CSS.escape(item.id)}"]`);
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    const result = await api.request('librarySyncNow', { extensionId: item.id });
    showLibrarySync(result);
    renderLibrary(await invoke('library'));
  } catch (error) { showLibraryNotice(errorText(error), true); }
  finally { button.disabled = false; }
}

async function libraryConfigured(result) {
  extensionWork.delete(result.extensionId);
  openExtensionSettings.delete(result.extensionId);
  showLibrarySync(result);
  if (!byId('libraryPanel').hidden) renderLibrary(await invoke('library'));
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
  byId('applyLibraryName').textContent = item.name;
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
  byId('applyLibraryForm').querySelector('[data-notice]').hidden = true;
  byId('applyLibraryPanel').hidden = false;
  byId('applyProfiles').querySelector('input')?.focus();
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
  if (item) chooseLibraryTargets({ ...item, ...imported });
}

async function paintBookmarks() {
  const id = active;
  if (!id) return;
  const links = await invoke('bookmarks', { id });
  if (!links || active !== id) return;
  const items = links.map(link => {
    const row = node('article', 'record library-record');
    const open = control(link.title, async () => {
      byId('bookmarksDialog').close();
      await invoke('act', { id, type: 'navigate', url: link.url });
    }, 'text-action');
    open.title = link.url;
    row.append(open);
    if (link.personal) row.append(control('移除', async () => {
      await invoke('bookmarkRemove', { id, bookmarkId: link.id });
      await paintBookmarks();
    }));
    return row;
  });
  byId('bookmarkItems').replaceChildren(...(items.length ? items : [node('p', 'empty-state', '这个 Profile 还没有书签。')]));
}

function passwordProfileId() { return byId('passwordProfile').value; }

function startPasswordEdit(record = {}) {
  clearPasswordDetail();
  editPasswordId = record.id;
  byId('passwordEditTitle').textContent = record.id ? '编辑密码' : '新增密码';
  byId('passwordOrigin').value = record.origin || '';
  byId('passwordUsername').value = record.username || '';
  byId('passwordValue').value = record.password || '';
  byId('passwordForm').hidden = false;
  byId('passwordOrigin').focus();
}

async function inspectPassword(record, edit) {
  clearPasswordDetail();
  const request = passwordReadVersion;
  const result = await invoke('passwordRead', { profileId: passwordProfileId(), id: record.id });
  if (!result || request !== passwordReadVersion || !byId('passwordDialog').open) return;
  if (edit) startPasswordEdit(result);
  else {
    byId('revealedValue').value = result.password;
    byId('passwordReveal').hidden = false;
    byId('revealedValue').focus();
  }
}

function askPasswordDeletion(record) {
  confirmDelete = { id: record.id, profileId: passwordProfileId() };
  byId('deletePasswordDetails').textContent = record.origin + ' · ' + (record.username || '未设置账号');
  void openDialog(byId('deletePasswordDialog'));
}

async function fillPassword(record, windowId) {
  try {
    const result = await api.request('passwordFill', { id: windowId, passwordId: record.id });
    if (result?.ok === false) {
      announce(result.code === 'site_changed' ? '当前窗口的网站已变化。' : '找不到唯一可填入的登录表单。', true);
      return;
    }
    clearPasswordDetail();
    byId('passwordDialog').close();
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
  await openDialog(byId('passwordDialog'));
  if (byId('passwordDialog').open) await paintPasswords();
}

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => dialog.close()));
  dialog.addEventListener('close', restorePage);
}
byId('deletePasswordDialog').addEventListener('close', async event => {
  const dialog = event.currentTarget;
  const operation = confirmDelete;
  const confirmed = dialog.returnValue === 'delete';
  dialog.returnValue = '';
  confirmDelete = undefined;
  if (!confirmed || !operation) return;
  try {
    await api.request('passwordRemove', operation);
    clearPasswordDetail();
    await paintPasswords();
    announce('已删除密码');
  } catch (error) { showError(error); }
});
byId('passwordDialog').addEventListener('close', clearPasswordDetail);
byId('createProfile').addEventListener('click', () => {
  if (toggleHomePanel('createProfile')) byId('newProfileName').focus();
});
byId('tabNew').addEventListener('click', () => createWindow(windows.get(active)?.profileId));
byId('npcWebsite').addEventListener('click', event => {
  event.preventDefault();
  invoke('openNpcWebsite');
});
byId('overviewLink').addEventListener('click', () => selectWindow());
byId('minimize').addEventListener('click', () => selectWindow());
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
byId('deleteProfileDialog').addEventListener('close', event => {
  const dialog = event.currentTarget;
  const confirmed = dialog.returnValue === 'delete';
  dialog.returnValue = '';
  const id = profileToDelete;
  profileToDelete = undefined;
  if (confirmed && id) void mutateProfile('profileDelete', { id }, '已删除 Profile');
});
byId('newProfileForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const profile = await api.request('profileCreate', {
      name: byId('newProfileName').value, source: byId('newProfileSource').value || undefined
    });
    form.reset();
    toggleHomePanel('createProfile', false);
    await createWindow(profile.id);
  } catch (error) { showError(error); }
  finally { submit.disabled = false; }
});
byId('passwordLink').addEventListener('click', showPasswords);
byId('passwordProfile').addEventListener('change', () => { clearPasswordDetail(); void paintPasswords(); });
byId('passwordAdd').addEventListener('click', () => startPasswordEdit());
byId('passwordEditCancel').addEventListener('click', clearPasswordDetail);
byId('passwordHide').addEventListener('click', clearPasswordDetail);
byId('passwordForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api.request('passwordSave', {
      profileId: passwordProfileId(), id: editPasswordId, origin: byId('passwordOrigin').value,
      username: byId('passwordUsername').value, password: byId('passwordValue').value
    });
    clearPasswordDetail();
    await paintPasswords();
    announce('已保存密码');
  } catch (error) { showError(error); }
});
modeSwitch(mode => switchWindowMode(active, mode), byId('collectionMode'));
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
  if (!toggleHomePanel('connectAgentLink')) return;
  paintObservedAgents();
  const version = agentActivityVersion;
  const current = await invoke('agentConnections');
  if (version === agentActivityVersion && current) updateObservedAgents(current);
});
byId('agentGuide').addEventListener('click', () => invoke('openAgentGuide'));
byId('download').addEventListener('click', () => invoke('openDownload', { id: active }));
byId('activityLogLink').addEventListener('click', () => {
  if (toggleHomePanel('activityLogLink')) void refreshActivityLog();
});
byId('activityLogRefresh').addEventListener('click', refreshActivityLog);
byId('activityLogFolder').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await api.request('activityLogFolder'); }
  catch (error) { setActivityLogStatus(errorText(error), true); }
  finally { button.disabled = false; }
});
byId('cleanupLink').addEventListener('click', () => toggleHomePanel('cleanupLink'));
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
byId('libraryLink').addEventListener('click', async () => {
  if (!toggleHomePanel('libraryLink')) return;
  const [state, catalog] = await Promise.all([invoke('library'), invoke('libraryCatalog')]);
  libraryCatalog = catalog?.extensions || [];
  renderLibrary(state);
});
byId('libraryFile').addEventListener('click', () => importLibrary('chooseLibraryFile'));
byId('libraryFolder').addEventListener('click', () => importLibrary('chooseLibraryFile', { folder: true }));
byId('githubExtensionForm').addEventListener('submit', inspectGitHubExtension);
byId('officialExtensionForm').addEventListener('submit', installOfficialExtension);
for (const button of document.querySelectorAll('[data-extension-source]')) {
  button.addEventListener('click', () => invoke('openExtensionSource', { source: button.dataset.extensionSource }));
}
byId('overview').addEventListener('dragover', event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
byId('overview').addEventListener('drop', async event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const paths = api.droppedFiles([...event.dataTransfer.files]);
  if (!paths.length) return;
  toggleHomePanel('libraryLink', true);
  for (const file of paths) await importLibrary('libraryImport', { file });
});
byId('applyLibraryCancel').addEventListener('click', () => { byId('applyLibraryPanel').hidden = true; });
byId('applyLibraryForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!librarySelection) return;
  const form = event.currentTarget;
  const button = form.querySelector('button[type=submit], button:not([type])');
  button.disabled = true;
  try {
    const result = await api.request('libraryApply', { id: librarySelection.id, kind: librarySelection.kind,
      targets: new FormData(form).getAll('target'), source: byId('extensionSource').value || undefined });
    renderLibrary(await invoke('library'));
    if (result.failures.length) {
      const notice = form.querySelector('[data-notice]');
      notice.textContent = result.failures.map(item => (profileName(item.profileId) || 'Profile') + ' · ' + item.error).join('；');
      notice.hidden = false;
    } else {
      byId('applyLibraryPanel').hidden = true;
      announce(`已应用到 ${result.applied.length} 个 Profile`);
    }
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
});
byId('bookmarksLink').addEventListener('click', async () => {
  await paintBookmarks();
  await openDialog(byId('bookmarksDialog'));
});
byId('bookmarkAdd').addEventListener('click', async () => {
  if (await invoke('bookmarkAdd', { id: active })) await paintBookmarks();
});
byId('extensionsLink').addEventListener('click', async () => {
  const id = active;
  const extensions = await invoke('activeExtensions', { id });
  if (!extensions) return;
  byId('extensionItems').replaceChildren(...(extensions.length ? extensions.map(item => {
    const row = node('article', 'record library-record');
    row.append(node('strong', '', item.name));
    if (item.popup) row.append(control('打开设置', () => invoke('extensionPopup', { id, extensionId: item.id })));
    return row;
  }) : [node('p', 'empty-state', '在主页导入插件并应用到这个 Profile。')]));
  await openDialog(byId('extensionsDialog'));
});
byId('jobsLink').addEventListener('click', async () => {
  const select = byId('scriptWindow');
  select.replaceChildren(...[...windows.values()].map(entry => profileOption(entry.id,
    `${entry.profileName || profileName(entry.profileId)} · ${entry.title}`)));
  if (active) select.value = active;
  await openDialog(byId('jobsDialog'));
  if (byId('scriptHistory').open) void paintScriptHistory();
});
byId('scriptHistory').addEventListener('toggle', event => { if (event.target.open) void paintScriptHistory(); });
byId('scriptWindow').addEventListener('change', paintScriptHistory);

new ResizeObserver(positionPage).observe(byId('browserPanel'));
api.subscribe(({ topic, data }) => {
  if (topic === 'window') paintWindow(data);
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
  else if (topic === 'jobs') paintJobs(data);
  else if (topic === 'agents') updateObservedAgents(data);
  else if (topic === 'libraryCatalogChanged') {
    libraryCatalog = data.extensions || [];
    if (!byId('libraryPanel').hidden) void invoke('library').then(renderLibrary);
  }
  else if (topic === 'libraryConfigured') void libraryConfigured(data);
  else if (topic === 'error') showError(data);
});
api.request('init').then(applyState).catch(showError);
