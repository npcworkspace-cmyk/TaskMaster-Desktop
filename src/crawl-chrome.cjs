'use strict';

const { setTimeout: wait } = require('node:timers/promises');
const { cleanUrl, withinScope } = require('./crawl-url.cjs');
const {
  applyResourcePolicy,
  releaseResourcePolicy,
  fastWaitReady,
  runAutoScroll,
  extractStructuredPage,
} = require('./crawl-speed.cjs');
const { NetworkJsonTap } = require('./network-json.cjs');
const { MAX_VERIFICATION_WATCH_MS, observeVerification, startVerificationWatch } = require('./verification-watch.cjs');

function browserCrawlError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// Unified high-speed Chromium crawl pool supporting:
// 1. Isolated incognito Chrome contexts (default public crawl, warm tab pooling, turbo blocking)
// 2. Authenticated owning Profile browser sessions (BOTH Native Chrome & BitBrowser — inherits real cookies,
//    proxy, fingerprint, and visible verification handoff while strictly closing all worker tabs on finish)
class ChromeCrawlBrowserPool {
  constructor({
    chromeProvider,
    profileConnProvider = null,
    limit = 6,
    verificationWaitMs = MAX_VERIFICATION_WATCH_MS,
    headless = true,
    presentVerification = null,
  } = {}) {
    this.chromeProvider = chromeProvider;
    this.profileConnProvider = typeof profileConnProvider === 'function' ? profileConnProvider : null;
    this.limit = limit;
    this.verificationWaitMs = verificationWaitMs;
    this.headless = headless;
    this.presentVerification = typeof presentVerification === 'function' ? presentVerification : null;
    this.jobContexts = new Map(); // jobId -> { mode, host, conn, browserContextId, idleTabs, allTabs, controllers, leaseKey, profileId, provider }
    this.jobContextsPending = new Map();
    this.pendingConfirmations = new Map();
    this.closed = false;
  }

