const assert = require('node:assert/strict');
const { readFile, writeFile, mkdir, access } = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createServer } = require('node:http');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const path = require('node:path');
const { app, BrowserWindow, nativeImage, clipboard, shell } = require('electron');
const { makeClient } = require('../tools/taskmaster.cjs');
const { checkRealtimeOutcomes } = require('./realtime-smoke.cjs');
const { checkFirstPass } = require('./first-pass-smoke.cjs');
const { checkGestures } = require('./gesture-smoke.cjs');
const { checkFocusInput } = require('./focus-input-smoke.cjs');
const { checkSettingsNavigation } = require('./settings-navigation-smoke.cjs');
const { checkConcurrency } = require('./concurrency-smoke.cjs');
const { checkFormBatch } = require('./form-batch-smoke.cjs');
const { checkExtensionDebugger } = require('./extension-debugger-smoke.cjs');

async function until(callback, label, timeout = 7500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await sleep(70);
  }
  throw Error('Timed out · ' + label);
}

async function runReleaseChecks(windows, checks) {
  const results = {};
  for (const [name, check] of Object.entries(checks)) {
    const baseline = new Set(windows.keys());
    try { results[name] = await check(); }
    catch (error) {
      throw Error(`${name}: ${error.message}`, { cause: error });
    }
    // Each release check owns its scratch tabs. Reclaim them after the assertions,
    // including tabs deliberately left open by a lifecycle or beforeunload check.
    const added = [...windows.values()].filter(entry => !baseline.has(entry.id));
    for (const entry of added) {
      const page = entry.view.webContents;
      if (page && !page.isDestroyed()) page.close({ waitForBeforeUnload: false });
    }
    await until(() => added.every(entry => !windows.has(entry.id)), `${name} released its fixture tabs`);
  }
  return results;
}

function showsParkedPreviewMarker(thumbnail) {
  if (!thumbnail) return false;
  const image = nativeImage.createFromDataURL(thumbnail);
  if (image.isEmpty()) return false;
  const { width, height } = image.getSize();
  const pixel = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
  const bytes = image.toBitmap();
  return bytes[pixel] > 150 && bytes[pixel + 1] < 70 && bytes[pixel + 2] > 150;
}
async function checkProfileWorkspaces({ execute, shellRequest, windows, dispatch, first, demoBase }) {
  const before = await shellRequest('init', {});
  const name = '独立工作区验收';
  await execute('document.querySelector("#overviewLink").click()');
  await until(() => execute('!document.querySelector("#overview").hidden && document.querySelector("#tabList").hidden'),
    'overview shows Profile cards without a tab strip');
  await execute('document.querySelector("#createProfile").click()');
  await until(() => execute('document.activeElement.id === "newProfileName"'), 'new Profile form has input focus');
  await execute(`document.querySelector("#newProfileName").value = ${JSON.stringify(name)};
    document.querySelector("#newProfileForm").requestSubmit()`);
  const created = await until(async () => {
    const state = await shellRequest('init', {});
    const profile = state.profiles.find(item => item.name === name);
    const window = state.windows.find(item => item.id === state.activeId && item.profileId === profile?.id);
    return window && { state, profile, window };
  }, 'new Profile has its own active browser');
  const { profile } = created;
  assert.equal(created.state.profiles.length, before.profiles.length + 1);
  assert.equal(created.state.windows.length, before.windows.length + 1);
  assert.equal(created.state.defaultProfileId, before.defaultProfileId);
  assert.notEqual(profile.id, first.profileId);
  const page = windows.get(created.window.id).view.webContents;
  assert.notEqual(page.session, first.view.webContents.session);
  await page.loadURL(demoBase);
  await page.executeJavaScript(`document.cookie = "taskmasterWorkspace=isolated; Path=/";
    localStorage.setItem("taskmasterWorkspace", "isolated"); void 0`);
  assert.equal(await first.view.webContents.executeJavaScript(`document.cookie.includes("taskmasterWorkspace=") ||
    localStorage.getItem("taskmasterWorkspace") !== null`), false);
  await until(() => execute(`document.querySelector("#activeProfile").textContent === ${JSON.stringify(name)} &&
    document.querySelectorAll("#tabList .tab:not([hidden])").length === 1`), 'only current Profile tabs are visible');
  await execute('document.querySelector("#tabNew").click()');
  const tab = await until(async () => {
    const state = await shellRequest('init', {});
    return state.windows.find(item => item.id === state.activeId && item.id !== created.window.id && item.profileId === profile.id);
  }, 'new tab belongs to the currently open Profile');
  const sibling = windows.get(tab.id).view.webContents;
  assert.equal(sibling.session, page.session);
  await sibling.loadURL(demoBase);
  assert.equal(await sibling.executeJavaScript(`document.cookie.includes("taskmasterWorkspace=isolated") &&
    localStorage.getItem("taskmasterWorkspace") === "isolated"`), true);
  assert.equal((await shellRequest('init', {})).profiles.length, before.profiles.length + 1);
  const card = `#grid [data-profile-id="${profile.id}"]`;
  await dispatch('requestVerification', { id: created.window.id, reason: '工作区验证验收' });
  await execute('document.querySelector("#overviewLink").click()');
  await until(() => execute(`document.querySelectorAll(${JSON.stringify(card)}).length === 1 &&
    document.querySelector(${JSON.stringify(card)}).dataset.windowId === ${JSON.stringify(created.window.id)} &&
    document.querySelector(${JSON.stringify(card)}).hasAttribute("data-verification") &&
    document.querySelector(${JSON.stringify(card + ' p')}).textContent.includes("2 个标签页")`),
    'one card groups both tabs and surfaces verification on the other tab');
  await execute(`document.querySelector(${JSON.stringify(card + ' .open-card')}).click()`);
  await until(async () => (await shellRequest('init', {})).activeId === created.window.id, 'card opens the tab awaiting verification');
  await shellRequest('manual', { id: created.window.id });
  await shellRequest('profileClose', { id: profile.id });
  await until(() => execute(`document.querySelector(${JSON.stringify(card)})?.dataset.status === "closed"`),
    'Profile card stays when its last tab closes');
  await execute(`document.querySelector(${JSON.stringify(card + ' .open-card')}).click()`);
  const reopened = await until(async () => {
    const state = await shellRequest('init', {});
    return state.windows.find(item => item.id === state.activeId && item.profileId === profile.id);
  }, 'closed workspace reopens under the same Profile');
  assert.equal((await dispatch('list', { profile: profile.id })).length, 2);
  const reopenedPage = windows.get(reopened.id).view.webContents;
  await until(() => reopenedPage.getURL() === demoBase && !reopenedPage.isLoading(), 'reopened tab restores its saved page');
  assert.equal(await reopenedPage.executeJavaScript('document.cookie.includes("taskmasterWorkspace=isolated")'), true);
  await shellRequest('profileRestart', { id: profile.id });
  const restarted = windows.get(reopened.id);
  assert.ok(restarted && restarted.view.webContents !== reopenedPage);
  await until(() => restarted.view.webContents.getURL() === demoBase && !restarted.view.webContents.isLoading(), 'restart restores the same tab');
  assert.equal(await restarted.view.webContents.executeJavaScript('document.cookie.includes("taskmasterWorkspace=isolated")'), true);
  assert.equal((await dispatch('close', { id: tab.id })).closed, true);
  await shellRequest('profileDelete', { id: profile.id });
  assert.equal((await dispatch('profiles')).profiles.some(item => item.id === profile.id), false);
}

