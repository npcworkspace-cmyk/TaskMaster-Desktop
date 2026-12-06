'use strict';

const { EventEmitter } = require('node:events');

const world = 'TaskMaster.observation';
const binding = '__taskmasterPageChangedV2';
const consoleReleaseDelay = 250;

function installSignals() {
  if (globalThis.__taskmasterObservingV2) return;
  globalThis.__taskmasterObservingV2 = true;
  let scheduled = false;
  let affectsImage = false;
  const notify = (visual = true) => {
    affectsImage ||= visual;
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      globalThis.__taskmasterPageChangedV2(affectsImage ? 'visual' : 'changed');
      affectsImage = false;
    });
  };
  const isTransientSomMutation = records => records.length > 0 && records.every(record => {
    if (record.type !== 'childList') return false;
    const touched = [...record.addedNodes, ...record.removedNodes];
    return touched.length > 0 && touched.every(node => node?.id === '__tm_som_overlay__');
  });
  const observer = new MutationObserver(records => {
    if (!isTransientSomMutation(records)) notify();
  });
  observer.observe(document, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert', 'disabled', 'open', 'role',
      'aria-hidden', 'aria-disabled', 'aria-busy', 'aria-checked', 'aria-selected',
      'aria-pressed', 'aria-expanded', 'aria-label', 'aria-labelledby', 'aria-controls', 'aria-colindex',
      'headers', 'scope', 'value', 'href', 'src', 'tabindex', 'contenteditable', 'for', 'accept', 'multiple'],
  });
  for (const event of ['scroll', 'input', 'change', 'transitionend', 'animationend']) {
    globalThis.addEventListener(event, () => notify(), { capture: true, passive: true });
  }
  // Moving an offscreen view can issue duplicate resize notifications. The
  // screenshot's viewport is independently checked against live metrics.
  globalThis.addEventListener('resize', () => notify(false), { capture: true, passive: true });
  globalThis.visualViewport?.addEventListener('scroll', () => notify(), { passive: true });
  globalThis.visualViewport?.addEventListener('resize', () => notify(false), { passive: true });
}

class PageSignals {
  constructor(contents, command) {
    this.contents = contents;
    this.command = command;
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.version = 0;
    this.visualVersion = 0;
    this.globalVersion = 0;
    this.frameVersions = new Map();
    this.contextFrames = new Map();
    this.consoleReleases = new Map();
    this.ready = false;
    this.remoteStarts = new Map();
    this.available = typeof contents.debugger.on === 'function';
    if (!this.available) return;
    for (const name of ['did-navigate', 'render-process-gone']) {
      contents.on(name, () => this.changed());
    }
    contents.on('did-frame-finish-load', (_event, mainFrame) => this.changed(mainFrame === false ? null : undefined));
    contents.on('did-navigate-in-page', (_event, _url, mainFrame) => this.changed(mainFrame === false ? null : undefined));
    contents.debugger.on('message', (_event, method, params, sessionId) => {
      const prefix = `${sessionId || 'main'}:`;
      if (method === 'Runtime.executionContextCreated' && params?.context?.name === world && params.context.auxData?.frameId) {
        this.contextFrames.set(prefix + params.context.id, params.context.auxData.frameId);
      } else if (method === 'Runtime.executionContextDestroyed') {
        this.contextFrames.delete(prefix + params?.executionContextId);
      } else if (method === 'Runtime.executionContextsCleared') {
        for (const key of this.contextFrames.keys()) if (key.startsWith(prefix)) this.contextFrames.delete(key);
      } else if (method === 'Runtime.bindingCalled' && params?.name === binding) {
        if (params.payload === 'visual') this.visualVersion += 1;
        this.changed(this.contextFrames.get(prefix + params.executionContextId));
      } else if ((method === 'Runtime.consoleAPICalled' && params?.args?.some(arg => arg.objectId)) ||
          (method === 'Runtime.exceptionThrown' && params?.exceptionDetails?.exception?.objectId)) {
        this.queueConsoleRelease(sessionId || undefined);
      }
    });
    contents.debugger.on('detach', () => {
      this.visualVersion += 1;
      this.ready = false;
      this.starting = undefined;
      this.remoteStarts.clear();
      this.contextFrames.clear();
      this.frameVersions.clear();
      for (const release of this.consoleReleases.values()) clearTimeout(release.timer);
      this.consoleReleases.clear();
      this.changed();
    });
  }

