'use strict';

// Logged-in controlled-concurrency multi-tab fan-out / fan-in executor (#M8).
// Shares the owning Profile's real login state & cookies across temporary worker tabs,
// and guarantees every worker tab is closed in finally (zero tab leaks).

const MAX_URLS = 25;
const MAX_PROFILES = 50;
const MAX_CONCURRENCY = 4;
const MAX_PROFILE_CONCURRENCY = 3;

function validateSingleUrl(raw) {
  let parsed;
  try { parsed = new URL(String(raw || '').trim()); }
  catch { throw new Error(`无效网址：${raw}`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`fanout 仅支持 HTTP/HTTPS 网址：${raw}`);
  }
  return parsed.href;
}

function validateUrls(urls) {
  if (!Array.isArray(urls) || !urls.length || urls.length > MAX_URLS) {
    throw new Error(`fanout 需要 1 至 ${MAX_URLS} 个有效 HTTP/HTTPS 网址。`);
  }
  return urls.map(validateSingleUrl);
}

async function runAuthenticatedFanout({
  openWorkerTab,
  closeWorkerTab,
  urls,
  concurrency = 2,
  mode = 'article',
  selector,
  fields,
  readySelector,
  timeoutMs = 15_000,
  maxChars,
  onProgress,
}) {
  const cleanUrls = validateUrls(urls);
  const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Number.isInteger(concurrency) ? concurrency : 2));
  const perTabTimeout = Math.max(1000, Math.min(60_000, Number.isInteger(timeoutMs) ? timeoutMs : 15_000));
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

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= cleanUrls.length) return;
      const url = cleanUrls[index];
      let workerTab = null;
      const started = Date.now();
      try {
        workerTab = await openWorkerTab(url, { timeoutMs: perTabTimeout });
        if (readySelector) {
          const waited = await workerTab.engine.wait({
            condition: { selector: readySelector, state: 'visible' },
            timeoutMs: Math.min(perTabTimeout, 10_000),
          });
          if (!waited?.verified) {
            throw Object.assign(new Error(`等待就绪选择器超时：${readySelector}`), { code: 'readiness_timeout' });
          }
        }
        const extracted = mode === 'rows'
          ? await workerTab.engine.extract({ selector, fields })
          : await workerTab.engine.extract({ mode, ...(selector && { selector }), ...(maxChars && { maxChars }) });
        results[index] = {
          url,
          finalUrl: workerTab.page.getURL(),
          ok: true,
          elapsedMs: Date.now() - started,
          ...extracted,
        };
        succeeded++;
      } catch (error) {
        results[index] = {
          url,
          ok: false,
          elapsedMs: Date.now() - started,
          error: error?.message || String(error),
        };
        failed++;
      } finally {
        if (workerTab) {
          await closeWorkerTab(workerTab).catch(() => {});
        }
        done++;
        try {
          onProgress?.({
            kind: 'urls',
            done,
            total: cleanUrls.length,
            succeeded,
            failed,
            url,
            ok: results[index]?.ok === true,
            elapsedMs: results[index]?.elapsedMs,
            error: results[index]?.error,
          });
        } catch {}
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

// Multi-profile batch inspection pipeline (#v1.1):
// Opens 1..50 profiles with bounded concurrency (default 2, max 3), navigates with fast timeoutMs,
// extracts compact data, and unconditionally closes worker tab + releases profile in finally.
async function runMultiProfileFanout({
  profiles,
  url,
  openProfileTab,
  closeProfileTab,
  runWithProfile = (_target, fn) => fn(),
  concurrency = 2,
  mode = 'article',
  selector,
  fields,
  readySelector,
  timeoutMs = 15_000,
  maxChars = 4000,
  onProgress,
}) {
  if (!Array.isArray(profiles) || !profiles.length || profiles.length > MAX_PROFILES) {
    throw new Error(`多环境批量巡检需要 1 至 ${MAX_PROFILES} 个环境 ID 或名称。`);
  }
  const cleanUrl = validateSingleUrl(url);
  const limit = Math.max(1, Math.min(MAX_PROFILE_CONCURRENCY, Number.isInteger(concurrency) ? concurrency : 2));
  const perProfileTimeout = Math.max(3000, Math.min(60_000, Number.isInteger(timeoutMs) ? timeoutMs : 15_000));
  const boundedChars = Number.isInteger(maxChars) ? Math.max(200, Math.min(16_000, maxChars)) : 4000;
  if (!['article', 'table', 'rows'].includes(mode)) {
    throw new Error('fanout mode 必须为 article、table 或 rows。');
  }
  if (mode === 'rows' && (!selector || !fields)) {
    throw new Error('rows 模式需要 selector 和 fields。');
  }

  const results = new Array(profiles.length);
  let cursor = 0;
  let done = 0;
  let succeeded = 0;
  let failed = 0;

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= profiles.length) return;
      const target = profiles[index];
      const profileId = typeof target === 'object' ? target.id : String(target);
      const profileName = typeof target === 'object' ? (target.name || target.id) : String(target);
      let handle = null;
      const started = Date.now();
      try {
        await runWithProfile(target, async () => {
          try {
            handle = await openProfileTab(target, cleanUrl, { timeoutMs: perProfileTimeout });
            if (readySelector) {
              const waited = await handle.engine.wait({
                condition: { selector: readySelector, state: 'visible' },
                timeoutMs: Math.min(perProfileTimeout, 10_000),
              });
              if (!waited?.verified) {
                throw Object.assign(new Error(`等待就绪选择器超时：${readySelector}`), { code: 'readiness_timeout' });
              }
            }
            const extracted = mode === 'rows'
              ? await handle.engine.extract({ selector, fields })
              : await handle.engine.extract({ mode, ...(selector && { selector }), maxChars: boundedChars });
            results[index] = {
              profileId: handle.profileId || profileId,
              profileName: handle.profileName || profileName,
              ok: true,
              finalUrl: handle.page.getURL(),
              elapsedMs: Date.now() - started,
              ...extracted,
            };
            succeeded++;
          } finally {
            if (handle) {
              await closeProfileTab(handle).catch(() => {});
            }
          }
        });
      } catch (error) {
        results[index] = {
          profileId: handle?.profileId || profileId,
          profileName: handle?.profileName || profileName,
          ok: false,
          elapsedMs: Date.now() - started,
          code: error?.code,
          error: error?.message || String(error),
        };
        failed++;
      } finally {
        done++;
        try {
          onProgress?.({
            kind: 'profiles',
            done,
            total: profiles.length,
            succeeded,
            failed,
            profileId: results[index]?.profileId || profileId,
            profileName: results[index]?.profileName || profileName,
            url: cleanUrl,
            ok: results[index]?.ok === true,
            elapsedMs: results[index]?.elapsedMs,
            error: results[index]?.error,
          });
        } catch {}
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, profiles.length) }, () => worker());
  await Promise.all(workers);

  return {
    ok: succeeded > 0,
    kind: 'multi_profile',
    url: cleanUrl,
    mode,
    total: profiles.length,
    succeeded,
    failed,
    results,
  };
}

module.exports = {
  runAuthenticatedFanout,
  runMultiProfileFanout,
  MAX_URLS,
  MAX_PROFILES,
  MAX_CONCURRENCY,
  MAX_PROFILE_CONCURRENCY,
};
