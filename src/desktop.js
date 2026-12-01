const api = window.taskMaster;
const byId = name => document.getElementById(name);
const cards = new Map();
const windows = new Map();
const statusText = {
  ready: '就绪', thinking: 'Agent 判断中', acting: 'Agent 操作中', waiting: '等待你操作',
  done: '已完成', failed: '有异常', manual: '手动操作', running: '后台运行',
  stopped: '已停止', interrupted: '等待恢复', completed: '已完成', queued: '待执行'
};
let active, demoUrl, jobList = [], toastTimer;
const showError = error => {
  const toast = byId('toast');
  toast.textContent = String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 6200);
};
function invoke(action, args) { return api.request(action, args).catch(showError); }
function infoNode(tag, className, content = '') {
  const result = document.createElement(tag);
  if (className) result.className = className;
  result.textContent = content;
  return result;
}
function badge(node, status) {
  node.dataset.status = status;
  node.textContent = statusText[status] || status || '就绪';
}
function windowIdOf(job) { return job.windowId || job.browserId || job.idWindow; }
function runningJob(id) {
  return jobList.find(job => windowIdOf(job) === id && ['running', 'queued'].includes(job.status));
}
function jobProgress(job) {
  if (typeof job?.progress === 'string') return job.progress;
  const { done, total, succeeded, failed, rowsPerSecond } = job?.progress || {};
  if (Number.isFinite(done) && Number.isFinite(total)) {
    if (job.kind === 'crawl' && Number.isFinite(rowsPerSecond)) {
      return job.status === 'completed'
        ? `已采集 ${succeeded} 条${failed ? ` · ${failed} 条失败` : ''}`
        : `采集 ${done} 条 · ${rowsPerSecond.toFixed(1)} 条/秒`;
    }
    return `${done} / ${total}`;
  }
  return job?.purpose || job?.project?.purpose || '';
}
function createCard(entry) {
  const card = infoNode('article', 'card');
  card.dataset.windowId = entry.id;
  const preview = infoNode('div', 'preview', '浏览器窗口');
  const heading = infoNode('h2');
  const open = infoNode('button', 'open-card');
  open.type = 'button';
  open.addEventListener('click', () => changeFocus(entry.id));
  heading.append(open);
  const description = infoNode('p');
  const footer = infoNode('footer');
  const jobStatus = infoNode('span', 'badge');
  const batch = infoNode('button', 'quiet');
  batch.type = 'button';
  batch.addEventListener('click', () => invoke('toggleBatch', { id: entry.id }));
  footer.append(jobStatus, batch);
  card.append(preview, heading, description, footer);
  byId('grid').append(card);
  const result = { card, preview, open, description, jobStatus, batch };
  cards.set(entry.id, result);
  return result;
}
function paintWindow(entry) {
  windows.set(entry.id, entry);
  const item = cards.get(entry.id) || createCard(entry);
  const job = runningJob(entry.id);
  const state = job?.status || entry.status;
  item.card.dataset.status = state;
  item.open.textContent = entry.title;
  item.open.setAttribute('aria-label', '放大 ' + entry.title);
  item.description.textContent = jobProgress(job) || entry.task ||
    (entry.url === 'about:blank' ? '等待输入网址' : entry.url === demoUrl ? '本地演示' : new URL(entry.url).hostname);
  badge(item.jobStatus, state);
  item.batch.textContent = entry.batchEnabled ? '关闭批量模式' : '打开批量模式';
  item.batch.setAttribute('aria-pressed', String(entry.batchEnabled));
  item.batch.setAttribute('aria-label', item.batch.textContent + ' · ' + entry.title);
  byId('windowCount').textContent = `${windows.size} 个窗口`;
  if (entry.id === active) paintFocused(entry);
}
function paintFocused(entry) {
  const running = runningJob(entry.id);
  const busy = ['thinking', 'acting'].includes(entry.status);
  if (document.activeElement !== byId('address')) {
    byId('address').value = entry.url === 'about:blank' ? '' : entry.url;
  }
  const batch = byId('batchMode');
  batch.textContent = entry.batchEnabled ? '关闭批量模式' : '打开批量模式';
  batch.setAttribute('aria-pressed', String(entry.batchEnabled));
  byId('manual').textContent = entry.manual ? '交还 Agent' : '手动接管';
  byId('manual').disabled = Boolean(running);
  byId('currentTask').textContent = jobProgress(running) || entry.task || (entry.manual ? '当前窗口由你操作。' : '');
  badge(byId('focusStatus'), running?.status || entry.status);
  byId('runAgent').disabled = busy || entry.manual || Boolean(running);
  byId('stopAgent').hidden = !busy;
  byId('demoTask').hidden = entry.url !== demoUrl || Boolean(entry.task);
  byId('download').hidden = !entry.download;
  byId('download').textContent = entry.download ? '查看下载 · ' + entry.download.name : '';
  const metricArea = byId('metrics');
  metricArea.hidden = !entry.performance;
  if (entry.performance) {
    const { observeMs, thinkMs, actMs, firstActionMs, bytes, tokens } = entry.performance;
    const values = [
      ['读屏', observeMs + ' ms'], ['判断', thinkMs + ' ms'], ['操作与验证', actMs + ' ms'],
      ['首次验证动作', firstActionMs === null ? '—' : firstActionMs + ' ms'],
      ['观察和回执数据', (bytes / 1024).toFixed(1) + ' KB']
    ];
    if (tokens !== null) values.push(['模型输入', tokens + ' tokens']);
    metricArea.replaceChildren(...values.flatMap(([name, value]) => [infoNode('dt', '', name), infoNode('dd', '', value)]));
  }
}
function applyPreview({ id, image }) {
  if (!/^data:image\/(?:png|jpeg);base64,/.test(image)) return;
  const item = cards.get(id);
  if (!item) return;
  let frame = item.preview.querySelector('img');
  if (!frame) {
    frame = document.createElement('img');
    frame.alt = '';
    item.preview.replaceChildren(frame);
  }
  if (frame.src !== image) frame.src = image;
}
function positionPage() {
  if (!active || document.querySelector('dialog:modal')) return;
  const { x, y, width, height } = byId('browserPanel').getBoundingClientRect();
  invoke('layout', { id: active, x, y, width, height });
}
async function changeFocus(id) {
  const previous = active;
  await api.request('select', { id }).catch(showError);
  active = id;
  byId('overview').hidden = Boolean(active);
  byId('focused').hidden = !active;
  if (active) {
    byId('task').value = '';
    paintFocused(windows.get(active));
    requestAnimationFrame(positionPage);
    if (windows.get(active).url === 'about:blank') byId('address').focus();
    else byId('task').focus();
  } else if (previous) cards.get(previous)?.open.focus();
}
function paintJobs(list) {
  jobList = list;
  const area = byId('jobList');
  const cards = list.map(job => {
    const block = infoNode('article', 'job');
    const id = job.jobId || job.id;
    const label = infoNode('strong', '', job.purpose || job.project?.purpose || id);
    const current = infoNode('p', '', statusText[job.status] || job.status);
    block.append(label, current);
    if (job.error) block.append(infoNode('p', 'form-error', job.error));
    else if (jobProgress(job) && job.progress) block.append(infoNode('p', '', jobProgress(job)));
    const windowId = windowIdOf(job);
    const canResume = job.hasCheckpoint && ['stopped', 'interrupted', 'failed'].includes(job.status);
    if (['running', 'queued'].includes(job.status) || canResume) {
      const footer = infoNode('footer');
      const resume = canResume;
      const control = infoNode('button', 'quiet', resume ? '继续任务' : '停止任务');
      control.addEventListener('click', () => invoke(resume ? 'resumeJob' : 'stopJob', { id: windowId, jobId: id }));
      footer.append(control);
      block.append(footer);
    }
    return block;
  });
  area.replaceChildren(...(cards.length ? cards : [infoNode('p', '', '暂无后台任务。')]));
  for (const entry of windows.values()) paintWindow(entry);
}
function applyState(state) {
  demoUrl = state.demoUrl;
  state.windows.forEach(paintWindow);
  paintJobs(state.jobs);
}
async function modalOpen(dialog) {
  await invoke('obscure', { hidden: true });
  if (!dialog.open) dialog.showModal();
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => dialog.close()));
  dialog.addEventListener('close', positionPage);
}
byId('newWindow').addEventListener('click', async () => {
  const result = await invoke('new', {});
  if (result) { paintWindow(result); await changeFocus(result.id); }
});
byId('overviewLink').addEventListener('click', () => changeFocus());
byId('minimize').addEventListener('click', () => changeFocus());
byId('back').addEventListener('click', () => invoke('act', { id: active, type: 'back' }));
byId('reload').addEventListener('click', () => invoke('act', { id: active, type: 'reload' }));
byId('addressForm').addEventListener('submit', event => {
  event.preventDefault();
  invoke('act', { id: active, type: 'navigate', url: byId('address').value });
});
byId('batchMode').addEventListener('click', () => invoke('toggleBatch', { id: active }));
byId('manual').addEventListener('click', () => invoke('manual', { id: active }));
byId('stopAgent').addEventListener('click', () => invoke('abort', { id: active }));
byId('download').addEventListener('click', () => invoke('openDownload', { id: active }));
byId('demoTask').addEventListener('click', () => {
  byId('task').value = '下载 11 月销售报表';
  byId('agentForm').requestSubmit();
});
byId('agentForm').addEventListener('submit', event => {
  event.preventDefault();
  const input = byId('task');
  const text = input.value.trim();
  if (!active || !text) { input.focus(); return; }
  input.value = '';
  invoke('agent', { id: active, task: text });
});
byId('settingsLink').addEventListener('click', async () => {
  const state = await invoke('settings');
  if (!state) return;
  byId('modelEndpoint').value = state.endpoint;
  byId('modelName').value = state.model;
  byId('modelKey').value = '';
  byId('modelKey').placeholder = state.hasKey ? '已保存' : '';
  byId('settingsError').textContent = '';
  await modalOpen(byId('settingsDialog'));
});
byId('settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api.request('saveSettings', {
      endpoint: byId('modelEndpoint').value, model: byId('modelName').value, key: byId('modelKey').value
    });
    byId('modelKey').value = '';
    byId('settingsDialog').close();
  } catch (error) {
    byId('settingsError').textContent = String(error.message).replace(/^Error invoking remote method '[^']+': Error: /, '');
  }
});
byId('jobsLink').addEventListener('click', () => modalOpen(byId('jobsDialog')));
new ResizeObserver(positionPage).observe(byId('browserPanel'));
api.subscribe(({ topic, data }) => {
  if (topic === 'window') paintWindow(data);
  else if (topic === 'preview') applyPreview(data);
  else if (topic === 'state') applyState(data);
  else if (topic === 'jobs') paintJobs(data);
  else if (topic === 'error') showError(data);
});
api.request('init').then(applyState).catch(showError);
