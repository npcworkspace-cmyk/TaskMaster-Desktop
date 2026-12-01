'use strict';

const { BrowserWindow, session } = require('electron');

function readPage({ ready, textLimit }) {
  function content() {
    const links = [];
    for (const link of document.querySelectorAll('a[href]')) {
      const href = link.href;
      if (/^https?:\/\//i.test(href)) links.push(href);
      if (links.length === 240) break;
    }
    return {
      title: document.title.slice(0, 300),
      text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, textLimit),
      links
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

  async page({ jobId, url, inScope, signal, maxBytes, readySelector, requestTimeoutMs }) {
    if (typeof inScope !== 'function' || !inScope(url) || !jobId) throw Error('Crawler browser scope is invalid.');
    const deadline = AbortSignal.timeout(Math.max(1000, Math.min(60000, requestTimeoutMs || 15000)));
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const worker = await this.acquire(jobId, signal);
    worker.scope = inScope;
    const tab = worker.window.webContents;
    let status = 0;
    const onNavigation = (_event, _url, code) => { status = code; };
    const { promise: interrupted, reject } = Promise.withResolvers();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    tab.on('did-navigate', onNavigation);
    try {
      signal.throwIfAborted();
      await Promise.race([tab.loadURL(url), interrupted]);
      const visited = tab.getURL();
      if (!inScope(visited)) throw Error('Crawler browser navigation left the requested scope.');
      const args = { ready: readySelector || '', textLimit: Math.max(1, Math.floor(maxBytes / 4)) };
      const result = await Promise.race([tab.executeJavaScriptInIsolatedWorld(1001, [{
        code: `(${readPage.toString()})(${JSON.stringify(args)})`
      }]), interrupted]);
      if (tab.getURL() !== visited) throw Error('Crawler browser page navigated during extraction.');
      this.release(worker);
      return { url: visited, status: status || 200, ...result };
    } catch (error) {
      this.destroy(worker);
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!tab.isDestroyed()) tab.off('did-navigate', onNavigation);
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
