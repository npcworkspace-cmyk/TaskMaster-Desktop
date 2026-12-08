'use strict';

// Shared ultra-fast resource blocking, early DOM-ready triggering, smart auto-scroll,
// and Shadow-DOM-piercing structured extraction helpers for high-speed batch collection.

const { setTimeout: delay } = require('node:timers/promises');
const { cleanUrl, withinScope, SECRET } = require('./crawl-url.cjs');
const { extractionOptions, readRows, readArticle, readTables } = require('./dom-read.cjs');

const MEDIA_BLOCK_PATTERNS = [
  '*.mp4', '*.mp4?*', '*.webm', '*.webm?*', '*.mov', '*.avi', '*.m3u8', '*.m3u8?*',
  '*.ts?*', '*.mp3', '*.mp3?*', '*.ogg', '*.wav', '*.flac', '*.aac',
];

const IMAGE_FONT_TRACKER_PATTERNS = [
  '*.png', '*.png?*', '*.jpg', '*.jpg?*', '*.jpeg', '*.jpeg?*', '*.gif', '*.gif?*',
  '*.webp', '*.webp?*', '*.avif', '*.avif?*', '*.bmp', '*.ico', '*.ico?*',
  '*.woff', '*.woff?*', '*.woff2', '*.woff2?*', '*.ttf', '*.ttf?*', '*.otf', '*.eot',
  '*google-analytics.com*', '*googletagmanager.com*', '*doubleclick.net*',
  '*googlesyndication.com*', '*connect.facebook.net*', '*hotjar.com*',
  '*clarity.ms*', '*segment.io*', '*mixpanel.com*', '*amplitude.com*',
  '*sentry.io*', '*datadoghq.com*', '*bat.bing.com*', '*hm.baidu.com*', '*cnzz.com*',
];

const TURBO_BLOCK_PATTERNS = [...MEDIA_BLOCK_PATTERNS, ...IMAGE_FONT_TRACKER_PATTERNS];

function patternsForPolicy(policy) {
  if (policy === 'none') return [];
  if (policy === 'media') return MEDIA_BLOCK_PATTERNS;
  return TURBO_BLOCK_PATTERNS;
}

async function applyResourcePolicy(page, policy = 'turbo') {
  if (!page || page.isDestroyed?.()) return false;
  const normalized = ['turbo', 'media', 'none'].includes(policy) ? policy : 'turbo';
  if (page._crawlResourcePolicy === normalized) return true;
  try {
    const patterns = patternsForPolicy(normalized);
    if (patterns.length) {
      if (!page._crawlNetworkHeld) {
        await page.acquireNetworkDomain?.({ maxTotalBufferSize: 131072, maxResourceBufferSize: 32768 });
        page._crawlNetworkHeld = true;
      }
      await page.sendCommand('Network.setBlockedURLs', { urls: patterns });
    } else if (page._crawlNetworkHeld) {
      await page.sendCommand('Network.setBlockedURLs', { urls: [] }).catch(() => {});
    }
    page._crawlResourcePolicy = normalized;
    return true;
  } catch {
    return false;
  }
}

async function releaseResourcePolicy(page) {
  if (!page || page.isDestroyed?.()) return;
  try {
    if (page._crawlResourcePolicy && page._crawlResourcePolicy !== 'none') {
      await page.sendCommand('Network.setBlockedURLs', { urls: [] }).catch(() => {});
    }
    if (page._crawlNetworkHeld) {
      page._crawlNetworkHeld = false;
      await page.releaseNetworkDomain?.().catch(() => {});
    }
    page._crawlResourcePolicy = undefined;
  } catch {}
}

// Fast isolated-world readiness waiter: resolves in <10ms if selector already exists,
// otherwise uses MutationObserver + lightweight fallback poll across Light & open Shadow DOM.
async function fastWaitReady(page, selector, { timeoutMs = 10_000, signal } = {}) {
  if (!selector || !String(selector).trim()) return true;
  const sel = String(selector).trim();
  const limit = Math.max(200, Math.min(60_000, Number(timeoutMs) || 10_000));
  const waitCode = `((sel, maxMs) => {
    const deepMatch = (root, s, depth = 0) => {
      if (!root || depth > 8) return false;
      try { if (root.querySelector(s)) return true; } catch {}
      const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
      for (let i = 0; i < els.length; i++) {
        if (els[i].shadowRoot && deepMatch(els[i].shadowRoot, s, depth + 1)) return true;
      }
      return false;
    };
    const isVisible = (root, s) => {
      try {
        const el = root.querySelector(s);
        if (el) {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          if (r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden') return true;
        }
      } catch {}
      return deepMatch(root, s);
    };
    if (isVisible(document, sel)) return true;
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        obs.disconnect();
        clearInterval(iv);
        clearTimeout(tm);
        resolve(ok);
      };
      const check = () => { if (isVisible(document, sel)) finish(true); };
      const obs = new MutationObserver(check);
      obs.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true });
      const iv = setInterval(check, 60);
      const tm = setTimeout(() => finish(isVisible(document, sel)), maxMs);
    });
  })(${JSON.stringify(sel)}, ${Math.floor(limit)})`;

  const evalPromise = page.executeJavaScriptInIsolatedWorld(1002, [{ code: waitCode }]);
  let timer;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), limit + 300);
    timer.unref?.();
  });
  const abortPromise = signal
    ? new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
    : null;
  const racers = abortPromise ? [evalPromise, timeoutPromise, abortPromise] : [evalPromise, timeoutPromise];
  try {
    return Boolean(await Promise.race(racers));
  } finally {
    clearTimeout(timer);
  }
}

