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
    this.workers = [];
    this.waiters = new Set();
  }

  create(jobId) {
    const isolated = session.fromPartition('taskmaster-crawl-' + jobId);
    const window = new BrowserWindow({
      width: 1080, height: 800, show: false,
      webPreferences: {
        session: isolated, sandbox: true, nodeIntegration: false,
        contextIsolation: true, backgroundThrottling: false
      }
    });
    const worker = { window, jobId, busy: false, scope: () => false };
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    this.workers.push(worker);
    // One session listener serves the page workers belonging to the same job.
    isolated.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
      const owner = this.workers.find(item => item.window.webContents.id === request.webContentsId);
      const block = ['image', 'media', 'font'].includes(request.resourceType) ||
        (request.resourceType === 'mainFrame' && (!owner || !owner.scope(request.url)));
      done({ cancel: block });
    });
    if (!this.workers.some(item => item !== worker && item.jobId === jobId)) {
      isolated.on('will-download', event => event.preventDefault());
    }
    return worker;
  }

  async acquire(jobId, signal) {
    for (;;) {
      signal.throwIfAborted();
      let worker = this.workers.find(item => item.jobId === jobId && !item.busy);
      if (!worker) {
        if (this.workers.length >= this.limit) {
          const idle = this.workers.find(item => !item.busy);
          if (idle) this.destroy(idle);
        }
        if (this.workers.length < this.limit) worker = this.create(jobId);
      }
      if (worker) {
        worker.busy = true;
        return worker;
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
    for (const notify of this.waiters) notify();
  }

  destroy(worker) {
    const index = this.workers.indexOf(worker);
    if (index !== -1) this.workers.splice(index, 1);
    if (!worker.window.isDestroyed()) worker.window.destroy();
    this.release(worker);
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
    }
  }

  closeJob(jobId) {
    for (const worker of this.workers.filter(item => item.jobId === jobId && !item.busy)) this.destroy(worker);
  }

  close() {
    for (const worker of [...this.workers]) this.destroy(worker);
  }
}

module.exports = { CrawlBrowserPool };
