'use strict';

const { BrowserWindow, session } = require('electron');
const { availableParallelism, freemem } = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');
const { cleanUrl, withinScope, SECRET } = require('./crawl-url.cjs');
const { MAX_VERIFICATION_WATCH_MS, observeVerification, startVerificationWatch } = require('./verification-watch.cjs');

const MEMORY_RESERVE = 1024 * 1024 ** 2;
const RENDERER_MEMORY = 320 * 1024 ** 2;
const WINDOW_LIMIT = Math.min(12, Math.max(2, availableParallelism() * 2));
const INPUT_VERIFICATION_TITLE = '需要人工验证';
let poolSequence = 0;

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
      links: [...links]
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

async function readBeforeLoad(tab, expression) {
  const protocol = tab.debugger;
  if (!protocol.isAttached()) protocol.attach('1.3');
  const { frameTree } = await protocol.sendCommand('Page.getFrameTree');
  const { executionContextId } = await protocol.sendCommand('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'TaskMaster.crawl',
  });
  const { result, exceptionDetails } = await protocol.sendCommand('Runtime.evaluate', {
    contextId: executionContextId, expression, awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails || !result?.value) throw Error('Crawler could not read the document or readiness selector.');
  return result.value;
}

async function raceUntilAborted(signal, work) {
  const { promise, reject } = Promise.withResolvers();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    return await Promise.race([promise, ...work]);
  } finally { signal.removeEventListener('abort', onAbort); }
}

function browserCrawlError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

async function waitForVisibleChallenge(probe, signal) {
  while (!signal.aborted) {
    await wait(250, undefined, { signal, ref: false });
    const sample = await probe();
    if (sample?.challenge) return { challenge: sample };
  }
}

function belongsToMainFrame(request) {
  try { return request.frame?.parent === null; }
  catch { return false; }
}

class CrawlBrowserPool {
  constructor(limit = WINDOW_LIMIT, availableMemory = () => Math.min(freemem(), process.availableMemory()),
    { verificationWaitMs = MAX_VERIFICATION_WATCH_MS } = {}) {
    this.limit = limit;
    this.availableMemory = availableMemory;
    this.partitionPrefix = 'taskmaster-crawl-' + ++poolSequence + '-';
    this.slots = [];
    this.workers = [];
    this.waiters = new Map();
    this.watchingJobs = new Map();
    this.verificationTurns = new Map();
    this.pendingConfirmations = new Map();
    this.verificationWaitMs = verificationWaitMs;
    this.closed = false;
  }

  capacity() {
    const free = this.availableMemory();
    const adjustment = Math.floor((free - MEMORY_RESERVE) / RENDERER_MEMORY);
    return Math.max(1, Math.min(this.limit, this.workers.length + adjustment));
  }

  createSlot() {
    // Electron retains the native partition until exit. Reuse a fixed set of
    // partitions, with exclusive ownership by one crawl job at a time.
    const isolated = session.fromPartition(this.partitionPrefix + this.slots.length);
    const slot = { session: isolated, jobId: undefined, closing: false, resetting: false, failed: false };
    const requestFilter = { urls: ['http://*/*', 'https://*/*'] };
    const ownerOf = id => this.workers.find(item => item.slot === slot && item.contentsId === id);
    isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    isolated.on('will-download', event => event.preventDefault());
    isolated.webRequest.onBeforeRequest(requestFilter, (request, done) => {
      const owner = ownerOf(request.webContentsId);
      const active = owner?.busy ?? this.workers.some(worker => worker.slot === slot && worker.busy);
      const skipMedia = owner?.strategy === 'fast' && request.resourceType === 'media' && belongsToMainFrame(request);
      if (skipMedia) owner.mediaBlocked = true;
      const block = !active || slot.closing || skipMedia ||
        (request.resourceType === 'mainFrame' && !owner?.scope(request.url));
      done({ cancel: block });
    });
    isolated.webRequest.onHeadersReceived(requestFilter, (response, done) => {
      try {
        if (response.resourceType !== 'mainFrame') return;
        const owner = ownerOf(response.webContentsId);
        if (!owner?.busy) return;
        const header = Object.entries(response.responseHeaders || {}).find(([name]) => name.toLowerCase() === 'retry-after');
        const retryAfter = header?.[1]?.[0];
        if (retryAfter || response.statusCode === 429) {
          owner.onResponse?.({ url: response.url, status: response.statusCode, retryAfter });
        }
      } finally { done({ cancel: false }); }
    });
    this.slots.push(slot);
    return slot;
  }

