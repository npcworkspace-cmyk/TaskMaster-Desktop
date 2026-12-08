'use strict';

const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { parse } = require('acorn');
const { createJobWorker } = require('./job-worker.cjs');
const { applyResourcePolicy, releaseResourcePolicy, fastWaitReady, runAutoScroll } = require('./crawl-speed.cjs');
const { exportJobResults } = require('./export-results.cjs');
const { removeManagedFile } = require('./managed-cleanup.cjs');

const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_VALUE_BYTES = 512 * 1024;
const MAX_STREAM_ROWS_BYTES = 128 * 1024 * 1024;
const ROW_PAGE_BYTES = 64 * 1024;
const DEFAULT_JOB_DURATION = 2 * 60 * 60 * 1000;
const MAX_JOB_DURATION = 24 * 60 * 60 * 1000;
const PROJECT_FIELDS = ['purpose', 'range', 'stop', 'output', 'recovery'];
const ACTIVE_STATES = new Set(['running', 'stopping']);
const RESUMABLE_STATES = new Set(['interrupted', 'stopped', 'failed']);
const VERSION_STATES = new Set(['completed', ...RESUMABLE_STATES]);
const MAX_SCRIPT_VERSIONS = 5;
const SCRIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function hashScript(value) { return createHash('sha256').update(value).digest('hex'); }

function workflowId(project) {
  const normalize = value => String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
  return hashScript(JSON.stringify([normalize(project?.purpose).toLowerCase(), normalize(project?.range)]));
}

function scriptExpiry(record) {
  return (Date.parse(record.updatedAt) || Date.parse(record.createdAt)) + SCRIPT_RETENTION_MS;
}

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
  const { checkpoint, checkpointSaved, ...safe } = record;
  return structuredClone({ ...safe, hasCheckpoint: checkpoint != null || checkpointSaved === true });
}

function releaseCompletedCheckpoint(record) {
  if (record.status !== 'completed' || record.checkpoint == null) return;
  record.checkpointSaved = true;
  record.checkpoint = null;
}

function localMjs(filename) {
  return typeof filename === 'string'
    && path.extname(filename).toLowerCase() === '.mjs'
    && !/^[\\/]{2}/.test(filename);
}