async function checkBulkClose({ execute, shellRequest, windows, dispatch, createWindow, demoBase }) {
  const first = await shellRequest('profileCreate', { name: '仅关闭这个 Profile' });
  const second = await shellRequest('profileCreate', { name: '保留验证的 Profile' });
  const saved = await shellRequest('profileCreate', { name: '已关闭的 Profile' });
  const savedTab = await createWindow({ url: demoBase, profileId: saved.id });
  await shellRequest('profileClose', { id: saved.id });
  const firstTabs = await Promise.all([1, 2].map(() => createWindow({ url: demoBase, profileId: first.id })));
  const ready = await createWindow({ url: demoBase, profileId: second.id });
  await execute('document.querySelector("#overviewLink").click()');
  const cardSelector = profile => '[data-profile-id="' + profile.id + '"]';
  const click = selector => execute(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await until(() => execute(`!document.querySelector("#overview").hidden && !document.querySelector(${JSON.stringify(cardSelector(first) + ' .card-close-tabs')})?.disabled`),
    'scoped close button is visible and enabled on a Profile card');
  await click(cardSelector(first) + ' .card-close-tabs');
  await until(() => firstTabs.every(tab => !windows.has(tab.id)), 'only tabs in the chosen Profile close');
  assert.ok(windows.has(ready.id));
  assert.equal((await dispatch('profiles')).profiles.find(profile => profile.id === first.id).savedTabs, 0);

  await click(cardSelector(second) + ' .open-card');
  await until(async () => (await shellRequest('init', {})).activeId === ready.id, 'expanded Profile is selected');
  const protectedTab = await createWindow({ url: demoBase, profileId: second.id });
  await dispatch('requestVerification', { id: protectedTab.id, reason: '批量关闭保护验收' });
  await click('#closeProfileTabs');
  await until(async () => !windows.has(ready.id) && (await shellRequest('init', {})).activeId === protectedTab.id,
    'expanded Profile closes other tabs and switches to the protected one');
  await until(() => execute('document.querySelector("#toast").textContent.includes("保留 1 个")'), 'protected tab is reported');

  const globalReady = await createWindow({ url: demoBase, profileId: first.id });
  await click('#overviewLink');
  await until(() => execute('!document.querySelector("#overview").hidden && !document.querySelector("#closeAllTabs").disabled'),
    'global close control is visible and enabled');
  await click('#closeAllTabs');
  await until(() => !windows.has(globalReady.id), 'global close clears tabs outside the active Profile');
  assert.ok(windows.has(protectedTab.id));
  const reopened = await shellRequest('profileOpen', { id: saved.id });
  assert.equal(reopened.id, savedTab.id, 'global close preserves a Profile already closed with a saved session');
  return { profileCard: true, expandedProfile: true, allProfiles: true, protectedTab: true, savedSession: true };
}
async function checkVisibleOffscreenClose({ gateway, windows, shellRequest, demoBase }) {
  const client = makeClient(gateway.endpointFile);
  const failures = [];
  const onException = error => failures.push(error);
  process.on('uncaughtException', onException);
  try {
    const tab = await client.send('open', { url: demoBase });
    const entry = windows.get(tab.id);
    assert.equal(tab.offscreen, true);
    await shellRequest('select', { id: tab.id });
    await shellRequest('layout', { id: tab.id, x: 10, y: 100, width: 600, height: 400 });
    const quietHost = await until(() => entry.screenLease && entry.quietHost, 'agent tab is displayed before closing');
    assert.equal((await client.send('close', { id: tab.id })).closed, true);
    assert.equal(failures.length, 0, failures.map(error => error.stack).join('\n'));
    assert.equal(windows.has(tab.id), false);
    assert.equal(entry.screenLease, undefined);
    assert.equal(entry.surfaceLeases, 0);
    assert.ok(quietHost.isDestroyed() || !quietHost.contentView.children.includes(entry.view),
      'closing a preview removes its view even when the host is retained briefly for reuse');
    assert.ok((await client.send('list', {})).some(item => item.id !== tab.id));
    return { closed: true, previewReleased: true, mainProcessErrors: 0 };
  } finally {
    process.removeListener('uncaughtException', onException);
    client.close();
  }
}

async function checkOperationLogs({ execute, gateway, windows, shellRequest }) {
  const fixture = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<title>Activity log fixture</title><label>Private value<input id="private-value"></label>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + fixture.address().port;
  const privateValue = 'private-value-' + randomUUID();
  const identity = { id: 'mcp-' + randomUUID(), name: 'Activity log test' };
  const client = makeClient(gateway.endpointFile, { identity });
  const taskId = 'activity-log-fixture';
  const profile = await shellRequest('profileCreate', { name: '日志测试资料' });
  const openLogFolder = shell.openPath;
  let openedFolder;
  try {
    const tab = await client.send('open', { url: origin + '/?secret=' + privateValue, profile: profile.id, taskId });
    const response = await client.send('find', { id: tab.id, query: 'Private value' });
    const target = response.elements.find(element => element.name === 'Private value');
    assert.ok(target, JSON.stringify(response));
    const filled = await client.send('act', { id: tab.id, type: 'fill', ref: target.ref, revision: response.revision,
      text: privateValue, receiptOnly: true });
    assert.equal(filled.verified, true, JSON.stringify(filled));
    assert.equal(await windows.get(tab.id).view.webContents.executeJavaScript('document.querySelector("input").value'), privateValue);
    await assert.rejects(client.send('act', { id: tab.id, type: 'setChecked', ref: target.ref, checked: true,
      waitFor: { text: privateValue } }), /named checkbox/);
    await client.send('finishTask', { taskId });

    const { entries, directory } = await shellRequest('activityLogRecent', { limit: 200 });
    const mine = entries.filter(row => row.agentId === identity.id);
    const completed = mine.find(row => row.action === 'act.fill' && row.phase === 'finished');
    assert.ok(completed, JSON.stringify(mine));
    const started = mine.find(row => row.requestId === completed.requestId && row.phase === 'started');
    assert.ok(started && started.id < completed.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.agent, identity.name);
    assert.equal(completed.profileId, profile.id);
    assert.equal(completed.windowId, tab.id);
    assert.equal(completed.origin, origin);
    assert.ok(Number.isInteger(completed.elapsedMs));
    assert.ok(mine.some(row => row.action === 'act.setChecked' && row.code === 'invalid_arguments'));
    assert.ok(entries.some(row => row.windowId === tab.id && row.action === 'tab.navigate' && row.status === 'completed'));
    assert.ok(entries.some(row => row.windowId === tab.id && row.action === 'tab.closed'));
    const persisted = await readFile(path.join(directory, 'activity.jsonl'), 'utf8');
    assert.ok(!persisted.includes(privateValue));
    assert.ok(JSON.parse(persisted.trimEnd().split('\n').at(-1)).id >= completed.id);

    await execute('document.querySelector("#overviewLink").click()');
    await execute('document.querySelector("#activityLogLink").click()');
    await until(() => execute('!document.querySelector("#activityLogPanel").hidden && ' +
      'document.querySelector("#activityLogEntries").textContent.includes("Activity log test")'), 'activity log on the homepage');
    shell.openPath = async folder => { openedFolder = folder; return ''; };
    await execute('document.querySelector("#activityLogFolder").click()');
    await until(() => openedFolder, 'open activity log folder');
    assert.equal(openedFolder, directory);
    return { homepage: true, agentEvents: mine.length, privateDataOmitted: true, persisted: true };
  } finally {
    shell.openPath = openLogFolder;
    await client.send('finishTask', { taskId }).catch(() => {});
    client.close();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
}

async function checkFailureDiagnostics({ gateway, shellRequest, windows }) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    const auth = request.url === '/signin' || request.url === '/private-form';
    const editable = request.url === '/draft';
    response.end(`<!doctype html><title>${auth ? 'Sign in' : 'Diagnostic fixture'}</title>
      <style>body{background:#166994;color:white;font:18px sans-serif}#run{width:130px;height:50px}</style>
      ${auth ? '<label>Password <input type="password"></label>' : editable ? '<label>Note <input id="draft"></label>' : ''}
      <button id="run" onclick="n+=1;document.getElementById('count').textContent='Count '+n">Run</button>
      <p id="count" role="status">Count 0</p><script>let n=0;</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const profile = await shellRequest('profileCreate', { name: '失败诊断验收' });
  const client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'Failure diagnostics' } });
  const taskId = 'failure-diagnostics-fixture';
  const open = async url => {
    const tab = await client.send('open', { url: base + url, profile: profile.id, taskId });
    await windows.get(tab.id).view.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    return tab;
  };
  const click = async (tab, text, diagnostics) => {
    const snapshot = await client.send('observe', { id: tab.id });
    const button = snapshot.elements.find(item => item.role === 'button' && item.name === 'Run');
    assert.ok(button);
    return client.send('act', { id: tab.id, ref: button.ref, revision: snapshot.revision,
      type: 'click', waitFor: { text, timeoutMs: 180 }, diagnostics });
  };
  try {
    const tab = await open('/');
    for (let count = 1; count <= 5; count++) {
      const successful = await click(tab, 'Count ' + count);
      assert.equal(successful.verified, true, JSON.stringify(successful));
      assert.equal(successful.diagnostic, undefined);
    }
    const omitted = await click(tab, 'Never present');
    assert.ok(omitted.diagnostic?.id);
    assert.equal((await client.send('diagnostic', { id: omitted.diagnostic.id, image: true })).image, undefined);
    const failed = await click(tab, 'Never present', true);
    assert.equal(failed.verified, false);
    assert.ok(failed.diagnostic?.id);
    assert.ok(!JSON.stringify(failed.diagnostic).includes('Never present'));
    assert.equal(failed.diagnostic.image, undefined);
    const summary = await client.send('diagnostic', { id: failed.diagnostic.id });
    assert.equal(summary.steps.length, 5);
    assert.equal(summary.steps.at(-1).status, 'failed');
    assert.ok(summary.steps.every(step => step.action === 'act.click'));
    assert.equal(summary.image, undefined);
    const illustrated = await client.send('diagnostic', { id: failed.diagnostic.id, image: true });
    assert.equal(illustrated.screenshot, 'available', JSON.stringify(illustrated));
    assert.equal(illustrated.image.mimeType, 'image/jpeg');
    assert.ok(illustrated.image.width <= 560 && illustrated.image.height <= 360 && illustrated.image.bytes <= 96 * 1024);
    const image = nativeImage.createFromBuffer(Buffer.from(illustrated.image.data, 'base64'));
    assert.equal(image.isEmpty(), false);

    for (const url of ['/signin', '/private-form', '/?secret=diagnosticPrivateValue']) {
      const sensitive = await open(url);
      const rejection = await click(sensitive, 'Never present', true);
      const data = await client.send('diagnostic', { id: rejection.diagnostic.id, image: true });
      assert.equal(data.screenshot, 'omitted');
      assert.equal(data.image, undefined);
      assert.doesNotMatch(JSON.stringify(data), /diagnosticPrivateValue|password/i);
    }
    const draft = await open('/draft');
    const observed = await client.send('observe', { id: draft.id });
    const field = observed.elements.find(item => item.role === 'textbox' && item.name === 'Note');
    assert.ok(field);
    const filled = await client.send('act', { id: draft.id, ref: field.ref, revision: observed.revision,
      type: 'fill', text: 'typed fixture secret' });
    assert.equal(filled.verified, true);
    await windows.get(draft.id).view.webContents.executeJavaScript(`(() => {
      const input = document.getElementById('draft');
      input.parentElement.replaceChildren(document.createTextNode(input.value));
    })()`);
    const tainted = await click(draft, 'Never present', true);
    const privateReceipt = await client.send('diagnostic', { id: tainted.diagnostic.id, image: true });
    assert.equal(privateReceipt.screenshot, 'omitted');
    assert.ok(privateReceipt.steps.some(step => step.action === 'act.fill'));
    assert.doesNotMatch(JSON.stringify(privateReceipt), /typed fixture secret/);

    await shellRequest('profileMode', { id: profile.id, mode: 'collection' });
    const filename = path.join(app.getPath('userData'), 'diagnostic-fixture.mjs');
    await writeFile(filename, `export async function run({observe,act}) {
      const snapshot = await observe();
      const button = snapshot.elements.find(item => item.role === 'button' && item.name === 'Run');
      if (button) await act({type:'click',ref:button.ref,revision:snapshot.revision,waitFor:{text:'Count 8',timeoutMs:200}});
      throw Error('private fixture exception');
    }`);
    const project = { background: true, customLogic: true, purpose: 'diagnostics', range: 'fixture',
      stop: 'after one action', output: 'verified data', recovery: 'explicit failure', maxDurationMs: 5000 };
    const job = await client.send('submitJob', { id: tab.id, filename, project, diagnostics: true });
    const result = (await client.send('waitJob', { jobId: job.id, timeoutMs: 6000 })).job;
    assert.equal(result.status, 'failed');
    const jobReceipt = await client.send('diagnostic', { id: result.diagnostic.id });
    assert.equal(jobReceipt.kind, 'job');
    assert.deepEqual(jobReceipt.steps.map(step => step.action), ['act.click']);
    assert.doesNotMatch(JSON.stringify(jobReceipt), /private fixture exception/);
    assert.equal(jobReceipt.image, undefined);
    const jobImage = await client.send('diagnostic', { id: result.diagnostic.id, image: true });
    assert.equal(jobImage.image?.mimeType, 'image/jpeg', JSON.stringify(jobImage));
    assert.equal((await client.send('jobs', { jobId: job.id }))[0].diagnostic.id, result.diagnostic.id);
    await shellRequest('cleanup', {});
    await assert.rejects(client.send('diagnostic', { id: failed.diagnostic.id }), { code: 'diagnostic_missing' });
    return { metadataAutomatic: true, recentSteps: 5, jpegOnRequest: true, sensitiveScreensOmitted: true,
      failedJobIncluded: true, cleanupClears: true };
  } finally {
    await client.send('finishTask', { taskId }).catch(() => {});
    client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function checkCloseOutcomes({ gateway, windows, shellRequest, demoBase }) {
  const profile = await shellRequest('profileCreate', { name: '批量关闭验收' });
  const client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'Tab close outcomes' } });
  const taskId = 'tab-close-outcomes';
  const open = () => client.send('open', { url: demoBase, profile: profile.id, taskId });
  const [healthy, slow, busy] = await Promise.all([open(), open(), open()]);
  const page = windows.get(slow.id).view.webContents;
  const originalClose = page.close;
  const busyEntry = windows.get(busy.id);
  const hold = Promise.withResolvers();
  busyEntry.queue = hold.promise;
  let closeAttempts = 0;
  page.close = options => {
    assert.deepEqual(options, { waitForBeforeUnload: true });
    closeAttempts++;
  };
  try {
    const started = performance.now();
    const close = client.send('finishTask', { taskId });
    await until(() => !windows.has(healthy.id), 'a healthy sibling closes without waiting for slow tabs');
    assert.ok(performance.now() - started < 2500, 'a slow sibling must not serialize tab closing');
    const result = await close;
    const elapsedMs = Math.round(performance.now() - started);
    assert.ok(elapsedMs < 6500, 'the queue and browser share the close time budget');
    assert.equal(closeAttempts, 1);
    assert.equal(result.closed, 1);
    assert.deepEqual(result.skipped.map(({ id, code }) => ({ id, code })).sort((a, b) => a.code.localeCompare(b.code)),
      [{ id: busy.id, code: 'close_busy' }, { id: slow.id, code: 'close_timeout' }]);
    assert.match(result.skipped.find(item => item.id === slow.id).reason, /未在时限内确认关闭/);
    assert.ok(windows.has(slow.id) && windows.has(busy.id));
    hold.resolve();
    await busyEntry.queue;
    assert.ok(windows.has(busy.id), 'an expired queued close must not execute later');
    return { healthySiblingClosed: true, timeoutAccurate: true, queueBounded: true, elapsedMs };
  } finally {
    page.close = originalClose;
    hold.resolve();
    await client.send('finishTask', { taskId }).catch(() => {});
    client.close();
  }
}

async function checkNativeDialogs({ gateway, windows, shellRequest, createWindow }) {
  const profile = await shellRequest('profileCreate', { name: '网页弹窗验收' });
  const fixture = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/healthy') return response.end('<h1>Healthy sibling</h1>');
    if (request.url === '/unsaved') return response.end(`<button onclick="window.onbeforeunload = e => { e.preventDefault(); e.returnValue = true }; this.nextElementSibling.textContent = 'Editing draft'">Edit</button><span>Ready</span>`);
    response.end(`<title>Native JS fixture</title><main>
      <button onclick="alert('Native alert'); document.body.dataset.alert = 'continued'">Trigger alert</button>
      <button onclick="document.body.dataset.confirm = String(confirm('Native confirmation'))">Trigger confirm</button>
      <button onclick="document.body.dataset.prompt = String(prompt('Native prompt', 'placeholder'))">Trigger prompt</button>
      </main>`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + fixture.address().port;
  const identity = { id: 'mcp-' + randomUUID(), name: 'Native dialog test' };
  const client = makeClient(gateway.endpointFile, { identity });
  const desktopDialogs = require('electron/main').dialog;
  const originalBox = desktopDialogs.showMessageBox;
  let shown = 0, cancelledUI = 0;
  desktopDialogs.showMessageBox = (...args) => {
    shown++;
    const { signal } = args.at(-1);
    return new Promise(resolve => signal.addEventListener('abort', () => {
      cancelledUI++;
      resolve({ response: 1, checkboxChecked: false });
    }, { once: true }));
  };
  const open = (url, taskId) => client.send('open', { url: base + url, profile: profile.id, taskId });
  const click = async (id, name, options = {}) => {
    const observed = await client.send('observe', { id });
    const target = observed.elements.find(item => item.role === 'button' && item.name === name);
    assert.ok(target, name);
    return client.send('act', { id, type: 'click', ref: target.ref, revision: observed.revision, ...options });
  };
  try {
    const taskId = 'native-js-dialogs';
    const tab = await open('/', taskId);
    const sibling = await open('/healthy', taskId);
    assert.equal(tab.offscreen, true);
    const page = windows.get(tab.id).view.webContents;
    const timings = {};
    for (const [type, message, expected] of [
      ['alert', 'Native alert', 'continued'],
      ['confirm', 'Native confirmation', 'false'],
      ['prompt', 'Native prompt', 'null'],
    ]) {
      const started = performance.now();
      const receipt = await click(tab.id, 'Trigger ' + type, { waitFor: { text: 'Unreachable result', timeoutMs: 15000 } });
      timings[type] = Math.round(performance.now() - started);
      assert.ok(timings[type] < 5000, JSON.stringify({ type, timings, receipt }));
      assert.equal(receipt.ok, false);
      assert.equal(receipt.verified, false);
      assert.equal(receipt.code, 'native_dialog');
      assert.deepEqual(receipt.blocker, { kind: 'dialog', type, message, state: 'dismissed' });
      const refreshStarted = performance.now();
      const recovered = await client.send('observe', { id: tab.id });
      assert.ok(performance.now() - refreshStarted < 2000, 'the interrupted result wait released the browser queue');
      assert.ok(recovered.elements.some(item => item.name === 'Trigger confirm'));
      assert.equal((await client.send('status', { id: tab.id })).status, 'dialog');
      const listed = (await client.send('list', { profile: tab.profileId })).find(item => item.id === tab.id);
      assert.deepEqual(listed.dialog, receipt.blocker);
      assert.equal(await page.executeJavaScript('document.body.dataset.' + type), expected);
    }
    assert.equal(shown, 0, 'automation does not open an OS message box');
    const closing = performance.now();
    assert.deepEqual(await client.send('finishTask', { taskId }), { closed: 2, skipped: [] });
    assert.ok(performance.now() - closing < 6000, 'task cleanup was not blocked by a dismissed dialog');
    assert.ok(!windows.has(tab.id) && !windows.has(sibling.id));

    const human = await createWindow({ url: base, profileId: tab.profileId });
    await shellRequest('select', { id: human.id });
    const humanPage = windows.get(human.id).view.webContents;
    await humanPage.executeJavaScript("setTimeout(() => alert('Manual alert'), 0); void 0");
    await until(() => shown === 1, 'a foreground human alert can still open');
    assert.equal((await client.send('status', { id: human.id })).dialog.state, 'open');
    const blocked = await client.send('act', { id: human.id, type: 'press', key: 'Enter' });
    assert.equal(blocked.code, 'native_dialog');
    assert.equal(blocked.blocker.state, 'open');
    assert.equal(blocked.outcome.dispatched, false);
    assert.equal(cancelledUI, 0, 'an agent action preserves the foreground dialog already open for a person');
    assert.equal((await client.send('close', { id: human.id })).closed, true);
    assert.equal(cancelledUI, 1, 'closing the tab also dismissed the native UI');

    const draft = await open('/unsaved', 'guarded-draft');
    const saved = await click(draft.id, 'Edit', { waitFor: { text: 'Editing draft', timeoutMs: 2500 } });
    assert.equal(saved.verified, true, JSON.stringify(saved));
    const guarded = await client.send('finishTask', { taskId: 'guarded-draft' });
    assert.equal(guarded.closed, 0);
    assert.equal(guarded.skipped[0].code, 'beforeunload');
    assert.match(guarded.skipped[0].reason, /未保存/);
    assert.ok(windows.has(draft.id));
    await windows.get(draft.id).view.webContents.executeJavaScript('window.onbeforeunload = null; void 0');
    assert.deepEqual(await client.send('finishTask', { taskId: 'guarded-draft' }), { closed: 1, skipped: [] });
    return { alert: true, confirmCancelled: true, promptCancelled: true, closeAfterDialog: true,
      manualDialogsPreserved: true, unsavedPreserved: true, timings };
  } finally {
    desktopDialogs.showMessageBox = originalBox;
    client.close();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
}

async function checkAddressNavigation({ execute, shellRequest, createWindow, windows, dispatch }) {
  const fixture = createServer((request, response) => {
    if (request.url === '/broken') return request.socket.destroy();
    if (request.url === '/redirect') return response.writeHead(302, { location: '/linked' }).end();
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<title>Navigation fixture</title><h1>Browser navigation</h1><a href="/linked">Open linked page</a>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const address = '127.0.0.1:' + fixture.address().port;
    const base = 'http://' + address;
    const profile = await shellRequest('profileCreate', { name: '地址栏验收' });
    const entry = await createWindow({ profileId: profile.id });
    const page = windows.get(entry.id).view.webContents;
    assert.equal(page.getURL(), 'about:blank');
    await execute('document.querySelector("#overviewLink").click()');
    const card = `#grid [data-window-id="${entry.id}"] .open-card`;
    await until(() => execute(`Boolean(document.querySelector(${JSON.stringify(card)}))`), 'new blank browser card');
    await execute(`document.querySelector(${JSON.stringify(card)}).click()`);
    await until(async () => (await shellRequest('init', {})).activeId === entry.id, 'blank browser selected');
    const submit = value => execute(`document.querySelector("#address").value = ${JSON.stringify(value)};
      document.querySelector("#addressGo").click()`);
    const landed = (url, timeout) => until(() => page.getURL() === url && !page.isLoading(), url, timeout);

    await submit(base + '/first');
    await landed(base + '/first');
    await submit(address + '/bare');
    await landed(base + '/bare');
    await submit(base + '/redirect');
    await landed(base + '/linked');
    await submit(base + '/broken');
    await until(() => execute('!document.querySelector("#navigationError").hidden && ' +
      'document.querySelector("#navigationError").textContent.includes("ERR_EMPTY_RESPONSE")'), 'network error visible in the toolbar');
    await submit(base + '/recovered');
    await landed(base + '/recovered');
    await until(() => execute('document.querySelector("#navigationError").hidden'), 'successful navigation clears the error');

    let receivedQuery;
    const query = '任务大师 浏览器搜索';
    page.session.webRequest.onBeforeRequest({ urls: ['https://www.google.com/search*'] }, (details, callback) => {
      receivedQuery = new URL(details.url).searchParams.get('q');
      callback({ redirectURL: base + '/search-result' });
    });
    try {
      await submit(query);
      await landed(base + '/search-result');
      assert.equal(receivedQuery, query);
    } finally { page.session.webRequest.onBeforeRequest(null); }
    assert.equal(await execute('document.querySelector("#manual").hidden'), true);

    const blank = await dispatch('open', { newProfile: 'Agent 首次导航验收' });
    const result = await dispatch('act', { id: blank.id, type: 'navigate', url: base + '/agent' });
    assert.equal(result.ok && result.verified, true, JSON.stringify(result));
    assert.equal(windows.get(blank.id).view.webContents.getURL(), base + '/agent');

    if (process.env.TASKMASTER_SMOKE_PUBLIC_NETWORK !== '1') return { localAddressNavigation: true };
    await submit('example.com');
    await landed('https://example.com/', 16000);
    assert.equal(page.getTitle(), 'Example Domain');
    const publicQuery = 'Chromium browser documentation';
    await submit(publicQuery);
    await until(() => {
      const url = new URL(page.getURL());
      return url.origin === 'https://www.google.com' && url.pathname === '/search' &&
        url.searchParams.get('q') === publicQuery && !page.isLoading();
    }, 'public Google search', 20000);
    const resultsVisible = await page.executeJavaScript('Boolean(document.querySelector("#search, #rso"))');
    assert.equal(resultsVisible, true, 'The public search page should contain results');
    return { localAddressNavigation: true, publicDomain: 'example.com', publicSearch: 'Google' };
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
}

async function checkTaskReclamation({ execute, shellRequest, windows, createWindow, demoBase, gateway, project }) {
  const connection = name => makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name } });
  const agent = connection('任务回收验收');
  const peer = connection('并行 Agent 验收');
  const backgroundAgent = connection('后台任务回收验收');
  try {
    const first = await agent.send('open', { newProfile: '任务结束测试', url: demoBase, taskId: 'first' });
    const open = (client, taskId) => client.send('open', { profile: first.profileId, url: demoBase, taskId });
    const extra = await open(agent, 'first');
    const anotherTask = await open(agent, 'parallel');
    const anotherAgent = await peer.send('open', { newProfile: '并行独立资料', url: demoBase, taskId: 'first' });
    const manual = await createWindow({ profileId: first.profileId, url: demoBase });
    const entry = windows.get(first.id);
    await entry.view.webContents.executeJavaScript("void window.open('/sample/feed', '_blank')", true);
    const popup = await until(() => entry.engine.latestOpenedWindow, 'task opens a child tab');
    assert.deepEqual(await agent.send('finishTask', { taskId: 'first' }), { closed: 3, skipped: [] });
    assert.ok([first.id, extra.id, popup.id].every(id => !windows.has(id)));
    assert.ok([anotherTask.id, anotherAgent.id, manual.id].every(id => windows.has(id)));
    assert.deepEqual(await agent.send('finishTask', { taskId: 'first' }), { closed: 0, skipped: [] });

    const protectedTab = await open(agent, 'protected');
    await agent.send('requestVerification', { id: protectedTab.id, reason: '验证过程不可关闭' });
    const ending = await agent.send('disconnectTaskSession', {});
    assert.equal(ending.closed, 1);
    assert.deepEqual(ending.skipped.map(tab => tab.id), [protectedTab.id]);
    assert.ok(windows.has(anotherAgent.id) && windows.has(manual.id) && windows.has(protectedTab.id));
    await shellRequest('manual', { id: protectedTab.id });
    await agent.send('finishTask', { taskId: 'protected' });

    await shellRequest('profileMode', { id: first.profileId, mode: 'collection' });
    const background = await open(backgroundAgent, 'script-run');
    const companion = await open(backgroundAgent, 'script-run');
    const filename = path.join(app.getPath('userData'), 'smoke-reclaim.mjs');
    await writeFile(filename, 'export async function run() { return { saved: true }; }');
    const scriptJob = await backgroundAgent.send('submitJob', { id: background.id, filename, project });
    assert.equal((await backgroundAgent.send('waitJob', { jobId: scriptJob.id })).job.status, 'completed');
    await until(() => !windows.has(background.id) && !windows.has(companion.id), 'finished script closes its whole task');
    const scriptResult = await backgroundAgent.send('jobResult', { jobId: scriptJob.id });
    assert.deepEqual(JSON.parse(scriptResult.text), { saved: true });

    const crawlTab = await open(backgroundAgent, 'crawl-run');
    const crawlJob = await backgroundAgent.send('crawl', { id: crawlTab.id, project: {
      seeds: [new URL('sample/rendered?row=42', demoBase).href], render: 'browser', readySelector: '#generated',
    } });
    assert.equal((await backgroundAgent.send('waitJob', { jobId: crawlJob.id })).job.status, 'completed');
    await until(() => !windows.has(crawlTab.id), 'finished crawl closes the source tab');
    const rows = await backgroundAgent.send('crawlRows', { id: crawlTab.id, jobId: crawlJob.id });
    assert.match(JSON.stringify(rows.rows), /Chromium 生成记录 42/);
    assert.ok(windows.has(anotherAgent.id) && windows.has(manual.id));
    return { taskAndPopup: true, concurrentTaskAndAgent: true, verificationProtected: true,
      scriptAutoClose: true, crawlAutoClose: true, resultsAfterClose: true };
  } finally {
    await execute('document.querySelector("#overviewLink").click()').catch(() => {});
    agent.close();
    peer.close();
    backgroundAgent.close();
  }
}

