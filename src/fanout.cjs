'use strict';

// Logged-in controlled-concurrency multi-tab fan-out / fan-in executor (#M8).
// Shares the owning Profile's real login state & cookies across temporary worker tabs,
// and guarantees every worker tab is closed in finally (zero tab leaks).

const MAX_URLS = 25;
const MAX_CONCURRENCY = 4;

function validateUrls(urls) {
  if (!Array.isArray(urls) || !urls.length || urls.length > MAX_URLS) {
    throw new Error(`fanout 需要 1 至 ${MAX_URLS} 个有效 HTTP/HTTPS 网址。`);
  }
  return urls.map(raw => {
    let parsed;
    try { parsed = new URL(String(raw || '').trim()); }
    catch { throw new Error(`无效网址：${raw}`); }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(`fanout 仅支持 HTTP/HTTPS 网址：${raw}`);
    }
    return parsed.href;
  });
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
          : await workerTab.engine.extract({ mode, ...(selector && { selector }) });
        results[index] = {
          url,
          finalUrl: workerTab.page.getURL(),
          ok: true,
          elapsedMs: Date.now() - started,
          ...extracted,
        };
      } catch (error) {
        results[index] = {
          url,
          ok: false,
          elapsedMs: Date.now() - started,
          error: error?.message || String(error),
        };
      } finally {
        if (workerTab) {
          await closeWorkerTab(workerTab).catch(() => {});
        }
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, cleanUrls.length) }, () => worker());
  await Promise.all(workers);

  const succeeded = results.filter(r => r.ok).length;
  return {
    ok: succeeded > 0,
    mode,
    total: cleanUrls.length,
    succeeded,
    failed: cleanUrls.length - succeeded,
    results,
  };
}

module.exports = { runAuthenticatedFanout, MAX_URLS, MAX_CONCURRENCY };