function validateScript(source) {
  let module;
  try {
    module = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    throw new Error(`MJS 语法错误 ${error.message}。请查看 taskmaster://docs/job-contract。`);
  }
  const exports = module.body.filter(statement => statement.type === 'ExportNamedDeclaration');
  if (module.body.some(statement => statement.type === 'ImportDeclaration' || statement.source)) {
    throw Error('MJS 后台脚本不能导入模块。请查看 taskmaster://docs/job-contract。');
  }
  if (/\brequire\s*\(/.test(source)) {
    throw Error('MJS 后台脚本运行在隔离沙箱中，不能调用 require()；请直接使用 run(api) 提供的标准驱动接口（查看 taskmaster://docs/job-contract）。');
  }
  if (!exports.some(({ declaration, specifiers }) => declaration?.id?.name === 'run' ||
    declaration?.declarations?.some(item => item.id.name === 'run') ||
    specifiers.some(item => (item.exported.name ?? item.exported.value) === 'run'))) {
    throw Error('MJS 必须命名导出 run。请查看 taskmaster://docs/job-contract 中的模板。');
  }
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
  constructor({ root, getWindow, openFeed, onChange = () => {}, onAction = () => {} }) {
    this.root = path.resolve(root);
    this.getWindow = getWindow;
    this.openFeed = openFeed;
    this.onChange = onChange;
    this.onAction = onAction;
    this.records = new Map();
    this.scriptCopies = new Map();
    this.runs = new Map();
    this.pending = new Map();
    this.cancellations = new Map();
    this.closing = false;
    fs.mkdirSync(this.root, { recursive: true });
    this.managedRoot = fs.realpathSync(this.root);
    this.loadRecords();
    this.loadScriptCopies();
    this.pruneScripts();
    this.scriptCleanup = setInterval(() => this.pruneScripts(), 60 * 60 * 1000);
    this.scriptCleanup.unref();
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

  profileForWindow(id) {
    const window = typeof id === 'string' && id ? this.getWindow(id) : null;
    if (!window) throw new Error('找不到指定的浏览器窗口。');
    return window.profileId || id;
  }

  versionGroups(now = Date.now(), profileId) {
    const groups = new Map();
    const candidates = [...this.scriptCopies.keys()].map(id => this.records.get(id))
      .filter(record => VERSION_STATES.has(record.status) && scriptExpiry(record) > now &&
        (profileId === undefined || (record.profileId || record.windowId) === profileId))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) ||
        (right.updatedAt || '').localeCompare(left.updatedAt || '') || right.id.localeCompare(left.id));
    for (const record of candidates) {
      const workflow = workflowId(record.project);
      const key = (record.profileId || record.windowId) + ':' + workflow;
      let group = groups.get(key);
      if (!group) {
        group = { workflowId: workflow, purpose: record.project?.purpose, range: record.project?.range, versions: new Map() };
        groups.set(key, group);
      }
      const hash = this.scriptCopies.get(record.id);
      if (group.versions.size < MAX_SCRIPT_VERSIONS && !group.versions.has(hash) && fs.existsSync(this.scriptFile(record.id))) {
        group.versions.set(hash, record);
      }
    }
    return [...groups.values()].filter(group => group.versions.size);
  }

  scriptVersions(id) {
    const profileId = this.profileForWindow(id);
    const workflows = this.versionGroups(Date.now(), profileId).map(({ versions, ...group }) => ({
      ...group, versions: [...versions].map(([hash, record]) => ({
        jobId: record.id, filename: record.filename, hash, status: record.status,
        createdAt: record.createdAt, expiresAt: new Date(scriptExpiry(record)).toISOString(),
      })),
    }));
    return { profileId, workflows };
  }

  async submit({ id, filename, project, diagnostics } = {}) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) {
      throw Error('请传入本机 .mjs 文件的绝对路径。');
    }
    return this.acceptScript({ id, filename, project, sourcePath: filename, diagnostics });
  }

  async result({ jobId, offset = 0, limit = 12000 } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_VALUE_BYTES ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 20000) throw Error('无效的结果分页参数。');
    const record = this.records.get(jobId);
    if (!record?.resultFile || !['completed', 'cancelled'].includes(record.status)) {
      throw Error('此任务的 JSON 结果尚未生成或已清理。');
    }
    const directory = await files.realpath(this.directory(jobId));
    const filename = path.join(directory, 'result.json');
    if (directory !== path.join(this.managedRoot, jobId) || record.resultFile !== path.join(this.directory(jobId), 'result.json') ||
        await files.realpath(filename) !== filename) throw Error('结果文件不在任务目录中。');
    const info = await files.lstat(filename);
    if (!info.isFile() || info.size > MAX_VALUE_BYTES) throw Error('无效的任务结果文件。');
    const content = await files.readFile(filename, 'utf8');
    const text = content.slice(offset, offset + limit);
    const next = offset + text.length;
    return { jobId, format: 'json', offset, text, next: next < content.length ? next : null, done: next >= content.length };
  }

  async rerunScript({ id, jobId } = {}) {
    this.checkGate(id);
    const { profileId, workflows } = this.scriptVersions(id);
    const version = workflows.flatMap(group => group.versions).find(entry => entry.jobId === jobId);
    if (!version) throw new Error('找不到此 Profile 可复用的脚本版本。');
    const record = this.records.get(jobId);
    return this.acceptScript({ id, filename: record.filename, project: record.project, profileId,
      sourcePath: this.scriptFile(jobId), sourceHash: version.hash, reusedFrom: jobId });
  }

  async acceptScript({ id, filename, project, sourcePath, sourceHash, reusedFrom, diagnostics, profileId = this.profileForWindow(id) }) {
    this.checkGate(id);
    if (this.owns(id)) throw new Error('当前窗口已有后台任务。');
    const plan = acceptedProject(project);
    const checkProfile = () => {
      if (this.profileForWindow(id) !== profileId) throw new Error('当前窗口的 Profile 已切换，请重新指定脚本。');
      return this.checkGate(id);
    };
    const pending = Promise.withResolvers();
    this.pending.set(id, pending.promise);
    let unacceptedCopy;
    try {
      const source = await readScript(sourcePath, checkProfile);
      validateScript(source);
      const scriptHash = hashScript(source);
      if (sourceHash && scriptHash !== sourceHash) throw new Error('保存的脚本版本已发生变化。');
      checkProfile();
      const time = new Date().toISOString();
      const record = {
        id: randomUUID(),
        windowId: id,
        profileId,
        filename: path.basename(filename),
        scriptHash,
        ...(reusedFrom ? { reusedFrom } : {}),
        ...(diagnostics === true && { diagnostics: true }),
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
      unacceptedCopy = this.scriptFile(record.id);
      await files.writeFile(unacceptedCopy, source, { mode: 0o600 });
      const engine = checkProfile();
      await this.save(record);
      unacceptedCopy = undefined;
      this.records.set(record.id, record);
      this.scriptCopies.set(record.id, scriptHash);
      this.start(record, engine, source);
      this.emit(record);
      return publicRecord(record);
    } finally {
      if (unacceptedCopy) await files.unlink(unacceptedCopy).catch(() => {});
      this.pending.delete(id);
      pending.resolve();
    }
  }

  async resume({ id, jobId } = {}, { verifiedHandoff, priorApproval } = {}) {
    this.checkGate(id, verifiedHandoff, priorApproval);
    if (this.owns(id)) throw new Error('当前窗口已有后台任务。');
    const record = this.records.get(jobId);
    if (!record || record.windowId !== id || this.cancellations.has(jobId) || !RESUMABLE_STATES.has(record.status)) {
      throw new Error('找不到此窗口可继续的后台任务。');
    }
    const profileId = record.profileId || this.profileForWindow(id);
    const checkProfile = () => {
      if (this.profileForWindow(id) !== profileId) {
        throw new Error('当前窗口的 Profile 已切换，请返回原 Profile。');
      }
      return this.checkGate(id, verifiedHandoff, priorApproval);
    };
    checkProfile();
    if (record.checkpoint == null) throw new Error('此任务没有已保存的断点。');
    const pending = Promise.withResolvers();
    this.pending.set(id, pending.promise);
    try {
      const source = await readScript(this.scriptFile(jobId), checkProfile);
      const expectedHash = this.scriptCopies.get(jobId) || (/^[a-f0-9]{64}$/.test(record.scriptHash) ? record.scriptHash : undefined);
      if (expectedHash && hashScript(source) !== expectedHash) throw new Error('保存的脚本版本已发生变化。');
      const engine = checkProfile();
      record.profileId = profileId;
      record.status = 'running';
      record.error = null;
      await this.save(record);
      this.start(record, engine, source, verifiedHandoff);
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

  cancel(jobId) {
    if (this.cancellations.has(jobId)) return this.cancellations.get(jobId);
    const cancellation = Promise.resolve().then(async () => {
      const record = this.records.get(jobId);
      if (!record) throw new Error('找不到此后台任务。');
      if (record.status === 'cancelled') return publicRecord(record);
      const pending = this.pending.get(record.windowId);
      if (pending) await pending;
      const run = this.runs.get(jobId);
      if (run) await this.finish(run, 'cancelled');
      if (record.status === 'cancelled') return publicRecord(record);
      if (!RESUMABLE_STATES.has(record.status)) throw new Error('此后台任务已结束，无法取消。');
      const cancelled = { ...record, status: 'cancelled', error: null };
      await this.save(cancelled);
      Object.assign(record, cancelled);
      this.pruneScripts();
      this.emit(record);
      return publicRecord(record);
    }).finally(() => this.cancellations.delete(jobId));
    this.cancellations.set(jobId, cancellation);
    return cancellation;
  }

  async close() {
    this.closing = true;
    clearInterval(this.scriptCleanup);
    await Promise.all(this.pending.values());
    await Promise.allSettled(this.cancellations.values());
    await Promise.all([...this.runs.values()].map((run) => this.finish(run, 'interrupted')));
  }

  directory(id) {
    return path.join(this.root, id);
  }

  scriptFile(id) { return path.join(this.directory(id), 'script.mjs'); }

  checkGate(id, verifiedHandoff, priorApproval) {
    if (this.closing) throw new Error('TaskMaster Desktop 正在关闭。');
    const window = typeof id === 'string' && id ? this.getWindow(id) : null;
    if (!window) throw new Error('找不到指定的浏览器窗口。');
    if (window.batchEnabled !== true && priorApproval !== true) throw new Error('请先将此 Profile 切换到「批量采集」。');
    if (window.handoff?.verification && window.handoff.verification !== verifiedHandoff) {
      throw new Error('请先完成人工验证再启动后台任务。');
    }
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
        releaseCompletedCheckpoint(record);
        this.records.set(record.id, record);
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    }
  }

  loadScriptCopies() {
    for (const record of this.records.values()) {
      const filename = this.scriptFile(record.id);
      try {
        const info = fs.lstatSync(filename);
        if (!info.isFile() || info.size > MAX_SCRIPT_BYTES) continue;
        const hash = /^[a-f0-9]{64}$/.test(record.scriptHash) ? record.scriptHash : hashScript(fs.readFileSync(filename, 'utf8'));
        this.scriptCopies.set(record.id, hash);
      } catch { /* Legacy and already-pruned jobs may no longer have a local script copy. */ }
    }
  }

  pruneScripts() {
    let removed = 0;
    const retained = new Set(this.versionGroups().flatMap(group => [...group.versions.values()].map(record => record.id)));
    for (const id of this.scriptCopies.keys()) {
      const record = this.records.get(id);
      if (retained.has(id) || (!VERSION_STATES.has(record.status) && record.status !== 'cancelled') || !Number.isFinite(scriptExpiry(record)) ||
          (RESUMABLE_STATES.has(record.status) && record.checkpoint !== null && record.checkpoint !== undefined)) continue;
      try {
        const directory = fs.realpathSync(this.directory(id));
        if (directory !== path.join(this.managedRoot, id)) continue;
        fs.unlinkSync(path.join(directory, 'script.mjs'));
        this.scriptCopies.delete(id);
        removed++;
      } catch (error) {
        if (error.code === 'ENOENT') this.scriptCopies.delete(id);
        // A locked managed copy can be retried during the next cleanup pass.
      }
    }
    return removed;
  }

  async cleanup(includeResults) {
    const result = { scripts: this.pruneScripts(), temporary: 0, outputs: 0 };
    for (const record of this.records.values()) {
      if (ACTIVE_STATES.has(record.status) || this.pending.has(record.windowId) || this.cancellations.has(record.id)) continue;
      const directory = path.join(this.managedRoot, record.id);
      for (const name of ['job.json.tmp', 'result.json.tmp']) {
        if (await removeManagedFile(directory, name)) result.temporary++;
      }
      if (includeResults && record.status === 'completed' && record.resultFile &&
          await removeManagedFile(directory, 'result.json')) {
        record.resultFile = null;
        if (record.checkpointSaved) {
          const stored = JSON.parse(await files.readFile(path.join(directory, 'job.json'), 'utf8'));
          const archived = { ...record, checkpoint: stored.checkpoint, checkpointSaved: undefined };
          await this.save(archived);
          record.updatedAt = archived.updatedAt;
        } else await this.save(record);
        result.outputs++;
      }
    }
    return result;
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

  start(record, engine, source, verifiedHandoff) {
    let worker;
    try {
      worker = createJobWorker({ source, recovered: json(record.checkpoint) });
    } catch (error) {
      const run = { record, chain: Promise.resolve() };
      this.runs.set(record.id, run);
      void this.finish(run, 'failed', error.message);
      return;
    }
    const run = { worker, record, engine, verifiedHandoff, chain: Promise.resolve(), waiting: 0, controller: new AbortController() };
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

  rowsFile(id) { return path.join(this.directory(id), 'rows.ndjson'); }

  async rows({ jobId, after = 0, limit = 20, maxTextChars } = {}) {
    const record = this.records.get(jobId);
    if (!record) throw Error('找不到此后台任务。');
    const file = record.rowsFile || (fs.existsSync(this.rowsFile(jobId)) ? this.rowsFile(jobId) : null);
    if (!file || !fs.existsSync(file)) throw Error('此任务没有流式采集行（请使用 browser_job_result 读取 JSON 返回值）。');
    const start = Math.max(0, Number.isSafeInteger(after) ? after : 0);
    const maxRows = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 20));
    const raw = await files.readFile(file, 'utf8');
    const lines = raw.split(/\r?\n/).filter(s => s.trim());
    const out = [];
    let bytes = 0;
    let more = false;
    for (let i = start; i < lines.length; i++) {
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (Number.isSafeInteger(maxTextChars) && row && typeof row === 'object') {
        row = { ...row };
        if (typeof row.text === 'string' && row.text.length > maxTextChars) {
          row.text = row.text.slice(0, maxTextChars);
          row.truncated = true;
        }
      }
      const size = Buffer.byteLength(JSON.stringify(row));
      if (out.length >= maxRows || (out.length && bytes + size > ROW_PAGE_BYTES)) {
        more = true;
        break;
      }
      out.push(row);
      bytes += size;
    }
    return {
      rows: out,
      next: start + out.length,
      done: !ACTIVE_STATES.has(record.status) && !more && (start + out.length >= lines.length),
    };
  }

  async exportResults({ jobId, format = 'csv', outputPath } = {}) {
    const record = this.records.get(jobId);
    if (!record) throw Error('找不到此后台任务。');
    const inputFile = (record.rowsFile && fs.existsSync(record.rowsFile))
      ? record.rowsFile
      : (record.resultFile && fs.existsSync(record.resultFile) ? record.resultFile : null);
    if (!inputFile) throw Error('此任务尚无已落盘的采集结果可导出。');
    return exportJobResults({ inputFile, format, outputPath, jobMeta: record });
  }

  async execute(run, message) {
    const { record, engine } = run;
    const value = JSON.parse(message.input);
    let window;
    if (['observe', 'act', 'extract', 'wait', 'feed', 'goto', 'scroll', 'setResourceBlocking'].includes(message.method)) {
      window = this.getWindow(record.windowId);
      if (!window || (window.engine ?? window) !== engine ||
          (window.profileId || record.windowId) !== (record.profileId || record.windowId)) {
        throw new Error('原任务窗口或 Profile 已变化，请从断点在原 Profile 继续。');
      }
      if (window.handoff?.verification && window.handoff.verification !== run.verifiedHandoff) {
        throw new Error('需要人工验证，请先交还此窗口。');
      }
      run.controller.signal.throwIfAborted();
    }
    switch (message.method) {
      case 'setResourceBlocking': {
        const policy = ['turbo', 'media', 'none'].includes(value) ? value : 'turbo';
        const page = window?.page || window?.view?.webContents;
        if (page && typeof page.sendCommand === 'function') {
          await applyResourcePolicy(page, policy);
          run.resourceBlockingPage = page;
        }
        return { ok: true, policy };
      }
      case 'goto': {
        const rawUrl = typeof value?.url === 'string' ? value.url.trim() : '';
        let parsed;
        try { parsed = new URL(rawUrl); } catch { throw new Error(`无效网址：${rawUrl}`); }
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('goto 仅支持 HTTP/HTTPS 网址。');
        const timeoutMs = Number.isInteger(value?.timeoutMs) ? Math.max(2000, Math.min(60_000, value.timeoutMs)) : 20_000;
        const waitUntil = value?.waitUntil === 'load' ? 'load' : 'domcontentloaded';
        const started = Date.now();
        const page = window?.page || window?.view?.webContents;
        let ready = true;
        if (page && typeof page.loadURL === 'function') {
          await page.loadURL(parsed.href, { timeoutMs, waitUntil });
          if (value?.readySelector) {
            ready = await fastWaitReady(page, value.readySelector, { timeoutMs, signal: run.controller.signal });
          }
          return {
            ok: ready,
            ready,
            url: page.getURL?.() || parsed.href,
            title: page.getTitle?.() || '',
            elapsedMs: Date.now() - started,
          };
        }
        const navRes = await engine.act({ type: 'navigate', url: parsed.href, timeoutMs });
        if (value?.readySelector && typeof engine.wait === 'function') {
          const w = await engine.wait({ condition: { selector: value.readySelector, state: 'visible' }, timeoutMs }, { signal: run.controller.signal });
          ready = Boolean(w?.verified);
        }
        return { ok: navRes?.ok !== false && ready, ready, url: parsed.href, elapsedMs: Date.now() - started };
      }
      case 'scroll': {
        const steps = Number.isInteger(value?.steps) ? Math.max(1, Math.min(20, value.steps)) : 1;
        const delayMs = Number.isInteger(value?.delayMs) ? Math.max(80, Math.min(2000, value.delayMs)) : 250;
        const page = window?.page || window?.view?.webContents;
        if (page && typeof page.executeJavaScriptInIsolatedWorld === 'function') {
          return runAutoScroll(page, { steps, delayMs, signal: run.controller.signal });
        }
        for (let i = 0; i < steps; i++) {
          await engine.act({ type: 'scroll', direction: 'down', amount: 800 });
        }
        return { scrolled: steps };
      }
      case 'sleep': {
        const ms = Number.isFinite(Number(value)) ? Math.max(10, Math.min(30_000, Math.round(Number(value)))) : 200;
        await delay(ms, undefined, { signal: run.controller.signal });
        return { sleptMs: ms };
      }
      case 'emit':
      case 'emitBatch': {
        const rows = message.method === 'emitBatch' ? value : [value];
        if (!Array.isArray(rows) || !rows.length || rows.length > 500) {
          throw new Error('emitBatch 需要 1 到 500 条有效数据记录。');
        }
        const lines = [];
        for (const r of rows) {
          if (r === undefined || r === null) continue;
          const s = JSON.stringify(r);
          if (Buffer.byteLength(s) > 128 * 1024) throw new Error('单条 emit 记录超过 128 KB 上限。');
          lines.push(s + '\n');
        }
        if (!lines.length) return { emitted: 0, total: record.emittedRows || 0 };
        const payload = lines.join('');
        const target = this.rowsFile(record.id);
        if (run.emittedBytes === undefined) {
          run.emittedBytes = fs.existsSync(target) ? fs.statSync(target).size : 0;
        }
        const currentBytes = run.emittedBytes;
        const addBytes = Buffer.byteLength(payload, 'utf8');
        if (currentBytes + addBytes > MAX_STREAM_ROWS_BYTES) {
          throw new Error('流式采集结果文件已达到 128 MB 上限。');
        }
        await files.appendFile(target, payload, { mode: 0o600 });
        run.emittedBytes = currentBytes + addBytes;
        record.rowsFile = target;
        record.emittedRows = (record.emittedRows || 0) + lines.length;
        if (record.progress && typeof record.progress === 'object') {
          record.progress = { ...record.progress, emittedRows: record.emittedRows };
        }
        await this.save(record);
        this.emit(record);
        return { emitted: lines.length, total: record.emittedRows };
      }
      case 'step': {
        const label = typeof value?.label === 'string' ? value.label.trim().slice(0, 120) : '';
        const detail = typeof value?.detail === 'string' ? value.detail.trim().slice(0, 200) : '';
        if (!label) throw new Error('step 需要非空的步骤说明。');
        record.currentStep = { label, ...(detail && { detail }), at: new Date().toISOString() };
        record.progress = { ...(record.progress && typeof record.progress === 'object' ? record.progress : {}), step: label };
        await this.save(record);
        this.emit(record);
        return { ok: true };
      }
      case 'observe':
        return engine.observe(value ?? {});
      case 'act': {
        if (value?.type === 'pasteImage') throw Error('粘贴本地图片只可通过实时浏览器操作。');
        const start = performance.now();
        let result, failure;
        try {
          result = await engine.act(value ?? {});
          return result;
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          try {
            this.onAction({ jobId: record.id, windowId: record.windowId, type: typeof value?.type === 'string' ? value.type.slice(0, 50) : undefined,
              elapsedMs: Math.round(performance.now() - start), code: failure?.code || result?.code,
              failed: Boolean(failure) || result?.ok === false || result?.verified === false });
          } catch { /* Diagnostics cannot change the action receipt. */ }
        }
      }
      case 'extract':
        return engine.extract(value ?? {});
      case 'wait':
        return engine.wait(value ?? {}, { signal: run.controller.signal });
      case 'feed':
        return this.requestFeed(run, window, value ?? {});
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

  async requestFeed(run, window, options) {
    if (options.mode === 'stop' && run.feed) {
      const feed = run.feed;
      run.feed = undefined;
      return feed.close();
    }
    if (options.mode === 'read' && run.feed) return run.feed.request(options);
    if (options.mode !== 'start' || typeof this.openFeed !== 'function') {
      throw Error('请先启动此任务的同源 JSON 数据流，再读取或停止。');
    }
    run.feed ||= await this.openFeed(window, run.verifiedHandoff);
    try {
      run.controller.signal.throwIfAborted();
      return await run.feed.request(options);
    } catch (error) {
      const feed = run.feed;
      run.feed = undefined;
      await feed.close().catch(() => {});
      throw error;
    }
  }

  finish(run, status, fault, result) {
    if (run.finishing) return run.finishing;
    const { record } = run;
    clearTimeout(run.timer);
    run.controller?.abort();
    run.finishing = Promise.resolve().then(async () => {
      if (status === 'stopped') {
        record.status = 'stopping';
        this.emit(record);
      }
      try {
        await run.worker?.terminate();
        await run.chain.catch(() => {});
        await run.feed?.close().catch(() => {});
        if (run.resourceBlockingPage) {
          await releaseResourcePolicy(run.resourceBlockingPage).catch(() => {});
          run.resourceBlockingPage = undefined;
        }
        if (status !== 'completed' && this.cancellations.has(record.id)) {
          status = 'cancelled';
          fault = null;
        }
        const settled = { ...record, status, error: fault ? String(fault).slice(0, 2000) : null };
        if (status === 'completed') {
          const filename = path.join(this.directory(record.id), 'result.json');
          await replaceFile(filename, json(JSON.parse(result)));
          settled.resultFile = filename;
        }
        await this.save(settled);
        releaseCompletedCheckpoint(settled);
        Object.assign(record, settled);
      } catch (error) {
        record.status = 'failed';
        record.error = String(error.message).slice(0, 2000);
      } finally {
        this.runs.delete(record.id);
        this.pruneScripts();
        this.emit(record);
      }
    });
    return run.finishing;
  }
}

module.exports = { JobManager };
