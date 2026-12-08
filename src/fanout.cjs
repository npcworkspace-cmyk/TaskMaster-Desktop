'use strict';

// High-speed authenticated multi-tab & multi-profile batch fan-out executor + durable resumable FanoutJobManager.
// Supports Native Chrome & BitBrowser seamlessly:
// - Warm worker tab pooling + turbo resource blocking + domcontentloaded early trigger
// - Auto-scroll, API/GraphQL feed capture, transient failure retry
// - Multi-profile group sweep & per-profile custom URLs (`targets`)
// - Background resumable NDJSON persistence, pause/resume, failed-only retry, CSV/JSONL export

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const {
  applyResourcePolicy,
  releaseResourcePolicy,
  fastWaitReady,
  runAutoScroll,
} = require('./crawl-speed.cjs');
const { NetworkJsonTap } = require('./network-json.cjs');
const { exportJobResults } = require('./export-results.cjs');
const { removeManagedFile } = require('./managed-cleanup.cjs');

const MAX_URLS = 50;
const MAX_BG_URLS = 2000;
const MAX_PROFILES = 100;
const MAX_BG_PROFILES = 500;
const MAX_CONCURRENCY = 6;
const MAX_PROFILE_CONCURRENCY = 4;
const ROW_PAGE_BYTES = 64 * 1024;
const ACTIVE = new Set(['running', 'stopping']);
const RESUMABLE = new Set(['interrupted', 'stopped', 'failed']);

