'use strict';

const { BrowserWindow, session } = require('electron');
const { cleanUrl, withinScope, SECRET } = require('./crawl-url.cjs');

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

class CrawlBrowserPool {
  constructor(limit = 3) {
    this.limit = limit;
    this.slots = [];
    this.workers = [];
    this.waiters = new Set();
    this.closed = false;
  }

  createSlot() {
    // Electron retains the native partition until exit. Reuse a fixed set of
    // partitions, with exclusive ownership by one crawl job at a time.
    const isolated = session.fromPartition('taskmaster-crawl-slot-' + this.slots.length);
    const slot = { session: isolated, jobId: undefined, closing: false, resetting: false, failed: false };
    isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    isolated.on('will-download', event => event.preventDefault());
    isolated.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
      const owner = this.workers.find(item => item.slot === slot && item.window.webContents.id === request.webContentsId);
      const block = !slot.jobId || slot.closing || ['image', 'media', 'font'].includes(request.resourceType) ||
        (request.resourceType === 'mainFrame' && (!owner || !owner.scope(request.url)));
      done({ cancel: block });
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
    const worker = { window, slot, busy: false, scope: () => false };
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.workers.push(worker);
    return worker;
  }

  async acquire(jobId, signal) {
    for (;;) {
      signal.throwIfAborted();
      if (this.closed) throw Error('浏览器采集服务正在关闭。');
      let slot = this.slots.find(item => item.jobId === jobId && !item.closing);
      const idle = this.workers.find(item => !item.busy);
      let worker = this.workers.find(item => item.slot === slot && !item.busy);
      if (!worker && (this.workers.length < this.limit || idle)) {
        slot ||= this.slots.find(item => !item.jobId && !item.failed);
        if (!slot && this.slots.length < this.limit) slot = this.createSlot();
        if (slot) {
          if (this.workers.length >= this.limit) this.destroy(idle);
          slot.jobId = jobId;
          worker = this.create(slot);
        }
      }
      if (worker) {
        worker.busy = true;
        return worker;
      }
      if (this.slots.length === this.limit && this.slots.every(item => item.failed)) {
        throw Error('浏览器采集会话清理失败，请重启 TaskMaster Desktop 后重试。');
      }
      const { promise, resolve } = Promise.withResolvers();
      this.waiters.add(resolve);
      signal.addEventListener('abort', resolve, { once: true });
      try { await promise; }
      finally {
        this.waiters.delete(resolve);
        signal.removeEventListener('abort', resolve);
      }
    }
  }

  release(worker) {
    worker.busy = false;
    worker.scope = () => false;
    this.notifyWaiters();
  }

  destroy(worker) {
    const index = this.workers.indexOf(worker);
    if (index !== -1) this.workers.splice(index, 1);
    if (!worker.window.isDestroyed()) worker.window.destroy();
    this.notifyWaiters();
  }

  notifyWaiters() {
    for (const notify of this.waiters) notify();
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
      this.notifyWaiters();
    }
  }

  async page({ jobId, url, inScope, scope, signal, maxBytes, readySelector, requestTimeoutMs }) {
    if (typeof inScope !== 'function' || !inScope(url) || !Array.isArray(scope) || !jobId) throw Error('Crawler browser scope is invalid.');
    const deadline = AbortSignal.timeout(Math.max(1000, Math.min(60000, requestTimeoutMs || 15000)));
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const worker = await this.acquire(jobId, signal);
    worker.scope = inScope;
    const tab = worker.window.webContents;
    let status = 0;
    let generation = 0;
    let committedGeneration = -1;
    let reusable = false;
    const { promise: documentReady, resolve: ready } = Promise.withResolvers();
    const onStart = ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) generation += 1;
    };
    const onNavigation = (_event, _url, code) => {
      status = code;
      committedGeneration = generation;
      if (code >= 300) ready();
    };
    const onDomReady = () => {
      if (generation === committedGeneration) ready();
    };
    const { promise: interrupted, reject } = Promise.withResolvers();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    tab.on('did-start-navigation', onStart);
    tab.on('did-navigate', onNavigation);
    tab.on('dom-ready', onDomReady);
    try {
      signal.throwIfAborted();
      const loaded = tab.loadURL(url);
      await Promise.race(readySelector ? [loaded, documentReady, interrupted] : [loaded, interrupted]);
      const visited = tab.getURL();
      if (!inScope(visited)) throw Error('Crawler browser navigation left the requested scope.');
      const committed = committedGeneration;
      const checkDocument = () => {
        signal.throwIfAborted();
        if (tab.getURL() !== visited || generation !== committed || committedGeneration !== committed) {
          throw Error('Crawler browser page navigated during extraction.');
        }
      };
      checkDocument();
      let result;
      if (!status || (status >= 200 && status < 300)) {
        const expression = pageExpression({ ready: readySelector || '', scope, textLimit: Math.max(1, Math.floor(maxBytes / 4)) });
        result = await Promise.race([readySelector ? readBeforeLoad(tab, expression) :
          tab.executeJavaScriptInIsolatedWorld(1001, [{ code: expression }]), interrupted]);
        checkDocument();
      }
      if (tab.isLoading()) {
        tab.stop();
        await Promise.race([loaded.catch(() => {}), interrupted]);
      }
      reusable = true;
      return { url: visited, status: status || 200, ...result };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!tab.isDestroyed()) {
        tab.off('did-start-navigation', onStart);
        tab.off('did-navigate', onNavigation);
        tab.off('dom-ready', onDomReady);
      }
      if (reusable) this.release(worker);
      else this.destroy(worker);
      if (worker.slot.closing) void this.resetSlot(worker.slot);
    }
  }

  closeJob(jobId) {
    const slot = this.slots.find(item => item.jobId === jobId && !item.closing);
    if (!slot) return;
    slot.closing = true;
    void this.resetSlot(slot);
  }

  close() {
    this.closed = true;
    for (const worker of [...this.workers]) this.destroy(worker);
    this.notifyWaiters();
  }
}

module.exports = { CrawlBrowserPool };