  async ensureJobContext(jobId, { authenticated = false, profileId } = {}) {
    const existing = this.jobContexts.get(jobId);
    if (existing) return existing;
    if (this.jobContextsPending.has(jobId)) return this.jobContextsPending.get(jobId);

    const pending = (async () => {
      if (authenticated) {
        if (!this.profileConnProvider || !profileId) {
          throw browserCrawlError('authenticated_crawl_unavailable', '登录态浏览器采集需要绑定已打开的本机 Chrome 或比特浏览器环境。');
        }
        const resolved = await this.profileConnProvider({ profileId });
        if (!resolved?.conn || !resolved.conn.isOpen()) {
          throw browserCrawlError('profile_connection_unavailable', '目标环境浏览器连接未就绪，请先打开该环境后再启动登录态采集。');
        }
        if (this.closed) throw new Error('浏览器采集服务正在关闭。');
        const ctx = {
          mode: 'authenticated',
          conn: resolved.conn,
          provider: resolved.provider || 'chrome',
          profileId,
          browserContextId: undefined,
          idleTabs: [],
          allTabs: new Set(),
          controllers: new Set(),
        };
        this.jobContexts.set(jobId, ctx);
        return ctx;
      }

      const leaseKey = `crawl:${jobId}`;
      this.chromeProvider.acquireEphemeralHostLease?.(leaseKey);
      try {
        const host = await this.chromeProvider.ensureEphemeralHost({ headless: this.headless });
        const { browserContextId } = await host.conn.send('Target.createBrowserContext', { disposeOnDetach: true });
        if (this.closed) {
          await host.conn.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
          throw new Error('浏览器采集服务正在关闭。');
        }
        const ctx = {
          mode: 'incognito',
          host,
          conn: host.conn,
          provider: 'chrome',
          browserContextId,
          idleTabs: [],
          allTabs: new Set(),
          controllers: new Set(),
          leaseKey,
        };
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

  async acquireWorkerTab(ctx) {
    while (ctx.idleTabs.length) {
      const reused = ctx.idleTabs.pop();
      if (reused && !reused.isDestroyed?.()) return reused;
      ctx.allTabs.delete(reused);
    }
    const page = await ctx.conn.createPage({
      url: 'about:blank',
      ...(ctx.browserContextId ? { browserContextId: ctx.browserContextId } : {}),
      background: true,
    });
    ctx.allTabs.add(page);
    return page;
  }

  async releaseWorkerTab(ctx, page, { reusable = true } = {}) {
    if (!page) return;
    if (reusable && !this.closed && this.jobContexts.has(ctx._jobId) && !page.isDestroyed?.() && ctx.idleTabs.length < this.limit) {
      await page.stopLoading?.().catch(() => {});
      ctx.idleTabs.push(page);
      return;
    }
    ctx.allTabs.delete(page);
    await releaseResourcePolicy(page).catch(() => {});
    if (ctx.conn?.isOpen?.()) {
      await ctx.conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
    }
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

  async fetch({
    jobId,
    url,
    scope,
    inScope,
    profileId,
    authenticated = false,
    resourcePolicy,
    extractMode = 'raw',
    selector,
    fields,
    maxChars,
    scrollSteps = 0,
    scrollDelayMs = 250,
    linkSelector = '',
    urlPattern = '',
    feedPrefix = '',
    feedAllowSubdomains = false,
    feedPick,
    feedGraphqlOperation = '',
    readySelector = '',
    requestTimeoutMs,
    timeout = 25_000,
    maxBytes = 1024 * 1024,
    signal,
    strategy = 'fast',
    onResponse,
    onVerification,
  }) {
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

    const ctx = await this.ensureJobContext(jobId, { authenticated, profileId });
    ctx._jobId = jobId;
    const localAbort = new AbortController();
    ctx.controllers.add(localAbort);
    const combinedSignal = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;
    const page = await this.acquireWorkerTab(ctx);

    let status = 200;
    let mediaBlocked = false;
    let outOfScopeError = null;
    let fetchEnabled = false;
    let reusable = true;
    let feedTap = null;

    const effectivePolicy = strategy === 'cautious'
      ? 'none'
      : (['turbo', 'media', 'none'].includes(resourcePolicy) ? resourcePolicy : 'turbo');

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
      await applyResourcePolicy(page, effectivePolicy);

      if (feedPrefix) {
        const miniEngine = {
          contents: page,
          command: (m, p) => page.sendCommand(m, p),
        };
        feedTap = new NetworkJsonTap({ engine: miniEngine });
        await feedTap.request({
          mode: 'start',
          prefix: feedPrefix,
          ...(feedAllowSubdomains && { allowSubdomains: true }),
          ...(Array.isArray(feedPick) && feedPick.length && { pick: feedPick }),
          ...(feedGraphqlOperation && { graphqlOperation: feedGraphqlOperation }),
          maxBodyBytes: 262144,
        }).catch(() => { feedTap = null; });
      }

      page.debugger.on('message', onCdpMsg);
      await page.sendCommand('Fetch.enable', {
        patterns: [{ resourceType: 'Document', requestStage: 'Request' }],
      });
      fetchEnabled = true;

      const loadTimeout = Math.min(effectiveTimeout, 30_000);
      // Use domcontentloaded in turbo/fast mode so slow images/trackers never stall extraction!
      const waitUntil = effectivePolicy !== 'none' ? 'domcontentloaded' : 'load';
      try {
        await Promise.race([
          page.loadURL(url, { timeoutMs: loadTimeout, waitUntil }),
          new Promise((_, reject) => {
            combinedSignal.addEventListener('abort', () => reject(combinedSignal.reason), { once: true });
          }),
        ]);
      } catch (err) {
        reusable = false;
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
        const interactiveAvailable = ctx.mode === 'authenticated' || ctx.host?.launchMode !== 'headless' || Boolean(this.presentVerification);
        if (!interactiveAvailable || !onVerification) {
          throw browserCrawlError(
            'verification_unavailable',
            '无头浏览器采集遇到人工验证，无法在后台窗口交互完成；请改用 authenticated:true（本机 Chrome / 比特浏览器登录态采集）以便拉到前台完成验证。',
            { url: visited },
          );
        }
        await page.bringToFront().catch(() => {});
        await this.presentVerification?.({ jobId, page, url: visited, profileId: ctx.profileId });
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

      if (status >= 400) {
        await page.stopLoading?.().catch(() => {});
        return { url: visited, status, title: '', text: '', links: [] };
      }

      if (readySelector) {
        const readyOk = await fastWaitReady(page, readySelector, {
          timeoutMs: Math.max(500, effectiveTimeout),
          signal: combinedSignal,
        });
        if (!readyOk) {
          throw browserCrawlError(
            'readiness_timeout',
            '网页在时限内未出现指定的数据就绪元素。',
            { mediaBlocked },
          );
        }
      }

      if (scrollSteps > 0) {
        await runAutoScroll(page, { steps: scrollSteps, delayMs: scrollDelayMs, signal: combinedSignal });
      }

      const extractPromise = extractStructuredPage(page, {
        extractMode,
        selector,
        fields,
        maxChars,
        textLimit: Math.max(1, Math.floor(maxBytes / 4)),
        scope: Array.isArray(scope) ? scope : [],
        linkSelector,
        urlPattern,
      });
      const deadlinePromise = wait(Math.max(500, effectiveTimeout), undefined, { signal: combinedSignal, ref: false }).then(() => {
        throw browserCrawlError(
          readySelector ? 'readiness_timeout' : 'crawl_timeout',
          readySelector ? '网页在时限内未出现指定的数据就绪元素。' : '网页采集超时。',
          { mediaBlocked },
        );
      });
      const data = await Promise.race([extractPromise, deadlinePromise]);

      let feedRows;
      if (feedTap) {
        const read = await feedTap.request({ mode: 'read', limit: 20, maxBytes: 131072 }).catch(() => null);
        if (Array.isArray(read?.rows) && read.rows.length) {
          feedRows = read.rows.map(r => r.data);
        }
      }

      // Immediately cancel any lingering non-essential network requests before handing the tab back.
      await page.stopLoading?.().catch(() => {});

      return {
        url: page.getURL(),
        status: status || 200,
        ...data,
        ...(feedRows ? { feed: feedRows } : {}),
      };
    } catch (err) {
      reusable = false;
      throw err;
    } finally {
      localAbort.abort();
      ctx.controllers.delete(localAbort);
      if (feedTap) await feedTap.close().catch(() => {});
      page.debugger.off('message', onCdpMsg);
      if (fetchEnabled) await page.sendCommand('Fetch.disable').catch(() => {});
      await page.releaseNetworkDomain().catch(() => {});
      await this.releaseWorkerTab(ctx, page, { reusable });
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
    for (const page of ctx.allTabs) {
      void releaseResourcePolicy(page).catch(() => {});
      if (ctx.conn?.isOpen?.()) {
        void ctx.conn.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
      }
    }
    ctx.allTabs.clear();
    ctx.idleTabs.length = 0;
    if (ctx.mode === 'incognito') {
      if (ctx.host?.conn.isOpen()) {
        void ctx.host.conn.send('Target.disposeBrowserContext', { browserContextId: ctx.browserContextId }).catch(() => {});
      }
      if (ctx.leaseKey) {
        void this.chromeProvider.releaseEphemeralHostLease?.(ctx.leaseKey);
      }
    }
  }

  close() {
    this.closed = true;
    for (const jobId of [...this.jobContexts.keys()]) this.closeJob(jobId);
  }
}

module.exports = { ChromeCrawlBrowserPool };
