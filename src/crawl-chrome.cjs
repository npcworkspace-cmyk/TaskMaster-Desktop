'use strict';

const { setTimeout: wait } = require('node:timers/promises');
const { cleanUrl, withinScope, SECRET } = require('./crawl-url.cjs');
const { MAX_VERIFICATION_WATCH_MS, observeVerification, startVerificationWatch } = require('./verification-watch.cjs');

const FAST_MEDIA_BLOCK_PATTERNS = [
  '*.mp4', '*.webm', '*.mov', '*.avi', '*.m3u8', '*.mp3', '*.ogg', '*.wav', '*.flac', '*.aac',
];

function readPage({ ready, textLimit, scope }) {
  function content() {
    const links = new Set();
    const base = document.baseURI;
    for (const group of [document.querySelectorAll('link[rel~="next"][href]'), document.links]) {
      for (const link of group) {
        if (links.size >= 240) break;
        const href = cleanUrl(link.getAttribute('href'), base);
        if (href && withinScope(href, scope)) links.add(href);
      }
    }
    return {
      title: document.title.slice(0, 300),
      text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, textLimit),
      links: [...links],
    };
  }
  if (!ready || document.querySelector(ready)) return content();
  return new Promise(resolve => {
    const observer = new MutationObserver(() => {
      if (document.querySelector(ready)) {
        observer.disconnect();
        resolve(content());
      }
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true });
  });
}

function pageExpression(args) {
  return `(() => {
    const SECRET = ${SECRET};
    const cleanUrl = ${cleanUrl};
    const withinScope = ${withinScope};
    return (${readPage})(${JSON.stringify(args)});
  })()`;
}

function browserCrawlError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// Isolated real-Chrome incognito browser crawler implementing the CrawlBrowserPool contract.
// Never shares cookies or logins with any user Profile.
class ChromeCrawlBrowserPool {
  constructor({ chromeProvider, limit = 6, verificationWaitMs = MAX_VERIFICATION_WATCH_MS } = {}) {
    this.chromeProvider = chromeProvider;
    this.limit = limit;
    this.verificationWaitMs = verificationWaitMs;
    this.jobContexts = new Map(); // jobId -> { browserContextId, activeCount }
    this.pendingConfirmations = new Map();
    this.closed = false;
  }

  async ensureJobContext(jobId) {
    let ctx = this.jobContexts.get(jobId);
    if (ctx) return ctx;
    const host = await this.chromeProvider.ensureEphemeralHost({ headless: true });
    const { browserContextId } = await host.conn.send('Target.createBrowserContext', { disposeOnDetach: true });
    ctx = { host, browserContextId, activeCount: 0, controllers: new Set() };
    this.jobContexts.set(jobId, ctx);
    return ctx;
  }

  confirmVerification(jobId) {
    const confirm = this.pendingConfirmations.get(jobId);
    if (!confirm) return false;
    this.pendingConfirmations.delete(jobId);
    confirm();
    return true;
  }

  page(details) {
    return this.fetch(details);
  }

