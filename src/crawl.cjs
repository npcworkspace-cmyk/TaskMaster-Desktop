'use strict';

const fs = require('node:fs');
const files = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Parser } = require('htmlparser2');
const { cleanUrl, withinScope, SECRET } = require('./crawl-url.cjs');
const { extractionOptions } = require('./dom-read.cjs');
const { exportJobResults } = require('./export-results.cjs');
const { removeManagedFile } = require('./managed-cleanup.cjs');

const ACTIVE = new Set(['running', 'stopping']);
const RESUMABLE = new Set(['interrupted', 'stopped', 'failed']);
const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const OMIT_ELEMENTS = new Set(['script', 'style', 'template', 'noscript', 'svg', 'iframe']);
const TEXT_BOUNDARIES = new Set(['article', 'aside', 'br', 'div', 'h1', 'h2', 'h3', 'h4', 'header', 'li', 'main', 'p', 'section', 'td', 'th', 'tr']);
const MAX_LINKS = 240;
const MAX_TEXT = 65536;
const MAX_ORIGIN_REQUESTS = 8;
const ROW_PAGE_BYTES = 64 * 1024;
const RATE_LIMIT_DELAY = 1000;

class Halt extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function integer(value, fallback, minimum, maximum, name) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(name + ' 必须在 ' + minimum + ' 到 ' + maximum + ' 之间。');
  }
  return value;
}

function clipText(text, limit) {
  return text?.slice(0, limit).replace(/[\ud800-\udbff]$/u, '');
}

function normalizeProject(project, browserAvailable) {
  if (!Array.isArray(project?.seeds) || !project.seeds.length || project.seeds.length > 256) {
    throw new Error('请提供 1 到 256 个要采集的页面网址。');
  }
  const seeds = [...new Set(project.seeds.map((raw) => cleanUrl(raw)))];
  if (seeds.includes(null)) throw new Error('采集地址需要是有效的 HTTP 或 HTTPS 网址。');
  const rawScope = project.scope ?? [...new Set(seeds.map((url) => new URL(url).origin + '/'))];
  if (!Array.isArray(rawScope) || !rawScope.length || rawScope.length > 32) {
    throw new Error('请提供 1 到 32 个采集网址范围。');
  }
  const scope = rawScope.map((raw) => {
    const cleaned = cleanUrl(raw);
    if (!cleaned) throw new Error('采集范围需要是有效的 HTTP 或 HTTPS 路径。');
    const { origin, pathname } = new URL(cleaned);
    return { origin, pathname };
  });
  if (!seeds.every((url) => withinScope(url, scope))) throw new Error('每个起始网址必须在声明的采集范围内。');
  if (project.followLinks !== undefined && typeof project.followLinks !== 'boolean') throw new Error('followLinks 必须为布尔值。');
  const render = project.render ?? 'http';
  if (render !== 'http' && render !== 'browser') throw new Error('请选择 http 或 browser 采集。');
  if (render === 'browser' && !browserAvailable) throw new Error('此环境未配置 Chromium 采集。');
  const authenticated = project.authenticated === true;
  if (authenticated && render !== 'browser') throw new Error('登录态采集（authenticated:true）需配合 render:"browser" 使用。');
  const useProfileProxy = project.useProfileProxy === true;
  const resourcePolicy = project.resourcePolicy;
  if (resourcePolicy !== undefined && !['turbo', 'media', 'none'].includes(resourcePolicy)) {
    throw new Error('resourcePolicy 必须为 turbo、media 或 none。');
  }
  const extractMode = project.extractMode ?? 'raw';
  if (!['raw', 'article', 'table', 'rows'].includes(extractMode)) {
    throw new Error('extractMode 必须为 raw、article、table 或 rows。');
  }
  if (extractMode !== 'raw' && render !== 'browser') {
    throw new Error('结构化抽取模式（article / table / rows）需配合 render:"browser" 使用。');
  }
  let selector, fields;
  if (extractMode === 'rows') {
    const validated = extractionOptions({ selector: project.selector, fields: project.fields });
    selector = validated.selector;
    fields = project.fields;
  } else if (project.selector !== undefined) {
    if (typeof project.selector !== 'string' || !project.selector.trim() || project.selector.length > 320) {
      throw new Error('selector 需要是 1 到 320 个字符的 CSS 选择器。');
    }
    selector = project.selector.trim();
  }
  const maxChars = project.maxChars !== undefined ? integer(project.maxChars, 24000, 200, 65536, '单页正文上限') : undefined;
  const scrollSteps = project.scrollSteps !== undefined ? integer(project.scrollSteps, 0, 0, 20, '滚动步数') : 0;
  const scrollDelayMs = project.scrollDelayMs !== undefined ? integer(project.scrollDelayMs, 250, 100, 2000, '滚动间隔') : 250;
  let linkSelector;
  if (project.linkSelector !== undefined) {
    if (typeof project.linkSelector !== 'string' || !project.linkSelector.trim() || project.linkSelector.length > 300) {
      throw new Error('linkSelector 需要是 1 到 300 个字符的 CSS 选择器。');
    }
    linkSelector = project.linkSelector.trim();
  }
  let urlPattern;
  if (project.urlPattern !== undefined) {
    if (typeof project.urlPattern !== 'string' || !project.urlPattern.trim() || project.urlPattern.length > 200) {
      throw new Error('urlPattern 需要是 1 到 200 个字符的正则表达式。');
    }
    try { new RegExp(project.urlPattern.trim()); } catch { throw new Error('urlPattern 不是有效的正则表达式。'); }
    urlPattern = project.urlPattern.trim();
  }
  const feedPrefix = typeof project.feedPrefix === 'string' && project.feedPrefix.trim()
    ? project.feedPrefix.trim().slice(0, 200) : undefined;
  const feedAllowSubdomains = project.feedAllowSubdomains === true;
  const feedPick = Array.isArray(project.feedPick)
    ? project.feedPick.filter(x => typeof x === 'string' && x.trim()).slice(0, 24) : undefined;
  const feedGraphqlOperation = typeof project.feedGraphqlOperation === 'string' && project.feedGraphqlOperation.trim()
    ? project.feedGraphqlOperation.trim().slice(0, 120) : undefined;

  const strategy = project.strategy ?? 'auto';
  if (!['auto', 'fast', 'cautious'].includes(strategy)) throw Error('采集策略必须为 auto、fast 或 cautious。');
  const purpose = typeof project.purpose === 'string' ? project.purpose.trim().slice(0, 160) : '';
  const readySelector = project.readySelector;
  if (readySelector !== undefined && (render !== 'browser' || typeof readySelector !== 'string'
      || !readySelector.trim() || readySelector.length > 300)) {
    throw new Error('Chromium 等待选择器需要是 1 到 300 个字符的 CSS 选择器。');
  }
  const rawConcurrency = integer(project.concurrency, authenticated ? 3 : 8, 1, 16, '并发数');
  const concurrency = authenticated ? Math.min(4, rawConcurrency) : rawConcurrency;
  const perOrigin = integer(project.perOrigin, authenticated ? Math.min(4, concurrency) : 4, 1, MAX_ORIGIN_REQUESTS, '每站并发数');
  return {
    seeds, scope, followLinks: project.followLinks === true, render, strategy, readySelector, purpose,
    ...(authenticated && { authenticated: true }),
    ...(useProfileProxy && { useProfileProxy: true }),
    ...(resourcePolicy && { resourcePolicy }),
    ...(extractMode !== 'raw' && { extractMode }),
    ...(selector && { selector }),
    ...(fields && { fields }),
    ...(maxChars !== undefined && { maxChars }),
    ...(scrollSteps > 0 && { scrollSteps, scrollDelayMs }),
    ...(linkSelector && { linkSelector }),
    ...(urlPattern && { urlPattern }),
    ...(feedPrefix && { feedPrefix, ...(feedAllowSubdomains && { feedAllowSubdomains: true }), ...(feedPick?.length && { feedPick }), ...(feedGraphqlOperation && { feedGraphqlOperation }) }),
    maxPages: integer(project.maxPages, 250, 1, 5000, '最大页面数'),
    concurrency, perOrigin,
    maxBytes: integer(project.maxBytes, 1024 * 1024, 1024, 8 * 1024 * 1024, '单页字节上限'),
    maxOutputBytes: integer(project.maxOutputBytes, 128 * 1024 * 1024, 1024, 512 * 1024 * 1024, '文件字节上限'),
    retries: integer(project.retries, 2, 0, 4, '重试次数'),
    deadlineMs: integer(project.deadlineMs, 2 * 60 * 60 * 1000, 1000, 12 * 60 * 60 * 1000, '任务时限'),
    requestTimeoutMs: integer(project.requestTimeoutMs, 15000, 500, 120000, '单次请求超时'),
  };
}

