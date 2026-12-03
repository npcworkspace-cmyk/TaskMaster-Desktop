'use strict';

const api = window.taskMaster;
const byId = name => document.getElementById(name);
const cards = new Map();
const tabs = new Map();
const windows = new Map();
const previews = new Map();
const lastTabs = new Map();
const agentTurns = new Map();
const pendingModes = new Set();
const modeChoices = [['realtime', '实时看屏'], ['collection', '批量采集']];
const statusText = {
  ready: '就绪', thinking: 'Agent 判断中', acting: 'Agent 操作中', watching: '盯屏中', waiting: '等待你操作',
  done: '已完成', failed: '有异常', manual: '手动操作', running: '后台运行',
  stopping: '正在停止', stopped: '已停止', interrupted: '等待恢复', completed: '已完成', queued: '待执行',
  collecting: '采集中', 'collection-requested': '待开启采集', verification: '待验证', closed: '未打开'
};
let modeSequence = 0;
let active, demoUrl, toastTimer, defaultProfileId, profilesKey, editPasswordId, confirmDelete;
let jobList = [], profiles = [], modalOpening = 0, passwordReadVersion = 0, passwordListVersion = 0;
let agentConfigVersion = 0, agentNameTimer, agentActivityVersion = 0, agentActivityTimer;
let agentConfigured = false;
let observedAgents = [];
const agentActionText = {
  list: '查看窗口列表', open: '打开窗口', profiles: '查看浏览资料', observe: '读取页面', find: '查找页面目标',
  act: '操作网页', extract: '提取页面数据', capture: '查看截图', requestCollection: '请求切换到采集',
  requestVerification: '请求人工验证', crawl: '提交采集', jobs: '查看任务', status: '查看状态', wait: '等待页面更新'
};
const agentPhaseText = { active: '处理中', running: '处理中', done: '已完成', completed: '已完成', failed: '请求失败', error: '请求失败' };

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
  const preview = node('div', 'preview');
  const placeholder = node('span');
  const frame = document.createElement('img');
  frame.alt = '';
  frame.hidden = true;
  preview.append(placeholder, frame);
  const heading = node('h2');
  const open = control('', async () => {
    if (item.windowId) return selectWindow(item.windowId);
    open.disabled = true;
    try { await createWindow(profileId); }
    finally { open.disabled = false; }
  }, 'open-card');
  heading.append(open);
  const description = node('p');
  const footer = node('footer');
  const jobStatus = node('span', 'badge');
  const collection = modeSwitch(mode => switchProfileMode(profileId, mode));
  footer.append(jobStatus);
  card.append(preview, heading, description, footer, collection, edge);
  byId('grid').append(card);
  const item = { card, preview, placeholder, frame, open, description, jobStatus, collection };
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
  const collecting = candidates.find(({ job }) => job?.kind === 'crawl' && job.status === 'running');
  const selected = candidates.find(({ entry }) => entry.verification) || collecting ||
    candidates.find(({ entry, job }) => job || realtimeRunning(entry)) ||
    candidates.find(({ entry }) => entry.collectionRequest && !entry.collectionEnabled) ||
    candidates.find(({ entry }) => entry.id === lastTabs.get(profileId)) || candidates[0];
  const { entry, job } = selected || {};
  const item = cards.get(profileId) || createCard(profileId);
  const state = job?.status || entry?.status || 'closed';
  const needsVerification = Boolean(entry?.verification);
  item.windowId = entry?.id;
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
  item.open.setAttribute('aria-label', '打开 ' + profile.name + (needsVerification ? ' · 需要人工验证' : ''));
  item.placeholder.textContent = entry ? '浏览器预览' : '点击打开';
  const page = entry?.url === 'about:blank' ? '等待输入网页地址' : entry?.title;
  const tabCount = candidates.length > 1 ? candidates.length + ' 个标签页' : '';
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
  paintTab(entry);
  paintProfileCard(entry.profileId);
  if (entry.id === active) paintFocused(entry);
}