  create(slot) {
    const window = new BrowserWindow({
      width: 1080, height: 800, show: false,
      webPreferences: {
        session: slot.session, sandbox: true, nodeIntegration: false,
        contextIsolation: true, backgroundThrottling: false
      }
    });
    const worker = { window, slot, contentsId: window.webContents.id, busy: false, scope: () => false };
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.workers.push(worker);
    return worker;
  }

  async acquire(jobId, signal, availableAt) {
    signal.throwIfAborted();
    if (this.closed) throw Error('浏览器采集服务正在关闭。');
    const { promise, resolve, reject } = Promise.withResolvers();
    const waiter = { jobId, signal, availableAt, resolve, reject };
    waiter.abort = () => {
      this.removeWaiter(waiter);
      reject(signal.reason);
      this.drain();
    };
    const queue = this.waiters.get(jobId) || [];
    queue.push(waiter);
    this.waiters.set(jobId, queue);
    signal.addEventListener('abort', waiter.abort, { once: true });
    this.drain();
    return promise;
  }

  removeWaiter(waiter, rotate = false) {
    const queue = this.waiters.get(waiter.jobId);
    const index = queue?.indexOf(waiter) ?? -1;
    if (index !== -1) queue.splice(index, 1);
    if (rotate || !queue?.length) this.waiters.delete(waiter.jobId);
    if (rotate && queue?.length) this.waiters.set(waiter.jobId, queue);
    waiter.signal.removeEventListener('abort', waiter.abort);
  }

  cancelWaiters(jobId, error) {
    for (const waiter of [...(this.waiters.get(jobId) || [])]) {
      this.removeWaiter(waiter);
      waiter.reject(error);
    }
  }

  workerFor(jobId, capacity) {
    let slot = this.slots.find(item => item.jobId === jobId && !item.closing);
    if (slot) {
      const idle = this.workers.find(item => item.slot === slot && !item.busy);
      if (idle) return idle;
    } else {
      slot = this.slots.find(item => !item.jobId && !item.failed);
      if (!slot && this.slots.length < this.limit) slot = this.createSlot();
      if (!slot) {
        // Prefer an idle job's partition to waiting for that entire job to finish.
        const reusable = this.slots.find(item => !item.closing && !item.failed &&
          !this.workers.some(worker => worker.slot === item && worker.busy));
        if (reusable) this.retireSlot(reusable);
        return undefined;
      }
      slot.jobId = jobId;
    }
    if (this.workers.length >= capacity) {
      const idle = this.workers.find(item => !item.busy);
      if (idle) this.destroy(idle);
    }
    return this.create(slot);
  }

  drain() {
    clearTimeout(this.wakeTimer);
    if (this.closed || !this.waiters.size) return;
    if (this.slots.length === this.limit && this.slots.every(item => item.failed)) {
      for (const jobId of this.waiters.keys()) {
        this.cancelWaiters(jobId, Error('浏览器采集会话清理失败，请重启 TaskMaster Desktop 后重试。'));
      }
      return;
    }
    const active = new Map();
    let busy = 0;
    for (const worker of this.workers) if (worker.busy) {
      active.set(worker.slot.jobId, (active.get(worker.slot.jobId) || 0) + 1);
      busy += 1;
    }
    const capacity = this.capacity();
    while (busy < capacity && this.waiters.size) {
      const now = Date.now();
      let nextAt = Infinity;
      let chosen;
      let fewest = Infinity;
      for (const [jobId, queue] of this.waiters) {
        if (this.watchingJobs.has(jobId)) continue;
        const count = active.get(jobId) || 0;
        if (count >= fewest) continue;
        const ready = queue.find(waiter => {
          const at = waiter.availableAt?.() || 0;
          nextAt = Math.min(nextAt, at > now ? at : Infinity);
          return at <= now;
        });
        if (ready) {
          chosen = ready;
          fewest = count;
        }
      }
      if (!chosen) {
        if (Number.isFinite(nextAt)) this.wakeTimer = setTimeout(() => this.drain(), Math.min(2_147_483_647, nextAt - now));
        break;
      }
      let worker;
      try { worker = this.workerFor(chosen.jobId, capacity); }
      catch (error) {
        this.removeWaiter(chosen, true);
        chosen.reject(error);
        continue;
      }
      if (!worker) break;
      this.removeWaiter(chosen, true);
      worker.busy = true;
      worker.controller = new AbortController();
      active.set(chosen.jobId, fewest + 1);
      busy += 1;
      chosen.resolve(worker);
    }
  }