function decodeType(contentType, prefix = '') {
  const charset = /charset\s*=\s*["']?([a-z\d_-]+)/i.exec(contentType)?.[1]
    || /<meta\b[^>]{0,200}\bcharset\s*=\s*["']?([a-z\d_-]+)/i.exec(prefix)?.[1]
    || 'utf-8';
  try { return new TextDecoder(charset); } catch { return new TextDecoder(); }
}

function linkList(raw, base, scope) {
  const found = new Set();
  for (const href of raw) {
    const url = cleanUrl(href, base);
    if (url && withinScope(url, scope)) found.add(url);
    if (found.size >= MAX_LINKS) break;
  }
  return [...found];
}

function htmlCapture() {
  let title = '';
  let text = '';
  let base;
  let depth = 0;
  let inTitle = false;
  const links = new Set();
  const parser = new Parser({
    onopentag(name, attributes) {
      if (OMIT_ELEMENTS.has(name)) depth += 1;
      if (depth) return;
      if (name === 'title') inTitle = true;
      if (name === 'base' && !base && attributes.href) base = attributes.href;
      if (links.size < MAX_LINKS * 2 && attributes.href
          && (name === 'a' || name === 'area' || (name === 'link' && attributes.rel === 'next'))) links.add(attributes.href);
      if (text.length < MAX_TEXT && TEXT_BOUNDARIES.has(name)) text += ' ';
    },
    onclosetag(name) {
      if (OMIT_ELEMENTS.has(name) && depth) depth -= 1;
      if (!depth && text.length < MAX_TEXT && TEXT_BOUNDARIES.has(name)) text += ' ';
      if (name === 'title') inTitle = false;
    },
    ontext(value) {
      if (depth) return;
      if (inTitle) title += value.slice(0, Math.max(0, 1024 - title.length));
      else text += value.slice(0, Math.max(0, MAX_TEXT - text.length));
    },
  });
  return {
    write: (value) => parser.write(value),
    finish(url, scope) {
      parser.end();
      return {
        title: title.replace(/\s+/g, ' ').trim(), text: text.replace(/\s+/g, ' ').trim(),
        links: linkList(links, cleanUrl(base, url) || url, scope),
      };
    },
  };
}

async function readBody(response, project, url) {
  const contentType = response.headers.get('content-type') || '';
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  const html = mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
  const json = mediaType === 'application/json' || mediaType.endsWith('+json');
  const text = mediaType === 'text/plain';
  if (Number(response.headers.get('content-length')) > project.maxBytes) {
    await response.body?.cancel();
    return { mediaType, error: '响应超过单页字节上限。', links: [] };
  }
  if (!response.body) return { mediaType, bytes: 0, links: [] };
  if (!html && !json && !text) {
    await response.body.cancel();
    return { mediaType, error: '响应类型不支持采集。', links: [] };
  }

  const reader = response.body.getReader();
  const parsed = html ? htmlCapture() : null;
  const parts = [];
  const prefixParts = [];
  const sniff = html && !/charset\s*=/i.test(contentType);
  let bytes = 0;
  let decoder;
  const parseChunk = (chunk) => {
    if (!decoder) {
      const prefix = html ? Buffer.from(chunk.subarray(0, 2048)).toString('latin1') : '';
      decoder = decodeType(contentType, prefix);
    }
    const decoded = decoder.decode(chunk, { stream: true });
    if (parsed) parsed.write(decoded);
    else parts.push(decoded);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > project.maxBytes) {
        await reader.cancel();
        return { mediaType, bytes, error: '响应超过单页字节上限。', links: [] };
      }
      if (sniff && !decoder) {
        prefixParts.push(value);
        if (bytes >= 2048) {
          parseChunk(Buffer.concat(prefixParts));
          prefixParts.length = 0;
        }
      } else parseChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (prefixParts.length) parseChunk(Buffer.concat(prefixParts));
  const remaining = decoder?.decode() || '';
  if (parsed) {
    parsed.write(remaining);
    return { mediaType, bytes, ...parsed.finish(url, project.scope) };
  }
  parts.push(remaining);
  if (!json) return { mediaType, bytes, text: parts.join('').slice(0, MAX_TEXT), links: [] };
  try {
    const data = JSON.parse(parts.join(''), (key, value) => SECRET.test(key) ? '[已隐藏]' : value);
    const rawLinks = [data?.next, data?.next_url, data?.nextPageUrl, data?.links?.next, data?._links?.next];
    const links = linkList(rawLinks.map((item) => typeof item === 'object' && item !== null ? item.href : item), url, project.scope);
    return { mediaType, bytes, data, links };
  } catch {
    return { mediaType, bytes, error: 'JSON 响应无法解析。', links: [] };
  }
}

function retryAfter(value) {
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const wait = Number(value) * 1000;
    return Number.isFinite(wait) ? wait : null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : Math.max(0, time - Date.now());
}

function originBackoff(status, header) {
  return retryAfter(header) ?? (status === 429 ? RATE_LIMIT_DELAY : null);
}

async function sleep(milliseconds, signal) {
  let remaining = milliseconds;
  while (remaining > 0) {
    signal.throwIfAborted();
    const chunk = Math.min(remaining, 60000);
    await delay(chunk, undefined, { signal });
    remaining -= chunk;
  }
}

async function replaceJson(file, value) {
  const temporary = file + '.tmp';
  await files.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await files.rename(temporary, file);
}

async function* readLines(filename, byteStart = 0) {
  let carry = Buffer.alloc(0);
  let offset = byteStart;
  const stream = fs.createReadStream(filename, { start: byteStart });
  for await (const chunk of stream) {
    const buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let start = 0;
    for (let end = buffer.indexOf(10); end !== -1; end = buffer.indexOf(10, start)) {
      const size = end + 1 - start;
      offset += size;
      yield { size, offset, row: JSON.parse(buffer.toString('utf8', start, end)) };
      start = end + 1;
    }
    carry = buffer.subarray(start);
    if (carry.length > 16 * 1024 * 1024) throw new Error('无法解析采集结果中的超长记录。');
  }
}

function crawlSummary(record) {
  const { id, windowId, profileId, kind, purpose, status, createdAt, updatedAt, resultFile, hasCheckpoint, error, progress,
    project, verification } = record;
  return { id, windowId, kind, purpose, status, createdAt, updatedAt, resultFile, hasCheckpoint, error,
    ...(profileId && { profileId }),
    progress: { ...progress },
    ...(verification && { verification }),
    project: {
      render: project.render, strategy: project.strategy || 'auto', seedCount: project.seeds.length,
      maxPages: project.maxPages, concurrency: project.concurrency,
      ...(project.authenticated && { authenticated: true }),
      ...(project.extractMode && project.extractMode !== 'raw' && { extractMode: project.extractMode }),
      ...(project.resourcePolicy && { resourcePolicy: project.resourcePolicy }),
    } };
}

function journalWriter(handle, startBytes, maximumBytes) {
  const pending = [];
  let writing = false;
  let committedBytes = startBytes;

  async function flush() {
    while (pending.length) {
      const group = pending.splice(0);
      const accepted = [];
      let reserved = committedBytes;
      for (const entry of group) {
        if (reserved + entry.bytes > maximumBytes) {
          entry.reject(new Halt('interrupted', '已达到采集结果文件上限。'));
        } else {
          accepted.push(entry);
          reserved += entry.bytes;
        }
      }
      if (!accepted.length) continue;
      try {
        const batch = Buffer.from(accepted.map((entry) => entry.line).join(''), 'utf8');
        let written = 0;
        while (written < batch.length) {
          const { bytesWritten } = await handle.write(batch, written, batch.length - written, committedBytes + written);
          if (!bytesWritten) throw new Error('无法写入采集结果。');
          written += bytesWritten;
        }
        await handle.sync();
        committedBytes = reserved;
        for (const entry of accepted) entry.resolve();
      } catch (error) {
        try {
          await handle.truncate(committedBytes);
          await handle.sync();
        } catch (repairError) {
          error = new Error('无法保存或修复采集结果文件。', { cause: repairError });
        }
        for (const entry of accepted) entry.reject(error);
      }
    }
    writing = false;
  }

  return (row) => new Promise((resolve, reject) => {
    const line = JSON.stringify(row) + '\n';
    pending.push({ line, bytes: Buffer.byteLength(line), resolve, reject });
    if (!writing) {
      writing = true;
      setImmediate(flush);
    }
  });
}

class CrawlManager {
  constructor({ root, getWindow, onChange = () => {}, browserPage, resolveHttpProxy = null, onJobEnd = null, maxRequestsPerDay = 10000 }) {
    this.root = path.resolve(root);
    this.getWindow = getWindow;
    this.onChange = onChange;
    this.browserPage = browserPage;
    this.resolveHttpProxy = typeof resolveHttpProxy === 'function' ? resolveHttpProxy : null;
    this.onJobEnd = typeof onJobEnd === 'function' ? onJobEnd : null;
    this.maxRequestsPerDay = integer(maxRequestsPerDay, 10000, 1, 100000, '每日请求上限');
    this.records = new Map();
    this.resultOffsets = new Map();
    this.runs = new Map();
    this.pending = new Map();
    this.cancellations = new Map();
    this.origins = new Map();
    this.usageFile = path.join(this.root, 'requests.log');
    this.usage = new Map();
    this.usageChain = Promise.resolve();
    this.closing = false;
    fs.mkdirSync(this.root, { recursive: true });
    this.managedRoot = fs.realpathSync(this.root);
    this.loadRecords();
  }

  loadRecords() {
    if (fs.existsSync(this.usageFile)) {
      const dates = fs.readFileSync(this.usageFile, 'utf8').split('\n');
      for (const day of dates) if (/^\d{4}-\d{2}-\d{2}$/.test(day)) this.usage.set(day, (this.usage.get(day) || 0) + 1);
    }
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/i.test(entry.name)) continue;
      try {
        const record = JSON.parse(fs.readFileSync(this.recordFile(entry.name), 'utf8'));
        if (record.id !== entry.name || typeof record.windowId !== 'string' || !record.project) continue;
        record.resultFile = record.resultCleared ? null : this.outputFile(entry.name);
        if (ACTIVE.has(record.status)) {
          record.status = 'interrupted';
          record.updatedAt = new Date().toISOString();
          record.hasCheckpoint = true;
          fs.writeFileSync(this.recordFile(entry.name) + '.tmp', JSON.stringify(record), { mode: 0o600 });
          fs.renameSync(this.recordFile(entry.name) + '.tmp', this.recordFile(entry.name));
        }
        this.records.set(record.id, record);
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    }
  }

  recordFile(id) { return path.join(this.root, id, 'crawl.json'); }
  outputFile(id) { return path.join(this.root, id, 'results.ndjson'); }

  list(id) {
    return [...this.records.values()].filter((record) => !id || record.windowId === id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((record) => structuredClone(record));
  }

  summaries(id) {
    return [...this.records.values()].filter(record => !id || record.windowId === id).map(crawlSummary);
  }

  has(jobId) { return this.records.has(jobId); }

  owns(id) { return this.pending.has(id) || [...this.runs.values()].some((run) => run.record.windowId === id); }

  assertGate(id, priorApproval) {
    if (this.closing) throw new Error('TaskMaster Desktop 正在关闭。');
    const window = typeof id === 'string' && id ? this.getWindow(id) : undefined;
    if (!window || (window.collectionEnabled !== true && priorApproval !== true)) {
      throw new Error('请先在当前浏览器窗口点击「打开采集模式」。');
    }
    if (this.owns(id)) throw new Error('当前窗口已有采集任务。');
    return window;
  }

  async submit({ id, project } = {}) {
    const { profileId } = this.assertGate(id);
    const normalized = normalizeProject(project, typeof this.browserPage === 'function');
    const waiting = Promise.withResolvers();
    this.pending.set(id, waiting.promise);
    try {
      const jobId = randomUUID();
      const time = new Date().toISOString();
      const record = {
        id: jobId, windowId: id, kind: 'crawl', purpose: normalized.purpose || '网页采集',
        ...(profileId && { profileId }),
        status: 'running', project: normalized, createdAt: time, updatedAt: time,
        resultFile: this.outputFile(jobId), hasCheckpoint: true, error: null,
        progress: { done: 0, total: normalized.maxPages, succeeded: 0, failed: 0, rowsPerSecond: 0 },
      };
      await files.mkdir(path.dirname(record.resultFile), { mode: 0o700 });
      await files.writeFile(record.resultFile, '', { flag: 'wx', mode: 0o600 });
      await this.accept(record);
      return structuredClone(record);
    } finally {
      this.pending.delete(id);
      waiting.resolve();
    }
  }

  async resume({ id, jobId, retryFailed = false } = {}, { priorApproval } = {}) {
    if (retryFailed === true) return this.retryFailed({ id, jobId }, { priorApproval });
    this.assertGate(id, priorApproval);
    const record = this.records.get(jobId);
    if (!record || record.windowId !== id || this.cancellations.has(jobId) || !RESUMABLE.has(record.status)) {
      throw new Error('找不到此窗口可继续的采集任务。');
    }
    const waiting = Promise.withResolvers();
    this.pending.set(id, waiting.promise);
    try {
      await this.accept(record, { priorApproval });
      return structuredClone(record);
    } finally {
      this.pending.delete(id);
      waiting.resolve();
    }
  }

  async retryFailed({ id, jobId } = {}, { priorApproval } = {}) {
    const record = this.records.get(jobId);
    const targetWindowId = id || record?.windowId;
    this.assertGate(targetWindowId, priorApproval);
    if (!record || (id && record.windowId !== id) || this.cancellations.has(jobId) || ACTIVE.has(record.status)) {
      throw new Error('找不到可重试失败项的采集任务。');
    }
    if (!record.resultFile || !fs.existsSync(record.resultFile)) {
      throw new Error('该采集任务的结果文件已清理，无法重试失败项。');
    }
    const waiting = Promise.withResolvers();
    this.pending.set(targetWindowId, waiting.promise);
    try {
      const keptLines = [];
      const failedUrls = [];
      const failedSeen = new Set();
      for await (const item of readLines(record.resultFile)) {
        if (item.row?.error) {
          if (item.row.requestedUrl && !failedSeen.has(item.row.requestedUrl)) {
            failedSeen.add(item.row.requestedUrl);
            failedUrls.push(item.row.requestedUrl);
          }
        } else {
          keptLines.push(JSON.stringify(item.row) + '\n');
        }
      }
      if (!failedUrls.length) {
        throw new Error('该采集任务没有失败的页面需要重试。');
      }
      const tmp = record.resultFile + '.retry.tmp';
      await files.writeFile(tmp, keptLines.join(''), { mode: 0o600 });
      await files.rename(tmp, record.resultFile);
      this.resultOffsets.delete(jobId);
      record.retryUrls = failedUrls;
      record.status = 'stopped';
      record.hasCheckpoint = true;
      await this.accept(record, { priorApproval: true });
      return structuredClone(record);
    } finally {
      this.pending.delete(targetWindowId);
      waiting.resolve();
    }
  }

  async exportResults({ jobId, format = 'csv', outputPath } = {}) {
    const record = this.records.get(jobId);
    if (!record || !record.resultFile) throw new Error('找不到该采集任务的结果文件。');
    return exportJobResults({ inputFile: record.resultFile, format, outputPath, jobMeta: record });
  }

  async accept(record, { priorApproval } = {}) {
    const window = this.getWindow(record.windowId);
    if (this.closing || !window || (window.collectionEnabled !== true && priorApproval !== true)) {
      throw new Error('请确认当前窗口仍已打开采集模式。');
    }
    if (record.profileId && record.profileId !== window.profileId) throw new Error('当前窗口的 Profile 已切换，请返回原 Profile。');
    if (priorApproval === true && (this.records.get(record.id) !== record || record.hasCheckpoint !== true ||
        !RESUMABLE.has(record.status))) {
      throw new Error('此采集任务没有已保存的断点。');
    }
    if (record.project.render === 'browser' && typeof this.browserPage !== 'function') {
      throw new Error('此环境未配置 Chromium 采集。');
    }
    if (!record.profileId && window.profileId) record.profileId = window.profileId;
    record.status = 'running';
    record.error = null;
    delete record.verification;
    record.updatedAt = new Date().toISOString();
    await replaceJson(this.recordFile(record.id), record);
    this.records.set(record.id, record);
    const controller = new AbortController();
    const run = { record, controller, start: Date.now(), lastEmit: 0, verifications: new Map() };
    this.runs.set(record.id, run);
    run.result = this.work(run);
    void run.result.catch(() => {});
    this.emit(record);
  }

  emit(record) {
    try { this.onChange(structuredClone(record)); } catch { /* UI can reattach to the job. */ }
  }

  async stop(jobId) {
    const run = this.runs.get(jobId);
    if (!run) throw new Error('这个采集任务没有在运行。');
    run.record.status = 'stopping';
    run.record.updatedAt = new Date().toISOString();
    this.emit(run.record);
    run.controller.abort(new Halt('stopped'));
    await run.result;
    return structuredClone(run.record);
  }

  cancel(jobId) {
    if (this.cancellations.has(jobId)) return this.cancellations.get(jobId);
    const cancellation = Promise.resolve().then(async () => {
      const record = this.records.get(jobId);
      if (!record) throw new Error('找不到此采集任务。');
      if (record.status === 'cancelled') return structuredClone(record);
      const pending = this.pending.get(record.windowId);
      if (pending) await pending;
      const run = this.runs.get(jobId);
      if (run) {
        run.controller.abort(new Halt('cancelled'));
        await run.result;
      }
      if (record.status === 'cancelled') return structuredClone(record);
      if (!RESUMABLE.has(record.status)) throw new Error('此采集任务已结束，无法取消。');
      const cancelled = { ...record, status: 'cancelled', error: null, updatedAt: new Date().toISOString() };
      delete cancelled.verification;
      await replaceJson(this.recordFile(jobId), cancelled);
      delete record.verification;
      Object.assign(record, cancelled);
      this.emit(record);
      return structuredClone(record);
    }).finally(() => this.cancellations.delete(jobId));
    this.cancellations.set(jobId, cancellation);
    return cancellation;
  }

  async close() {
    this.closing = true;
    await Promise.all(this.pending.values());
    await Promise.allSettled(this.cancellations.values());
    const runs = [...this.runs.values()];
    for (const run of runs) run.controller.abort(new Halt('interrupted'));
    await Promise.allSettled(runs.map((run) => run.result));
    await this.usageChain.catch(() => {});
    for (const state of this.origins.values()) clearTimeout(state.expiryTimer);
    this.origins.clear();
  }

  async cleanup(includeResults) {
    const result = { temporary: 0, outputs: 0 };
    for (const record of this.records.values()) {
      if (ACTIVE.has(record.status) || this.pending.has(record.windowId) || this.cancellations.has(record.id)) continue;
      const directory = path.join(this.managedRoot, record.id);
      if (await removeManagedFile(directory, 'crawl.json.tmp')) result.temporary++;
      if (includeResults && record.status === 'completed' && record.resultFile &&
          await removeManagedFile(directory, 'results.ndjson')) {
        record.resultCleared = true;
        record.resultFile = null;
        this.resultOffsets.delete(record.id);
        await replaceJson(this.recordFile(record.id), record);
        result.outputs++;
      }
    }
    return result;
  }

  async rows({ id, jobId, after, limit, includeLinks = true, maxTextChars } = {}) {
    const record = this.records.get(jobId);
    if (!record || record.windowId !== id) throw new Error('找不到此窗口的采集结果。');
    if (!record.resultFile) throw Error('此采集结果已清理。');
    const start = integer(after, 0, 0, 5000, '结果起始位置');
    const length = integer(limit, 20, 1, 100, '结果行数');
    const textLimit = integer(maxTextChars, undefined, 0, MAX_TEXT, '每行正文字符数');
    if (typeof includeLinks !== 'boolean') throw Error('includeLinks 需要布尔值。');
    const rows = [];
    let cursor = 0;
    let bytes = 0;
    const offsets = this.resultOffsets.get(jobId) || new Map([[0, 0]]);
    this.resultOffsets.set(jobId, offsets);
    let byteStart = 0;
    for (const [line, offset] of offsets) {
      if (line <= start && line > cursor) { cursor = line; byteStart = offset; }
    }
    let more = false;
    for await (const item of readLines(record.resultFile, byteStart)) {
      cursor += 1;
      if (cursor % 32 === 0 && cursor <= record.progress.done) offsets.set(cursor, item.offset);
      if (cursor <= start) continue;
      let { row } = item;
      let size = item.size - 1;
      const clipped = textLimit !== undefined && typeof row.text === 'string' && row.text.length > textLimit;
      if (clipped || !includeLinks) {
        row = { ...row };
        if (clipped) {
          row.text = clipText(row.text, textLimit);
          row.truncated = true;
        }
        if (!includeLinks) delete row.links;
        size = Buffer.byteLength(JSON.stringify(row));
      }
      if (size > ROW_PAGE_BYTES) {
        const { data, links, text, ...metadata } = row;
        row = { ...metadata, text: clipText(text, 16000), truncated: true };
        size = Buffer.byteLength(JSON.stringify(row));
        if (size > ROW_PAGE_BYTES && row.text) {
          row.text = clipText(row.text, 8000);
          size = Buffer.byteLength(JSON.stringify(row));
        }
      }
      if (rows.length >= length || (rows.length && bytes + size > ROW_PAGE_BYTES)) {
        more = true;
        break;
      }
      rows.push(row);
      if (cursor <= record.progress.done) offsets.set(cursor, item.offset);
      bytes += size;
    }
    const next = start + rows.length;
    return { rows, next, done: !ACTIVE.has(record.status) && !more };
  }

  async reserveRequest(signal) {
    const step = this.usageChain.then(async () => {
      signal.throwIfAborted();
      const day = new Date().toISOString().slice(0, 10);
      if ((this.usage.get(day) || 0) >= this.maxRequestsPerDay) {
        throw new Halt('interrupted', '已达到每日 HTTP 请求上限。');
      }
      await files.appendFile(this.usageFile, day + '\n', { mode: 0o600 });
      this.usage.set(day, (this.usage.get(day) || 0) + 1);
    });
    this.usageChain = step.catch(() => {});
    return step;
  }

  async withOrigin(url, signal, request) {
    const origin = new URL(url).origin;
    const state = this.origins.get(origin) || { active: 0, waiting: 0, cooldown: 0, waiters: new Set() };
    this.origins.set(origin, state);
    clearTimeout(state.expiryTimer);
    state.expiryTimer = undefined;
    state.waiting += 1;
    let acquired = false;
    try {
      while (true) {
        signal.throwIfAborted();
        if (state.cooldown > Date.now()) await sleep(state.cooldown - Date.now(), signal);
        else if (state.active < MAX_ORIGIN_REQUESTS) break;
        else await new Promise((resolve) => {
          const wake = () => {
            state.waiters.delete(wake);
            signal.removeEventListener('abort', wake);
            resolve();
          };
          state.waiters.add(wake);
          signal.addEventListener('abort', wake, { once: true });
        });
      }
      state.active += 1;
      state.waiting -= 1;
      acquired = true;
      await this.reserveRequest(signal);
      signal.throwIfAborted();
      return await request(state);
    } finally {
      if (acquired) {
        state.active -= 1;
        state.waiters.values().next().value?.();
      } else state.waiting -= 1;
      if (!state.active && !state.waiting) this.expireOrigin(origin, state);
    }
  }

  expireOrigin(origin, state) {
    const remaining = state.cooldown - Date.now();
    if (remaining <= 0 || this.closing) {
      this.origins.delete(origin);
      return;
    }
    state.expiryTimer = setTimeout(() => this.expireOrigin(origin, state), Math.min(remaining, 2_147_483_647));
    state.expiryTimer.unref();
  }

  async fetchPage(url, run) {
    const { record, controller, cautiousOrigins } = run;
    const { project } = record;
    const signal = controller.signal;
    const origin = new URL(url).origin;
    let strategy = project.strategy === 'cautious' || cautiousOrigins.has(origin) ? 'cautious' : 'fast';
    let fallbackReason;
    let attempts = 0;
    let retries = 0;
    const timing = Date.now();
    const onVerification = ({ url: challengeUrl, state }) => {
      if (signal.aborted) return;
      if (state === 'cleared') run.verifications.delete(url);
      else run.verifications.set(url, { state, url: cleanUrl(challengeUrl) || url });
      const pending = [...run.verifications.values()];
      if (pending.length) record.verification = pending.find(item => item.state === 'expired') || pending[0];
      else delete record.verification;
      record.updatedAt = new Date().toISOString();
      this.emit(record);
    };
    for (;;) {
      signal.throwIfAborted();
      attempts += 1;
      try {
        const response = project.render === 'browser'
          ? await this.captureBrowser(url, project, signal, record.id, { strategy, onVerification, profileId: record.profileId })
          : await this.captureHttp(url, project, signal, record.profileId);
        if (!RETRYABLE.has(response.status) || retries >= project.retries) {
          const { retryDelay, ...result } = response;
          return { ...result, requestedUrl: url, attempts, elapsedMs: Date.now() - timing, strategy,
            ...(fallbackReason && { fallbackReason }) };
        }
        await sleep(response.retryDelay ?? 250 * 2 ** retries, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Halt) throw error;
        if (error.code === 'verification_required') {
          throw new Halt('interrupted', '网页需要人工验证，已保留采集断点。');
        }
        if (error.code === 'readiness_timeout' && strategy === 'fast' && error.mediaBlocked &&
            (project.strategy ?? 'auto') === 'auto') {
          fallbackReason = 'media_filtered_readiness_timeout';
          cautiousOrigins.add(origin);
          strategy = 'cautious';
          continue;
        }
        if (retries >= project.retries) return {
          requestedUrl: url, url, status: null, links: [], error: String(error.message).slice(0, 240),
          attempts, elapsedMs: Date.now() - timing, strategy, ...(fallbackReason && { fallbackReason }),
        };
        await sleep(250 * 2 ** retries, signal);
      }
      retries += 1;
    }
  }

  async fetchViaHttpProxy(targetUrl, proxyUrl, { timeoutMs, signal }) {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrl);
    const proxyAuth = proxy.username || proxy.password
      ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')
      : undefined;
    const headers = {
      accept: 'application/json,text/html,application/xhtml+xml,text/plain',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    };
    const isHttps = target.protocol === 'https:';
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);

    const wrapIncoming = (res) => {
      const hdrMap = new Map(Object.entries(res.headers || {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v ?? '')]));
      const stream = new ReadableStream({
        start(controller) {
          res.on('data', chunk => controller.enqueue(chunk));
          res.on('end', () => controller.close());
          res.on('error', err => controller.error(err));
        },
        cancel() {
          res.destroy();
        },
      });
      return {
        status: res.statusCode || 0,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: { get: k => hdrMap.get(String(k).toLowerCase()) ?? null },
        body: stream,
      };
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(val);
      };
      let activeReq = null;
      let activeSock = null;
      const onAbort = () => {
        activeReq?.destroy();
        activeSock?.destroy();
        done(reject, signal.reason || new Error('Aborted'));
      };
      if (signal?.aborted) return done(reject, signal.reason || new Error('Aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        activeReq?.destroy();
        activeSock?.destroy();
        done(reject, new Error('代理 HTTP 请求超时。'));
      }, timeoutMs);
      timer.unref?.();

      if (!isHttps) {
        const reqHeaders = { ...headers, host: target.host, ...(proxyAuth && { 'proxy-authorization': proxyAuth }) };
        activeReq = http.request({
          host: proxy.hostname,
          port: proxyPort,
          method: 'GET',
          path: target.href,
          headers: reqHeaders,
        }, res => done(resolve, wrapIncoming(res)));
        activeReq.on('error', err => done(reject, err));
        activeReq.end();
        return;
      }

      const targetPort = Number(target.port) || 443;
      const connectReq = http.request({
        host: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: {
          host: `${target.hostname}:${targetPort}`,
          ...(proxyAuth && { 'proxy-authorization': proxyAuth }),
        },
      });
      activeReq = connectReq;
      connectReq.on('connect', (res, socket) => {
        activeSock = socket;
        if (res.statusCode !== 200) {
          socket.destroy();
          return done(reject, new Error(`代理隧道建立失败（HTTP ${res.statusCode}）`));
        }
        const tlsSocket = tls.connect({ socket, servername: target.hostname });
        activeSock = tlsSocket;
        const innerReq = https.request({
          host: target.hostname,
          port: targetPort,
          method: 'GET',
          path: `${target.pathname}${target.search}`,
          headers: { ...headers, host: target.host },
          createConnection: () => tlsSocket,
        }, innerRes => done(resolve, wrapIncoming(innerRes)));
        activeReq = innerReq;
        innerReq.on('error', err => done(reject, err));
        innerReq.end();
      });
      connectReq.on('error', err => done(reject, err));
      connectReq.end();
    });
  }

  async captureHttp(start, project, signal, profileId) {
    let url = start;
    const proxyUrl = project.useProfileProxy && this.resolveHttpProxy && profileId
      ? await this.resolveHttpProxy(profileId).catch(() => null)
      : null;
    for (let hop = 0; hop <= 5; hop += 1) {
      const result = await this.withOrigin(url, signal, async (origin) => {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(project.requestTimeoutMs)]);
        const response = proxyUrl
          ? await this.fetchViaHttpProxy(url, proxyUrl, { timeoutMs: project.requestTimeoutMs, signal })
          : await fetch(url, {
              redirect: 'manual', credentials: 'omit', signal: timeout,
              headers: { accept: 'application/json,text/html,application/xhtml+xml,text/plain' },
            });
        const status = response.status;
        const wait = originBackoff(status, response.headers.get('retry-after'));
        if (wait !== null && (RETRYABLE.has(status) || REDIRECT.has(status))) {
          origin.cooldown = Math.max(origin.cooldown, Date.now() + wait);
        }
        if (REDIRECT.has(status)) {
          await response.body?.cancel();
          return { status, redirect: cleanUrl(response.headers.get('location'), url), retryDelay: wait };
        }
        if (!response.ok) {
          await response.body?.cancel();
          return { url, status, error: 'HTTP ' + status, links: [], retryDelay: wait };
        }
        return { url, status, ...await readBody(response, project, url) };
      });
      if (!REDIRECT.has(result.status)) return result;
      if (!result.redirect || !withinScope(result.redirect, project.scope)) {
        return { url, status: result.status, error: '重定向超出采集范围。', links: [] };
      }
      if (hop === 5) return { url, status: result.status, error: '重定向次数超过上限。', links: [] };
      if (result.retryDelay !== null) await sleep(result.retryDelay, signal);
      url = result.redirect;
    }
  }

  async captureBrowser(url, project, signal, jobId, { strategy, onVerification, profileId }) {
    return this.withOrigin(url, signal, async (origin) => {
      const inScope = (candidate) => {
        const normalized = cleanUrl(candidate);
        return normalized ? withinScope(normalized, project.scope) : false;
      };
      let retryDelay = null;
      const response = await this.browserPage({
        url, signal, availableAt: () => origin.cooldown, maxBytes: project.maxBytes, inScope, scope: project.scope, jobId,
        profileId,
        authenticated: project.authenticated === true,
        resourcePolicy: project.resourcePolicy,
        extractMode: project.extractMode || 'raw',
        selector: project.selector,
        fields: project.fields,
        maxChars: project.maxChars,
        scrollSteps: project.scrollSteps || 0,
        scrollDelayMs: project.scrollDelayMs || 250,
        linkSelector: project.linkSelector || '',
        urlPattern: project.urlPattern || '',
        feedPrefix: project.feedPrefix || '',
        feedAllowSubdomains: project.feedAllowSubdomains === true,
        feedPick: project.feedPick,
        feedGraphqlOperation: project.feedGraphqlOperation || '',
        requestTimeoutMs: project.requestTimeoutMs, readySelector: project.readySelector, strategy, onVerification,
        onResponse: ({ status, retryAfter: header }) => {
          if (!RETRYABLE.has(status) && !REDIRECT.has(status)) return;
          const wait = originBackoff(status, header);
          if (wait !== null) {
            retryDelay = wait;
            origin.cooldown = Math.max(origin.cooldown, Date.now() + wait);
          }
        },
      });
      const final = cleanUrl(response?.url || url);
      if (!final || !inScope(final)) return { url, status: null, links: [], error: '页面导航超出采集范围。' };
      const status = response.status ?? 200;
      if (status < 200 || status >= 300) return { url: final, status, links: [], error: 'HTTP ' + status, retryDelay };
      const links = linkList(Array.isArray(response.links) ? response.links.slice(0, MAX_LINKS * 2) : [], final, project.scope);
      const out = {
        url: final,
        status,
        mediaType: 'text/html',
        title: String(response.title || '').slice(0, 1024),
        links,
      };
      if (response.text !== undefined) {
        const text = String(response.text || '').slice(0, MAX_TEXT);
        out.text = Buffer.from(text, 'utf8').subarray(0, project.maxBytes).toString('utf8');
      }
      if (response.markdown !== undefined) out.markdown = response.markdown;
      if (response.truncated !== undefined) out.truncated = response.truncated;
      if (Array.isArray(response.rows)) out.rows = response.rows;
      if (Array.isArray(response.tables)) out.tables = response.tables;
      if (response.count !== undefined) out.count = response.count;
      if (Array.isArray(response.feed)) out.feed = response.feed;
      return out;
    });
  }

  async work(run) {
    const { record, controller } = run;
    const { project } = record;
    const cautiousOrigins = run.cautiousOrigins = new Set();
    const cautious = project.strategy === 'cautious';
    const concurrency = cautious ? Math.min(2, project.concurrency) : project.concurrency;
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(new Halt('interrupted', '已达到本次采集时限。')), project.deadlineMs);
    timeout.unref();
    let frontier = [];
    const known = new Set();
    const finished = new Set();
    const active = new Map();
    const activeOrigins = new Map();
    let bytes = 0;
    let succeeded = 0;
    let failed = 0;
    let baseline = 0;
    let handle;
    let terminal;
    let activeUrl = '';
    let urlRegex = null;
    if (project.urlPattern) {
      try { urlRegex = new RegExp(project.urlPattern); } catch {}
    }
    const enqueue = (urls, { isSeed = false } = {}) => {
      for (const url of urls) {
        if (known.size >= project.maxPages * 4 + 256) break;
        if (!isSeed && urlRegex && !urlRegex.test(url)) continue;
        if (!known.has(url) && withinScope(url, project.scope)) {
          known.add(url);
          frontier.push({ url, origin: new URL(url).origin });
        }
      }
    };
    const update = (notify = true) => {
      const done = finished.size;
      const seconds = Math.max(0.001, (Date.now() - run.start) / 1000);
      record.progress = { done, total: project.maxPages, succeeded, failed,
        rowsPerSecond: Number(((done - baseline) / seconds).toFixed(2)),
        ...(activeUrl && record.status === 'running' ? { activeUrl } : {}) };
      if (notify && Date.now() - run.lastEmit >= 125) {
        run.lastEmit = Date.now();
        record.updatedAt = new Date(run.lastEmit).toISOString();
        this.emit(record);
      }
    };
    const heartbeat = setInterval(() => {
      if (!signal.aborted && record.status === 'running') update();
    }, 1000);
    heartbeat.unref();
    try {
      if (Array.isArray(record.retryUrls) && record.retryUrls.length) {
        enqueue(record.retryUrls, { isSeed: true });
      } else {
        enqueue(project.seeds, { isSeed: true });
      }
      for await (const item of readLines(record.resultFile)) {
        bytes = item.offset;
        const { row } = item;
        if (finished.has(row.requestedUrl)) continue;
        finished.add(row.requestedUrl);
        if (row.fallbackReason === 'media_filtered_readiness_timeout') {
          cautiousOrigins.add(new URL(row.requestedUrl).origin);
        }
        if (row.error) failed += 1;
        else succeeded += 1;
        if (project.followLinks && !record.retryUrls?.length) enqueue(row.links || []);
      }
      frontier = frontier.filter(({ url }) => !finished.has(url));
      baseline = finished.size;
      signal.throwIfAborted();
      handle = await files.open(record.resultFile, 'r+');
      if ((await handle.stat()).size !== bytes) await handle.truncate(bytes);
      const append = journalWriter(handle, bytes, project.maxOutputBytes);
      update();

      while (!signal.aborted) {
        while (!record.verification && active.size < concurrency && finished.size + active.size < project.maxPages) {
          const index = frontier.findIndex(({ origin }) => (activeOrigins.get(origin) || 0) <
            (cautious || cautiousOrigins.has(origin) ? 1 : project.perOrigin));
          if (index < 0) break;
          const [{ url, origin }] = frontier.splice(index, 1);
          activeUrl = url;
          activeOrigins.set(origin, (activeOrigins.get(origin) || 0) + 1);
          const task = this.fetchPage(url, run).then(async (row) => {
            if (signal.aborted) return;
            await append(row);
            finished.add(url);
            if (row.error) failed += 1;
            else succeeded += 1;
            if (project.followLinks && !record.retryUrls?.length) enqueue(row.links || []);
            update();
          }).catch((error) => controller.abort(error)).finally(() => {
            active.delete(url);
            activeOrigins.set(origin, activeOrigins.get(origin) - 1);
          });
          active.set(url, task);
        }
        if (!active.size) break;
        await Promise.race(active.values());
      }
      await Promise.allSettled(active.values());
      signal.throwIfAborted();
      delete record.retryUrls;
      terminal = { status: 'completed', error: null };
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error;
      terminal = {
        status: reason instanceof Halt ? reason.status : 'failed',
        error: reason?.message ? String(reason.message).slice(0, 500) : null,
      };
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      activeUrl = '';
      try {
        await handle?.close();
        update(false);
        record.updatedAt = new Date().toISOString();
        if (terminal.status !== 'completed' && this.cancellations.has(record.id)) {
          terminal = { status: 'cancelled', error: null };
          delete record.verification;
        }
        await replaceJson(this.recordFile(record.id), { ...record, ...terminal });
      } catch (error) {
        terminal = { status: 'failed', error: String(error.message).slice(0, 500) };
      } finally {
        this.runs.delete(record.id);
        Object.assign(record, terminal);
        try { this.onJobEnd?.(record.id); } catch {}
        this.emit(record);
      }
    }
  }
}

module.exports = { CrawlManager, crawlSummary };