async function checkActionPopups({ gateway, createWindow, windows, shellRequest }) {
  const fixture = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url === '/jump') return response.writeHead(302, { location: '/receipt' }).end();
    if (request.url === '/owned') return response.end('<a href="/jump" target="_blank">Open owned receipt</a>');
    if (request.url === '/manual') return response.end(`<p id="state">Idle</p>
      <button onclick="document.querySelector('#state').textContent='Requested';setTimeout(()=>window.open('/delayed','_blank'),130)">Open delayed receipt</button>
      <button onclick="const child=window.open();if(child)setTimeout(()=>{child.location='/scripted'},150)">Open blank then navigate</button>
      <button onclick="window.open('/first-choice','_blank');window.open('/second-choice','_blank')">Open two tabs</button>`);
    const title = { '/receipt': 'Owned receipt', '/delayed': 'Delayed receipt', '/scripted': 'Scripted receipt',
      '/first-choice': 'First choice', '/second-choice': 'Second choice' }[request.url];
    response.end(`<title>${title}</title><p>${title}</p>`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + fixture.address().port;
  const connection = name => makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name } });
  const agent = connection('弹窗归属验收');
  const peer = connection('其他弹窗 Agent');
  let manual;
  const request = async (client, tab, query, role, options = {}) => {
    const view = windows.get(tab.id).view.webContents;
    await view.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const observed = await client.send('find', { id: tab.id, query, role, exact: true });
    assert.equal(observed.matching, 1, JSON.stringify(observed));
    return { id: tab.id, type: 'click', ref: observed.elements[0].ref, revision: observed.revision, ...options };
  };
  try {
    const owned = await agent.send('open', { newProfile: '弹窗归属', url: base + '/owned', taskId: 'owned-popup' });
    const manualProfile = await shellRequest('profileCreate', { name: '弹窗共享资料验收' });
    manual = await createWindow({ profileId: manualProfile.id, url: base + '/manual', offscreen: true });
    const link = await request(agent, owned, 'Open owned receipt', 'link');
    const delayed = await request(peer, manual, 'Open delayed receipt', 'button', {
      taskId: 'manual-popup', operationId: 'popup-operation', waitFor: { openedWindow: true, timeoutMs: 1200 },
    });
    const [direct, asynchronous] = await Promise.all([agent.send('act', link), peer.send('act', delayed)]);
    const verify = (result, destination, title) => {
      assert.equal(result.verified, true, JSON.stringify(result));
      assert.deepEqual(result.openedWindow, { id: result.openedWindowId, url: base + destination, title });
      assert.ok(windows.has(result.openedWindow.id));
    };
    verify(direct, '/receipt', 'Owned receipt');
    assert.equal(direct.openedWindowUrl, base + '/jump');
    verify(asynchronous, '/delayed', 'Delayed receipt');
    assert.equal(windows.get(manual.id).taskScope, undefined);
    const again = await peer.send('act', delayed);
    assert.equal(again.openedWindow.id, asynchronous.openedWindow.id);
    assert.equal(again.replayed, true);
    await assert.rejects(agent.send('act', delayed), error => error.code === 'profile_busy');

    const script = await request(peer, manual, 'Open blank then navigate', 'button', { taskId: 'manual-popup' });
    const scripted = await peer.send('act', script);
    verify(scripted, '/scripted', 'Scripted receipt');
    assert.equal(scripted.openedWindowUrl, 'about:blank');
    assert.deepEqual(await agent.send('finishTask', { taskId: 'owned-popup' }), { closed: 2, skipped: [] });
    assert.ok(windows.has(manual.id) && windows.has(asynchronous.openedWindow.id) && windows.has(scripted.openedWindow.id));
    assert.deepEqual(await peer.send('finishTask', { taskId: 'manual-popup' }), { closed: 2, skipped: [] });
    assert.ok(windows.has(manual.id));
    const crossAgentReplay = await agent.send('act', delayed);
    assert.equal(crossAgentReplay.code, 'operation_id_conflict');
    assert.equal(crossAgentReplay.openedWindow, undefined);
    assert.deepEqual(await agent.send('finishTask', { taskId: 'manual-popup' }), { closed: 0, skipped: [] });

    const race = await request(peer, manual, 'Open delayed receipt', 'button', {
      taskId: 'close-during-open', waitFor: { openedWindow: true, timeoutMs: 1200 },
    });
    const running = peer.send('act', race);
    await until(() => windows.get(manual.id)?.actionTaskScope?.taskId === race.taskId, 'popup action starts before task cleanup');
    const cleanup = peer.send('finishTask', { taskId: race.taskId });
    assert.equal((await running).openedWindow.title, 'Delayed receipt');
    assert.deepEqual(await cleanup, { closed: 1, skipped: [] });
    assert.ok(windows.has(manual.id));

    const multiple = await request(peer, manual, 'Open two tabs', 'button', { taskId: 'multiple-popups' });
    const unconfirmed = await peer.send('act', multiple);
    assert.equal(unconfirmed.openedWindow, undefined, JSON.stringify(unconfirmed));
    const candidates = [...windows.values()].filter(entry => entry.profileId === manual.profileId &&
      ['/first-choice', '/second-choice'].includes(new URL(entry.url).pathname));
    assert.equal(candidates.length, 2);
    assert.deepEqual(await peer.send('finishTask', { taskId: multiple.taskId }), { closed: 0, skipped: [] });
    await Promise.all(candidates.map(entry => peer.send('close', { id: entry.id })));
    return { redirectedTarget: true, delayedOpen: true, blankThenNavigation: true, originalUserTabKept: true,
      separateAgentScopes: true, duplicateReceiptSafe: true, concurrentCleanup: true, ambiguousPopupsRejected: true };
  } finally {
    await Promise.allSettled([agent.send('disconnectTaskSession'), peer.send('disconnectTaskSession')]);
    if (manual) await agent.send('close', { id: manual.id }).catch(() => {});
    agent.close();
    peer.close();
    fixture.closeAllConnections();
    fixture.close();
  }
}

async function checkCatalogHomepage({ shellRequest, createWindow, windows, execute }) {
  const { extensions } = await shellRequest('libraryCatalog');
  const item = extensions.find(extension => extension.id === 'ublacklist');
  assert.ok(item, 'official third-party extension is listed');
  const profile = await shellRequest('profileCreate', { name: '扩展商店验收' });
  const tab = await createWindow({ profileId: profile.id, url: 'about:blank' });
  await execute('document.querySelector("#overviewLink").click()');
  await execute('if (document.querySelector("#libraryPanel").hidden) document.querySelector("#libraryLink").click()');
  await until(() => execute('!document.querySelector("#libraryPanel").hidden'), 'extension library is open');
  await execute('document.querySelector("#extensionStoreLink").click()');
  await until(() => execute('!document.querySelector("#extensionCatalog").hidden && ' +
    'Boolean(document.querySelector("[data-catalog-install=ublacklist]"))'), 'official catalog visible in the homepage');
  await execute('document.querySelector("[data-catalog-install=ublacklist]").click()');
  const installed = await until(async () => {
    const { extensions } = await shellRequest('library');
    return extensions.find(extension => extension.catalogId === item.id);
  }, 'official checksummed artifact downloaded and imported', 30000);
  await until(() => execute('document.querySelector("#libraryTargetsDialog").open'), 'select Profile after download');
  await execute(`(() => {
    const profile = document.querySelector('#applyProfiles input[value="${profile.id}"]');
    profile.checked = true;
    document.querySelector('#applyLibraryForm').requestSubmit();
  })()`);
  await until(() => windows.get(tab.id).view.webContents.session.extensions.getAllExtensions()
    .some(extension => extension.manifest.version === item.version), 'actual third-party extension loaded in chosen Profile');
  await until(() => execute(`Boolean(document.querySelector('[data-extension-configure="${installed.id}"]'))`),
    'home offers settings for the installed vendor extension');
  return { catalogDownload: true, homepageInstalled: true, selectedProfile: true, version: item.version };
}

