'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { JobManager } = require('../src/jobs.cjs');
const { CrawlManager } = require('../src/crawl.cjs');

const project = {
  background: true,
  customLogic: true,
  purpose: 'Export requested rows',
  range: 'The selected workspace',
  stop: 'After the stored rows are returned',
  output: 'Write the JSON result',
  recovery: 'Skip the recorded cursor',
};

async function fixture(t, engine, options) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-jobs-'));
  const filename = path.join(directory, 'input.mjs');
  const root = path.join(directory, 'jobs');
  const windows = { a: { batchEnabled: false, engine }, b: { batchEnabled: false, engine } };
  const create = () => new JobManager({ root, getWindow: (id) => windows[id], ...options });
  const jobs = create();
  t.after(async () => {
    await jobs.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { filename, root, windows, jobs, create };
}

async function until(predicate) {
  for (let index = 0; index < 500; index += 1) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  assert.fail('Job did not reach the expected state');
}

test('requires manual authorization in the exact window before accepting a script', async (t) => {
  const { jobs, windows, filename } = await fixture(t, { observe() {}, act() {} });
  windows.a.batchEnabled = true;
  await assert.rejects(jobs.submit({ id: 'b', filename, project }), /批量采集/);
  await assert.rejects(jobs.submit({ id: 'a', filename, project: { background: true } }), /自定义逻辑/);
  await assert.rejects(jobs.submit({ id: 'a', filename: '//foreign/remote.mjs', project }), /本机/);
  assert.deepEqual(jobs.list(), []);
});

test('persists a result and lets accepted work finish when the window turns off authorization', async (t) => {
  const actions = [];
  const { jobs, windows, filename } = await fixture(t, {
    observe: async () => ({ ref: 'r7', revision: 1 }),
    act: async (action) => { actions.push(action); return { clicked: action.ref }; },
  });
  const save = jobs.save.bind(jobs);
  const release = Promise.withResolvers();
  let savingCompletion = false;
  jobs.save = async (record) => {
    if (record.status === 'completed') {
      savingCompletion = true;
      await release.promise;
    }
    return save(record);
  };
  await fs.writeFile(filename, `
    export async function run({ observe, act, checkpoint, progress }) {
      const { ref, revision } = await observe();
      const receipt = await act({ type: 'click', ref, revision });
      await checkpoint({ receipt });
      await progress({ done: 1 });
      return { receipt, process: typeof process, require: typeof require };
    }
  `);
  windows.a.batchEnabled = true;
  const job = await jobs.submit({ id: 'a', filename, project });
  windows.a.batchEnabled = false;
  try {
    await until(() => savingCompletion);
    assert.equal(jobs.list()[0].status, 'running');
    assert.equal(jobs.owns('a'), true);
  } finally {
    release.resolve();
  }
  const finished = await until(() => jobs.list()[0]?.status !== 'running' && jobs.list()[0]);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.hasCheckpoint, true);
  assert.equal(jobs.records.get(finished.id).checkpoint, null);
  assert.deepEqual(finished.progress, { done: 1 });
  assert.deepEqual(actions, [{ type: 'click', ref: 'r7', revision: 1 }]);
  assert.deepEqual(JSON.parse(await fs.readFile(finished.resultFile)), {
    receipt: { clicked: 'r7' },
    process: 'undefined',
    require: 'undefined',
  });
  assert.equal(jobs.owns('a'), false);
  assert.deepEqual(jobs.list('b'), []);
  await assert.rejects(jobs.submit({ id: 'a', filename, project }), /批量采集/);
  assert.equal(job.id, finished.id);
});