function removeWindow(id) {
  const profileId = windows.get(id)?.profileId;
  windows.delete(id);
  previews.delete(id);
  agentTurns.delete(id);
  if (lastTabs.get(profileId) === id) lastTabs.delete(profileId);
  tabs.get(id)?.tab.remove();
  tabs.delete(id);
  if (profileId) paintProfileCard(profileId);
}

function paintFocused(entry) {
  window.surfaceUI?.select(entry);
  const running = runningJob(entry.id);
  const busy = entry.agentRunning === true || ['thinking', 'acting'].includes(entry.status);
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
  const returning = entry.manual || Boolean(entry.verification);
  byId('manual').textContent = returning ? '交还 Agent' : '接管 Agent';
  byId('manual').title = returning ? '让 Agent 继续执行' : '接管当前窗口的 Agent 操作';
  byId('manual').disabled = Boolean(running);
  byId('verificationNotice').hidden = !entry.verification;
  byId('agentLink').toggleAttribute('data-busy', busy);
  const reason = entry.collectionRequest?.reason;
  byId('collectionAdvice').hidden = !reason || entry.collectionEnabled;
  byId('collectionReason').textContent = reason ? [entry.collectionRequest?.instruction, reason].filter(Boolean).join(' · ') : '';
  const turn = agentTurns.get(entry.id);
  const question = turn?.question || '';
  const reply = jobProgress(running) || turn?.reply || entry.task || (entry.manual ? '当前窗口由你操作。' : '');
  byId('agentQuestion').textContent = question;
  byId('agentQuestion').hidden = !question;
  const answer = byId('currentTask');
  const message = reply === question ? '' : reply;
  if (answer.textContent !== message) answer.textContent = message;
  answer.hidden = !message;
  badge(byId('focusStatus'), running?.status || entry.status);
  const canRun = agentConfigured || entry.url === demoUrl;
  byId('configureAgent').hidden = agentConfigured;
  byId('runAgent').disabled = !canRun || busy || entry.manual || Boolean(running);
  byId('stopAgent').hidden = !busy;
  byId('demoTask').hidden = entry.url !== demoUrl || Boolean(entry.task);
  byId('download').hidden = !entry.download;
  byId('download').textContent = entry.download ? '查看下载 · ' + entry.download.name : '';
  const metricArea = byId('metrics');
  byId('agentMetrics').hidden = !entry.performance;
  if (entry.performance) {
    const { observeMs, thinkMs, actMs, firstActionMs, bytes, tokens } = entry.performance;
    const values = [
      ['页面读取', observeMs + ' ms'], ['模型判断', thinkMs + ' ms'], ['操作与验证', actMs + ' ms'],
      ['首次验证动作', firstActionMs == null ? '—' : firstActionMs + ' ms'],
      ['页面和回执', (bytes / 1024).toFixed(1) + ' KB']
    ];
    if (tokens != null) values.push(['模型输入', tokens + ' tokens']);
    metricArea.replaceChildren(...values.flatMap(([name, value]) => [node('dt', '', name), node('dd', '', value)]));
  }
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
  byId('agentLink').disabled = !active;
  byId('agentLink').setAttribute('aria-expanded', String(Boolean(active && !byId('agentSidebar').hidden)));
  paintTabSelection();
  if (active) {
    const entry = windows.get(active);
    if (active !== previous) {
      byId('task').value = '';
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
  paintProfileList();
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
  demoUrl = state.demoUrl;
  agentConfigured = state.configured === true;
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

function connectionOptions() {
  const name = byId('externalAgentName').value.trim();
  return name ? { name } : {};
}

async function refreshAgentConnection() {
  const version = ++agentConfigVersion;
  const message = byId('agentConnectionMessage');
  const config = byId('agentConfigGrid');
  try {
    const result = await api.request('agentConnection', connectionOptions());
    if (version !== agentConfigVersion) return;
    const { command, args, env } = result?.spec || {};
    if (!result?.available || typeof command !== 'string' || !Array.isArray(args) ||
        !args.every(value => typeof value === 'string') || typeof result.codexCommand !== 'string' ||
        typeof result.serverName !== 'string' || !result.serverName ||
        (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env) ||
          !Object.values(env).every(value => typeof value === 'string')))) {
      config.hidden = true;
      message.hidden = false;
      message.textContent = typeof result?.message === 'string' ? result.message : '暂时无法生成连接配置。';
      return;
    }
    byId('agentMcpConfig').value = JSON.stringify({ mcpServers: {
      [result.serverName]: { command, args, env }
    } }, null, 2);
    byId('agentCodexConfig').value = result.codexCommand;
    message.hidden = true;
    config.hidden = false;
  } catch (error) {
    if (version !== agentConfigVersion) return;
    config.hidden = true;
    message.hidden = false;
    message.textContent = errorText(error);
  }
}

async function copyAgentSetup(format) {
  const status = byId('agentCopyStatus');
  status.textContent = '';
  status.removeAttribute('data-error');
  try {
    const result = await api.request('copyAgentConnection', { format, ...connectionOptions() });
    if (result?.ok === false) throw Error('无法写入剪贴板。');
    status.textContent = format === 'mcp' ? '已复制 MCP 配置' : '已复制 Codex 命令';
  } catch (error) {
    status.setAttribute('data-error', '');
    status.textContent = errorText(error) + ' 可选中上方内容手动复制。';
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
  if (agentActivityTimer !== undefined || !byId('agentConnectionDialog').open) return;
  agentActivityTimer = setTimeout(() => {
    agentActivityTimer = undefined;
    if (byId('agentConnectionDialog').open) paintObservedAgents();
  }, 80);
}

async function showAgentConnection() {
  const dialog = byId('agentConnectionDialog');
  const message = byId('agentConnectionMessage');
  byId('agentConfigGrid').hidden = true;
  byId('agentCopyStatus').textContent = '';
  message.textContent = '正在读取连接配置…';
  message.hidden = false;
  await openDialog(dialog);
  if (!dialog.open) return;
  paintObservedAgents();
  const activityVersion = agentActivityVersion;
  void refreshAgentConnection();
  try {
    const list = await api.request('agentConnections');
    if (agentActivityVersion === activityVersion) updateObservedAgents(list);
  } catch (error) { if (dialog.open) showError(error); }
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

function paintProfileList() {
  const items = profiles.map(item => {
    const form = node('form', 'record');
    form.setAttribute('role', 'listitem');
    const label = node('label', 'sr', '名称 · ' + item.name);
    label.htmlFor = 'profile-name-' + item.id;
    const input = document.createElement('input');
    input.id = label.htmlFor;
    input.name = 'name';
    input.value = item.name;
    input.maxLength = 80;
    input.required = true;
    const rename = node('button', 'quiet', '保存名称');
    rename.type = 'submit';
    const current = item.id === defaultProfileId;
    const choose = control(current ? '默认资料' : '设为默认', () =>
      mutateProfile('profileDefault', { id: item.id }, '已设为默认资料'));
    choose.disabled = current;
    const purge = control('清除缓存', async () => {
      purge.disabled = true;
      await mutateProfile('clearProfileCache', { id: item.id }, '已清除 ' + item.name + ' 的网页缓存');
      purge.disabled = false;
    });
    purge.title = '清除这份资料的网页缓存';
    const mode = modeSwitch(choice => switchProfileMode(item.id, choice));
    paintMode(mode, item.id);
    const row = node('div', 'record-controls');
    row.append(label, input, rename, choose, mode, purge);
    form.append(row);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!input.value.trim() || input.value.trim() === item.name) return;
      await mutateProfile('profileRename', { id: item.id, name: input.value }, '已更新资料名称');
    });
    return form;
  });
  byId('profileList').replaceChildren(...items);
}

