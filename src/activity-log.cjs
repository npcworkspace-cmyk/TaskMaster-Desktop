'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const HISTORY_FILES = 3;
const MAX_PENDING = 512;
const MAX_RECENT = 200;
const MAX_PENDING_READS = 8;
const MAX_LINE_BYTES = 8192;
const OVERFLOW_ACTION = 'activity_log_overflow';
const NO_FOLLOW = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW || 0;
const TEXT_FIELDS = {
  source: 24, action: 64, phase: 24, status: 24, agent: 96, agentId: 128, profile: 96, profileId: 128,
  windowId: 128, title: 160, code: 64, message: 200, detail: 280, error: 160, requestId: 128, taskId: 128,
};

function originOnly(value) {
  if (typeof value !== 'string' || value.length > 4096) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin.length <= 256) return url.origin;
  } catch {}
  return undefined;
}

function safeText(value, limit) {
  if (typeof value !== 'string') return '';
  return value.slice(0, limit + 160).replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(?:https?|file|blob|data):[^\s<>"']+/gi, url => originOnly(url) || '[redacted]')
    .replace(/(\b(?:authorization|password|passwd|cookie|token|api[_-]?key|secret|sessionid)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:basic|bearer)\s+)?[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9+/_=-]{12,}/gi, '[redacted]')
    .replace(/\b(?:sk[-_]|pk[-_]|ghp_|github_pat_|xox[a-z]-)[\w-]{10,}/gi, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

function eventFields(fields) {
  const event = {};
  for (const [key, limit] of Object.entries(TEXT_FIELDS)) {
    const value = safeText(fields?.[key], limit);
    if (value) event[key] = value;
  }
  const origin = originOnly(fields?.origin);
  if (origin) event.origin = origin;
  const elapsedMs = fields?.elapsedMs;
  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) event.elapsedMs = Math.min(86_400_000, Math.round(elapsedMs));
  return event;
}

async function statIfPresent(filename) {
  try { return await fs.lstat(filename); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function assertLogFile(stat) {
  if (stat && (!stat.isFile() || stat.nlink > 1)) throw Error('An activity log path does not identify a private regular file.');
}

async function openRegular(filename, flags) {
  const initial = await statIfPresent(filename);
  assertLogFile(initial);
  if (!initial && !(flags & constants.O_CREAT)) return undefined;
  const file = await fs.open(filename, flags | NO_FOLLOW, 0o600);
  try {
    const stat = await file.stat();
    assertLogFile(stat);
    if (process.platform !== 'win32' && (flags & (constants.O_WRONLY | constants.O_RDWR)) && (stat.mode & 0o077)) {
      await file.chmod(0o600);
    }
    return { file, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

function readEntry(line) {
  if (!line || line.length > MAX_LINE_BYTES) return undefined;
  try {
    const row = JSON.parse(line);
    if (!Number.isSafeInteger(row?.id) || row.id < 1 || typeof row.at !== 'string' ||
        row.at.length > 30 || !Number.isFinite(Date.parse(row.at))) return undefined;
    const fields = eventFields(row);
    if (fields.action === OVERFLOW_ACTION && fields.source === 'system' &&
        Number.isSafeInteger(row.droppedCount) && row.droppedCount > 0) fields.droppedCount = row.droppedCount;
    if (fields.action) return { id: row.id, at: row.at, ...fields };
  } catch {}
  return undefined;
}

async function readLog(filename, rows, limit) {
  const opened = await openRegular(filename, constants.O_RDONLY);
  if (!opened) return;
  const { file, size } = opened;
  try {
    const length = Math.min(size, MAX_FILE_BYTES);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(buffer, offset, length - offset, start + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const data = buffer.toString('utf8', 0, offset);
    for (let end = data.length; end > 0 && rows.length < limit;) {
      const boundary = data.lastIndexOf('\n', end - 1);
      if (boundary === -1 && start) break;
      if (end - boundary <= MAX_LINE_BYTES + 1) {
        const entry = readEntry(data.slice(boundary + 1, end));
        if (entry) rows.push(entry);
      }
      if (boundary === -1) break;
      end = boundary;
    }
  } finally {
    await file.close();
  }
}

function createActivityLog(directory) {
  if (typeof directory !== 'string' || !directory.trim()) throw new TypeError('Activity log directory is required.');
  directory = path.resolve(directory);
  const logFile = (index = 0) => path.join(directory, index ? 'activity.jsonl.' + index : 'activity.jsonl');
  let operation = Promise.resolve();
  let initialized = false;
  let pending = 0, reading = 0, sequence = 0, size = 0;
  let missingNewline = false;
  let writeError;
  let droppedCount = 0, droppedAt, overflowQueued = false;

  function enqueue(callback) {
    const result = operation.then(callback);
    operation = result.catch(() => {});
    return result;
  }

  async function logDirectory() {
    const stat = await statIfPresent(directory);
    if (stat && !stat.isDirectory()) throw Error('Activity log directory must be a regular local directory.');
    return stat;
  }

  async function findRecent(limit) {
    if (!await logDirectory()) return [];
    const rows = [];
    for (let index = 0; index <= HISTORY_FILES && rows.length < limit; index++) {
      await readLog(logFile(index), rows, limit);
    }
    return rows;
  }

  async function initialize() {
    if (initialized) return;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await logDirectory();
    if (process.platform !== 'win32' && (stat.mode & 0o077)) await fs.chmod(directory, 0o700);
    const [latest] = await findRecent(1);
    sequence = Math.max(sequence, latest?.id || 0);
    const current = await openRegular(logFile(), constants.O_RDONLY);
    size = current?.size || 0;
    missingNewline = false;
    if (current) {
      try {
        if (size) {
          const last = Buffer.alloc(1);
          await current.file.read(last, 0, 1, size - 1);
          missingNewline = last[0] !== 10;
        }
      } finally {
        await current.file.close();
      }
    }
    initialized = true;
  }

  async function syncCurrent() {
    if (!await logDirectory()) return;
    const current = await openRegular(logFile(), constants.O_RDWR);
    if (!current) return;
    try { await current.file.sync(); }
    finally { await current.file.close(); }
  }

  async function rotate() {
    await syncCurrent();
    for (let index = HISTORY_FILES; index > 0; index--) {
      const previous = await statIfPresent(logFile(index - 1));
      if (!previous) continue;
      assertLogFile(previous);
      assertLogFile(await statIfPresent(logFile(index)));
      await fs.rename(logFile(index - 1), logFile(index));
    }
    size = 0;
    missingNewline = false;
  }

  async function append(event) {
    await initialize();
    if (sequence >= Number.MAX_SAFE_INTEGER) throw Error('The activity event ID limit was reached.');
    const line = JSON.stringify({ id: sequence + 1, ...event }) + '\n';
    const bytes = Buffer.byteLength(line);
    if (size + bytes + Number(missingNewline) > MAX_FILE_BYTES) await rotate();
    const opened = await openRegular(logFile(), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND);
    try { await opened.file.appendFile((missingNewline ? '\n' : '') + line, 'utf8'); }
    finally { await opened.file.close(); }
    sequence += 1;
    size += bytes + Number(missingNewline);
    missingNewline = false;
  }

  function rememberWriteError(error) {
    initialized = false;
    writeError ||= error;
  }

  async function appendOverflow() {
    if (!droppedCount) return true;
    const count = droppedCount;
    const at = droppedAt;
    droppedCount = 0;
    droppedAt = undefined;
    try {
      await append({
        at, source: 'system', action: OVERFLOW_ACTION, phase: 'event', status: 'partial',
        droppedCount: count, detail: '日志写入队列已满，已跳过 ' + count + ' 条记录。',
      });
      return true;
    } catch (error) {
      droppedCount = Math.min(Number.MAX_SAFE_INTEGER, droppedCount + count);
      droppedAt = at;
      rememberWriteError(error);
      return false;
    }
  }

  function scheduleOverflow() {
    if (!droppedCount || overflowQueued) return;
    // There can be only one overflow operation beyond the bounded user record queue.
    overflowQueued = true;
    void enqueue(async () => {
      const written = await appendOverflow();
      overflowQueued = false;
      if (written) scheduleOverflow();
    });
  }

  function record(fields) {
    const event = { at: new Date().toISOString(), ...eventFields(fields) };
    if (!event.action || Buffer.byteLength(JSON.stringify(event)) > MAX_LINE_BYTES - 32) return false;
    if (pending >= MAX_PENDING) {
      droppedAt ||= event.at;
      droppedCount = Math.min(Number.MAX_SAFE_INTEGER, droppedCount + 1);
      scheduleOverflow();
      return false;
    }
    scheduleOverflow();
    pending += 1;
    void enqueue(async () => {
      try { await append(event); }
      catch (error) { rememberWriteError(error); }
      finally { pending -= 1; }
    });
    return true;
  }

  function recent({ limit = 100 } = {}) {
    if (reading >= MAX_PENDING_READS) return Promise.reject(Error('Activity logs are busy. Try again shortly.'));
    const count = Number.isFinite(limit) ? Math.min(MAX_RECENT, Math.max(1, Math.trunc(limit))) : 100;
    reading += 1;
    return enqueue(() => findRecent(count)).finally(() => { reading -= 1; });
  }

  function flush() {
    return enqueue(async () => {
      await appendOverflow();
      await syncCurrent();
      if (writeError) {
        const error = writeError;
        writeError = undefined;
        throw error;
      }
    });
  }

  return { directory, record, recent, flush };
}

module.exports = { createActivityLog };
