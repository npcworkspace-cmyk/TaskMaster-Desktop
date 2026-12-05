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
  constructor({ chromeProvider, limit = 6, verificationWaitMs = MAX_VERIFICATION_WATCH_MS, headless = true, presentVerification = null } = {}) {
    this.chromeProvider = chromeProvider;
    this.limit = limit;
    this.verificationWaitMs = verificationWaitMs;
    this.headless = headless;
    this.presentVerification = typeof presentVerification === 'function' ? presentVerification : null;
    this.jobContexts = new Map(); // jobId -> { host, browserContextId, activeCount, controllers }
    this.jobContextsPending = new Map(); // jobId -> Promise
    this.pendingConfirmations = new Map(); // jobId -> { verify, resolve }
    this.closed = false;
  }

  async ensureJobContext(jobId) {
    const existing = this.jobContexts.get(jobId);
    if (existing) return existing;
    if (this.jobContextsPending.has(jobId)) return this.jobContextsPending.get(jobId);

    const leaseKey = `crawl:${jobId}`;
    this.chromeProvider.acquireEphemeralHostLease?.(leaseKey);
    const pending = (async () => {
      try {
        const host = await this.chromeProvider.ensureEphemeralHost({ headless: this.headless });
        const { browserContextId } = await host.conn.send('Target.createBrowserContext', { disposeOnDetach: true });
        if (this.closed) {
          await host.conn.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
          throw new Error('浏览器采集服务正在关闭。');
        }
        const ctx = { host, browserContextId, activeCount: 0, controllers: new Set(), leaseKey };
        this.jobContexts.set(jobId, ctx);
        return ctx;
      } catch (error) {
        await this.chromeProvider.releaseEphemeralHostLease?.(leaseKey).catch?.(() => {});
        throw error;
      }
    })().finally(() => {
      this.jobContextsPending.delete(jobId);
    });
    this.jobContextsPending.set(jobId, pending);
    return pending;
  }

  async confirmVerification(jobId) {
    const entry = this.pendingConfirmations.get(jobId);
    if (!entry) return false;
    const cleared = await entry.verify().catch(() => false);
    if (!cleared) return false;
    if (this.pendingConfirmations.get(jobId) === entry) {
      this.pendingConfirmations.delete(jobId);
    }
    entry.resolve();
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

    const isUrlAllowed = candidateUrl => {
      if (!candidateUrl || candidateUrl === 'about:blank') return true;
      return typeof inScope === 'function'
        ? Boolean(inScope(candidateUrl))
        : (!Array.isArray(scope) || !scope.length || withinScope(candidateUrl, scope));
    };
    if (!isUrlAllowed(url)) {
      throw new Error('Crawler browser navigation left the requested scope.');
    }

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
    let outOfScopeError = null;
    let fetchEnabled = false;
    const onCdpMsg = (_ev, method, params = {}, sid) => {
      if (sid) return;
      if (method === 'Fetch.requestPaused' && params.requestId) {
        const isMainDoc = params.resourceType === 'Document'
          && (!params.frameId || !page._mainFrameId || params.frameId === page._mainFrameId);
        const reqUrl = params.request?.url || '';
        if (isMainDoc && !isUrlAllowed(reqUrl)) {
          outOfScopeError = new Error('Crawler browser navigation left the requested scope.');
          void page.sendCommand('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' }).catch(() => {});
          return;
        }
        void page.sendCommand('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
        return;
      }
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
      await page.sendCommand('Fetch.enable', {
        patterns: [{ resourceType: 'Document', requestStage: 'Request' }],
      });
      fetchEnabled = true;

      const loadTimeout = Math.min(effectiveTimeout, 30_000);
      try {
        await Promise.race([
          page.loadURL(url, { timeoutMs: loadTimeout }),
          new Promise((_, reject) => {
            combinedSignal.addEventListener('abort', () => reject(combinedSignal.reason), { once: true });
          }),
        ]);
      } catch (err) {
        if (outOfScopeError) throw outOfScopeError;
        throw err;
      }
      if (outOfScopeError) throw outOfScopeError;
      combinedSignal.throwIfAborted();

      const visited = page.getURL();
      if (!isUrlAllowed(visited)) {
        throw new Error('Crawler browser navigation left the requested scope.');
      }

      const entry = { view: { webContents: page }, navigationVersion: 1 };
      const origin = new URL(visited).origin;
      const watch = readySelector ? { challengeSelector: ':not(*)', readySelector } : undefined;
      const sample = await observeVerification(entry, origin, watch).catch(() => null);
      if (sample?.challenge) {
        const interactiveAvailable = ctx.host.launchMode !== 'headless' || Boolean(this.presentVerification);
        if (!interactiveAvailable || !onVerification) {
          throw browserCrawlError(
            'verification_unavailable',
            '无头浏览器采集遇到人工验证，无法在后台窗口交互完成；请改用可见 Profile 或前台标签完成验证。',
            { url: visited },
          );
        }
        await page.bringToFront().catch(() => {});
        await this.presentVerification?.({ jobId, page, url: visited });
        const settled = Promise.withResolvers();
        let observer;
        const confirmEntry = {
          verify: async () => {
            if (page.isDestroyed()) return false;
            const current = await observeVerification(entry, origin, watch).catch(() => null);
            return Boolean(current && !current.challenge && current.ready !== false);
          },
          resolve: () => settled.resolve(),
        };
        onVerification({ url: visited, state: 'waiting' });
        observer = startVerificationWatch({
          probe: () => observeVerification(entry, origin, watch).catch(() => undefined),
          maxWaitMs: this.verificationWaitMs,
          onReady: () => settled.resolve(),
          onExpired: () => {
            this.pendingConfirmations.set(jobId, confirmEntry);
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
          if (this.pendingConfirmations.get(jobId) === confirmEntry) this.pendingConfirmations.delete(jobId);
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
      if (fetchEnabled) await page.sendCommand('Fetch.disable').catch(() => {});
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
    if (ctx.leaseKey) {
      void this.chromeProvider.releaseEphemeralHostLease?.(ctx.leaseKey);
    }
  }

  close() {
    this.closed = true;
    for (const jobId of [...this.jobContexts.keys()]) this.closeJob(jobId);
  }
}

module.exports = { ChromeCrawlBrowserPool };