async function checkRemoteExtensionHomepage({ shellRequest, createWindow, windows, execute, source }) {
  const chromeId = 'pncfbmialoiaghdehhbnbhkkgmjanfhe';
  const profile = await shellRequest('profileCreate', { name: '扩展来源验收' });
  const tab = await createWindow({ profileId: profile.id, url: 'about:blank' });
  await execute('document.querySelector("#overviewLink").click()');
  await execute('if (document.querySelector("#libraryPanel").hidden) document.querySelector("#libraryLink").click()');
  await until(() => execute('!document.querySelector("#libraryPanel").hidden'), 'extension library is open');
  await execute('document.querySelector("#extensionStoreLink").click()');
  await until(() => execute('!document.querySelector("#extensionCatalog").hidden'), 'remote extension tools visible');
  if (source === 'github') {
    const url = 'https://github.com/iorate/ublacklist/releases/download/v10.1.2/chrome.zip';
    await execute(`document.querySelector("#githubExtensionUrl").value = ${JSON.stringify(url)};
      document.querySelector("#githubExtensionForm").requestSubmit()`);
    await until(() => execute('document.querySelectorAll("#githubExtensionAssets [data-github-asset]").length === 1'),
      'exact release package found from the homepage', 40000);
    assert.equal((await shellRequest('library')).extensions.length, 0);
    await execute('document.querySelector("#githubExtensionAssets [data-github-asset]").click()');
  } else {
    const url = 'https://chromewebstore.google.com/detail/ublacklist/' + chromeId;
    await execute(`document.querySelector("#officialExtensionId").value = ${JSON.stringify(url)};
      document.querySelector("#officialExtensionForm").requestSubmit()`);
  }
  await until(() => execute('document.querySelector("#libraryTargetsDialog").open'), 'choose Profiles for the verified package', 45000);
  const [installed] = (await shellRequest('library')).extensions;
  assert.ok(installed);
  assert.equal((await shellRequest('library')).extensions.length, 1);
  if (source === 'github') assert.equal(installed.version, '10.1.2');
  await execute(`(() => {
    document.querySelector('#applyProfiles input[value="${profile.id}"]').checked = true;
    document.querySelector('#applyLibraryForm').requestSubmit();
  })()`);
  const result = await until(() => windows.get(tab.id).view.webContents.session.extensions.getAllExtensions()
    .find(extension => extension.manifest.version === installed.version), 'verified extension applied to selected Profile');
  if (source === 'chrome') assert.equal(result.id, chromeId);
  await until(() => execute(`Boolean(document.querySelector('[data-extension-configure="${installed.id}"]'))`),
    'installed extension can be configured from the homepage');
  return { source, homepageInstall: true, installedId: result.id, version: installed.version, selectedProfile: true };
}

async function checkSharedBrowserData({ shellRequest, createWindow, windows, demoBase, gateway }) {
  const server = createServer((request, response) => {
    const route = new URL(request.url, 'http://fixture.invalid').pathname.slice(1);
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<title>Shared browser fixture ${route}</title><main>Fixture</main>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'Shared data fixture' } });
  const taskId = 'shared-data-fixture';
  try {
    const [alpha, beta] = await Promise.all([
      shellRequest('profileCreate', { name: '浏览历史资料甲' }), shellRequest('profileCreate', { name: '浏览历史资料乙' }),
    ]);
    const first = await createWindow({ profileId: alpha.id, url: origin + '/alpha?q=kept&access_token=priv-test#hidden-test' });
    const second = await createWindow({ profileId: beta.id, offscreen: true, url: origin + '/beta' });
    const visits = await shellRequest('browserHistory', { query: 'shared browser fixture' });
    assert.deepEqual(visits.map(row => row.url), [origin + '/beta', origin + '/alpha?q=kept']);
    const report = new URL(demoBase);
    assert.ok(!(await shellRequest('browserHistory')).some(row => new URL(row.url).origin === report.origin));
    await client.send('open', { url: origin + '/temporary', taskId, ephemeral: true });
    assert.deepEqual(await shellRequest('browserHistory', { query: origin + '/temporary' }), []);

    const entry = windows.get(second.id);
    entry.handoff.request('检查验证期间的历史隔离');
    try { await entry.view.webContents.loadURL(origin + '/private-auth'); }
    finally { await shellRequest('manual', { id: second.id }); }
    assert.deepEqual(await shellRequest('browserHistory', { query: origin + '/private-auth' }), []);

    await shellRequest('bookmarkAdd', { id: first.id });
    const shared = (await shellRequest('bookmarks', { id: second.id })).find(row => row.personal && row.url.startsWith(origin + '/alpha'));
    assert.ok(shared, 'the second Profile reads the first Profile bookmark');
    await shellRequest('bookmarkRemove', { id: second.id, bookmarkId: shared.id });
    assert.ok(!(await shellRequest('bookmarks', { id: first.id })).some(row => row.id === shared.id));
    const importFile = path.join(app.getPath('userData'), 'shared-data-test-bookmarks.json');
    await writeFile(importFile, JSON.stringify([{ name: 'Shared imported link', url: origin + '/imported' }]));
    await shellRequest('libraryImport', { file: importFile });
    assert.deepEqual((await shellRequest('bookmarks')).find(row => row.title === 'Shared imported link'),
      { title: 'Shared imported link', url: origin + '/imported' });

    const persisted = await until(async () => {
      const saved = await readFile(path.join(app.getPath('userData'), 'browser-history.json'), 'utf8');
      return saved.includes(origin + '/alpha?q=kept') && saved;
    }, 'the shared history reaches disk');
    assert.doesNotMatch(persisted, /priv-test|hidden-test|private-auth|temporary/);
    return { sharedHistory: true, sharedBookmarks: true, privateAndTemporaryExcluded: true, durable: true };
  } finally {
    await client.send('finishTask', { taskId }).catch(() => {});
    client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function checkBrowserLibrary({ shellRequest, createWindow, windows, demoBase, host, execute }) {
  const root = app.getPath('userData');
  const folder = path.join(root, 'extension-fixture');
  await mkdir(folder);
  await writeFile(path.join(folder, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Settings fixture', version: '1.0.0', permissions: ['storage'],
    action: { default_popup: 'popup.html' },
    options_ui: { page: 'options.html' },
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['mark.js'] }],
  }));
  await writeFile(path.join(folder, 'popup.html'), '<title>Settings fixture</title>');
  await writeFile(path.join(folder, 'options.html'), '<title>Central extension options</title>');
  await writeFile(path.join(folder, 'mark.js'), `
    const display = theme => document.documentElement.dataset.extensionTheme = theme || 'empty';
    chrome.storage.local.get('theme').then(({theme}) => display(theme));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.theme) display(changes.theme.newValue);
    });
  `);
  let imported;
  if (process.env.TASKMASTER_SMOKE_EXTENSION_FILE) {
    await execute('document.querySelector("#overviewLink").click()');
    await until(() => execute('!document.querySelector("#overview").hidden'), 'homepage accepts a plugin drop');
    const protocol = host.webContents.debugger;
    protocol.attach('1.3');
    try {
      const data = { items: [], files: [process.env.TASKMASTER_SMOKE_EXTENSION_FILE], dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await protocol.sendCommand('Input.dispatchDragEvent', { type, x: 200, y: 260, data });
      }
      const entry = await until(async () => (await shellRequest('library', {})).extensions.find(item => item.name === 'Settings fixture'),
        'ZIP dropped into the homepage');
      imported = { id: entry.id, kind: 'extension' };
      await until(() => execute('document.querySelector("#libraryTargetsDialog").open'), 'Profile choices appear in the dedicated extension detail');
    } finally { protocol.detach(); }
  } else imported = await shellRequest('libraryImport', { file: folder });
  const source = await shellRequest('profileCreate', { name: '插件样板' });
  const sourceTab = await createWindow({ profileId: source.id, url: demoBase });
  assert.deepEqual((await shellRequest('libraryApply', { ...imported, targets: [source.id] })).failures, []);
  await shellRequest('extensionPopup', { id: sourceTab.id, extensionId: imported.id });
  const popup = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Settings fixture');
  assert.ok(popup);
  await popup.webContents.executeJavaScript(`(async () => {
    await chrome.storage.local.set({ theme: 'copied', nested: { count: 7 } });
    await chrome.storage.local.set({ accessToken: 'fixture-source-auth' });
    await chrome.storage.sync.set({ layout: 'compact' });
    localStorage.setItem('local-setting', 'fixture');
  })()`);
  popup.close();

  const bookmarkFile = path.join(root, 'fixture-bookmarks.html');
  await writeFile(bookmarkFile, '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><A HREF="https://example.com/saved">Example &amp; saved</A></DL>');
  const bookmark = await shellRequest('libraryImport', { file: bookmarkFile });
  await shellRequest('libraryApply', { ...bookmark, targets: [source.id] });
  const cloned = await shellRequest('profileCreate', { name: '沿用扩展和书签', source: source.id });
  const cloneTab = await createWindow({ profileId: cloned.id, url: demoBase });
  const clonePage = windows.get(cloneTab.id).view.webContents;
  await until(async () => await clonePage.executeJavaScript("document.documentElement.dataset.extensionTheme") === 'copied', 'extension setting is inherited');
  assert.deepEqual(await shellRequest('bookmarks', { id: cloneTab.id }), [
    { title: 'Example & saved', url: 'https://example.com/saved' },
  ]);
  assert.equal(await shellRequest('bookmarkAdd', { id: cloneTab.id }), true);
  const local = (await shellRequest('bookmarks', { id: cloneTab.id })).find(item => item.personal);
  assert.ok(local);
  await shellRequest('bookmarkRemove', { id: cloneTab.id, bookmarkId: local.id });
  assert.equal((await shellRequest('bookmarks', { id: cloneTab.id })).length, 1);

  const target = await shellRequest('profileCreate', { name: '插件复用目的' });
  const targets = [source.id, cloned.id, target.id];
  assert.deepEqual((await shellRequest('libraryApply', { ...imported, targets, source: source.id })).failures, []);
  const targetTab = await createWindow({ profileId: target.id, url: demoBase });
  const targetPage = windows.get(targetTab.id).view.webContents;
  await until(async () => await targetPage.executeJavaScript("document.documentElement.dataset.extensionTheme") === 'copied', 'extension applies to a selected Profile');
  await shellRequest('extensionPopup', { id: targetTab.id, extensionId: imported.id });
  const targetPopup = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Settings fixture');
  const settings = await targetPopup.webContents.executeJavaScript(`(async () => [
    await chrome.storage.local.get(null), await chrome.storage.sync.get(null), localStorage.getItem('local-setting')
  ])()`);
  assert.deepEqual(settings, [{ theme: 'copied', nested: { count: 7 } }, { layout: 'compact' }, 'fixture']);
  if (!process.env.TASKMASTER_SMOKE_EXTENSION_FILE) {
    await targetPopup.webContents.executeJavaScript(`(async () => {
      await chrome.storage.local.set({ localOnly: 'target profile', accessToken: 'fixture-target-auth' });
      await chrome.storage.sync.set({ syncOnly: 'target profile' });
      localStorage.setItem('web-only', 'target profile');
    })()`);
  }
  targetPopup.close();
  let centralConfiguration = false, missingStorageTolerated = false;
  if (!process.env.TASKMASTER_SMOKE_EXTENSION_FILE) {
    await shellRequest('extensionPopup', { id: sourceTab.id, extensionId: imported.id });
    const sourceBefore = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Settings fixture');
    await sourceBefore.webContents.executeJavaScript("chrome.storage.local.set({sourceOnly:'untouched profile setting'})");
    sourceBefore.close();
    await shellRequest('profileClose', { id: source.id });
    await shellRequest('profileClose', { id: target.id });
    assert.ok(!windows.has(sourceTab.id), 'configuration can use a source Profile with all browser tabs closed');
    await execute(`(() => {
      globalThis.libraryConfigurationEvents = [];
      globalThis.stopLibraryConfigurationEvents = taskMaster.subscribe(({ topic, data }) => {
        if (topic === 'libraryConfigured') libraryConfigurationEvents.push(data);
      });
    })()`);
    try {
      await execute('document.querySelector("#overviewLink").click()');
      await execute('if (document.querySelector("#libraryPanel").hidden) document.querySelector("#libraryLink").click()');
      const configureSelector = `[data-extension-configure="${imported.id}"]`;
      await until(() => execute(`Boolean(document.querySelector(${JSON.stringify(configureSelector)}))`),
        'extension settings can be opened from the homepage');
      await execute(`document.querySelector(${JSON.stringify(configureSelector)}).click()`);
      await until(() => execute('!document.querySelector("#extensionSettingsPage").hidden'), 'extension settings has a dedicated page');
      await execute('document.querySelector("#extensionOptionsOpen").click()');
      const central = await until(() => BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Central extension options'),
        'homepage opens the real extension options');
      const setup = await shellRequest('libraryConfigure', { extensionId: imported.id, profileId: source.id });
      assert.equal(setup.configuring, true);
      assert.equal(setup.reused, true);
      assert.equal(new URL(central.webContents.getURL()).pathname, '/options.html');
      const repeatedSetup = await shellRequest('libraryConfigure', { extensionId: imported.id, debug: true });
      assert.equal(repeatedSetup.configurationId, setup.configurationId);
      assert.equal(repeatedSetup.reused, true);
      await until(() => central.webContents.isDevToolsOpened(), 'native DevTools opened on the extension options');
      const inspector = central.webContents.devToolsWebContents;
      await central.webContents.executeJavaScript(`(async () => {
        await chrome.storage.local.set({ theme: 'centrally updated', accessToken: 'fixture-replacement-auth',
          policy: { refreshToken: 'fixture-nested-auth', option: true } });
        await chrome.storage.local.remove('nested');
        await chrome.storage.sync.set({ density: 'spacious' });
        await chrome.storage.sync.remove('layout');
        localStorage.setItem('homepage-setting', 'active');
        localStorage.removeItem('local-setting');
      })()`);
      const saveSelector = JSON.stringify(`[data-extension-sync="${imported.id}"]`);
      await until(() => execute(`Boolean(document.querySelector(${saveSelector}))`),
        'homepage offers immediate sync while settings are open');
      await execute(`document.querySelector(${saveSelector}).click()`);
      await until(() => execute('document.querySelector("#libraryPanel [data-notice]").textContent.includes("已同步到 2 个其他 Profile")'),
        'homepage completes immediate sync');
      const unchanged = await shellRequest('librarySyncNow', { extensionId: imported.id });
      assert.equal(unchanged.configurationId, setup.configurationId);
      assert.equal(unchanged.updatedKeys, 0);
      assert.deepEqual(unchanged.failures, []);
      assert.equal(central.isDestroyed(), false);
      assert.deepEqual(await execute('libraryConfigurationEvents'), []);
      await until(async () => await clonePage.executeJavaScript("document.documentElement.dataset.extensionTheme") === 'centrally updated',
        'immediate sync updates a page without closing options');
      const publicLibrary = await shellRequest('library', {});
      assert.ok(publicLibrary.extensions.find(extension => extension.id === imported.id)?.hasTemplate);
      assert.doesNotMatch(JSON.stringify(publicLibrary), /centrally updated|fixture-.*-auth|untouched profile setting/);
      await central.webContents.executeJavaScript("chrome.storage.local.set({theme:'updated on close'})");
      central.close();
      const completed = await until(() => execute(`libraryConfigurationEvents.find(event => event.configurationId === ${JSON.stringify(setup.configurationId)})`),
        'central extension sync completes');
      assert.equal(completed.sourceProfileId, source.id);
      assert.equal(completed.updatedKeys, 1);
      assert.deepEqual([...completed.synced].sort(), [cloned.id, target.id].sort());
      assert.deepEqual(completed.failures, []);
      await until(() => execute('document.querySelector("#libraryPanel [data-notice]").textContent.includes("2 个其他 Profile")'),
        'homepage shows the settings sync result');
      assert.ok(!inspector || inspector.isDestroyed(), 'closing the settings also closed the detached inspector');
      await until(async () => await clonePage.executeJavaScript("document.documentElement.dataset.extensionTheme") === 'updated on close',
        'remaining settings changes reach the existing webpage on close');
      const restored = await shellRequest('profileOpen', { id: target.id });
      const restoredPage = windows.get(restored.id).view.webContents;
      await until(async () => await restoredPage.executeJavaScript("document.documentElement.dataset.extensionTheme") === 'updated on close',
        'extension setting is persisted after profile restart');
      await shellRequest('extensionPopup', { id: restored.id, extensionId: imported.id });
      const restoredPopup = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Settings fixture');
      assert.ok(restoredPopup);
      const merged = await restoredPopup.webContents.executeJavaScript(`(async () => [
        await chrome.storage.local.get(null), await chrome.storage.sync.get(null), Object.fromEntries(Object.entries(localStorage))
      ])()`);
      assert.deepEqual(merged, [
        { theme: 'updated on close', localOnly: 'target profile', accessToken: 'fixture-target-auth' },
        { density: 'spacious', syncOnly: 'target profile' },
        { 'homepage-setting': 'active', 'web-only': 'target profile' },
      ]);
      restoredPopup.close();
      const templated = await shellRequest('profileCreate', { name: '从主页模板应用扩展' });
      assert.deepEqual((await shellRequest('libraryApply', { ...imported, targets: [...targets, templated.id] })).failures, []);
      const templatedTab = await createWindow({ profileId: templated.id, url: demoBase });
      await shellRequest('extensionPopup', { id: templatedTab.id, extensionId: imported.id });
      const templatedPopup = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Settings fixture');
      const templatedValues = await templatedPopup.webContents.executeJavaScript(`(async () => [
        await chrome.storage.local.get(null), await chrome.storage.sync.get(null), Object.fromEntries(Object.entries(localStorage))
      ])()`);
      assert.deepEqual(templatedValues, [{ theme: 'updated on close' }, { density: 'spacious' }, { 'homepage-setting': 'active' }]);
      templatedPopup.close();
      const persisted = await readFile(path.join(root, 'browser-library.json'), 'utf8');
      const stored = JSON.parse(persisted).extensions.find(extension => extension.id === imported.id).settingsTemplate;
      assert.deepEqual(stored.chromeLocal, { set: { theme: 'updated on close' }, remove: ['nested'] });
      assert.doesNotMatch(persisted, /fixture-(?:source|target|nested|replacement)-auth|untouched profile setting/);
      const localOnlyFolder = path.join(root, 'local-only-extension-fixture');
      await mkdir(localOnlyFolder);
      const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const localManifest = {
        manifest_version: 3, name: 'Local settings fixture', version: '1.0.0', options_page: 'options.html',
        key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      };
      await writeFile(path.join(localOnlyFolder, 'manifest.json'), JSON.stringify(localManifest));
      await writeFile(path.join(localOnlyFolder, 'options.html'), '<title>Local settings fixture</title>');
      const localOnly = await shellRequest('libraryImport', { file: localOnlyFolder });
      assert.deepEqual((await shellRequest('libraryApply', { ...localOnly, targets: [source.id, target.id] })).failures, []);
      await shellRequest('libraryConfigure', { extensionId: localOnly.id, profileId: source.id });
      const localOptions = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Local settings fixture');
      assert.equal(await localOptions.webContents.executeJavaScript('Boolean(chrome.storage)'), false);
      await localOptions.webContents.executeJavaScript("localStorage.setItem('font-size','large')");
      const localResult = await shellRequest('librarySyncNow', { extensionId: localOnly.id });
      assert.equal(localResult.updatedKeys, 1);
      assert.deepEqual(localResult.synced, [target.id]);
      assert.deepEqual(localResult.failures, []);
      assert.deepEqual(localResult.skippedAreas, [
        { profileId: source.id, area: 'chromeLocal', reason: 'unavailable' },
        { profileId: source.id, area: 'chromeSync', reason: 'unavailable' },
      ]);
      localOptions.close();
      await shellRequest('extensionPopup', { id: restored.id, extensionId: localOnly.id });
      const localPeer = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Local settings fixture');
      assert.equal(await localPeer.webContents.executeJavaScript("localStorage.getItem('font-size')"), 'large');
      localPeer.close();
      missingStorageTolerated = true;
      await writeFile(path.join(localOnlyFolder, 'manifest.json'), JSON.stringify({ ...localManifest, version: '1.0.1' }));
      const replacement = await shellRequest('libraryImport', { file: localOnlyFolder });
      const collision = await shellRequest('libraryApply', { ...replacement, targets: [target.id] });
      assert.deepEqual(collision.applied, []);
      assert.match(collision.failures[0].error, /已应用同一个扩展/);
      assert.ok(windows.get(restored.id).view.webContents.session.extensions.getAllExtensions()
        .some(extension => extension.name === localManifest.name && extension.version === '1.0.0'));
      if (process.env.TASKMASTER_SMOKE_LIBRARY_SHUTDOWN === '1') {
        await shellRequest('libraryConfigure', { extensionId: imported.id, profileId: source.id });
        const openOptions = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Central extension options');
        await openOptions.webContents.executeJavaScript("chrome.storage.local.set({theme:'saved on app shutdown'})");
      }
      centralConfiguration = true;
    } finally {
      await execute('stopLibraryConfigurationEvents(); delete globalThis.libraryConfigurationEvents; delete globalThis.stopLibraryConfigurationEvents;');
    }
  }
  return { targets: targets.length, copiedChromeStorage: true, copiedSyncStorage: true, copiedLocalStorage: true, inheritedBookmarks: true,
    centralConfiguration, missingStorageTolerated, zipDrop: Boolean(process.env.TASKMASTER_SMOKE_EXTENSION_FILE) };
}