test('resumes the accepted script from a durable checkpoint in its original window', async (t) => {
  const { jobs, windows, filename, create } = await fixture(t, { observe() {}, act() {} });
  await fs.writeFile(filename, `
    export async function run({ checkpoint, recovered }) {
      if (recovered) return { next: recovered.next };
      await checkpoint({ next: 71 });
      await new Promise(() => {});
    }
  `);
  windows.a.profileId = 'original';
  windows.b.profileId = 'original';
  windows.a.batchEnabled = true;
  windows.b.batchEnabled = true;
  const first = await jobs.submit({ id: 'a', filename, project });
  await until(() => jobs.list()[0].hasCheckpoint);
  assert.equal(jobs.owns('a'), true);
  await assert.rejects(jobs.submit({ id: 'a', filename, project }), /已有后台任务/);
  await jobs.close();
  const replacement = create();
  t.after(() => replacement.close());
  assert.equal(replacement.list()[0].status, 'interrupted');
  windows.a.batchEnabled = false;
  windows.b.batchEnabled = false;
  await assert.rejects(replacement.resume({ id: 'b', jobId: first.id }, { priorApproval: true }), /找不到此窗口/);
  await assert.rejects(replacement.resume({ id: 'a', jobId: first.id }), /批量采集/);
  await assert.rejects(replacement.submit({ id: 'a', filename, project, priorApproval: true }), /批量采集/);
  await assert.rejects(replacement.rerunScript({ id: 'a', jobId: first.id, priorApproval: true }), /批量采集/);
  windows.a.profileId = 'foreign';
  await assert.rejects(replacement.resume({ id: 'a', jobId: first.id }, { priorApproval: true }), /原 Profile/);
  windows.a.profileId = 'original';
  windows.a.handoff = { verification: {} };
  await assert.rejects(replacement.resume({ id: 'a', jobId: first.id }, { priorApproval: true }), /人工验证/);
  delete windows.a.handoff;
  const snapshot = replacement.scriptFile(first.id);
  const acceptedScript = await fs.readFile(snapshot);
  await fs.writeFile(snapshot, 'export async function run() { return "changed"; }');
  await assert.rejects(replacement.resume({ id: 'a', jobId: first.id }, { priorApproval: true }), /脚本版本/);
  await fs.writeFile(snapshot, acceptedScript);
  await replacement.resume({ id: 'a', jobId: first.id }, { priorApproval: true });
  assert.equal(windows.a.batchEnabled, false);
  const done = await until(() => replacement.list()[0].status !== 'running' && replacement.list()[0]);
  assert.equal(done.status, 'completed', done.error);
  assert.deepEqual(JSON.parse(await fs.readFile(done.resultFile)), { next: 71 });
  await assert.rejects(replacement.cancel(first.id), /已结束/);
});

test('cancels an active or concurrently resuming MJS task without reopening its checkpoint after restart', async (t) => {
  const transitions = [];
  const { jobs, windows, filename, create } = await fixture(t, { observe() {}, act() {} }, {
    onChange: record => transitions.push(record.status),
  });
  windows.a.batchEnabled = true;
  await fs.writeFile(filename, `
    export async function run({ checkpoint }) {
      await checkpoint({ row: 3 });
      await new Promise(() => {});
    }
  `);
  const active = await jobs.submit({ id: 'a', filename, project });
  await until(() => jobs.list()[0]?.hasCheckpoint);
  const [first, repeated] = await Promise.all([jobs.cancel(active.id), jobs.cancel(active.id)]);
  assert.equal(first.status, 'cancelled');
  assert.equal(first.hasCheckpoint, true);
  assert.deepEqual(repeated, first);
  assert.deepEqual([...new Set(transitions)], ['running', 'cancelled']);
  assert.equal(jobs.owns('a'), false);

  const paused = await jobs.submit({ id: 'a', filename, project });
  await until(() => jobs.list().find(record => record.id === paused.id)?.hasCheckpoint);
  assert.equal((await jobs.stop(paused.id)).status, 'stopped');
  const resuming = jobs.resume({ id: 'a', jobId: paused.id });
  const cancelling = jobs.cancel(paused.id);
  await resuming;
  assert.equal((await cancelling).status, 'cancelled');
  await assert.rejects(jobs.cancel('missing'), /找不到/);

  await jobs.close();
  const restored = create();
  t.after(() => restored.close());
  assert.deepEqual(restored.list().map(record => record.status), ['cancelled', 'cancelled']);
  assert.deepEqual(restored.scriptVersions('a').workflows, []);
  await assert.rejects(fs.access(restored.scriptFile(paused.id)), { code: 'ENOENT' });
  await assert.rejects(restored.resume({ id: 'a', jobId: paused.id }, { priorApproval: true }), /可继续/);
  assert.deepEqual(await restored.cancel(active.id), first);
});

