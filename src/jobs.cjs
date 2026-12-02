'use strict';

const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createJobWorker } = require('./job-worker.cjs');

const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_VALUE_BYTES = 512 * 1024;
const DEFAULT_JOB_DURATION = 2 * 60 * 60 * 1000;
const MAX_JOB_DURATION = 24 * 60 * 60 * 1000;
const PROJECT_FIELDS = ['purpose', 'range', 'stop', 'output', 'recovery'];
const ACTIVE_STATES = new Set(['running', 'stopping']);

function acceptedProject(project) {
  if (project?.background !== true || project.customLogic !== true) {
    throw new Error('后台脚本要求明确选择后台执行，并申明需要自定义逻辑。');
  }
  const plan = { background: true, customLogic: true };
  for (const field of PROJECT_FIELDS) {
    const value = project[field];
    if (typeof value !== 'string' || !value.trim() || value.length > 1000) {
      throw new Error('请完整填写批量任务的范围、目标、停止条件、输出和恢复方式。');
    }
    plan[field] = value.trim();
  }
  const duration = project.maxDurationMs ?? DEFAULT_JOB_DURATION;
  if (!Number.isSafeInteger(duration) || duration < 1000 || duration > MAX_JOB_DURATION) {
    throw new Error('批量任务时限需要介于 1 秒和 24 小时之间。');
  }
  plan.maxDurationMs = duration;
  return plan;
}

function json(value, maxBytes = MAX_VALUE_BYTES) {
  const encoded = JSON.stringify(value === undefined ? null : value);
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maxBytes) {
    throw new Error('批量任务提交的数据超过限制。');
  }
  return encoded;
}

async function replaceFile(filename, contents) {
  const temporary = filename + '.tmp';
  await files.writeFile(temporary, contents, { mode: 0o600 });
  await files.rename(temporary, filename);
}

function publicRecord(record) {
  const { checkpoint, ...safe } = record;
  return structuredClone({ ...safe, hasCheckpoint: checkpoint !== null });
}

function localMjs(filename) {
  return typeof filename === 'string'
    && path.extname(filename).toLowerCase() === '.mjs'
    && !/^[\\/]{2}/.test(filename);
}