function validateSingleUrl(raw) {
  let parsed;
  try { parsed = new URL(String(raw || '').trim()); }
  catch { throw new Error(`无效网址：${raw}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`fanout 仅支持 HTTP/HTTPS 网址：${raw}`);
  }
  return parsed.href;
}

function validateUrls(urls, maxCount = MAX_URLS) {
  if (!Array.isArray(urls) || !urls.length || urls.length > maxCount) {
    throw new Error(`fanout 需要 1 至 ${maxCount} 个有效 HTTP/HTTPS 网址。`);
  }
  return urls.map(validateSingleUrl);
}

async function replaceJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fsp.rename(tmp, file);
}

async function extractOneLoadedTab({
  page,
  engine,
  mode,
  selector,
  fields,
  readySelector,
  scrollSteps = 0,
  scrollDelayMs = 250,
  timeoutMs = 15_000,
  maxChars,
  signal,
  feedTap,
}) {
  if (readySelector) {
    let ok = false;
    if (typeof page?.executeJavaScriptInIsolatedWorld === 'function') {
      ok = await fastWaitReady(page, readySelector, { timeoutMs: Math.min(timeoutMs, 12_000), signal });
    } else if (typeof engine?.wait === 'function') {
      const waited = await engine.wait({
        condition: { selector: readySelector, state: 'visible' },
        timeoutMs: Math.min(timeoutMs, 10_000),
      });
      ok = Boolean(waited?.verified);
    }
    if (!ok) {
      throw Object.assign(new Error(`等待就绪选择器超时：${readySelector}`), { code: 'readiness_timeout' });
    }
  }
  if (scrollSteps > 0 && typeof page?.executeJavaScriptInIsolatedWorld === 'function') {
    await runAutoScroll(page, { steps: scrollSteps, delayMs: scrollDelayMs, signal });
  }
  const extracted = mode === 'rows'
    ? await engine.extract({ selector, fields })
    : await engine.extract({ mode, ...(selector && { selector }), ...(maxChars && { maxChars }) });

  let feedRows;
  if (feedTap) {
    const read = await feedTap.request({ mode: 'read', limit: 20, maxBytes: 131072 }).catch(() => null);
    if (Array.isArray(read?.rows) && read.rows.length) {
      feedRows = read.rows.map(r => r.data);
    }
  }
  await page?.stopLoading?.().catch(() => {});
  return { ...extracted, ...(feedRows ? { feed: feedRows } : {}) };
}

async function runAuthenticatedFanout({
  openWorkerTab,
  closeWorkerTab,
  acquireWorkerTab,
  releaseWorkerTab,
  urls,
  concurrency = 3,
  mode = 'article',
  selector,
  fields,
  readySelector,
  scrollSteps = 0,
  scrollDelayMs = 250,
  feedPrefix = '',
  feedAllowSubdomains = false,
  feedPick,
  feedGraphqlOperation = '',
  fastLoad = true,
  resourcePolicy = 'turbo',
  retries = 0,
  timeoutMs = 15_000,
  maxChars,
  maxUrls = MAX_URLS,
  signal,
  onProgress,
  onRow,
}) {
  const cleanUrls = validateUrls(urls, maxUrls);
  const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Number.isInteger(concurrency) ? concurrency : 3));
  const perTabTimeout = Math.max(1000, Math.min(60_000, Number.isInteger(timeoutMs) ? timeoutMs : 15_000));
  const maxRetries = Math.max(0, Math.min(3, Number.isInteger(retries) ? retries : 0));
  if (!['article', 'table', 'rows'].includes(mode)) {
    throw new Error('fanout mode 必须为 article、table 或 rows。');
  }
  if (mode === 'rows' && (!selector || !fields)) {
    throw new Error('rows 模式需要 selector 和 fields。');
  }

  const results = new Array(cleanUrls.length);
  let cursor = 0;
  let done = 0;
  let succeeded = 0;
  let failed = 0;
  const useWarmPool = typeof acquireWorkerTab === 'function';
  const waitUntil = fastLoad !== false ? 'domcontentloaded' : 'load';
  const effectivePolicy = fastLoad === false ? 'none' : (['turbo', 'media', 'none'].includes(resourcePolicy) ? resourcePolicy : 'turbo');

  async function worker() {
    let warmTab = null;
    try {
      while (true) {
        if (signal?.aborted) return;
        const index = cursor++;
        if (index >= cleanUrls.length) return;
        const url = cleanUrls[index];
        const started = Date.now();
        let row = null;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          if (signal?.aborted) return;
          let tab = null;
          let feedTap = null;
          try {
            if (useWarmPool) {
              if (!warmTab || warmTab.page?.isDestroyed?.()) {
                warmTab = await acquireWorkerTab();
                if (effectivePolicy !== 'none') {
                  await applyResourcePolicy(warmTab.page, effectivePolicy).catch(() => {});
                }
              }
              tab = warmTab;
              if (feedPrefix && tab.engine) {
                feedTap = new NetworkJsonTap({ engine: tab.engine });
                await feedTap.request({
                  mode: 'start',
                  prefix: feedPrefix,
                  ...(feedAllowSubdomains && { allowSubdomains: true }),
                  ...(Array.isArray(feedPick) && feedPick.length && { pick: feedPick }),
                  ...(feedGraphqlOperation && { graphqlOperation: feedGraphqlOperation }),
                  maxBodyBytes: 262144,
                }).catch(() => { feedTap = null; });
              }
              await tab.page.loadURL(url, { timeoutMs: perTabTimeout, waitUntil });
            } else {
              tab = await openWorkerTab(url, { timeoutMs: perTabTimeout, waitUntil, resourcePolicy: effectivePolicy });
              if (effectivePolicy !== 'none' && tab?.page && !tab.page._crawlResourcePolicy) {
                await applyResourcePolicy(tab.page, effectivePolicy).catch(() => {});
              }
            }

            const extracted = await extractOneLoadedTab({
              page: tab.page,
              engine: tab.engine,
              mode,
              selector,
              fields,
              readySelector,
              scrollSteps,
              scrollDelayMs,
              timeoutMs: perTabTimeout,
              maxChars,
              signal,
              feedTap,
            });
            row = {
              url,
              finalUrl: tab.page.getURL(),
              ok: true,
              attempts: attempt + 1,
              elapsedMs: Date.now() - started,
              ...extracted,
            };
            break;
          } catch (error) {
            if (signal?.aborted) return;
            if (useWarmPool && warmTab) {
              await releaseWorkerTab?.(warmTab).catch(() => {});
              warmTab = null;
            }
            if (attempt < maxRetries) {
              await delay(350 * (attempt + 1), undefined, signal ? { signal } : undefined).catch(() => {});
              continue;
            }
            row = {
              url,
              ok: false,
              attempts: attempt + 1,
              elapsedMs: Date.now() - started,
              code: error?.code,
              error: error?.message || String(error),
            };
          } finally {
            if (feedTap) await feedTap.close().catch(() => {});
            if (!useWarmPool && tab) {
              await releaseResourcePolicy(tab.page).catch(() => {});
              await closeWorkerTab?.(tab).catch(() => {});
            }
          }
        }

        if (!row) return;
        results[index] = row;
        if (row.ok) succeeded++;
        else failed++;
        done++;
        try { await onRow?.(row, index); } catch {}
        try {
          onProgress?.({
            kind: 'urls',
            done,
            total: cleanUrls.length,
            succeeded,
            failed,
            url,
            ok: row.ok === true,
            elapsedMs: row.elapsedMs,
            error: row.error,
          });
        } catch {}
      }
    } finally {
      if (useWarmPool && warmTab) {
        await releaseResourcePolicy(warmTab.page).catch(() => {});
        await releaseWorkerTab?.(warmTab).catch(() => {});
        warmTab = null;
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, cleanUrls.length) }, () => worker());
  await Promise.all(workers);

  return {
    ok: succeeded > 0,
    mode,
    total: cleanUrls.length,
    succeeded,
    failed,
    results,
  };
}

// Multi-profile batch inspection pipeline (Native Chrome + BitBrowser):
// Supports either uniform `profiles + url` OR per-profile `targets: [{ profile, url }]`.
async function runMultiProfileFanout({
  profiles,
  url,
  targets,
  openProfileTab,
  closeProfileTab,
  runWithProfile = (_target, fn) => fn(),
  concurrency = 2,
  mode = 'article',
  selector,
  fields,
  readySelector,
  scrollSteps = 0,
  scrollDelayMs = 250,
  feedPrefix = '',
  feedAllowSubdomains = false,
  feedPick,
  feedGraphqlOperation = '',
  fastLoad = true,
  resourcePolicy = 'turbo',
  retries = 0,
  timeoutMs = 15_000,
  maxChars = 4000,
  maxProfiles = MAX_PROFILES,
  signal,
  onProgress,
  onRow,
}) {
  let workItems;
  let uniformUrl = null;
  if (Array.isArray(targets) && targets.length) {
    if (targets.length > maxProfiles) {
      throw new Error(`多环境批量巡检最多支持 ${maxProfiles} 个目标项。`);
    }
    workItems = targets.map(t => ({
      target: t.target || t.profile,
      url: validateSingleUrl(t.url),
    }));
  } else {
    if (!Array.isArray(profiles) || !profiles.length || profiles.length > maxProfiles) {
      throw new Error(`多环境批量巡检需要 1 至 ${maxProfiles} 个环境 ID 或名称。`);
    }
    uniformUrl = validateSingleUrl(url);
    workItems = profiles.map(target => ({ target, url: uniformUrl }));
  }

  const limit = Math.max(1, Math.min(MAX_PROFILE_CONCURRENCY, Number.isInteger(concurrency) ? concurrency : 2));
  const perProfileTimeout = Math.max(3000, Math.min(60_000, Number.isInteger(timeoutMs) ? timeoutMs : 15_000));
  const boundedChars = Number.isInteger(maxChars) ? Math.max(200, Math.min(16_000, maxChars)) : 4000;
  const maxRetries = Math.max(0, Math.min(3, Number.isInteger(retries) ? retries : 0));
  const waitUntil = fastLoad !== false ? 'domcontentloaded' : 'load';
  const effectivePolicy = fastLoad === false ? 'none' : (['turbo', 'media', 'none'].includes(resourcePolicy) ? resourcePolicy : 'turbo');

  if (!['article', 'table', 'rows'].includes(mode)) {
    throw new Error('fanout mode 必须为 article、table 或 rows。');
  }
  if (mode === 'rows' && (!selector || !fields)) {
    throw new Error('rows 模式需要 selector 和 fields。');
  }

  const results = new Array(workItems.length);
  let cursor = 0;
  let done = 0;
  let succeeded = 0;
  let failed = 0;

  async function worker() {
    while (true) {
      if (signal?.aborted) return;
      const index = cursor++;
      if (index >= workItems.length) return;
      const { target, url: itemUrl } = workItems[index];
      const profileId = typeof target === 'object' ? target.id : String(target);
      const profileName = typeof target === 'object' ? (target.name || target.id) : String(target);
      const started = Date.now();
      let row = null;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal?.aborted) return;
        let handle = null;
        let feedTap = null;
        try {
          await runWithProfile(target, async () => {
            try {
              handle = await openProfileTab(target, itemUrl, {
                timeoutMs: perProfileTimeout,
                waitUntil,
                resourcePolicy: effectivePolicy,
                feedConfig: feedPrefix ? {
                  prefix: feedPrefix,
                  allowSubdomains: feedAllowSubdomains,
                  pick: feedPick,
                  graphqlOperation: feedGraphqlOperation,
                } : null,
              });
              feedTap = handle.feedTap || null;
              const extracted = await extractOneLoadedTab({
                page: handle.page,
                engine: handle.engine,
                mode,
                selector,
                fields,
                readySelector,
                scrollSteps,
                scrollDelayMs,
                timeoutMs: perProfileTimeout,
                maxChars: boundedChars,
                signal,
                feedTap,
              });
              row = {
                profileId: handle.profileId || profileId,
                profileName: handle.profileName || profileName,
                provider: handle.provider || (typeof target === 'object' ? target.provider : undefined),
                url: itemUrl,
                ok: true,
                attempts: attempt + 1,
                finalUrl: handle.page.getURL(),
                elapsedMs: Date.now() - started,
                ...extracted,
              };
            } finally {
              if (feedTap) await feedTap.close().catch(() => {});
              if (handle) {
                await releaseResourcePolicy(handle.page).catch(() => {});
                await closeProfileTab(handle).catch(() => {});
              }
            }
          });
          break;
        } catch (error) {
          if (signal?.aborted) return;
          if (attempt < maxRetries && !['profile_busy', 'profile_proxy_restart_required'].includes(error?.code)) {
            await delay(450 * (attempt + 1), undefined, signal ? { signal } : undefined).catch(() => {});
            continue;
          }
          row = {
            profileId: handle?.profileId || profileId,
            profileName: handle?.profileName || profileName,
            provider: typeof target === 'object' ? target.provider : undefined,
            url: itemUrl,
            ok: false,
            attempts: attempt + 1,
            elapsedMs: Date.now() - started,
            code: error?.code,
            error: error?.message || String(error),
          };
        }
      }

      if (!row) return;
      results[index] = row;
      if (row.ok) succeeded++;
      else failed++;
      done++;
      try { await onRow?.(row, index); } catch {}
      try {
        onProgress?.({
          kind: 'profiles',
          done,
          total: workItems.length,
          succeeded,
          failed,
          profileId: row.profileId || profileId,
          profileName: row.profileName || profileName,
          url: itemUrl,
          ok: row.ok === true,
          elapsedMs: row.elapsedMs,
          error: row.error,
        });
      } catch {}
    }
  }

  const workers = Array.from({ length: Math.min(limit, workItems.length) }, () => worker());
  await Promise.all(workers);

  return {
    ok: succeeded > 0,
    kind: 'multi_profile',
    ...(uniformUrl ? { url: uniformUrl } : {}),
    mode,
    total: workItems.length,
    succeeded,
    failed,
    results,
  };
}

// Durable NDJSON job ledger for background resumable fanout (up to 2,000 URLs or 500 Profiles)
// AND overflow persistence for large synchronous fanout responses.
class FanoutJobManager {
  constructor({ root, onChange = () => {}, executeJob }) {
    this.root = path.resolve(root);
    this.onChange = onChange;
    this.executeJob = executeJob;
    this.records = new Map();
    this.runs = new Map();
    this.closing = false;
    fs.mkdirSync(this.root, { recursive: true });
    this.managedRoot = fs.realpathSync(this.root);
    this.loadRecords();
  }

  dir(id) { return path.join(this.root, id); }
  recordFile(id) { return path.join(this.root, id, 'job.json'); }
  outputFile(id) { return path.join(this.root, id, 'results.ndjson'); }

  loadRecords() {
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/i.test(entry.name)) continue;
      try {
        const record = JSON.parse(fs.readFileSync(this.recordFile(entry.name), 'utf8'));
        if (record.id !== entry.name) continue;
        record.resultFile = record.resultCleared ? null : this.outputFile(entry.name);
        if (ACTIVE.has(record.status)) {
          record.status = 'interrupted';
          record.hasCheckpoint = true;
          record.updatedAt = new Date().toISOString();
          fs.writeFileSync(this.recordFile(entry.name) + '.tmp', JSON.stringify(record), { mode: 0o600 });
          fs.renameSync(this.recordFile(entry.name) + '.tmp', this.recordFile(entry.name));
        }
        this.records.set(record.id, record);
      } catch {}
    }
  }

  has(jobId) { return this.records.has(jobId); }

  owns(windowId) {
    if (!windowId) return false;
    return [...this.runs.values()].some(r => r.record.windowId === windowId);
  }

  list(windowId) {
    return [...this.records.values()]
      .filter(r => !windowId || r.windowId === windowId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(r => structuredClone(r));
  }

  summaries(windowId) {
    return this.list(windowId).map(r => ({
      id: r.id,
      windowId: r.windowId,
      ...(r.profileId && { profileId: r.profileId }),
      kind: r.kind,
      purpose: r.purpose,
      status: r.status,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      resultFile: r.resultFile,
      hasCheckpoint: Boolean(r.hasCheckpoint),
      error: r.error,
      progress: { ...(r.progress || {}) },
    }));
  }

  emit(record) {
    try { this.onChange(structuredClone(record)); } catch {}
  }

  async saveSyncSnapshot({ windowId = '', profileId = '', purpose = '并行提取', kind = 'fanout', rows = [], summary = {} }) {
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const resultFile = this.outputFile(jobId);
    await fsp.mkdir(this.dir(jobId), { recursive: true, mode: 0o700 });
    const ndjson = rows.filter(Boolean).map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
    await fsp.writeFile(resultFile, ndjson, { mode: 0o600 });
    const record = {
      id: jobId,
      windowId,
      ...(profileId && { profileId }),
      kind,
      purpose,
      status: 'completed',
      createdAt: now,
      updatedAt: now,
      resultFile,
      hasCheckpoint: false,
      error: null,
      progress: {
        done: summary.total ?? rows.length,
        total: summary.total ?? rows.length,
        succeeded: summary.succeeded ?? rows.filter(r => r?.ok).length,
        failed: summary.failed ?? rows.filter(r => r && !r.ok).length,
        rowsPerSecond: 0,
      },
      spec: null,
    };
    await replaceJson(this.recordFile(jobId), record);
    this.records.set(jobId, record);
    this.emit(record);
    return structuredClone(record);
  }

  async submit({ windowId = '', profileId = '', purpose, kind = 'fanout', spec }) {
    if (this.closing) throw new Error('TaskMaster Desktop 正在关闭。');
    const total = Array.isArray(spec.urls) ? spec.urls.length
      : Array.isArray(spec.targets) ? spec.targets.length
        : Array.isArray(spec.profiles) ? spec.profiles.length : 0;
    if (!total) throw new Error('没有可执行的批量提取目标。');
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const resultFile = this.outputFile(jobId);
    await fsp.mkdir(this.dir(jobId), { recursive: true, mode: 0o700 });
    await fsp.writeFile(resultFile, '', { flag: 'wx', mode: 0o600 });
    const record = {
      id: jobId,
      windowId,
      ...(profileId && { profileId }),
      kind,
      purpose: (purpose || (kind === 'fanout_profiles' ? `多环境巡检 (${total} 个环境)` : `批量并行提取 (${total} 页)`)).slice(0, 160),
      status: 'running',
      createdAt: now,
      updatedAt: now,
      resultFile,
      hasCheckpoint: true,
      error: null,
      progress: { done: 0, total, succeeded: 0, failed: 0, rowsPerSecond: 0 },
      spec,
    };
    await replaceJson(this.recordFile(jobId), record);
    this.records.set(jobId, record);
    this.startRun(record);
    return structuredClone(record);
  }

  async readExistingRows(resultFile) {
    if (!resultFile || !fs.existsSync(resultFile)) return [];
    const raw = await fsp.readFile(resultFile, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch {}
    }
    return out;
  }

  itemKey(record, item) {
    if (record.kind === 'fanout_profiles') {
      const pid = item.profileId || item.profile || item.id || '';
      const u = item.url || record.spec?.url || '';
      return `${pid}::${u}`;
    }
    return String(item.url || item);
  }

  startRun(record) {
    const controller = new AbortController();
    const run = { record, controller, start: Date.now(), lastEmit: 0 };
    this.runs.set(record.id, run);
    this.emit(record);

    run.promise = (async () => {
      let handle = null;
      let terminal = { status: 'completed', error: null };
      try {
        const existing = await this.readExistingRows(record.resultFile);
        const doneKeys = new Set();
        let succeeded = 0;
        let failed = 0;
        for (const r of existing) {
          doneKeys.add(this.itemKey(record, r));
          if (r.ok) succeeded++;
          else failed++;
        }
        const baseline = doneKeys.size;
        const spec = record.spec || {};
        const total = record.progress?.total || (spec.urls?.length || spec.targets?.length || spec.profiles?.length || 0);

        let remainingSpec;
        if (record.kind === 'fanout_profiles') {
          const allTargets = Array.isArray(spec.targets)
            ? spec.targets
            : (spec.profiles || []).map(p => ({ profile: p, url: spec.url }));
          const left = allTargets.filter(t => !doneKeys.has(`${typeof t.profile === 'object' ? t.profile.id : t.profile}::${t.url}`));
          remainingSpec = { ...spec, targets: left, profiles: undefined, url: undefined };
        } else {
          const leftUrls = (spec.urls || []).filter(u => !doneKeys.has(u));
          remainingSpec = { ...spec, urls: leftUrls };
        }

        const remainingCount = record.kind === 'fanout_profiles'
          ? (remainingSpec.targets?.length || 0)
          : (remainingSpec.urls?.length || 0);

        handle = await fsp.open(record.resultFile, 'a');
        let writeChain = Promise.resolve();
        const appendRow = row => {
          const line = JSON.stringify(row) + '\n';
          writeChain = writeChain.then(() => handle.write(line, undefined, 'utf8'));
          return writeChain;
        };

        const updateProgress = (activeLabel, force = false) => {
          const done = succeeded + failed;
          const secs = Math.max(0.001, (Date.now() - run.start) / 1000);
          record.progress = {
            done,
            total,
            succeeded,
            failed,
            rowsPerSecond: Number(((done - baseline) / secs).toFixed(2)),
            ...(activeLabel && record.status === 'running' ? { activeLabel } : {}),
          };
          if (force || Date.now() - run.lastEmit >= 120) {
            run.lastEmit = Date.now();
            record.updatedAt = new Date(run.lastEmit).toISOString();
            this.emit(record);
          }
        };

        updateProgress('', true);
        if (remainingCount > 0) {
          await this.executeJob({
            record,
            spec: remainingSpec,
            signal: controller.signal,
            onRow: async row => {
              await appendRow(row);
              if (row.ok) succeeded++;
              else failed++;
              updateProgress(row.profileName || row.url || '', false);
            },
          });
        }
        await writeChain;
        controller.signal.throwIfAborted();
        updateProgress('', true);
        terminal = { status: 'completed', error: null };
      } catch (error) {
        const reason = controller.signal.aborted ? controller.signal.reason : error;
        const st = reason?.status || (controller.signal.aborted ? 'stopped' : 'failed');
        terminal = {
          status: st,
          error: st === 'stopped' || st === 'cancelled' ? null : String(reason?.message || error?.message || '批量提取失败').slice(0, 500),
        };
      } finally {
        await handle?.close().catch(() => {});
        record.status = terminal.status;
        record.error = terminal.error;
        record.updatedAt = new Date().toISOString();
        delete record.progress?.activeLabel;
        await replaceJson(this.recordFile(record.id), record).catch(() => {});
        this.runs.delete(record.id);
        this.emit(record);
      }
    })();
  }

  async stop(jobId) {
    const run = this.runs.get(jobId);
    if (!run) throw new Error('该批量提取任务未在运行。');
    run.record.status = 'stopping';
    this.emit(run.record);
    run.controller.abort(Object.assign(new Error('任务已暂停'), { status: 'stopped' }));
    await run.promise;
    return structuredClone(run.record);
  }

  async resume({ jobId, retryFailed = false } = {}) {
    const record = this.records.get(jobId);
    if (!record || !record.spec) throw new Error('找不到可继续的批量提取任务。');
    if (ACTIVE.has(record.status)) throw new Error('该批量提取任务正在运行中。');
    if (retryFailed) {
      const existing = await this.readExistingRows(record.resultFile);
      const kept = existing.filter(r => r.ok === true);
      const failedCount = existing.length - kept.length;
      if (!failedCount) throw new Error('该任务没有失败项需要重试。');
      const tmp = record.resultFile + '.retry.tmp';
      await fsp.writeFile(tmp, kept.map(r => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), { mode: 0o600 });
      await fsp.rename(tmp, record.resultFile);
    } else if (!RESUMABLE.has(record.status)) {
      throw new Error('该批量提取任务已结束，无可继续断点。');
    }
    record.status = 'running';
    record.error = null;
    record.hasCheckpoint = true;
    await replaceJson(this.recordFile(record.id), record);
    this.startRun(record);
    return structuredClone(record);
  }

  async cancel(jobId) {
    const record = this.records.get(jobId);
    if (!record) throw new Error('找不到该批量提取任务。');
    if (record.status === 'cancelled') return structuredClone(record);
    const run = this.runs.get(jobId);
    if (run) {
      run.controller.abort(Object.assign(new Error('任务已取消'), { status: 'cancelled' }));
      await run.promise;
    }
    record.status = 'cancelled';
    record.hasCheckpoint = false;
    record.error = null;
    record.updatedAt = new Date().toISOString();
    await replaceJson(this.recordFile(record.id), record);
    this.emit(record);
    return structuredClone(record);
  }

  async rows({ jobId, after = 0, limit = 20, maxTextChars } = {}) {
    const record = this.records.get(jobId);
    if (!record || !record.resultFile) throw new Error('找不到该批量提取任务的结果文件。');
    const start = Math.max(0, Number.isSafeInteger(after) ? after : 0);
    const maxRows = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 20));
    const all = await this.readExistingRows(record.resultFile);
    const out = [];
    let bytes = 0;
    let more = false;
    for (let i = start; i < all.length; i++) {
      let row = all[i];
      if (Number.isSafeInteger(maxTextChars)) {
        row = { ...row };
        if (typeof row.markdown === 'string' && row.markdown.length > maxTextChars) {
          row.markdown = row.markdown.slice(0, maxTextChars);
          row.truncated = true;
        }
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
      done: !ACTIVE.has(record.status) && !more && (start + out.length >= all.length),
    };
  }

  async exportResults({ jobId, format = 'csv', outputPath } = {}) {
    const record = this.records.get(jobId);
    if (!record || !record.resultFile) throw new Error('找不到该批量提取任务的结果文件。');
    return exportJobResults({ inputFile: record.resultFile, format, outputPath, jobMeta: record });
  }

  async cleanup(includeResults) {
    const res = { temporary: 0, outputs: 0 };
    for (const record of this.records.values()) {
      if (ACTIVE.has(record.status)) continue;
      const d = path.join(this.managedRoot, record.id);
      if (await removeManagedFile(d, 'job.json.tmp')) res.temporary++;
      if (includeResults && record.status === 'completed' && record.resultFile &&
          await removeManagedFile(d, 'results.ndjson')) {
        record.resultCleared = true;
        record.resultFile = null;
        await replaceJson(this.recordFile(record.id), record).catch(() => {});
        res.outputs++;
      }
    }
    return res;
  }

  async close() {
    this.closing = true;
    const running = [...this.runs.values()];
    for (const run of running) {
      run.controller.abort(Object.assign(new Error('应用正在关闭'), { status: 'interrupted' }));
    }
    await Promise.allSettled(running.map(r => r.promise));
  }
}

module.exports = {
  runAuthenticatedFanout,
  runMultiProfileFanout,
  FanoutJobManager,
  MAX_URLS,
  MAX_BG_URLS,
  MAX_PROFILES,
  MAX_BG_PROFILES,
  MAX_CONCURRENCY,
  MAX_PROFILE_CONCURRENCY,
};
