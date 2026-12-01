const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createServer } = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');
const path = require('node:path');
const { app } = require('electron');

async function until(callback, label, timeout = 7500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await sleep(70);
  }
  throw Error('Timed out · ' + label);
}
async function smoke({ host, windows, dispatch, createWindow, shellRequest, demoBase, gateway }) {
  const first = windows.values().next().value;
  const second = await createWindow({ url: demoBase });
  const execute = expression => host.webContents.executeJavaScript(expression);
  await until(() => execute('document.querySelectorAll(".card").length === 2'), 'two cards');
  await execute('document.querySelector(".open-card").click()');
  await until(() => execute('!document.querySelector("#focused").hidden'), 'expanded browser');
  await until(() => first.view.getBounds().x === 0 && first.view.getBounds().y > 90, 'native browser bounds');
  await execute('document.querySelector("#minimize").click()');
  await until(() => execute('!document.querySelector("#overview").hidden'), 'returned to grid');
  try {
    await until(() => execute(`Array.from(document.querySelectorAll(".card .preview img"))
      .filter(image => image.naturalWidth > 0).length === 2`), 'tile previews');
  } catch (error) {
    console.error('Tile preview diagnostics', await execute(`Array.from(document.querySelectorAll(".card"))
      .map(card => { const img = card.querySelector(".preview img"); return {srcLength:img?.getAttribute("src")?.length,naturalWidth:img?.naturalWidth,complete:img?.complete}; })`),
    await Promise.all([...windows.values()].map(async ({ view, engine, thumbnail }) => ({
      bounds: view.getBounds(), visible: view.getVisible(), thumbnail: thumbnail?.length, raw: (await engine.preview()).length
    }))));
    throw error;
  }
  if (process.env.TASKMASTER_SMOKE_SCREENSHOT) {
    await execute('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await writeFile(process.env.TASKMASTER_SMOKE_SCREENSHOT, (await host.webContents.capturePage()).toPNG());
  }
  const original = await dispatch('observe', { id: first.id, metrics: true });
  const unchanged = await dispatch('observe', { id: first.id, since: original.cacheKey });
  assert.equal(unchanged.mode, 'unchanged');
  const candidates = original.elements.filter(element => element.name === '下载');
  assert.equal(candidates.length, 3, JSON.stringify(original));
  assert.equal(candidates.filter(element => /11 月销售报表/.test(element.context)).length, 1, JSON.stringify(candidates));
  let reply = await shellRequest('agent', { id: first.id, task: '下载 11 月销售报表' });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.performance.firstActionMs >= 0, true);
  assert.equal(reply.performance.turns, 2);
  const localInteraction = reply.performance;
  await until(() => first.download, 'verified download');
  assert.match(first.download.name, /sales-11\.csv$/);
  assert.match(await readFile(first.download.path, 'utf8'), /11,Online,88000/);
  const program = path.join(__dirname, '..', 'tools', 'taskmaster.cjs');
  const { stdout } = await promisify(execFile)(process.execPath, [program, 'observe', second.id], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TASKMASTER_ENDPOINT_FILE: gateway.endpointFile }
  });
  assert.match(stdout, /11 月销售报表/);

  let modelRequests = 0;
  const fake = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const snapshot = JSON.parse(payload.messages.at(-1).content).snapshot;
    modelRequests += 1;
    const button = snapshot.elements.find(element => element.name === '下载' && /12 月销售报表/.test(element.context));
    const content = modelRequests === 1
      ? { action: 'click', ref: button.ref, waitFor: { text: '已请求 12 月销售报表' } }
      : { action: 'finish', message: '已下载 12 月销售报表' };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 123 } }));
  });
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  try {
    await shellRequest('saveSettings', { endpoint: `http://127.0.0.1:${fake.address().port}/v1`, model: 'desktop-smoke' });
    reply = await shellRequest('agent', { id: second.id, task: '下载 12 月销售报表' });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.performance.tokens, 246);
    await until(() => windows.get(second.id).download, 'model-controlled download');
    assert.match(windows.get(second.id).download.name, /sales-12\.csv$/);
  } finally { fake.close(); }

  const project = { background: true, customLogic: true, purpose: '核对演示报表',
    range: '本地演示页面', stop: '记下窗口标题即停止', output: '保存核对结果', recovery: '按上一结果继续' };
  const jobFile = path.join(app.getPath('userData'), 'smoke-job.mjs');
  await writeFile(jobFile, 'export async function run({observe, checkpoint}) { const snap = await observe(); await checkpoint({title:snap.title}); return {title:snap.title}; }');
  await assert.rejects(dispatch('submitJob', { id: first.id, filename: jobFile, project }));
  await execute('document.querySelector(".card footer button").click()');
  await until(() => first.batchEnabled, 'manual per-window toggle');
  assert.equal(windows.get(second.id).batchEnabled, false);
  await assert.rejects(dispatch('submitJob', { id: second.id, filename: jobFile, project }));
  const job = await dispatch('submitJob', { id: first.id, filename: jobFile, project });
  const completed = await until(async () => {
    const found = (await dispatch('jobs', { id: first.id })).find(item => (item.id || item.jobId) === (job.id || job.jobId));
    if (['completed', 'failed'].includes(found?.status)) return found;
  }, 'sandboxed background job', 17000);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  console.log(JSON.stringify({
    chromium: process.versions.chrome, desktopWindows: 2, sameLabelControls: candidates.length,
    snapshotMode: unchanged.mode, validatedDownloads: 2, mockedModelRequests: modelRequests,
    backgroundScope: 'manual-per-window', jobStatus: completed.status,
    snapshotBackend: original.source, rawAxBytes: original.metrics.rawAxBytes,
    compactSnapshotBytes: original.metrics.payloadBytes,
    unchangedSnapshotBytes: Buffer.byteLength(JSON.stringify(unchanged)), compactSnapshotMs: original.elapsedMs,
    localInteraction
  }));
}
module.exports = { smoke };