  release(worker) {
    worker.busy = false;
    worker.scope = () => false;
    worker.strategy = undefined;
    worker.onResponse = undefined;
    worker.controller = undefined;
    if (!worker.slot.closing && this.workers.length > this.capacity()) this.destroy(worker);
    this.drain();
  }

  destroy(worker) {
    const index = this.workers.indexOf(worker);
    if (index !== -1) this.workers.splice(index, 1);
    if (!worker.window.isDestroyed()) worker.window.destroy();
  }

  confirmVerification(jobId) {
    return this.pendingConfirmations.get(jobId)?.() ?? Promise.resolve(false);
  }

  retireSlot(slot) {
    slot.closing = true;
    void this.resetSlot(slot);
  }

  async resetSlot(slot) {
    if (this.closed || slot.resetting || this.workers.some(item => item.slot === slot && item.busy)) return;
    slot.resetting = true;
    try {
      for (const worker of this.workers.filter(item => item.slot === slot)) this.destroy(worker);
      // Block new requests during cleanup. Clearing cookies alone would leave
      // service workers, storage and cached authentication for the next job.
      await slot.session.closeAllConnections();
      await slot.session.clearData();
      await Promise.all([slot.session.clearCodeCaches({}), slot.session.clearAuthCache(), slot.session.clearHostResolverCache()]);
    } catch {
      slot.failed = true;
    } finally {
      slot.jobId = undefined;
      slot.closing = false;
      slot.resetting = false;
      this.drain();
    }
  }