async function checkForegroundLinks({ shellRequest, createWindow, windows, execute, dispatch, host }) {
  const fixture = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url === '/redirect') return response.writeHead(302, { location: '/readable' }).end();
    if (request.url === '/guard') return response.end('<button id="keep">Edit draft</button><script>window.onbeforeunload=e=>{e.preventDefault();e.returnValue=true;}</script>');
    return response.end(request.url === '/' ?
      '<a id="result" href="/redirect" target="_blank">Open result</a><p><button id="scripted" onclick="const w=window.open(); if(w) w.location=\'/scripted-page\'">Open scripted page</button>' :
      '<title>Opened link fixture</title><h1>Opened link fixture</h1>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + fixture.address().port;
    const open = async (url, offscreen = false) => {
      const profile = await shellRequest('profileCreate', { name: '链接跳转验收' });
      const entry = await createWindow({ url, profileId: profile.id, offscreen });
      await execute('document.querySelector("#overviewLink").click()');
      await until(() => execute(`Boolean(document.querySelector('[data-window-id="${entry.id}"] .open-card'))`), 'test link card available');
      await execute(`document.querySelector('[data-window-id="${entry.id}"] .open-card').click()`);
      await until(() => windows.get(entry.id)?.engine.presented || (offscreen &&
        execute('document.querySelector("#browserPanel .surface-frame")?.naturalWidth > 0')), 'test link visible');
      return entry;
    };
    const click = async (entry, selector) => {
      const page = windows.get(entry.id).view.webContents;
      const center = await page.executeJavaScript(`(async () => {
        for (const link of document.querySelectorAll(${JSON.stringify(selector)})) {
          if (!link.getClientRects().length) continue;
          link.scrollIntoView({ block: 'center', behavior: 'instant' });
          await new Promise(resolve => requestAnimationFrame(resolve));
          for (const box of link.getClientRects()) {
            if (!(box.width > 4 && box.height > 4)) continue;
            const y = Math.floor(box.y + box.height / 2);
            for (const fraction of [0.5, 0.2, 0.8]) {
              const x = Math.floor(box.x + box.width * fraction);
              if (link.contains(document.elementFromPoint(x, y))) return { x, y };
            }
          }
        }
        return null;
      })()`);
      if (!center) return false;
      if (entry.offscreen) {
        const panel = await execute('document.querySelector("#browserPanel").getBoundingClientRect().toJSON()');
        const point = { x: Math.round(panel.x + center.x), y: Math.round(panel.y + center.y), button: 'left', clickCount: 1 };
        const protocol = host.webContents.debugger;
        protocol.attach('1.3');
        try {
          await protocol.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...point });
          await protocol.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
        } finally { protocol.detach(); }
      } else {
        // Chromium's native input path requires a focused owning window.
        // Closing extension settings can return focus to another application.
        host.focus();
        await until(() => host.isFocused(), 'desktop is focused before sending native mouse input');
        page.sendInputEvent({ type: 'mouseMove', ...center });
        for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, ...center, button: 'left', clickCount: 1 });
      }
      return true;
    };
    const expectOpen = async (entry, selector, target) => {
      assert.equal(await click(entry, selector), true);
      return until(async () => {
        const state = await shellRequest('init', {});
        return state.windows.find(item => item.id === state.activeId && item.id !== entry.id && item.url === target);
      }, 'foreground link opens its target');
    };
    const entry = await open(base + '/');
    await expectOpen(entry, '#result', base + '/readable');
    const scriptEntry = await open(base + '/');
    await expectOpen(scriptEntry, '#scripted', base + '/scripted-page');
    const agentTab = await open(base + '/', true);
    await expectOpen(agentTab, '#result', base + '/readable');
    const draft = await open(base + '/guard');
    assert.equal(await click(draft, '#keep'), true);
    await assert.rejects(dispatch('close', { id: draft.id }), /未保存/);
    assert.ok(windows.has(draft.id));
    await windows.get(draft.id).view.webContents.executeJavaScript('window.onbeforeunload=null');
    assert.equal((await dispatch('close', { id: draft.id })).closed, true);
    const result = { foregroundRedirect: true, scriptedNewTab: true, manualClickOnAgentTab: true, unsavedDraftProtected: true };
    if (process.env.TASKMASTER_SMOKE_SEARCH === '1') {
      const engines = [
        ['Bing', 'https://cn.bing.com/search?q=Wikipedia', '.b_algo h2 a[href]', 'bing.com'],
        ['Google', 'https://www.google.com/search?q=Wikipedia', '#search a[href]:has(h3)', 'google.com'],
        ['DuckDuckGo', 'https://duckduckgo.com/?q=Wikipedia&ia=web', 'a[data-testid="result-title-a"][href],a.result__a[href]', 'duckduckgo.com'],
        ['Baidu', 'https://www.baidu.com/s?wd=Wikipedia', '#content_left h3 a[href]', 'baidu.com'],
      ];
      result.search = [];
      for (const [name, url, selector, domain] of engines) {
        let search;
        try {
          search = await open(url);
          const page = windows.get(search.id).view.webContents;
          await until(() => page.executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), name + ' search results', 9000);
          await page.executeJavaScript('window.scrollTo(0,0)');
          await sleep(350);
          const before = await page.executeJavaScript(`(() => {
            const list=document.querySelector(${JSON.stringify(selector)});
            const bounds=list?.getBoundingClientRect();
            const hit=bounds && document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
            return { width:innerWidth,height:innerHeight, results:document.querySelectorAll(${JSON.stringify(selector)}).length,
              visible:list && getComputedStyle(list).visibility, hit:hit?.tagName, hitId:hit?.id, resultY:bounds?.y };
          })()`);
          if (!await click(search, selector)) {
            result.search.push({ name, accepted: false, reason: 'No result had a visible hit point', ...before });
            continue;
          }
          const reached = await until(async () => {
            const state = await shellRequest('init', {});
            const target = state.windows.find(item => item.id === state.activeId);
            return target?.url.startsWith('https:') && !new URL(target.url).hostname.endsWith(domain) && target;
          }, name + ' result opens', 12000);
          result.search.push({ name, accepted: true, destination: new URL(reached.url).hostname });
        } catch (error) {
          const page = search && windows.get(search.id)?.view.webContents;
          result.search.push({ name, accepted: false, reason: error.message, title: page?.getTitle() });
        }
      }
    }
    if (process.env.TASKMASTER_SMOKE_BING === '1') {
      const bing = await open('https://www.bing.com/');
      const bingPage = windows.get(bing.id).view.webContents;
      const searchBox = '#sb_form_q';
      await until(() => bingPage.executeJavaScript(`Boolean(document.querySelector('${searchBox}'))`), 'Bing home search box', 9000);
      assert.equal(await click(bing, searchBox), true, 'Bing search box accepts pointer input');
      await bingPage.insertText('Microsoft Learn documentation');
      if (!await click(bing, 'label[for="sb_form_go"], #sb_form_go, #search_icon')) {
        for (const type of ['keyDown', 'char', 'keyUp']) bingPage.sendInputEvent({ type, keyCode: 'Enter' });
      }
      const selector = '.b_algo h2 a[href^="http"], .b_algo h2 a[href*="/ck/a"]';
      try {
        await until(() => bingPage.executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), 'live Bing results', 12000);
      } catch (error) {
        const page = await bingPage.executeJavaScript('({title:document.title, results:document.querySelectorAll("#b_results a").length, text:document.body?.innerText?.slice(0,140)})');
        throw Error('Live Bing results unavailable: ' + JSON.stringify(page), { cause: error });
      }
      if (!await click(bing, selector)) {
        const diagnostic = await bingPage.executeJavaScript(`(() => {
          const chain = [];
          for (let node = document.querySelector(${JSON.stringify(selector)}); node; node = node.parentElement) {
            const style = getComputedStyle(node);
            chain.push({ tag: node.tagName, id: node.id, display: style.display, visibility: style.visibility });
          }
          return chain;
        })()`);
        if (process.env.TASKMASTER_SMOKE_BING_SCREENSHOT) {
          await writeFile(process.env.TASKMASTER_SMOKE_BING_SCREENSHOT, (await bingPage.capturePage()).toPNG());
        }
        throw Error('No visible Bing result accepted pointer input: ' + JSON.stringify(diagnostic));
      }
      let opened;
      try {
        opened = await until(async () => {
          const state = await shellRequest('init', {});
          const active = state.windows.find(item => item.id === state.activeId);
          return active?.url.startsWith('https:') && !new URL(active.url).hostname.endsWith('bing.com') && active;
        }, 'live Bing result landing', 15000);
      } catch (error) {
        const state = await shellRequest('init', {});
        const neighbors = state.windows.filter(item => item.profileId === bing.profileId).map(item => ({
          title: item.title, active: item.id === state.activeId, url: new URL(item.url).origin, navigation: item.navigation?.error,
        }));
        throw Error('Bing click did not reach an external result: ' + JSON.stringify(neighbors), { cause: error });
      }
      result.bingLandingHost = new URL(opened.url).hostname;
    }
    return result;
  } finally {
    fixture.closeAllConnections();
    fixture.close();
  }
}
async function checkOnePasswordHandoff({ host, windows, createWindow, shellRequest, execute, gateway }) {
  const profile = await shellRequest('profileCreate', { name: '1Password 交接验收' });
  const isolated = await shellRequest('profileCreate', { name: '1Password 测试隔离资料' });
  const fixture = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/sign-in') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const fields = new URLSearchParams(body);
        if (fields.get('username') !== 'fixture-user' || fields.get('password') !== 'fixture-only' ||
            fields.get('trusted') !== '2') return response.writeHead(400).end('Synthetic form input failed');
        return response.writeHead(303, { Location: '/', 'Set-Cookie': 'privateLoginFixture=yes; HttpOnly; SameSite=Lax; Path=/' }).end();
      });
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.headers.cookie?.split(/;\s*/).includes('privateLoginFixture=yes')) {
      return response.end('<title>Signed-in fixture</title><main><h1>Signed-in fixture</h1></main>');
    }
    response.end(`<title>Sign-in fixture</title><main><form action="/sign-in" method="post">
      <label for="username">Fixture account</label><input id="username" name="username" autocomplete="username">
      <label for="password">Fixture password</label><input id="password" name="password" type="password" autocomplete="current-password">
      <input type="hidden" name="trusted" value="0"><button type="submit">Sign in</button>
      </form></main><script>
      const form = document.querySelector('form');
      form.addEventListener('submit', () => {
        form.elements.trusted.value = form.querySelectorAll('[data-trusted]').length;
      });
      form.addEventListener('input', event => {
        if (event.isTrusted) event.target.dataset.trusted = 'true';
      });
      </script>`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const url = origin + '/login?from=fixture';
  const client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: '1Password handoff fixture' } });
  try {
    const tab = await createWindow({ url, profileId: profile.id });
    const page = windows.get(tab.id).view.webContents;
    await execute('document.querySelector("#overviewLink").click()');
    await until(() => execute(`Boolean(document.querySelector('[data-window-id="${tab.id}"] .open-card'))`), 'sign-in Profile card');
    await execute(`document.querySelector('[data-window-id="${tab.id}"] .open-card').click()`);
    await until(() => windows.get(tab.id).engine.presented, 'visible sign-in page').catch(async error => {
      const entry = windows.get(tab.id);
      const state = await shellRequest('init');
      const shell = await execute(`({ overviewHidden: document.querySelector('#overview').hidden,
        browserHidden: document.querySelector('#browserPanel').hidden, modal: document.querySelector('dialog:modal')?.id })`);
      throw Error(error.message + ' ' + JSON.stringify({ active: state.activeId === tab.id, parked: entry.parked,
        hostVisible: host.isVisible(), hostMinimized: host.isMinimized(), shell }), { cause: error });
    });
    const before = await client.send('observe', { id: tab.id });
    assert.ok(before.elements.some(item => item.name === 'Fixture account'), 'the test login is readable before private handoff');
    await client.send('feed', { id: tab.id, mode: 'start', prefix: '/api/fixture' });
    const pageWait = client.send('wait', { id: tab.id, condition: { text: 'Signed-in fixture' }, timeoutMs: 5000 })
      .then(result => ({ result }), error => ({ error }));
    await until(() => windows.get(tab.id).agentPageWait, 'a page read is waiting before handoff');
    await until(() => execute('Boolean(document.querySelector("#onePassword:not([hidden]):not(:disabled)"))'),
      '1Password is available in the current browser tab');
    await execute('document.querySelector("#onePassword").click()');
    await until(() => execute(`(() => {
      const notice = document.querySelector('#verificationNotice');
      const resume = document.querySelector('#manual');
      return !notice.hidden && notice.textContent.includes('1Password') && !resume.hidden &&
        resume.textContent.trim() === '登录完成，继续';
    })()`), '1Password login handoff is shown');
    const state = await client.send('status', { id: tab.id });
    assert.equal(state.privateLogin, true);
    assert.ok(state.verification);
    assert.equal(state.url, origin);
    assert.match((await pageWait).error?.message || '', /登录/, 'an existing page wait is cancelled at handoff');
    assert.equal(windows.get(tab.id).feed, undefined, 'an existing feed is released at handoff');
    const blocked = [
      ['observe', {}], ['find', { query: 'Fixture account' }],
      ['extract', { selector: 'main', fields: { text: { type: 'text' } } }],
      ['capture', { revision: before.revision }], ['wait', { condition: { text: 'Fixture password' }, timeoutMs: 250 }],
      ['feed', { mode: 'start', prefix: '/api/fixture' }],
      ['act', { type: 'navigate', url }],
    ];
    for (const [action, options] of blocked) {
      await assert.rejects(client.send(action, { id: tab.id, ...options }), /登录|人工验证/, action);
    }
    assert.equal(page.getURL(), url);
    const engine = windows.get(tab.id).engine;
    const useBrowserInput = Boolean(process.env.CI);
    if (useBrowserInput) {
      // Hosted runners do not guarantee window activation. Exercise trusted Chromium input directly.
      await engine.command('Emulation.setFocusEmulationEnabled', { enabled: true });
    } else {
      host.focus();
      await until(() => host.isFocused(), 'desktop focused for a real sign-in');
    }
    for (const [id, value] of [['username', 'fixture-user'], ['password', 'fixture-only']]) {
      const point = await page.executeJavaScript(`(() => {
        const box = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
        return { x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2) };
      })()`);
      if (useBrowserInput) {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await engine.command('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
        }
      } else {
        for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
      }
      await until(() => page.executeJavaScript(`document.activeElement.id === ${JSON.stringify(id)}`), 'native focus for ' + id);
      if (useBrowserInput) await engine.command('Input.insertText', { text: value });
      else await page.insertText(value);
    }
    if (useBrowserInput) {
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await engine.command('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r' });
      await engine.command('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
    } else {
      for (const type of ['keyDown', 'char', 'keyUp']) page.sendInputEvent({ type, keyCode: 'Enter' });
    }
    await until(() => page.getTitle() === 'Signed-in fixture', 'website accepted trusted login input');
    await assert.rejects(client.send('observe', { id: tab.id }), /登录|人工验证/,
      'a successful web login stays private until the user hands back control');
    const waiting = client.send('waitHandoff', { id: tab.id, after: state.handoffRevision, timeoutMs: 3000 });
    await execute('document.querySelector("#manual").click()');
    const handback = await waiting;
    assert.equal(handback.ready, true);
    assert.ok(handback.after > state.handoffRevision);
    const observed = await client.send('observe', { id: tab.id });
    assert.ok(observed.elements.some(item => item.name === 'Signed-in fixture'));
    assert.equal((await client.send('status', { id: tab.id })).profileId, profile.id);
    const sameProfile = await createWindow({ url, profileId: profile.id });
    const anotherProfile = await createWindow({ url, profileId: isolated.id });
    assert.equal(windows.get(sameProfile.id).view.webContents.getTitle(), 'Signed-in fixture');
    assert.equal(windows.get(anotherProfile.id).view.webContents.getTitle(), 'Sign-in fixture');
    await shellRequest('profileClose', { id: profile.id });
    assert.ok(!windows.has(tab.id) && !windows.has(sameProfile.id));
    const reopened = await shellRequest('profileOpen', { id: profile.id });
    const reopenedPage = windows.get(reopened.id).view.webContents;
    await until(() => reopenedPage.getTitle() === 'Signed-in fixture' && !reopenedPage.isLoading(),
      'reopening the same Profile retains the authenticated session');
    return { privateReadsBlocked: true, humanLoginAccepted: true, handbackNotified: true, sessionReused: true,
      profileIsolated: true, profileReopened: true };
  } finally {
    client.close();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
}