async function showProfiles() {
  applyProfiles(await invoke('profiles'));
  await openDialog(byId('profilesDialog'));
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
byId('createProfile').addEventListener('click', showProfiles);
byId('tabNew').addEventListener('click', () => createWindow(windows.get(active)?.profileId));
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
byId('activeProfile').addEventListener('click', showProfiles);
byId('profileLink').addEventListener('click', showProfiles);
byId('newProfileForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  submit.disabled = true;
  try {
    const profile = await api.request('profileCreate', { name: byId('newProfileName').value });
    form.reset();
    byId('profilesDialog').close();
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
byId('connectAgentLink').addEventListener('click', showAgentConnection);
byId('externalAgentName').addEventListener('input', () => {
  clearTimeout(agentNameTimer);
  agentNameTimer = setTimeout(refreshAgentConnection, 120);
});
byId('agentConnectionDialog').addEventListener('close', () => {
  agentConfigVersion += 1;
  clearTimeout(agentNameTimer);
});
document.addEventListener('command', event => {
  const format = event.source?.dataset.agentCopy;
  if (event.command === '--copy' && (format === 'mcp' || format === 'codex')) void copyAgentSetup(format);
}, true);
function showAgentSidebar(show) {
  byId('agentSidebar').hidden = !show;
  byId('agentLink').setAttribute('aria-expanded', String(show));
  byId(show ? 'task' : 'agentLink').focus();
}
byId('agentLink').addEventListener('click', () => showAgentSidebar(byId('agentSidebar').hidden));
byId('closeAgentSidebar').addEventListener('click', () => showAgentSidebar(false));
byId('stopAgent').addEventListener('click', () => invoke('abort', { id: active }));
byId('download').addEventListener('click', () => invoke('openDownload', { id: active }));
byId('demoTask').addEventListener('click', () => {
  byId('task').value = '下载 11 月销售报表';
  byId('agentForm').requestSubmit();
});
byId('agentForm').addEventListener('submit', async event => {
  event.preventDefault();
  const input = byId('task');
  const text = input.value.trim();
  if (!active || !text) { input.focus(); return; }
  if (byId('runAgent').disabled) return;
  const id = active;
  const turn = { question: text };
  agentTurns.set(id, turn);
  input.value = '';
  paintFocused(windows.get(id));
  byId('runAgent').disabled = true;
  const result = await invoke('agent', { id, task: text });
  turn.reply = result?.message || result?.error || '';
  if (active === id) paintFocused(windows.get(id));
});
async function showModelSettings() {
  const state = await invoke('settings');
  if (!state) return;
  byId('modelProvider').textContent = state.model === 'deepseek-flash' ? 'DeepSeek Flash' : state.model;
  byId('modelEndpoint').value = state.endpoint;
  byId('modelName').value = state.model;
  byId('modelKey').value = '';
  byId('modelKey').placeholder = state.hasKey ? '已保存' : '粘贴 API Key';
  byId('modelAdvanced').open = false;
  byId('settingsError').textContent = '';
  await openDialog(byId('settingsDialog'));
}
byId('settingsLink').addEventListener('click', showModelSettings);
byId('configureAgent').addEventListener('click', showModelSettings);
byId('settingsDialog').addEventListener('close', () => { byId('modelKey').value = ''; });
byId('settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api.request('saveSettings', {
      endpoint: byId('modelEndpoint').value, model: byId('modelName').value, key: byId('modelKey').value
    });
    byId('settingsDialog').close();
  } catch (error) { byId('settingsError').textContent = errorText(error); }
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
  else if (topic === 'state') applyState(data);
  else if (topic === 'profiles') applyProfiles(data);
  else if (topic === 'jobs') paintJobs(data);
  else if (topic === 'agents') updateObservedAgents(data);
  else if (topic === 'error') showError(data);
});
api.request('init').then(applyState).catch(showError);
