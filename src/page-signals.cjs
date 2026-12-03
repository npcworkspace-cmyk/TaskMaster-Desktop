'use strict';

const { EventEmitter } = require('node:events');

const world = 'TaskMaster.observation';
const binding = '__taskmasterPageChangedV2';

function installSignals() {
  if (globalThis.__taskmasterObservingV2) return;
  globalThis.__taskmasterObservingV2 = true;
  let scheduled = false;
  const notify = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      globalThis.__taskmasterPageChangedV2('changed');
    });
  };
  const observer = new MutationObserver(notify);
  observer.observe(document, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert', 'disabled', 'open', 'role',
      'aria-hidden', 'aria-disabled', 'aria-busy', 'aria-checked', 'aria-selected',
      'aria-pressed', 'aria-expanded', 'aria-label', 'aria-labelledby', 'value', 'href'],
  });
  for (const event of ['scroll', 'resize', 'input', 'change', 'transitionend', 'animationend']) {
    globalThis.addEventListener(event, notify, { capture: true, passive: true });
  }
  globalThis.visualViewport?.addEventListener('scroll', notify, { passive: true });
  globalThis.visualViewport?.addEventListener('resize', notify, { passive: true });
}

class PageSignals {
  constructor(contents, command) {
    this.contents = contents;
    this.command = command;
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.version = 0;
    this.ready = false;
    this.remoteStarts = new Map();
    this.available = typeof contents.debugger.on === 'function';
    if (!this.available) return;
    for (const name of ['did-navigate', 'did-navigate-in-page', 'did-frame-finish-load', 'render-process-gone']) {
      contents.on(name, () => this.changed());
    }
    contents.debugger.on('message', (_event, method, params) => {
      if (method === 'Runtime.bindingCalled' && params?.name === binding) this.changed();
    });
    contents.debugger.on('detach', () => {
      this.ready = false;
      this.starting = undefined;
      this.remoteStarts.clear();
      this.changed();
    });
  }

  changed() {
    this.version += 1;
    this.events.emit('change');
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
      await this.command('Page.addScriptToEvaluateOnNewDocument', {
        source: `(${installSignals.toString()})()`, worldName: world, runImmediately: true,
      }, sessionId);
      if (!sessionId) this.ready = true;
      return true;
    })().catch(() => false);
    if (sessionId) this.remoteStarts.set(sessionId, starting);
    else this.starting = starting;
    return starting;
  }

  stop(sessionId) {
    this.remoteStarts.delete(sessionId);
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