async function checkVisibleBrowserInput(host, page, execute) {
  const point = await page.executeJavaScript(`(() => {
    const input = document.createElement('input');
    input.id = 'surface-input-check';
    Object.assign(input.style, { position: 'fixed', left: '16px', top: '16px', width: '120px',
      height: '32px', zIndex: '1000' });
    input.addEventListener('click', event => { input.dataset.trusted = String(event.isTrusted); });
    document.body.append(input);
    const bounds = input.getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  })()`);
  const panel = await execute(`(() => {
    const box = document.querySelector('#browserPanel').getBoundingClientRect();
    return { x: box.x, y: box.y };
  })()`);
  const x = Math.round(panel.x + point.x);
  const y = Math.round(panel.y + point.y);
  const client = host.webContents.debugger;
  client.attach('1.3');
  try {
    await client.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await client.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await until(() => page.executeJavaScript(`document.activeElement.id === 'surface-input-check' &&
      document.activeElement.dataset.trusted === 'true'`), 'a real click reaches the visible offscreen page');
    const key = { key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88 };
    await client.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: 'x' });
    await client.sendCommand('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    await until(() => page.executeJavaScript(`document.querySelector('#surface-input-check').value === 'x'`),
      'keyboard input reaches the page before any takeover');
  } finally { client.detach(); }
}
async function checkVerificationObservation({ gateway, windows, shellRequest }) {
  const fixture = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<title>Verification fixture</title><div id="challenge">Synthetic challenge</div><main id="ready" hidden><h1>Restored content</h1></main>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const client = makeClient(gateway.endpointFile);
  const open = () => client.send('open', { url: `http://127.0.0.1:${fixture.address().port}/` });
  const request = id => client.send('requestVerification', {
    id, reason: 'Synthetic verification fixture', watch: { challengeSelector: '#challenge', readySelector: '#ready' },
  });
  const watched = [];
  try {
    const { id } = await open();
    watched.push(id);
    const challenge = await request(id);
    assert.equal(challenge.verification.observation, 'watching');
    await assert.rejects(client.send('act', { id, type: 'reload' }), /需要人工验证/);
    const waiting = client.send('waitHandoff', { id, after: challenge.after, timeoutMs: 7000 });
    const page = windows.get(id).view.webContents;
    await sleep(1700);
    await page.executeJavaScript('document.getElementById("challenge").remove(); document.getElementById("ready").hidden = false; true');
    const auto = await waiting;
    assert.equal(auto.ready, true);
    assert.equal(auto.automatic, true);
    assert.equal((await client.send('status', { id })).verification, undefined);

    const second = await open();
    watched.push(second.id);
    const pending = await request(second.id);
    const entry = windows.get(second.id);
    entry.verificationWatch.stop();
    entry.handoff.expireObservation(); // The independent clock test proves the exact 30-minute cutoff.
    assert.deepEqual(await client.send('waitHandoff', { id: second.id, after: pending.after }), {
      after: pending.after + 1, expired: true, ready: false,
    });
    await assert.rejects(client.send('observe', { id: second.id }), error => error.code === 'verification_expired');
    await assert.rejects(client.send('resumeVerification', { id: second.id, userConfirmed: false }), /userConfirmed/);
    assert.equal(await shellRequest('manual', { id: second.id }), false);
    await entry.view.webContents.executeJavaScript('document.getElementById("challenge").remove(); true');
    const resumed = await client.send('resumeVerification', { id: second.id, userConfirmed: true });
    assert.equal(resumed.ready, true);
    assert.equal(resumed.automatic, undefined);
    return { blockedInput: true, resumedWithoutButton: true, expiredWaitEnds: true, explicitChatConfirmation: true };
  } finally {
    for (const id of watched) {
      if (windows.get(id)?.handoff.verification) await client.send('resumeVerification', { id, userConfirmed: true }).catch(() => {});
      await client.send('close', { id }).catch(() => {});
    }
    client.close();
    await new Promise(resolve => { fixture.close(resolve); fixture.closeAllConnections(); });
  }
}