  async page({ jobId, url, inScope, scope, signal, maxBytes, readySelector, requestTimeoutMs, availableAt, onResponse,
    strategy = 'fast', onVerification }) {
    if (typeof inScope !== 'function' || !inScope(url) || !Array.isArray(scope) || !jobId) throw Error('Crawler browser scope is invalid.');
    if (!['fast', 'cautious'].includes(strategy)) throw Error('Unknown browser crawl strategy.');
    const worker = await this.acquire(jobId, signal || new AbortController().signal, availableAt);
    const timeout = Math.max(500, Math.min(120_000, requestTimeoutMs || 15_000));
    const lifetime = AbortSignal.any([worker.controller.signal, ...(signal ? [signal] : [])]);
    let deadline = AbortSignal.timeout(timeout);
    worker.scope = inScope;
    worker.strategy = strategy;
    worker.mediaBlocked = false;
    worker.onResponse = onResponse;
    const window = worker.window;
    const tab = window.webContents;
    let status = 0;
    let generation = 0;
    let committedGeneration = -1;
    let reusable = false;
    let verifying = false;
    const verificationEntry = { view: { webContents: tab }, get navigationVersion() { return generation; } };
    const { promise: documentReady, resolve: ready } = Promise.withResolvers();
    const onStart = ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) generation += 1;
    };
    const onNavigation = (_event, _url, code) => {
      status = code;
      committedGeneration = generation;
    };
    const onDomReady = () => {
      if (generation === committedGeneration) ready();
    };
    const onClose = () => {
      if (verifying) worker.controller.abort(browserCrawlError('verification_required', '用户已关闭需要人工验证的窗口。'));
    };
    const phase = work => raceUntilAborted(AbortSignal.any([deadline, lifetime]), work);
    const probe = (origin, watch) => observeVerification(verificationEntry, origin, watch).catch(() => undefined);

    const handoff = async (visited, challenge) => {
      worker.strategy = 'cautious';
      this.watchingJobs.set(jobId, (this.watchingJobs.get(jobId) || 0) + 1);
      const predecessor = this.verificationTurns.get(jobId) || Promise.resolve();
      const turn = Promise.withResolvers();
      const tail = predecessor.then(() => turn.promise);
      this.verificationTurns.set(jobId, tail);
      void tail.then(() => {
        if (this.verificationTurns.get(jobId) === tail) this.verificationTurns.delete(jobId);
      });
      const origin = new URL(visited).origin;
      const watch = readySelector ? { challengeSelector: ':not(*)', readySelector } : undefined;
      const openTitle = window.getTitle();
      const onTitle = event => event.preventDefault();
      const notify = state => {
        try { Promise.resolve(onVerification?.({ url: visited, state })).catch(() => {}); }
        catch { /* Monitoring must not stall the live verification window. */ }
      };
      const settled = Promise.withResolvers();
      let initial = challenge;
      let observer;
      let expired = false;
      let confirming = false;
      const currentSample = async () => {
        if (tab.isDestroyed() || !inScope(tab.getURL())) return undefined;
        const sample = await probe(origin, watch);
        return sample && { ...sample, ready: sample.ready && status >= 200 && status < 300 };
      };
      const confirm = async () => {
        if (!expired || confirming || lifetime.aborted) return false;
        confirming = true;
        try {
          const inspection = AbortSignal.any([lifetime, AbortSignal.timeout(1000)]);
          const sample = await raceUntilAborted(inspection, [currentSample()]).catch(() => undefined);
          if (!sample?.ready || sample.challenge) return false;
          settled.resolve();
          return true;
        } finally { confirming = false; }
      };
      try {
        await raceUntilAborted(lifetime, [predecessor]);
        verifying = true;
        window.on('page-title-updated', onTitle);
        window.setTitle(INPUT_VERIFICATION_TITLE);
        window.show();
        if (!window.isVisible() && process.platform === 'win32') {
          // A hidden Windows launch can apply the startup show flag to the first call.
          await raceUntilAborted(lifetime, [wait(0, undefined, { ref: false })]);
          window.show();
        }
        notify('watching');
        observer = startVerificationWatch({
          probe: async () => {
            if (initial) {
              const sample = initial;
              initial = undefined;
              return sample;
            }
            return currentSample();
          },
          maxWaitMs: this.verificationWaitMs,
          onReady: () => settled.resolve(),
          onExpired: () => {
            expired = true;
            this.pendingConfirmations.set(jobId, confirm);
            notify('expired');
          },
        });
        await raceUntilAborted(lifetime, [settled.promise]);
        notify('cleared');
      } catch (error) {
        if (verifying && !expired) notify('expired');
        if (error.code === 'verification_required') {
          this.cancelWaiters(jobId, error);
          for (const other of this.workers) {
            if (other !== worker && other.slot.jobId === jobId) other.controller?.abort(error);
          }
        }
        throw error;
      } finally {
        observer?.stop();
        if (this.pendingConfirmations.get(jobId) === confirm) this.pendingConfirmations.delete(jobId);
        verifying = false;
        if (!window.isDestroyed()) {
          window.off('page-title-updated', onTitle);
          window.setTitle(openTitle);
          window.hide();
        }
        const others = this.watchingJobs.get(jobId) - 1;
        if (others > 0) this.watchingJobs.set(jobId, others);
        else this.watchingJobs.delete(jobId);
        turn.resolve();
        this.drain();
      }
    };
    try {
      lifetime.throwIfAborted();
      tab.on('did-start-navigation', onStart);
      tab.on('did-navigate', onNavigation);
      tab.on('dom-ready', onDomReady);
      window.on('close', onClose);
      const loaded = tab.loadURL(url);
      await phase([loaded, documentReady]);
      if (status === 403 || status === 429) await phase([loaded]);
      let resumed = false;
      for (;;) {
        const visited = tab.getURL();
        if (!inScope(visited)) throw Error('Crawler browser navigation left the requested scope.');
        const committed = committedGeneration;
        const checkDocument = () => {
          lifetime.throwIfAborted();
          if (tab.getURL() !== visited || generation !== committed || committedGeneration !== committed) {
            throw Error('Crawler browser page navigated during extraction.');
          }
        };
        checkDocument();
        const origin = new URL(visited).origin;
        let challenge = await phase([probe(origin)]);
        if (!challenge && (status === 403 || status === 429)) {
          // Some failed HTTP navigations still report a loading main frame for a turn after loadURL resolves.
          for (let attempt = 0; attempt < 4 && !challenge; attempt++) {
            await phase([wait(40, undefined, { ref: false })]);
            checkDocument();
            challenge = await phase([probe(origin)]);
          }
        }
        if (!challenge?.challenge) {
          const reader = async () => {
            if (!status || (status >= 200 && status < 300)) {
              if (!readySelector && !resumed) await loaded;
              const expression = pageExpression({ ready: readySelector || '', scope, textLimit: Math.max(1, Math.floor(maxBytes / 4)) });
              const data = await (readySelector ? readBeforeLoad(tab, expression) :
                tab.executeJavaScriptInIsolatedWorld(1001, [{ code: expression }]));
              return { data };
            }
            return {};
          };
          const stopScan = new AbortController();
          try {
            const result = await phase([reader(), waitForVisibleChallenge(() => probe(origin), stopScan.signal)]);
            checkDocument();
            if (!result.challenge) {
              if (tab.isLoading()) {
                tab.stop();
                await phase([loaded.catch(() => {})]);
              }
              reusable = true;
              return { url: visited, status: status || 200, ...result.data };
            }
            challenge = result.challenge;
          } catch (error) {
            if (!deadline.aborted || lifetime.aborted) throw error;
            checkDocument();
            const inspection = AbortSignal.any([lifetime, AbortSignal.timeout(400)]);
            challenge = await raceUntilAborted(inspection, [probe(origin)]).catch(() => undefined);
            if (!challenge?.challenge) {
              if (challenge && readySelector && status >= 200 && status < 300) {
                const missing = await raceUntilAborted(inspection, [tab.executeJavaScriptInIsolatedWorld(1001,
                  [{ code: `!document.querySelector(${JSON.stringify(readySelector)})` }])]).catch(() => false);
                if (missing) throw browserCrawlError('readiness_timeout', '网页在时限内未出现指定的数据就绪元素。', { mediaBlocked: worker.mediaBlocked });
              }
              throw error;
            }
          } finally { stopScan.abort(); }
        }
        await handoff(visited, challenge);
        resumed = true;
        deadline = AbortSignal.timeout(timeout);
      }
    } finally {
      window.off('close', onClose);
      if (!tab.isDestroyed()) {
        tab.off('did-start-navigation', onStart);
        tab.off('did-navigate', onNavigation);
        tab.off('dom-ready', onDomReady);
      }
      if (reusable) this.release(worker);
      else {
        this.destroy(worker);
        this.drain();
      }
      if (worker.slot.closing) void this.resetSlot(worker.slot);
    }
  }

  closeJob(jobId) {
    const error = Error('浏览器采集任务已结束。');
    this.cancelWaiters(jobId, error);
    const slot = this.slots.find(item => item.jobId === jobId && !item.closing);
    if (slot) {
      for (const worker of this.workers) if (worker.slot === slot) worker.controller?.abort(error);
      this.retireSlot(slot);
    }
    this.drain();
  }

  close() {
    this.closed = true;
    clearTimeout(this.wakeTimer);
    const error = Error('浏览器采集服务正在关闭。');
    for (const jobId of this.waiters.keys()) this.cancelWaiters(jobId, error);
    for (const worker of [...this.workers]) {
      worker.controller?.abort(error);
      this.destroy(worker);
    }
  }
}

module.exports = { CrawlBrowserPool };