// Fast incremental scroll that stops early as soon as scrollHeight plateaus (zero wasted steps).
async function runAutoScroll(page, { steps = 0, delayMs = 250, signal } = {}) {
  const maxSteps = Math.max(0, Math.min(20, Number.isInteger(steps) ? steps : 0));
  if (!maxSteps) return { scrolled: 0 };
  const pauseMs = Math.max(80, Math.min(2000, Number.isInteger(delayMs) ? delayMs : 250));
  let scrolled = 0;
  let stagnant = 0;
  for (let i = 0; i < maxSteps; i++) {
    signal?.throwIfAborted();
    const state = await page.executeJavaScriptInIsolatedWorld(1002, [{
      code: `(() => new Promise(resolve => {
        const el = document.scrollingElement || document.documentElement;
        const beforeH = el.scrollHeight;
        const beforeY = el.scrollTop;
        window.scrollTo(0, el.scrollHeight);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          resolve({ beforeH, beforeY, afterY: el.scrollTop, clientH: el.clientHeight });
        }));
      }))()`,
    }]).catch(() => null);
    if (!state) break;
    scrolled++;
    await delay(pauseMs, undefined, signal ? { signal } : undefined);
    const after = await page.executeJavaScriptInIsolatedWorld(1002, [{
      code: `(() => {
        const el = document.scrollingElement || document.documentElement;
        return { h: el.scrollHeight, y: el.scrollTop, clientH: el.clientHeight };
      })()`,
    }]).catch(() => null);
    if (!after || (after.h <= state.beforeH + 4 && after.y + after.clientH >= after.h - 4)) {
      stagnant++;
      if (stagnant >= 2) break;
    } else {
      stagnant = 0;
    }
  }
  return { scrolled };
}

function collectScopedLinksScript({ scope = [], linkSelector = '', urlPattern = '' }) {
  return `((args) => {
    const SECRET = ${SECRET};
    const cleanUrl = ${cleanUrl};
    const withinScope = ${withinScope};
    const links = new Set();
    const base = document.baseURI;
    let re = null;
    if (args.urlPattern) {
      try { re = new RegExp(args.urlPattern); } catch {}
    }
    const groups = args.linkSelector
      ? [document.querySelectorAll('link[rel~="next"][href]'), document.querySelectorAll(args.linkSelector)]
      : [document.querySelectorAll('link[rel~="next"][href]'), document.links];
    for (const group of groups) {
      for (const link of group) {
        if (links.size >= 240) break;
        const raw = link.getAttribute?.('href') || link.href || '';
        const href = cleanUrl(raw, base);
        if (!href) continue;
        if (args.scope.length && !withinScope(href, args.scope)) continue;
        if (re && !re.test(href)) continue;
        links.add(href);
      }
    }
    return [...links];
  })(${JSON.stringify({ scope, linkSelector, urlPattern })})`;
}

// Extracts structured page data directly inside an isolated world using the exact
// Shadow-DOM-piercing extractors from dom-read.cjs (`raw` | `article` | `table` | `rows`).
async function extractStructuredPage(page, {
  extractMode = 'raw',
  selector,
  fields,
  maxChars = 24000,
  textLimit = 65536,
  limit = 100,
  scope = [],
  includeLinks = true,
  linkSelector = '',
  urlPattern = '',
} = {}) {
  const mode = ['raw', 'article', 'table', 'rows'].includes(extractMode) ? extractMode : 'raw';
  const linksExpr = includeLinks ? collectScopedLinksScript({ scope, linkSelector, urlPattern }) : '[]';

  if (mode === 'raw') {
    const code = `(() => {
      const links = ${linksExpr};
      return {
        title: String(document.title || '').slice(0, 300),
        text: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, ${Math.max(1, Math.min(65536, Number(textLimit) || 65536))}),
        links,
      };
    })()`;
    return page.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  }

  if (mode === 'article') {
    const boundedChars = Math.max(500, Math.min(65536, Number(maxChars) || 24000));
    const code = `(() => {
      const art = (${readArticle.toString()})({ maxChars: ${boundedChars} });
      const links = ${linksExpr};
      return {
        title: art.title || String(document.title || '').slice(0, 300),
        text: art.markdown || '',
        markdown: art.markdown || '',
        truncated: Boolean(art.truncated),
        links,
      };
    })()`;
    return page.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  }

  if (mode === 'table') {
    const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 100));
    const code = `(() => {
      const tbl = (${readTables.toString()})({ selector: ${JSON.stringify(selector || '')}, limit: ${boundedLimit} });
      const links = ${linksExpr};
      return {
        title: String(document.title || '').slice(0, 300),
        tables: tbl.tables || [],
        count: tbl.count || 0,
        links,
      };
    })()`;
    return page.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  }

  // mode === 'rows'
  const parsedOpts = extractionOptions({ selector, fields, offset: 0, limit: Math.max(1, Math.min(200, Number(limit) || 100)) });
  const code = `(() => {
    const res = (${readRows.toString()})(${JSON.stringify(parsedOpts)});
    const links = ${linksExpr};
    return {
      title: String(document.title || '').slice(0, 300),
      rows: res.rows || [],
      count: res.count || 0,
      next: res.next ?? null,
      links,
    };
  })()`;
  return page.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
}

module.exports = {
  MEDIA_BLOCK_PATTERNS,
  TURBO_BLOCK_PATTERNS,
  patternsForPolicy,
  applyResourcePolicy,
  releaseResourcePolicy,
  fastWaitReady,
  runAutoScroll,
  extractStructuredPage,
};