  async fetch({ jobId, url, scope, inScope, readySelector = '', requestTimeoutMs, timeout = 25_000, maxBytes = 1024 * 1024, signal, strategy = 'fast', onResponse, onVerification }) {
    const effectiveTimeout = requestTimeoutMs || timeout;
    if (this.closed) throw new Error('浏览器采集服务正在关闭。');
    if (!['fast', 'cautious'].includes(strategy)) throw new Error('Unknown browser crawl strategy.');
    signal?.throwIfAborted();

    const ctx = await this.ensureJobContext(jobId);
    const localAbort = new AbortController();
    ctx.controllers.add(localAbort);
    const combinedSignal = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;
    const page = await ctx.host.conn.createPage({
      url: 'about:blank',
      browserContextId: ctx.browserContextId,
      background: true,
    });

    let status = 200;
    let mediaBlocked = false;
    const onCdpMsg = (_ev, method, params = {}, sid) => {
      if (sid) return;
      if (method === 'Network.responseReceived' && params.type === 'Document' && params.response) {
        status = params.response.status || status;
        const headers = params.response.headers || {};
        const retryAfter = Object.entries(headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
        if (retryAfter || status === 429) {
          onResponse?.({ url: params.response.url, status, retryAfter });
        }
      } else if (method === 'Network.loadingFailed' && params.blockedReason === 'inspector') {
        mediaBlocked = true;
      }
    };

    try {
      await page.acquireNetworkDomain({ maxTotalBufferSize: 131072, maxResourceBufferSize: 32768 });
      if (strategy === 'fast') {
        await page.sendCommand('Network.setBlockedURLs', { urls: FAST_MEDIA_BLOCK_PATTERNS }).catch(() => {});
      }
      page.debugger.on('message', onCdpMsg);

      const loadTimeout = Math.min(effectiveTimeout, 30_000);
      await Promise.race([
        page.loadURL(url, { timeoutMs: loadTimeout }),
        new Promise((_, reject) => {
          combinedSignal.addEventListener('abort', () => reject(combinedSignal.reason), { once: true });
        }),
      ]);
      combinedSignal.throwIfAborted();

      const visited = page.getURL();
      const allowed = typeof inScope === 'function' ? inScope(visited)
        : (!Array.isArray(scope) || !scope.length || withinScope(visited, scope));
      if (!allowed) {
        throw new Error('Crawler browser navigation left the requested scope.');
      }

      const entry = { view: { webContents: page }, navigationVersion: 1 };
      const origin = new URL(visited).origin;
      const sample = await observeVerification(entry, origin, readySelector ? { challengeSelector: ':not(*)', readySelector } : undefined).catch(() => null);
      if (sample?.challenge && onVerification) {
        const settled = Promise.withResolvers();
        let observer;
        const confirm = () => settled.resolve();
        onVerification({ url: visited, state: 'waiting' });
        observer = startVerificationWatch({
          probe: () => observeVerification(entry, origin).catch(() => undefined),
          maxWaitMs: this.verificationWaitMs,
          onReady: () => settled.resolve(),
          onExpired: () => {
            this.pendingConfirmations.set(jobId, confirm);
            onVerification({ url: visited, state: 'expired' });
          },
        });
        try {
          await Promise.race([
            settled.promise,
            new Promise((_, reject) => {
              combinedSignal.addEventListener('abort', () => reject(combinedSignal.reason), { once: true });
            }),
          ]);
          onVerification({ url: visited, state: 'cleared' });
        } finally {
          observer?.stop();
          if (this.pendingConfirmations.get(jobId) === confirm) this.pendingConfirmations.delete(jobId);
        }
      }

      const expression = pageExpression({
        ready: readySelector || '',
        scope: Array.isArray(scope) ? scope : [],
        textLimit: Math.max(1, Math.floor(maxBytes / 4)),
      });

      const extractPromise = page.executeJavaScriptInIsolatedWorld(1001, [{ code: expression }]);
      const deadlinePromise = wait(Math.max(500, effectiveTimeout), undefined, { signal: combinedSignal, ref: false }).then(() => {
        throw browserCrawlError(
          readySelector ? 'readiness_timeout' : 'crawl_timeout',
          readySelector ? '网页在时限内未出现指定的数据就绪元素。' : '网页采集超时。',
          { mediaBlocked },
        );
      });
      const data = await Promise.race([extractPromise, deadlinePromise]);
      return { url: page.getURL(), status: status || 200, ...data };
    } finally {
      localAbort.abort();
      ctx.controllers.delete(localAbort);
      page.debugger.off('message', onCdpMsg);
      await page.releaseNetworkDomain().catch(() => {});
      await ctx.host.conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
    }
  }

  closeJob(jobId) {
    const ctx = this.jobContexts.get(jobId);
    if (!ctx) return;
    this.jobContexts.delete(jobId);
    this.pendingConfirmations.delete(jobId);
    const err = new Error('浏览器采集任务已结束。');
    for (const c of ctx.controllers) c.abort(err);
    ctx.controllers.clear();
    if (ctx.host?.conn.isOpen()) {
      void ctx.host.conn.send('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }).catch(() => {});
    }
  }

  close() {
    this.closed = true;
    for (const jobId of [...this.jobContexts.keys()]) this.closeJob(jobId);
  }
}

module.exports = { ChromeCrawlBrowserPool };
