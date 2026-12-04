'use strict';

const { randomUUID } = require('node:crypto');
const { openProfileData } = require('./profile-data.cjs');

const MAX_VISITS = 2000;
const PRIVATE_QUERY_KEY = /(?:token|secret|credential|password|passwd|apikey|session|saml|assertion|signature|ticket|jwt|nonce|csrf)|^(?:(?:oauth|authorization|auth)?code|auth|authorization|authentication|state|key|sig|sso|sid|pwd)$/i;

function privateQueryKey(name) {
  return PRIVATE_QUERY_KEY.test(name.replace(/[^a-z0-9]/gi, ''));
}

function privateQueryValue(value) {
  if (/^(?:bearer|basic)\s+\S|^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+$/i.test(value)) return true;
  const nested = URL.parse(value);
  if (!nested || !['http:', 'https:'].includes(nested.protocol)) return false;
  const fragment = new URLSearchParams(nested.hash.slice(1));
  return nested.username || nested.password || [...nested.searchParams.keys(), ...fragment.keys()].some(privateQueryKey);
}

function historyUrl(value) {
  const url = typeof value === 'string' && value.length <= 4096 ? URL.parse(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
  url.hash = '';
  for (const name of new Set(url.searchParams.keys())) {
    if (privateQueryKey(name) || url.searchParams.getAll(name).some(privateQueryValue)) url.searchParams.delete(name);
  }
  return url.href;
}

function historyTitle(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const title = value.trim().replace(/\s+/g, ' ').slice(0, 250);
  return /^https?:\/\//i.test(title) ? fallback : title || fallback;
}

async function loadBrowserHistory(filename, { onWriteError = () => {} } = {}) {
  const storage = await openProfileData(filename, () => ({ visits: [] }), data => Array.isArray(data?.visits) &&
    data.visits.every(row => typeof row?.id === 'string' && typeof row.url === 'string' &&
      typeof row.title === 'string' && typeof row.visitedAt === 'string'));
  let visits = storage.get().visits.slice(0, MAX_VISITS);
  let revision = 0, written = 0, timer;
  let pending = Promise.resolve();

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const result = pending.then(async () => {
      if (revision === written) return;
      const snapshot = visits;
      const saving = revision;
      await storage.update(data => { data.visits = snapshot; });
      written = saving;
    });
    pending = result.catch(() => {});
    return result;
  }

  function changed() {
    revision++;
    if (!timer) {
      timer = setTimeout(() => { void flush().catch(onWriteError); }, 250);
      timer.unref();
    }
  }

  return {
    record(address) {
      const url = historyUrl(address);
      if (!url) return undefined;
      const previous = visits.find(item => item.url === url);
      const row = { id: randomUUID(), url, title: previous?.title || url, visitedAt: new Date().toISOString() };
      visits = [row, ...visits.filter(item => item.url !== url)].slice(0, MAX_VISITS);
      changed();
      return { id: row.id, url };
    },
    setTitle(visit, address, value) {
      if (!visit || historyUrl(address) !== visit.url) return;
      const row = visits.find(item => item.id === visit.id);
      if (!row) return;
      const title = historyTitle(value, row.url);
      if (row.title === title) return;
      visits = visits.map(item => item === row ? { ...row, title } : item);
      changed();
    },
    async importVisits(rows) {
      if (!Array.isArray(rows)) throw Error('浏览历史导入记录无效。');
      const byUrl = new Map(visits.map(item => [item.url, item]));
      const changedUrls = new Set();
      for (const item of rows) {
        const url = historyUrl(item?.url);
        const date = new Date(item?.visitedAt ?? NaN);
        if (!url || !Number.isFinite(date.getTime())) continue;
        const visitedAt = date.toISOString();
        const previous = byUrl.get(url);
        if (previous && Date.parse(previous.visitedAt) >= date.getTime()) continue;
        const title = historyTitle(item.title, previous?.title || url);
        byUrl.set(url, { id: randomUUID(), url, title, visitedAt });
        changedUrls.add(url);
      }
      if (!changedUrls.size) {
        await flush();
        return 0;
      }
      const merged = [...byUrl.values()].sort((a, b) => Date.parse(b.visitedAt) - Date.parse(a.visitedAt)).slice(0, MAX_VISITS);
      const count = merged.filter(row => changedUrls.has(row.url)).length;
      if (!count) {
        await flush();
        return 0;
      }
      visits = merged;
      changed();
      await flush();
      return count;
    },
    list({ query = '', limit = 60 } = {}) {
      if (typeof query !== 'string' || query.length > 300 || !Number.isSafeInteger(limit) || limit < 1 || limit > 150) {
        throw Error('浏览历史查询参数无效。');
      }
      const term = query.trim().toLowerCase();
      return visits.filter(row => !term || row.title.toLowerCase().includes(term) || row.url.toLowerCase().includes(term))
        .slice(0, limit).map(row => ({ ...row }));
    },
    flush,
  };
}

module.exports = { historyUrl, loadBrowserHistory };