  changed(frameId) {
    this.version += 1;
    if (frameId) {
      this.frameVersions.set(frameId, this.version);
      if (this.frameVersions.size > 128) {
        this.frameVersions.clear();
        this.globalVersion = this.version;
      }
    } else if (frameId !== null) this.globalVersion = this.version;
    this.events.emit('change');
  }

  versionFor(frameId) {
    return frameId ? Math.max(this.globalVersion, this.frameVersions.get(frameId) || 0) : this.version;
  }

  queueConsoleRelease(sessionId) {
    const pending = this.consoleReleases.get(sessionId);
    if (pending) {
      pending.dirty = true;
      return;
    }
    const release = { dirty: false };
    this.consoleReleases.set(sessionId, release);
    release.timer = setTimeout(async () => {
      release.dirty = false;
      try {
        // Drop this session's debugger handles while retaining the browser's normal console history.
        await this.command('Runtime.releaseObjectGroup', { objectGroup: 'console' }, sessionId);
      } catch { /* The target may have disconnected. */ }
      if (this.consoleReleases.get(sessionId) !== release) return;
      this.consoleReleases.delete(sessionId);
      if (release.dirty) this.queueConsoleRelease(sessionId);
    }, consoleReleaseDelay);
    release.timer.unref();
  }

  start(sessionId) {
    if (!this.available) return Promise.resolve(false);
    if (sessionId ? this.remoteStarts.has(sessionId) : this.starting) {
      return sessionId ? this.remoteStarts.get(sessionId) : this.starting;
    }
    const starting = (async () => {
      await this.command('Runtime.enable', {}, sessionId);
      await this.command('Page.enable', {}, sessionId);
      await this.command('Runtime.addBinding', { name: binding, executionContextName: world }, sessionId);
      const source = `(${installSignals.toString()})()`;
      try {
        await this.command('Page.addScriptToEvaluateOnNewDocument', {
          source, worldName: world, runImmediately: true,
        }, sessionId);
      } catch {
        // Legacy Chromium (<120) compatibility fallback (#35).
        await this.command('Page.addScriptToEvaluateOnNewDocument', { source, worldName: world }, sessionId);
        const { frameTree } = await this.command('Page.getFrameTree', {}, sessionId).catch(() => ({}));
        if (frameTree?.frame?.id) {
          const { executionContextId } = await this.command('Page.createIsolatedWorld', {
            frameId: frameTree.frame.id, worldName: world,
          }, sessionId).catch(() => ({}));
          if (executionContextId) {
            await this.command('Runtime.evaluate', { contextId: executionContextId, expression: source }, sessionId).catch(() => {});
          }
        }
      }
      if (!sessionId) this.ready = true;
      return true;
    })().catch(() => false);
    if (sessionId) this.remoteStarts.set(sessionId, starting);
    else this.starting = starting;
    return starting;
  }

  stop(sessionId) {
    this.remoteStarts.delete(sessionId);
    clearTimeout(this.consoleReleases.get(sessionId)?.timer);
    this.consoleReleases.delete(sessionId);
    for (const key of this.contextFrames.keys()) if (key.startsWith(`${sessionId}:`)) this.contextFrames.delete(key);
  }

  wait(since, ms, signal) {
    signal?.throwIfAborted();
    if (since !== this.version || ms <= 0) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers();
    const finish = (error) => {
      clearTimeout(timer);
      this.events.off('change', changed);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => finish();
    const aborted = () => finish(signal.reason);
    const timer = setTimeout(changed, ms);
    this.events.once('change', changed);
    signal?.addEventListener('abort', aborted, { once: true });
    return promise;
  }
}

module.exports = { PageSignals };
