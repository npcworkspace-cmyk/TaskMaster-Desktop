'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { JobManager } = require('../src/jobs.cjs');

const project = {
  background: true,
  customLogic: true,
  purpose: 'Export requested rows',
  range: 'The selected workspace',
  stop: 'After the stored rows are returned',
  output: 'Write the JSON result',
  recovery: 'Skip the recorded cursor',
};

async function fixture(t, engine) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-jobs-'));
  const filename = path.join(directory, 'input.mjs');
  const root = path.join(directory, 'jobs');
  const windows = { a: { batchEnabled: false, engine }, b: { batchEnabled: false, engine } };
  const create = () => new JobManager({ root, getWindow: (id) => windows[id] });
  const jobs = create();
  t.after(async () => {
    await jobs.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { filename, windows, jobs, create };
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
  await assert.rejects(jobs.submit({ id: 'b', filename, project }), /打开批量模式/);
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
  assert.deepEqual(finished.progress, { done: 1 });
  assert.deepEqual(actions, [{ type: 'click', ref: 'r7', revision: 1 }]);
  assert.deepEqual(JSON.parse(await fs.readFile(finished.resultFile)), {
    receipt: { clicked: 'r7' },
    process: 'undefined',
    require: 'undefined',
  });
  assert.equal(jobs.owns('a'), false);
  assert.deepEqual(jobs.list('b'), []);
  await assert.rejects(jobs.submit({ id: 'a', filename, project }), /打开批量模式/);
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
  await assert.rejects(replacement.resume({ id: 'b', jobId: first.id }), /找不到此窗口/);
  windows.a.batchEnabled = false;
  await assert.rejects(replacement.resume({ id: 'a', jobId: first.id }), /打开批量模式/);
  windows.a.batchEnabled = true;
  await replacement.resume({ id: 'a', jobId: first.id });
  const done = await until(() => replacement.list()[0].status !== 'running' && replacement.list()[0]);
  assert.equal(done.status, 'completed', done.error);
  assert.deepEqual(JSON.parse(await fs.readFile(done.resultFile)), { next: 71 });
});

test('fails jobs that try to import Node modules', async (t) => {
  const { jobs, windows, filename } = await fixture(t, { observe() {}, act() {} });
  await fs.writeFile(filename, "import fs from 'node:fs'; export async function run() { return fs.constants; }");
  windows.a.batchEnabled = true;
  await jobs.submit({ id: 'a', filename, project });
  const failed = await until(() => jobs.list()[0].status === 'failed' && jobs.list()[0]);
  assert.match(failed.error, /不能导入外部模块/);
});