test('cancels a crawl and preserves previously committed rows and their window ownership', { timeout: 10000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-cancel-crawl-'));
  const window = { profileId: 'original', collectionEnabled: true };
  const started = Promise.withResolvers();
  const transitions = [];
  const create = () => new CrawlManager({
    root,
    getWindow: id => id === 'a' ? window : undefined,
    onChange: record => transitions.push(record.status),
    browserPage: async ({ url, signal, onVerification }) => {
      if (url.endsWith('/wait')) {
        onVerification({ url, state: 'watching' });
        started.resolve();
        await delay(30000, undefined, { signal });
      }
      return { url, status: 200, title: 'First row', text: 'Retained' };
    },
  });
  const crawler = create();
  t.after(async () => {
    await crawler.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const firstUrl = 'https://example.com/first';
  const job = await crawler.submit({ id: 'a', project: {
    seeds: [firstUrl, 'https://example.com/wait'], render: 'browser', concurrency: 1, maxPages: 2,
  } });
  await started.promise;
  window.collectionEnabled = false;
  const [cancelled, repeated] = await Promise.all([crawler.cancel(job.id), crawler.cancel(job.id)]);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.verification, undefined);
  assert.equal(cancelled.progress.done, 1);
  assert.deepEqual(repeated, cancelled);
  assert.deepEqual([...new Set(transitions)], ['running', 'cancelled']);

  await crawler.close();
  const restored = create();
  t.after(() => restored.close());
  assert.equal(restored.list()[0].status, 'cancelled');
  await assert.rejects(restored.resume({ id: 'a', jobId: job.id }, { priorApproval: true }), /可继续/);
  await assert.rejects(restored.rows({ id: 'b', jobId: job.id }), /找不到/);
  const result = await restored.rows({ id: 'a', jobId: job.id });
  assert.deepEqual(result.rows.map(row => [row.requestedUrl, row.text]), [[firstUrl, 'Retained']]);
  assert.equal(result.done, true);

  window.collectionEnabled = true;
  const paused = await restored.submit({ id: 'a', project: { seeds: ['https://example.com/wait'], render: 'browser' } });
  await until(() => restored.list().find(record => record.id === paused.id)?.verification);
  assert.equal((await restored.stop(paused.id)).status, 'stopped');
  assert.equal((await restored.cancel(paused.id)).status, 'cancelled');
  await assert.rejects(restored.resume({ id: 'a', jobId: paused.id }), /可继续/);
});

test('MJS waits in the original Profile, reads its DOM, and releases a passive feed when stopped', async (t) => {
  const methods = [];
  let waiting = false;
  const { jobs, windows, filename } = await fixture(t, {
    observe() {},
    act() {},
    wait(options, { signal }) {
      methods.push(['wait', options]);
      waiting = true;
      return delay(20_000, undefined, { signal });
    },
    async extract(options) {
      methods.push(['extract', options]);
      return { rows: [{ label: 'Private report' }], count: 1 };
    },
  }, {
    async openFeed(window) {
      assert.equal(window, windows.a);
      return {
        request(options) {
          methods.push(['feed', options]);
          return options.mode === 'start' ? { next: 1 } : { rows: [{ data: { total: 7 } }], next: 2 };
        },
        async close() { methods.push(['close']); },
      };
    },
  });
  windows.a.profileId = 'original';
  windows.a.batchEnabled = true;
  await fs.writeFile(filename, `
    export async function run({ extract, wait, feed, checkpoint, recovered }) {
      if (recovered) {
        const dom = await extract({ selector: '.report' });
        return { dom, total: recovered.total };
      }
      const { next } = await feed({ mode: 'start', prefix: '/api/report' });
      const { rows } = await feed({ mode: 'read', after: next });
      await checkpoint({ total: rows[0].data.total });
      await wait({ condition: { selector: '.permission' } });
    }
  `);
  const job = await jobs.submit({ id: 'a', filename, project });
  await until(() => waiting);
  assert.equal((await jobs.stop(job.id)).status, 'stopped');
  assert.deepEqual(methods.map(([method]) => method), ['feed', 'feed', 'wait', 'close']);
  windows.a.handoff = { verification: true };
  await assert.rejects(jobs.resume({ id: 'a', jobId: job.id }), /人工验证/);
  const verification = { reason: 'Finish on the original Profile' };
  windows.a.handoff.verification = verification;
  await assert.rejects(jobs.resume({ id: 'a', jobId: job.id }, { verifiedHandoff: { ...verification } }), /人工验证/);
  windows.a.profileId = 'other';
  await assert.rejects(jobs.resume({ id: 'a', jobId: job.id }, { verifiedHandoff: verification }), /原 Profile/);
  windows.a.profileId = 'original';
  await jobs.resume({ id: 'a', jobId: job.id }, { verifiedHandoff: verification });
  const finished = await until(() => jobs.list()[0]?.status === 'completed' && jobs.list()[0]);
  assert.deepEqual(JSON.parse(await fs.readFile(finished.resultFile)), {
    dom: { rows: [{ label: 'Private report' }], count: 1 }, total: 7,
  });
  assert.deepEqual(methods.at(-1), ['extract', { selector: '.report' }]);
});

test('rejects real-time image paste without changing existing MJS upload behavior', async (t) => {
  const actions = [];
  const { jobs, windows, filename } = await fixture(t, {
    observe() {},
    act(action) {
      actions.push(action.type);
      return { ok: true };
    },
  });
  windows.a.batchEnabled = true;
  await fs.writeFile(filename, `
    export async function run({ act }) {
      let pasteError;
      try { await act({ type: 'pasteImage' }); } catch (error) { pasteError = error.message; }
      return { pasteError, upload: await act({ type: 'upload' }) };
    }
  `);
  await jobs.submit({ id: 'a', filename, project });
  const job = await until(() => jobs.list()[0]?.status === 'completed' && jobs.list()[0]);
  const result = JSON.parse(await fs.readFile(job.resultFile));
  assert.match(result.pasteError, /实时浏览器/);
  assert.deepEqual(result.upload, { ok: true });
  assert.deepEqual(actions, ['upload']);
});

test('blocks a queued MJS page read after a new verification request', async (t) => {
  const observation = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { jobs, windows, filename } = await fixture(t, {
    observe() {
      observation.resolve();
      return release.promise;
    },
    act() {},
    extract() { assert.fail('A queued extraction cannot reach the browser awaiting verification.'); },
  });
  windows.a.batchEnabled = true;
  await fs.writeFile(filename, `
    export async function run({ observe, extract }) {
      const prior = observe();
      const queued = extract({ selector: '.private' });
      await prior;
      return queued;
    }
  `);
  await jobs.submit({ id: 'a', filename, project });
  try {
    await Promise.race([
      observation.promise,
      delay(2500, undefined, { ref: false }).then(() => assert.fail('No browser observation started.')),
    ]);
    windows.a.handoff = { verification: { reason: 'User confirmation' } };
  } finally { release.resolve({}); }
  const job = await until(() => jobs.list()[0]?.status === 'failed' && jobs.list()[0]);
  assert.match(job.error, /需要人工验证/);
});

test('rejects invalid MJS before accepting a job', async (t) => {
  const { jobs, windows, filename } = await fixture(t, { observe() {}, act() {} });
  await fs.writeFile(filename, "import fs from 'node:fs'; export async function run() { return fs.constants; }");
  windows.a.batchEnabled = true;
  await assert.rejects(jobs.submit({ id: 'a', filename, project }), /不能导入模块/);
  await fs.writeFile(filename, 'export default async function () {}');
  await assert.rejects(jobs.submit({ id: 'a', filename, project }), /命名导出 run/);
  await fs.writeFile(filename, 'export function run({');
  await assert.rejects(jobs.submit({ id: 'a', filename, project }), /MJS 语法错误/);
  assert.deepEqual(jobs.list(), []);
});

test('retains the five newest distinct versions for the same Profile and workflow and rolls back with its original plan', async (t) => {
  const { jobs, windows, filename, root } = await fixture(t, { observe() {}, act() {} });
  windows.a.profileId = 'shared';
  windows.b.profileId = 'shared';
  windows.c = { ...windows.a, profileId: 'different', batchEnabled: true };
  windows.a.batchEnabled = true;
  const sourceFor = value => `export async function run({ recovered }) { return { value: ${value}, recovered }; }`;
  const versionIds = [];
  const finished = (id) => until(() => jobs.list().find(job => job.id === id && job.status === 'completed'));
  const useVersion = async (value, plan = project) => {
    await fs.writeFile(filename, sourceFor(value));
    const job = await jobs.submit({ id: 'a', filename, project: plan });
    await finished(job.id);
    return job.id;
  };
  for (let index = 1; index <= 7; index += 1) versionIds.push(await useVersion(index));
  let { profileId, workflows } = jobs.scriptVersions('b');
  assert.equal(profileId, 'shared');
  assert.equal(workflows.length, 1);
  assert.deepEqual(workflows[0].versions.map(item => item.jobId), versionIds.slice(2).reverse());
  assert.equal(new Set(workflows[0].versions.map(item => item.hash)).size, 5);
  for (const id of versionIds.slice(0, 2)) {
    await assert.rejects(fs.access(path.join(root, id, 'script.mjs')), { code: 'ENOENT' });
    await fs.access(path.join(root, id, 'job.json'));
    await fs.access(path.join(root, id, 'result.json'));
  }
  const duplicate = await useVersion(5, { ...project, purpose: '  EXPORT requested  rows  ' });
  ({ workflows } = jobs.scriptVersions('a'));
  assert.equal(workflows[0].versions.length, 5);
  assert.equal(workflows[0].versions[0].jobId, duplicate);
  await assert.rejects(fs.access(path.join(root, versionIds[4], 'script.mjs')), { code: 'ENOENT' });
  const chosen = workflows[0].versions.find(entry => entry.jobId === versionIds[3]);
  await assert.rejects(jobs.rerunScript({ id: 'b', jobId: chosen.jobId }), /批量采集/);
  await assert.rejects(jobs.rerunScript({ id: 'c', jobId: chosen.jobId }), /此 Profile/);
  windows.b.batchEnabled = true;
  await assert.rejects(jobs.rerunScript({ id: 'b', jobId: versionIds[0] }), /可复用/);
  const replay = await jobs.rerunScript({ id: 'b', jobId: chosen.jobId });
  assert.equal(replay.profileId, 'shared');
  assert.equal(replay.reusedFrom, chosen.jobId);
  assert.equal(replay.hasCheckpoint, false);
  assert.deepEqual(replay.project, jobs.list('a').find(job => job.id === chosen.jobId).project);
  const complete = await finished(replay.id);
  assert.deepEqual(JSON.parse(await fs.readFile(complete.resultFile, 'utf8')), { value: 4, recovered: null });
  assert.equal(await fs.readFile(filename, 'utf8'), sourceFor(5));
  const anotherWorkflow = await useVersion(8, { ...project, range: 'Another workspace' });
  assert.equal(jobs.scriptVersions('a').workflows.length, 2);
  assert.ok(jobs.scriptVersions('a').workflows.some(group => group.versions[0].jobId === anotherWorkflow));
});

test('expires finished copies at startup and keeps older scripts needed for a resumable checkpoint', async (t) => {
  const { jobs, windows, filename, root, create } = await fixture(t, { observe() {}, act() {} });
  windows.a.batchEnabled = true;
  await fs.writeFile(filename, `
    export async function run({ checkpoint, recovered }) {
      if (recovered) return { recovered };
      await checkpoint({ cursor: 39 });
      await new Promise(() => {});
    }
  `);
  const ongoing = await jobs.submit({ id: 'a', filename, project });
  await until(() => jobs.list()[0].hasCheckpoint);
  await jobs.stop(ongoing.id);
  await fs.writeFile(filename, `export async function run({ checkpoint }) { await checkpoint({ marker: 7 }); return { complete: true }; }`);
  const finished = await jobs.submit({ id: 'a', filename, project });
  const result = await until(() => jobs.list().find(job => job.id === finished.id && job.status === 'completed'));
  await jobs.close();
  const older = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
  for (const id of [ongoing.id, finished.id]) {
    const file = path.join(root, id, 'job.json');
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    delete record.profileId;
    delete record.scriptHash;
    await fs.writeFile(file, JSON.stringify({ ...record, createdAt: older, updatedAt: older }));
  }
  const restored = create();
  t.after(() => restored.close());
  assert.deepEqual(restored.scriptVersions('a'), { profileId: 'a', workflows: [] });
  await assert.rejects(fs.access(path.join(root, finished.id, 'script.mjs')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await fs.readFile(result.resultFile, 'utf8')), { complete: true });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, finished.id, 'job.json'), 'utf8')).checkpoint, { marker: 7 });
  assert.equal(restored.records.get(finished.id).checkpoint, null);
  await fs.access(path.join(root, ongoing.id, 'script.mjs'));
  await restored.resume({ id: 'a', jobId: ongoing.id });
  const recovered = await until(() => restored.list().find(job => job.id === ongoing.id && job.status === 'completed'));
  assert.deepEqual(JSON.parse(await fs.readFile(recovered.resultFile, 'utf8')), { recovered: { cursor: 39 } });
  await restored.cleanup(true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, finished.id, 'job.json'), 'utf8')).checkpoint, { marker: 7 });
  assert.equal(restored.records.get(finished.id).checkpoint, null);
});