async function smoke({ host, windows, dispatch, createWindow, shellRequest, demoBase, demoStats, gateway }) {
  const first = windows.values().next().value;
  const secondProfile = await shellRequest('profileCreate', { name: '隔离测试资料' });
  const second = await createWindow({ url: demoBase, profileId: secondProfile.id });
  const execute = expression => host.webContents.executeJavaScript(expression).catch(cause => {
    throw Error('Desktop expression failed: ' + expression.slice(0, 150), { cause });
  });
  if (process.env.TASKMASTER_SMOKE_BROWSER_CHROME_ONLY === '1') {
    const { checkBrowserChrome } = require('./browser-chrome-smoke.cjs');
    console.log(JSON.stringify(await checkBrowserChrome({ host, windows, createWindow, shellRequest, execute, until })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_PROFILE_PROXY_ONLY === '1') {
    const { checkProfileProxy } = require('./profile-proxy-smoke.cjs');
    console.log(JSON.stringify(await checkProfileProxy({ windows, createWindow, shellRequest, execute, until })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_EXTENSION_DEBUGGER_ONLY === '1') {
    console.log(JSON.stringify(await checkExtensionDebugger({ shellRequest, createWindow, windows, demoBase })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_GESTURES_ONLY === '1') {
    console.log(JSON.stringify(await checkGestures({ gateway, windows })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_BROWSER_IMPORT_ONLY === '1') {
    console.log(JSON.stringify(await require('./browser-import-smoke.cjs').checkBrowserImport({ host, windows, shellRequest })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_FOCUS_INPUT_ONLY === '1') {
    console.log(JSON.stringify(await checkFocusInput({ gateway, windows })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_CATALOG_REAL === '1') {
    console.log(JSON.stringify(await checkCatalogHomepage({ shellRequest, createWindow, windows, execute })));
    return;
  }
  if (['github', 'chrome'].includes(process.env.TASKMASTER_SMOKE_EXTENSION_SOURCE)) {
    console.log(JSON.stringify(await checkRemoteExtensionHomepage({
      shellRequest, createWindow, windows, execute, source: process.env.TASKMASTER_SMOKE_EXTENSION_SOURCE
    })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_PREVIEW_CLOSE_ONLY === '1') {
    console.log(JSON.stringify(await checkVisibleOffscreenClose({ gateway, windows, shellRequest, demoBase })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_ONEPASSWORD_ONLY === '1') {
    console.log(JSON.stringify(await checkOnePasswordHandoff({ host, windows, createWindow, shellRequest, execute, gateway })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_SETTINGS_ONLY === '1') {
    console.log(JSON.stringify(await checkSettingsNavigation({ host, windows, createWindow, shellRequest, execute, demoBase })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_VERIFICATION_ONLY === '1') {
    console.log(JSON.stringify(await checkVerificationObservation({ gateway, windows, shellRequest })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_CONCURRENCY_ONLY === '1') {
    console.log(JSON.stringify(await checkConcurrency({ gateway, windows })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_BATCH_ONLY === '1') {
    console.log(JSON.stringify(await checkFormBatch({ gateway, windows })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_RELEASE_CHECKS === '1') {
    const { checkBrowserChrome } = require('./browser-chrome-smoke.cjs');
    const { checkBrowserImport } = require('./browser-import-smoke.cjs');
    const { checkProfileProxy } = require('./profile-proxy-smoke.cjs');
    const results = await runReleaseChecks(windows, {
      concurrency: () => checkConcurrency({ gateway, windows }),
      extensionDebugger: () => checkExtensionDebugger({ shellRequest, createWindow, windows, demoBase }),
      nativeDialogs: () => checkNativeDialogs({ gateway, windows, shellRequest, createWindow }),
      visibleOffscreenClose: () => checkVisibleOffscreenClose({ gateway, windows, shellRequest, demoBase }),
      operationLog: () => checkOperationLogs({ execute, gateway, windows, shellRequest }),
      diagnostics: () => checkFailureDiagnostics({ gateway, shellRequest, windows }),
      closeOutcomes: () => checkCloseOutcomes({ gateway, windows, shellRequest, demoBase }),
      drafts: async () => (await checkFirstPass({ dispatch, windows })).drafts,
      gestures: () => checkGestures({ gateway, windows }),
      focusInput: () => checkFocusInput({ gateway, windows }),
      actionPopups: () => checkActionPopups({ gateway, createWindow, windows, shellRequest }),
      onePassword: () => checkOnePasswordHandoff({ host, windows, createWindow, shellRequest, execute, gateway }),
      verificationObservation: () => checkVerificationObservation({ gateway, windows, shellRequest }),
      library: () => checkBrowserLibrary({ shellRequest, createWindow, windows, demoBase, host, execute }),
      settingsNavigation: () => checkSettingsNavigation({ host, windows, createWindow, shellRequest, execute, demoBase }),
      formBatch: () => checkFormBatch({ gateway, windows }),
      sharedBrowserData: () => checkSharedBrowserData({ shellRequest, createWindow, windows, demoBase, gateway }),
      browserChrome: () => checkBrowserChrome({ host, windows, createWindow, shellRequest, execute, until }),
      browserImport: () => checkBrowserImport({ host, windows, shellRequest }),
      profileProxy: () => checkProfileProxy({ windows, createWindow, shellRequest, execute, until }),
    });
    console.log(JSON.stringify(results));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_LOGS_ONLY === '1') {
    console.log(JSON.stringify(await checkOperationLogs({ execute, gateway, windows, shellRequest })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_DIAGNOSTICS_ONLY === '1') {
    console.log(JSON.stringify(await checkFailureDiagnostics({ gateway, shellRequest, windows })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_LIBRARY_ONLY === '1') {
    console.log(JSON.stringify(await checkBrowserLibrary({ shellRequest, createWindow, windows, demoBase, host, execute })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_SHARED_BROWSER_DATA_ONLY === '1') {
    console.log(JSON.stringify(await checkSharedBrowserData({ shellRequest, createWindow, windows, demoBase, gateway })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_DIALOGS_ONLY === '1') {
    console.log(JSON.stringify(await checkNativeDialogs({ gateway, windows, shellRequest, createWindow })));
    return;
  }
  if (process.env.TASKMASTER_SMOKE_LINKS_ONLY === '1') {
    console.log(JSON.stringify(await checkForegroundLinks({ shellRequest, createWindow, windows, execute, dispatch, host })));
    return;
  }
  await until(() => execute('document.querySelectorAll(".card").length === 2'), 'two cards');
  const dimensions = await execute(`(() => {
    const card = document.querySelector('.card');
    const preview = card.querySelector('.preview').getBoundingClientRect();
    return [preview.width / preview.height, card.getBoundingClientRect().height - preview.height];
  })()`);
  assert.ok(Math.abs(dimensions[0] - 16 / 9) < 0.02);
  assert.ok(dimensions[1] < 115, 'Profile card controls use a compact lower area');
  assert.deepEqual(await execute(`[
    getComputedStyle(document.documentElement).backgroundColor,
    getComputedStyle(document.querySelector('#copyAgentSetup')).backgroundColor,
    getComputedStyle(document.querySelector('.home-actions .quiet')).backgroundColor,
    getComputedStyle(document.querySelector('.card .activity-robot')).visibility
  ]`), ['rgb(255, 255, 255)', 'rgb(16, 17, 19)', 'rgb(241, 243, 244)', 'hidden']);
  await until(() => execute('document.querySelector("#npcWebsite img")?.naturalWidth === 660'), 'bundled NPC logo loaded');
  assert.equal(await execute('document.querySelector("#npcWebsite").href'), 'https://www.npctech.site/');
  const originalOpenExternal = shell.openExternal;
  const desktopUrl = host.webContents.getURL();
  let externalUrl;
  try {
    shell.openExternal = async url => { externalUrl = url; };
    await execute('document.querySelector("#npcWebsite img").click()');
    await until(() => externalUrl, 'clicking the NPC logo opens an external URL');
    assert.equal(externalUrl, 'https://www.npctech.site/');
    assert.equal(host.webContents.getURL(), desktopUrl);
  } finally { shell.openExternal = originalOpenExternal; }
  await execute('document.querySelector(".open-card").click()');
  await until(() => execute('!document.querySelector("#focused").hidden'), 'expanded browser');
  const browserPanel = await execute('document.querySelector("#browserPanel").getBoundingClientRect().toJSON()');
  await until(() => {
    const bounds = first.view.getBounds();
    return ['x', 'y', 'width', 'height'].every(key => Math.abs(bounds[key] - browserPanel[key]) <= 1);
  }, 'native browser fills its panel');
  assert.equal(await execute('Boolean(document.querySelector("#agentSidebar"))'), false);
  await execute('document.querySelector("#minimize").click()');
  await until(() => execute('!document.querySelector("#overview").hidden'), 'returned to grid');
  const parked = [...windows.values()];
  let overlap;
  const sampleParking = () => {
    if (overlap) return;
    const { width, height } = host.getContentBounds();
    for (const entry of parked) {
      const bounds = entry.view.getBounds();
      if (bounds.width > 0 && bounds.height > 0 && bounds.x < width && bounds.y < height &&
          bounds.x + bounds.width > 0 && bounds.y + bounds.height > 0) {
        overlap = { id: entry.id, bounds, hostClient: { width, height } };
        break;
      }
    }
  };
  const checkParking = () => assert.ok(!overlap, `Parked view overlaps the visible host: ${JSON.stringify(overlap)}`);
  const previewsReady = () => execute(`Array.from(document.querySelectorAll(".card .preview img"))
    .filter(image => image.naturalWidth > 0).length === 2`);
  sampleParking();
  checkParking();
  for (const { view } of parked) view.on('bounds-changed', sampleParking);
  const parkingSampler = setInterval(sampleParking, 25);
  try {
    await until(previewsReady, 'tile previews');
    // Let the startup captures finish so these changes depend on the periodic timer.
    await sleep(400);
    await until(() => parked.every(entry => !entry.previewing), 'startup previews settled');
    const originalPreviews = parked.map(entry => entry.thumbnail);
    await Promise.all(parked.map(({ view }) => view.webContents.executeJavaScript(`(() => {
      const marker = document.createElement('div');
      marker.id = 'taskmaster-parked-preview-marker';
      marker.setAttribute('aria-hidden', 'true');
      Object.assign(marker.style, { position: 'fixed', inset: '0', zIndex: '2147483647',
        pointerEvents: 'none', background: '#d020d0' });
      document.body.append(marker);
    })()`)));
    const markedAt = performance.now();
    await until(() => parked.every((entry, index) => entry.thumbnail !== originalPreviews[index] &&
      showsParkedPreviewMarker(entry.thumbnail)), 'both parked previews update after their documents change');
    // The overview refresh timer ticks every 2200 ms.
    await sleep(Math.max(0, 4600 - (performance.now() - markedAt)));
    sampleParking();
    checkParking();
    assert.ok(await execute('!document.querySelector("#overview").hidden'), 'overview should remain open');
    await until(previewsReady, 'tile previews after two overview refresh intervals');
  } catch (error) {
    console.error('Tile preview diagnostics', await execute(`Array.from(document.querySelectorAll(".card"))
      .map(card => { const img = card.querySelector(".preview img"); return {srcLength:img?.getAttribute("src")?.length,naturalWidth:img?.naturalWidth,complete:img?.complete}; })`),
    await Promise.all([...windows.values()].map(async ({ view, engine, thumbnail }) => ({
      bounds: view.getBounds(), visible: view.getVisible(), thumbnail: thumbnail?.length, raw: (await engine.preview()).length
    }))));
    throw error;
  } finally {
    clearInterval(parkingSampler);
    for (const { view } of parked) view.removeListener('bounds-changed', sampleParking);
    await Promise.all(parked.map(({ view }) => view.webContents.isDestroyed() ? undefined :
      view.webContents.executeJavaScript("document.querySelector('#taskmaster-parked-preview-marker')?.remove()")));
  }
  if (process.env.TASKMASTER_SMOKE_SCREENSHOT) {
    await until(() => parked.every(entry => !showsParkedPreviewMarker(entry.thumbnail)), 'unmarked tile previews');
    await execute('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await writeFile(process.env.TASKMASTER_SMOKE_SCREENSHOT, (await host.webContents.capturePage()).toPNG());
  }
  const original = await dispatch('observe', { id: first.id, metrics: true });
  const unchanged = await dispatch('observe', { id: first.id, since: original.cacheKey });
  assert.equal(unchanged.mode, 'unchanged');
  const candidates = original.elements.filter(element => element.name === '下载');
  assert.equal(candidates.length, 3, JSON.stringify(original));
  assert.equal(candidates.filter(element => /11 月销售报表/.test(element.context)).length, 1, JSON.stringify(candidates));
  const selected = await dispatch('find', { id: first.id, query: '下载 11 月销售报表', role: 'button', limit: 1 });
  assert.match(selected.elements[0].context, /11 月销售报表/);
  const extracted = await dispatch('extract', { id: first.id, selector: 'tbody tr', revision: selected.revision,
    fields: { month: { selector: 'th', type: 'text' }, button: { selector: 'button', type: 'boolean' } } });
  assert.deepEqual(extracted.rows.map(row => row.month), ['10 月销售报表', '11 月销售报表', '12 月销售报表']);
  assert.ok(extracted.rows.every(row => row.button));
  const extraction = { id: first.id, selector: 'tbody tr', revision: selected.revision,
    fields: { month: { selector: 'th', type: 'text' } }, limit: 1 };
  const firstRows = await dispatch('extract', extraction);
  const nextRows = await dispatch('extract', { ...extraction, offset: firstRows.next, limit: 2 });
  assert.deepEqual(nextRows.rows.map(row => row.month), ['11 月销售报表', '12 月销售报表']);
  assert.equal(nextRows.next, null);
  await first.view.webContents.executeJavaScript(`setTimeout(() => {
    const signal = document.createElement('strong'); signal.id = 'ready-for-agent'; signal.textContent = 'Ready';
    document.querySelector('main').append(signal);
  }, 100); void 0`);
  const reactive = await dispatch('wait', { id: first.id, condition: { selector: '#ready-for-agent' }, timeoutMs: 950 });
  assert.equal(reactive.verified, true, JSON.stringify(reactive));
  assert.equal(first.engine.signals.ready, true);
  await execute('document.querySelector(".open-card").click()');
  await until(() => first.engine.presented === true && !host.isDestroyed(), 'native view for crop');
  const cropTarget = await dispatch('find', { id: first.id, query: '下载 11 月销售报表', role: 'button', limit: 1 });
  const crop = await dispatch('capture', { id: first.id, ref: cropTarget.elements[0].ref,
    revision: cropTarget.revision, maxWidth: 200, maxBytes: 24000 });
  assert.equal(crop.mimeType, 'image/jpeg');
  assert.ok(crop.width <= 200 && crop.bytes <= 24000 && crop.bytes >= 50);
  await dispatch('feed', { id: first.id, mode: 'start', prefix: '/sample/feed' });
  await first.view.webContents.executeJavaScript('fetch("/sample/feed").then(response => response.json())');
  const liveFeed = await until(async () => {
    const result = await dispatch('feed', { id: first.id, mode: 'read', limit: 2 });
    return JSON.stringify(result).includes('11 月公开样本') ? result : null;
  }, 'capturing page-requested JSON', 2800);
  await dispatch('feed', { id: first.id, mode: 'stop' });
  await execute('document.querySelector("#minimize").click()');
  await until(() => execute('!document.querySelector("#overview").hidden'), 'grid before Agent download');
  await first.view.webContents.executeJavaScript(`(() => {
    const control = document.createElement('button');
    const result = document.createElement('p');
    control.textContent = '核对状态';
    result.setAttribute('role', 'status');
    window.nativeActions = 0;
    control.addEventListener('click', event => {
      if (event.isTrusted) window.nativeActions += 1;
      result.textContent = '动作证据 ' + window.nativeActions + ' 完毕';
    });
    document.querySelector('main').append(control, result);
  })()`);
  const quick = [];
  for (let index = 1; index <= 12; index += 1) {
    const hit = await dispatch('find', { id: first.id, query: '核对状态', role: 'button', limit: 1 });
    const args = { id: first.id, type: 'click', ref: hit.elements[0].ref, revision: hit.revision,
      operationId: 'smoke-action-' + index, waitFor: { text: '动作证据 ' + index + ' 完毕' } };
    const response = await dispatch('act', args);
    assert.equal(response.verified, true, JSON.stringify(response));
    quick.push({ find: hit.elapsedMs, act: response.elapsedMs });
    if (index === 3) {
      const replay = await dispatch('act', args);
      assert.equal(replay.replayed, true);
      const conflict = await dispatch('act', { ...args, type: 'scroll' });
      assert.equal(conflict.code, 'operation_id_conflict');
    }
  }
  assert.equal(await first.view.webContents.executeJavaScript('window.nativeActions'), 12);
  const percentile = (field, fraction) => quick.map(item => item[field]).sort((a, b) => a - b)[Math.ceil(quick.length * fraction) - 1];
  await first.view.webContents.executeJavaScript(`document.querySelector('[data-month="11"]').addEventListener('click',
    event => { window.agentClickTrust = event.isTrusted; }, { once: true }); void 0`);
  const downloadTarget = await dispatch('find', { id: first.id, query: '下载 11 月销售报表', role: 'button', limit: 1 });
  const downloadClient = makeClient(gateway.endpointFile);
  const downloaded = await downloadClient.send('act', { id: first.id, type: 'click', ref: downloadTarget.elements[0].ref,
    revision: downloadTarget.revision, receiptOnly: true,
    waitFor: { download: 'sales-11.csv', timeoutMs: 2500 } }).finally(() => downloadClient.close());
  assert.equal(downloaded.verified, true, JSON.stringify(downloaded));
  assert.equal(await first.view.webContents.executeJavaScript('window.agentClickTrust'), true);
  await until(() => first.download, 'verified download');
  assert.equal(downloaded.download.name, 'sales-11.csv');
  assert.ok(path.isAbsolute(downloaded.download.path), JSON.stringify(downloaded.download));
  assert.equal(downloaded.download.path, first.download.path);
  const downloadedFile = await readFile(downloaded.download.path);
  assert.equal(downloaded.download.bytes, downloadedFile.length);
  assert.match(downloadedFile.toString('utf8'), /11,Online,88000/);

   const program = path.join(__dirname, '..', 'tools', 'taskmaster.cjs');
  const { stdout } = await promisify(execFile)(process.execPath, [program, '--agent', '验收 Agent', 'observe', second.id], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TASKMASTER_ENDPOINT_FILE: gateway.endpointFile }
  });
  assert.match(stdout, /11 月销售报表/);
  const monitor = await shellRequest('agentConnections', {});
  assert.ok(monitor.some(event => event.name === '验收 Agent' && event.phase === 'completed' && event.profileName === '隔离测试资料'));
  await execute('document.querySelector("#overviewLink").click()');
  await until(() => execute('!document.querySelector("#overview").hidden'), 'homepage for Agent setup');
  await execute('document.querySelector("#connectAgentLink").click()');
  await until(() => execute('!document.querySelector("#agentGuidePanel").hidden && !document.querySelector("dialog:modal")'), 'dedicated MCP guide');
  await execute('document.querySelector("#settingsBack").click()');
  if (app.isPackaged) {
    const connection = await shellRequest('agentConnection', { name: '验收 Agent' });
    assert.equal(connection.available, true);
    assert.equal(connection.spec.command, process.execPath);
    assert.deepEqual(connection.spec.args.slice(1), ['mcp']);
    const writeClipboard = clipboard.writeText;
    let copied;
    try {
      clipboard.writeText = value => { copied = value; };
      await execute('document.querySelector("#copyAgentSetup").click()');
      const prompt = await until(() => copied, 'setup message is copied');
      assert.match(prompt, /实际调用 browser_profiles/);
      const config = JSON.parse(prompt.match(/```json\n([\s\S]+?)\n```/)[1]);
      assert.deepEqual(config, { mcpServers: { taskmaster: connection.spec } });
      copied = undefined;
      await execute('document.querySelector("#connectAgentLink").click()');
      await execute('document.querySelector("#copyAgentMcp").click()');
      await until(() => copied, 'manual setup copies only the MCP JSON');
      assert.deepEqual(JSON.parse(copied), config);
      await execute('document.querySelector("#settingsBack").click()');

      const { command, args, env } = config.mcpServers.taskmaster;
      const profileResult = await new Promise((resolve, reject) => {
        const child = execFile(command, args, { windowsHide: true, timeout: 12000,
          env: { ...process.env, ...env, TASKMASTER_ENDPOINT_FILE: gateway.endpointFile } },
        (error, output) => error ? reject(error) : resolve(output));
        const requests = [
          { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          { method: 'notifications/initialized' },
          { id: 2, method: 'tools/call', params: { name: 'browser_profiles', arguments: {} } },
        ];
        child.stdin.end(requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n');
      });
      const reply = profileResult.trim().split('\n').map(JSON.parse).find(message => message.id === 2);
      assert.ok(!reply.result?.isError, JSON.stringify(reply));
      assert.ok(JSON.parse(reply.result.content[0].text).profiles.some(profile => profile.id === secondProfile.id));
    } finally { clipboard.writeText = writeClipboard; }
  }

  assert.ok(await execute('document.querySelector("#copyAgentSetup").getBoundingClientRect().height > 0 && !document.querySelector("#agentSidebar")'));
  const secondHit = await dispatch('find', { id: second.id, query: '下载 12 月销售报表', role: 'button', limit: 1 });
  const secondDownload = await dispatch('act', { id: second.id, type: 'click', ref: secondHit.elements[0].ref,
    revision: secondHit.revision, waitFor: { download: 'sales-12.csv', timeoutMs: 2500 } });
  assert.equal(secondDownload.verified, true, JSON.stringify(secondDownload));

   const project = { background: true, customLogic: true, purpose: '核对演示报表',
    range: '本地演示页面', stop: '读取前十个控件即停止', output: '返回控件名称和角色', recovery: '优先读取断点中的控件' };
  const jobFile = path.join(app.getPath('userData'), 'smoke-job.mjs');
  const guide = require('../tools/mcp-guides.cjs').mcpGuides('full').resources.get('taskmaster://docs/job-contract').text;
  const template = guide.match(/```js\n([\s\S]*?)\n```/)[1];
  await writeFile(jobFile, template);
  await assert.rejects(dispatch('submitJob', { id: first.id, filename: jobFile, project }));
  const request = await dispatch('requestCollection', { id: first.id, reason: '需要采集多页样本' });
  assert.equal(request.requested, true);
  assert.match(request.instruction, /默认资料.*批量采集/);
  assert.equal(first.collectionEnabled, false);
  const waitingForCollection = dispatch('waitCollection', { id: first.id, after: request.after, timeoutMs: 3000 });
  await execute(`document.querySelector('#grid [data-window-id="${first.id}"] .mode-link').click();
    document.querySelector('#profileModeChoices input[value="collection"]').click();
    document.querySelector('#profileModeForm').requestSubmit()`);
  await until(() => first.collectionEnabled, 'manual profile collection mode');
  await execute('document.querySelector("#settingsBack").click()');
  assert.equal((await waitingForCollection).ready, true);
  assert.equal(windows.get(second.id).collectionEnabled, false);
  assert.equal(first.batchEnabled, true);
  assert.equal(windows.get(second.id).batchEnabled, false);
  await assert.rejects(dispatch('submitJob', { id: second.id, filename: jobFile, project }));
  const job = await dispatch('submitJob', { id: first.id, filename: jobFile, project });
  const settled = await dispatch('waitJob', { jobId: job.id, timeoutMs: 17000 });
  assert.equal(settled.ready, true);
  const completed = settled.job;
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  const part = await dispatch('jobResult', { jobId: job.id, limit: 8 });
  const last = await dispatch('jobResult', { jobId: job.id, offset: part.next });
  assert.equal(last.done, true);
  assert.deepEqual(JSON.parse(part.text + last.text), JSON.parse(await readFile(completed.resultFile, 'utf8')));
  const scripts = await dispatch('scriptVersions', { id: first.id });
  assert.ok(scripts.workflows.some(workflow => workflow.versions.some(version => version.jobId === job.id)));
  const resumableFile = path.join(app.getPath('userData'), 'smoke-resumable.mjs');
  await writeFile(resumableFile, `export async function run({checkpoint,recovered}) {
    if (recovered) return {next:recovered.next}; await checkpoint({next:24}); await new Promise(() => {});
  }`);
  const resumable = await dispatch('submitJob', { id: first.id, filename: resumableFile,
    project: { ...project, purpose: '验证后继续采集测试' } });
  await until(async () => (await dispatch('jobs', { id: first.id })).find(item => item.id === resumable.id)?.hasCheckpoint,
    'checkpoint before verification');
  const activeCard = `.card[data-window-id="${first.id}"][data-collecting]`;
  await until(() => execute(`Boolean(document.querySelector('${activeCard}'))`), 'collection active on Profile card');
  const checkActivity = async (selector, glowSelector) => {
    const effects = await execute(`(() => {
      const track = document.querySelector('${selector} .robot-track');
      const walk = track.getAnimations()[0];
      let roundTrip = false;
      if (walk) {
        const elapsed = walk.currentTime;
        const duration = walk.effect.getTiming().duration;
        const position = time => {
          walk.currentTime = time;
          return track.getBoundingClientRect().left;
        };
        walk.pause();
        const left = position(0);
        const right = position(duration);
        roundTrip = right - left > track.offsetWidth * 0.8 && Math.abs(position(duration * 2) - left) <= 1;
        walk.currentTime = elapsed;
        walk.play();
      }
      return {
        robot: getComputedStyle(track).visibility,
        pointer: getComputedStyle(track).pointerEvents,
        walk: getComputedStyle(track).animationName,
        breath: getComputedStyle(document.querySelector('${glowSelector}'), '::before').animationName,
        roundTrip,
        motion: matchMedia('(prefers-reduced-motion: no-preference)').matches
      };
    })()`);
    assert.deepEqual([effects.robot, effects.pointer], ['visible', 'none']);
    assert.deepEqual([effects.walk, effects.breath], effects.motion ? ['robot-walk', 'active-glow'] : ['none', 'none']);
    assert.equal(effects.roundTrip, effects.motion);
  };
  await checkActivity(activeCard, activeCard + ' .card-edge');
  if (process.env.TASKMASTER_SMOKE_ACTIVITY_SCREENSHOT) {
    await execute('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await writeFile(process.env.TASKMASTER_SMOKE_ACTIVITY_SCREENSHOT, (await host.webContents.capturePage()).toPNG());
  }
  await execute(`document.querySelector('${activeCard} .open-card').click()`);
  await until(() => execute(`Boolean(document.querySelector('#focused[data-activity="collection"]:not([hidden])'))`),
    'collection active in the expanded browser');
  await checkActivity('#focused', '#focused');
  assert.ok(await execute('document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight'),
    'full-window activity effects do not add scrollbars');
  if (process.env.TASKMASTER_SMOKE_FOCUSED_SCREENSHOT) {
    await execute('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await writeFile(process.env.TASKMASTER_SMOKE_FOCUSED_SCREENSHOT, (await host.webContents.capturePage()).toPNG());
  }
  const gate = await dispatch('requestVerification', { id: first.id, reason: '需要人工验证', jobId: resumable.id });
  const resumed = dispatch('waitHandoff', { id: first.id, after: gate.after, timeoutMs: 3500 });
  await shellRequest('manual', { id: first.id });
  assert.equal((await resumed).resumedJobId, resumable.id);
  const recovered = await until(async () => (await dispatch('jobs', { id: first.id }))
    .find(item => item.id === resumable.id && item.status === 'completed'), 'job runs again after handback');
  assert.deepEqual(JSON.parse(await readFile(recovered.resultFile, 'utf8')), { next: 24 });
  await execute('document.querySelector("#minimize").click()');
  await until(() => execute('!document.querySelector("#overview").hidden'), 'overview after ongoing-job checks');
  const readCrawl = async (project) => {
    const record = await dispatch('crawl', { id: first.id, project });
    const final = await until(async () => {
      const found = (await dispatch('jobs', { id: first.id })).find(item => item.id === record.id);
      if (['completed', 'failed'].includes(found?.status)) return found;
    }, 'crawler finished', 13000);
    assert.equal(final.status, 'completed', JSON.stringify(final));
    const result = await dispatch('crawlRows', { id: first.id, jobId: record.id });
    assert.equal(result.rows.length, project.seeds.length, JSON.stringify(result));
    return result.rows;
  };
  await assert.rejects(dispatch('crawl', { id: second.id, project: { seeds: [demoBase] } }));
  const httpRows = await readCrawl({ seeds: [new URL('sample/feed', demoBase).href], render: 'http' });
  assert.match(JSON.stringify(httpRows[0]), /11 月公开样本/);
  const jsSeeds = Array.from({ length: 6 }, (_, index) => new URL('sample/rendered?row=' + index, demoBase).href);
  const browserCrawlStart = performance.now();
  const browserRows = await readCrawl({ seeds: jsSeeds, render: 'browser', concurrency: 3, readySelector: '#generated' });
  const browserCrawlMs = Math.round(performance.now() - browserCrawlStart);
  for (const index of jsSeeds.keys()) {
    assert.ok(browserRows.some(row => JSON.stringify(row).includes('Chromium 生成记录 ' + index)));
  }
  assert.equal(demoStats.crawlerMediaRequests, 0);
  host.hide();
  const quiet = await dispatch('open', { url: demoBase, newProfile: '静默实控测试' });
  assert.equal(quiet.offscreen, true);
  assert.equal((await dispatch('service')).visible, false);
  const quietFind = await dispatch('find', { id: quiet.id, query: '下载 10 月销售报表', role: 'button', limit: 1 });
  const silentReceipt = await dispatch('act', { id: quiet.id, type: 'click', ref: quietFind.elements[0].ref,
    revision: quietFind.revision, waitFor: { download: 'sales-10.csv', timeoutMs: 2500 } });
  assert.equal(silentReceipt.verified, true, JSON.stringify(silentReceipt));
  assert.equal(host.isVisible(), false);
  host.showInactive();
  await execute(`document.querySelector('[data-window-id="${quiet.id}"] .open-card').click()`);
  await until(() => execute('document.querySelector("#browserPanel .surface-frame")?.naturalWidth > 0'), 'offscreen pixels in the visible browser panel');
  assert.equal(await execute('document.querySelector("#manual").hidden'), true);
  await checkVisibleBrowserInput(host, windows.get(quiet.id).view.webContents, execute);
  const verification = await dispatch('requestVerification', { id: quiet.id, reason: '需要人工验证' });
  await assert.rejects(dispatch('close', { id: quiet.id }), /人工验证/);
  await until(() => execute(`document.querySelector('[data-window-id="${quiet.id}"] .preview-verification')?.textContent === '需要人工验证'`),
    'red verification overlay');
  await until(() => execute('!document.querySelector("#verificationNotice").hidden && ' +
    'document.querySelector("#manual").textContent === "验证完成，继续"'), 'verification prompt above the page');
  const handoff = dispatch('waitHandoff', { id: quiet.id, after: verification.after, timeoutMs: 2000 });
  await execute('document.querySelector("#manual").click()');
  const returned = await handoff;
  assert.deepEqual([returned.ready, returned.after], [true, verification.after + 1]);
  await checkProfileWorkspaces({ execute, shellRequest, windows, dispatch, first, demoBase });
  const addressNavigation = await checkAddressNavigation({ execute, shellRequest, createWindow, windows, dispatch });
  const realtimeOutcomes = await checkRealtimeOutcomes({ dispatch, windows, shellRequest });
  const firstPass = await checkFirstPass({ dispatch, windows, shellRequest });
  const library = await checkBrowserLibrary({ shellRequest, createWindow, windows, demoBase, host, execute });
  const linkNavigation = await checkForegroundLinks({ shellRequest, createWindow, windows, execute, dispatch, host });
  await execute('document.querySelector("#overviewLink").click()');
  const leftover = path.join(path.dirname(completed.resultFile), 'job.json.tmp');
  await writeFile(leftover, 'temporary fixture');
  const cleanup = await shellRequest('cleanup', {});
  assert.ok(cleanup.temporary >= 1);
  await assert.rejects(access(leftover), { code: 'ENOENT' });
  await access(completed.resultFile);
  const clearedOutputs = await shellRequest('cleanup', { includeResults: true });
  assert.ok(clearedOutputs.outputs >= 2);
  await access(jobFile);
  await assert.rejects(access(completed.resultFile), { code: 'ENOENT' });
  const bulkClose = await checkBulkClose({ execute, shellRequest, windows, dispatch, createWindow, demoBase });
  const taskReclamation = await checkTaskReclamation({ execute, shellRequest, windows, createWindow, demoBase, gateway, project });
  const actionPopups = await checkActionPopups({ gateway, windows, createWindow, shellRequest });
  const nativeDialogs = await checkNativeDialogs({ gateway, windows, shellRequest, createWindow });
  const gestures = await checkGestures({ gateway, windows });
  const visibleOffscreenClose = await checkVisibleOffscreenClose({ gateway, windows, shellRequest, demoBase });
  const operationLog = await checkOperationLogs({ execute, gateway, windows, shellRequest });
  const diagnostics = await checkFailureDiagnostics({ gateway, shellRequest, windows });
  const closeOutcomes = await checkCloseOutcomes({ gateway, windows, shellRequest, demoBase });
  console.log(JSON.stringify({
    chromium: process.versions.chrome, desktopWindows: 2, sameLabelControls: candidates.length,
    snapshotMode: unchanged.mode, validatedDownloads: 2,
    backgroundScope: 'manual-per-profile', jobStatus: completed.status, quietTrustedClick: true, directPageInput: true,
    scriptVersions: true, handoffNotification: true, automaticCheckpointResume: true, agentMonitoring: true,
    profileWorkspaces: true, addressNavigation, mcpHomepage: true, realtimeOutcomes, firstPass, library, linkNavigation, cleanup,
    bulkClose, taskReclamation, actionPopups, nativeDialogs, gestures, visibleOffscreenClose, operationLog, diagnostics, closeOutcomes,
    snapshotBackend: original.source, rawAxBytes: original.metrics.rawAxBytes,
    compactSnapshotBytes: original.metrics.payloadBytes,
    unchangedSnapshotBytes: Buffer.byteLength(JSON.stringify(unchanged)), compactSnapshotMs: original.elapsedMs,
    candidateBytes: Buffer.byteLength(JSON.stringify(selected)),
    scopedCropBytes: crop.bytes, eventWaitMs: reactive.elapsedMs, parkedViewsStayedOffscreen: true,
    trustedParkedClick: true, crawlPaths: ['http', 'chromium'],
    observedJsonBytes: Buffer.byteLength(JSON.stringify(liveFeed)), browserCrawler: {
      rows: browserRows.length, elapsedMs: browserCrawlMs, unwantedImageRequests: demoStats.crawlerMediaRequests
    },
    shortActions: { count: quick.length, correct: 12, findP95Ms: percentile('find', 0.95),
      actP50Ms: percentile('act', 0.5), actP95Ms: percentile('act', 0.95) }
  }));
}
module.exports = { smoke };