async function readScript(filename, checkGate) {
  if (!localMjs(filename)) throw new Error('请选择本机的 .mjs 文件。');
  const normalized = path.resolve(filename);
  const info = await files.lstat(normalized);
  if (!info.isFile() || info.size > MAX_SCRIPT_BYTES) throw new Error('请使用不超过 256 KB 的本机 .mjs 文件。');
  const realFile = await files.realpath(normalized);
  if (!localMjs(realFile)) throw new Error('请选择本机的 .mjs 文件。');
  checkGate();
  const handle = await files.open(realFile, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) throw new Error('请使用不超过 256 KB 的本机 .mjs 文件。');
    checkGate();
    const buffer = Buffer.alloc(MAX_SCRIPT_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_SCRIPT_BYTES) throw new Error('MJS 已超过 256 KB。');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

class JobManager {
  constructor({ root, getWindow, onChange = () => {} }) {
    this.root = path.resolve(root);
    this.getWindow = getWindow;
    this.onChange = onChange;
    this.records = new Map();
    this.runs = new Map();
    this.pending = new Map();
    this.closing = false;
    fs.mkdirSync(this.root, { recursive: true });
    this.loadRecords();
  }

  list(id) {
    return [...this.records.values()]
      .filter((record) => id === undefined || id === record.windowId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(publicRecord);
  }

  owns(id) {
    return this.pending.has(id) || [...this.runs.values()].some(({ record }) => record.windowId === id);
  }

  async submit({ id, filename, project } = {}) {
    this.checkGate(id);
    if (this.owns(id)) throw new Error('当前窗口已有后台任务。');
    const plan = acceptedProject(project);
    const pending = Promise.withResolvers();
    this.pending.set(id, pending.promise);
    try {
      const source = await readScript(filename, () => this.checkGate(id));
      this.checkGate(id);
      const time = new Date().toISOString();
      const record = {
        id: randomUUID(),
        windowId: id,
        filename: path.basename(filename),
        project: plan,
        status: 'running',
        createdAt: time,
        updatedAt: time,
        checkpoint: null,
        progress: null,
        error: null,
        resultFile: null,
      };
      await files.mkdir(this.directory(record.id), { mode: 0o700 });
      await files.writeFile(path.join(this.directory(record.id), 'script.mjs'), source, { mode: 0o600 });
      const engine = this.checkGate(id);
      await this.save(record);
      this.records.set(record.id, record);
      this.start(record, engine, source);
      this.emit(record);
      return publicRecord(record);
    } finally {
      this.pending.delete(id);
      pending.resolve();
    }
  }

  async resume({ id, jobId } = {}) {
    this.checkGate(id);
    if (this.owns(id)) throw new Error('当前窗口已有后台任务。');
    const record = this.records.get(jobId);
    if (!record || record.windowId !== id || !['interrupted', 'stopped', 'failed'].includes(record.status)) {
      throw new Error('找不到此窗口可继续的后台任务。');
    }
    if (record.checkpoint === null) throw new Error('此任务没有已保存的断点。');
    const pending = Promise.withResolvers();
    this.pending.set(id, pending.promise);
    try {
      const source = await readScript(path.join(this.directory(jobId), 'script.mjs'), () => this.checkGate(id));
      const engine = this.checkGate(id);
      record.status = 'running';
      record.error = null;
      await this.save(record);
      this.start(record, engine, source);
      this.emit(record);
      return publicRecord(record);
    } finally {
      this.pending.delete(id);
      pending.resolve();
    }
  }

  async stop(jobId) {
    const run = this.runs.get(jobId);
    if (!run) throw new Error('这个后台任务没有在运行。');
    await this.finish(run, 'stopped');
    return publicRecord(run.record);
  }

  async close() {
    this.closing = true;
    await Promise.all(this.pending.values());
    await Promise.all([...this.runs.values()].map((run) => this.finish(run, 'interrupted')));
  }

  directory(id) {
    return path.join(this.root, id);
  }

  checkGate(id) {
    if (this.closing) throw new Error('任务大师正在关闭。');
    const window = typeof id === 'string' && id ? this.getWindow(id) : null;
    if (!window) throw new Error('找不到指定的浏览器窗口。');
    if (window.batchEnabled !== true) throw new Error('请先在当前浏览器窗口点击「打开批量模式」。');
    const engine = window.engine ?? window;
    if (typeof engine.observe !== 'function' || typeof engine.act !== 'function') {
      throw new Error('当前窗口的浏览器还没有准备好。');
    }
    return engine;
  }

  loadRecords() {
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name)) continue;
      const filename = path.join(this.directory(entry.name), 'job.json');
      try {
        const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (record.id !== entry.name || typeof record.createdAt !== 'string' || typeof record.windowId !== 'string') continue;
        if (ACTIVE_STATES.has(record.status)) {
          record.status = 'interrupted';
          record.updatedAt = new Date().toISOString();
          fs.writeFileSync(filename + '.tmp', json(record, MAX_VALUE_BYTES * 2), { mode: 0o600 });
          fs.renameSync(filename + '.tmp', filename);
        }
        this.records.set(record.id, record);
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    }
  }

  async save(record) {
    record.updatedAt = new Date().toISOString();
    await replaceFile(path.join(this.directory(record.id), 'job.json'), json(record, MAX_VALUE_BYTES * 2));
  }

  emit(record) {
    try {
      this.onChange(publicRecord(record));
    } catch {
      // An unavailable window cannot interrupt an already accepted job.
    }
  }

  start(record, engine, source) {
    let worker;
    try {
      worker = createJobWorker({ source, recovered: json(record.checkpoint) });
    } catch (error) {
      const run = { record, chain: Promise.resolve() };
      this.runs.set(record.id, run);
      void this.finish(run, 'failed', error.message);
      return;
    }
    const run = { worker, record, engine, chain: Promise.resolve(), waiting: 0 };
    this.runs.set(record.id, run);
    run.timer = setTimeout(() => {
      void this.finish(run, 'failed', '后台任务已达到声明的运行时限。');
    }, record.project.maxDurationMs);
    run.timer.unref();
    worker.on('message', (message) => this.message(run, message));
    worker.once('error', (error) => { void this.finish(run, 'failed', error.message); });
    worker.once('exit', () => { void this.finish(run, 'failed', '后台工作进程提前退出。'); });
  }

  message(run, message) {
    if (run.finishing || !message || typeof message !== 'object') return;
    if (message.kind === 'done') {
      void this.finish(run, 'completed', null, message.result);
      return;
    }
    if (message.kind === 'failed') {
      void this.finish(run, 'failed', message.error);
      return;
    }
    if (message.kind !== 'request' || !Number.isSafeInteger(message.id) || run.waiting >= 32) {
      void this.finish(run, 'failed', '后台脚本请求无效。');
      return;
    }
    run.waiting += 1;
    run.chain = run.chain.then(async () => {
      if (run.finishing) return;
      let answer;
      try {
        answer = { value: await this.execute(run, message) };
        answer = json(answer);
      } catch (error) {
        answer = json({ error: String(error.message).slice(0, 2000) });
      }
      if (!run.finishing) run.worker.postMessage({ id: message.id, answer });
    }).finally(() => { run.waiting -= 1; });
    void run.chain.catch((error) => this.finish(run, 'failed', error.message));
  }

  async execute(run, message) {
    const { record, engine } = run;
    const value = JSON.parse(message.input);
    switch (message.method) {
      case 'observe':
        return engine.observe(value ?? {});
      case 'act':
        return engine.act(value ?? {});
      case 'checkpoint':
        if (value === null) throw new Error('断点需要可恢复的数据。');
        json(value, 256 * 1024);
        record.checkpoint = value;
        await this.save(record);
        this.emit(record);
        return { saved: true };
      case 'progress':
        json(value, 8 * 1024);
        record.progress = value;
        await this.save(record);
        this.emit(record);
        return { saved: true };
      default:
        throw new Error('后台脚本请求了未开放的能力。');
    }
  }

  finish(run, status, fault, result) {
    if (run.finishing) return run.finishing;
    const { record } = run;
    clearTimeout(run.timer);
    run.finishing = Promise.resolve().then(async () => {
      if (status === 'stopped') {
        record.status = 'stopping';
        this.emit(record);
      }
      try {
        await run.worker?.terminate();
        await run.chain.catch(() => {});
        const settled = { ...record, status, error: fault ? String(fault).slice(0, 2000) : null };
        if (status === 'completed') {
          const filename = path.join(this.directory(record.id), 'result.json');
          await replaceFile(filename, json(JSON.parse(result)));
          settled.resultFile = filename;
        }
        await this.save(settled);
        Object.assign(record, settled);
      } catch (error) {
        record.status = 'failed';
        record.error = String(error.message).slice(0, 2000);
      } finally {
        this.runs.delete(record.id);
        this.emit(record);
      }
    });
    return run.finishing;
  }
}

module.exports = { JobManager };
