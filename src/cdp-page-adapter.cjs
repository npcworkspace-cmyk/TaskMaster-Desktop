'use strict';

const { EventEmitter } = require('node:events');

let nextSyntheticContentsId = 1;

// Thin adapter presenting a Chrome/BitBrowser CDP flattened Target session
// with the exact event & debugger surface expected by browser.cjs and helpers.
class CdpPageAdapter extends EventEmitter {
  constructor({
    targetId,
    sessionId,
    browserContextId,
    openerId,
    downloadDir = null,
    url = 'about:blank',
    title = '',
    transport,
    onCloseTarget,
    onChildSessionAttach,
    onChildSessionDetach,
  }) {
    super();
    this.setMaxListeners(0);
    this.id = nextSyntheticContentsId++;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.browserContextId = browserContextId;
    this.openerId = openerId || undefined;
    this.downloadDir = downloadDir;
    this.transport = transport;
    this.onCloseTarget = onCloseTarget;
    this.onChildSessionAttach = onChildSessionAttach;
    this.onChildSessionDetach = onChildSessionDetach;
    this._networkUsers = 0;

    this._url = url;
    this._title = title;
    this._destroyed = false;
    this._attached = true;
    this._loadingMainFrame = false;
    this._zoomFactor = 1;
    this._muted = false;
    this._mainFrameId = undefined;
    this._frameIds = new Set();
    this._mainDocStatusByLoader = new Map();
    this._historyIndex = 0;
    this._historyEntries = [];
    this._childSessions = new Set();
    this._debuggerEvents = new EventEmitter().setMaxListeners(0);

    this.debugger = {
      attach: () => {
        if (this._destroyed) throw new Error('The tab is closed.');
        this._attached = true;
      },
      detach: () => {
        if (!this._attached) return;
        this._attached = false;
        this._debuggerEvents.emit('detach', {}, 'canceled_by_user');
      },
      isAttached: () => this._attached && !this._destroyed && this.transport.isOpen(),
      sendCommand: (method, params = {}, childSessionId) => this.sendCommand(method, params, childSessionId),
      on: (event, listener) => this._debuggerEvents.on(event, listener),
      once: (event, listener) => this._debuggerEvents.once(event, listener),
      off: (event, listener) => this._debuggerEvents.off(event, listener),
      removeListener: (event, listener) => this._debuggerEvents.off(event, listener),
    };

    this.navigationHistory = {
      canGoBack: () => this._historyIndex > 0,
      goBack: () => {
        if (this._historyIndex <= 0) return;
        const targetEntry = this._historyEntries[this._historyIndex - 1];
        if (!targetEntry) return;
        void this.sendCommand('Page.navigateToHistoryEntry', { entryId: targetEntry.id }).catch(() => {});
      },
    };
  }

  getURL() { return this._url; }
  getTitle() { return this._title; }
  isDestroyed() { return this._destroyed; }
  isLoadingMainFrame() { return this._loadingMainFrame; }
  getZoomFactor() { return this._zoomFactor; }

  async initialize() {
    if (this._destroyed) return;
    await Promise.allSettled([
      this.sendCommand('Page.enable'),
      this.sendCommand('Runtime.enable'),
      this.sendCommand('Page.setLifecycleEventsEnabled', { enabled: true }),
      // Zero-buffer Network domain so main-document HTTP status (e.g. 429/4xx/5xx) is observed without buffering bodies.
      this.sendCommand('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }),
      // Ensure CDP pointer/keyboard events deliver reliably even when a tab is backgrounded (e.g. behind-mode or BitBrowser startup tab).
      this.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]);
    await this.refreshFrameAndHistory();
  }

  async acquireNetworkDomain(options = {}) {
    this._networkUsers++;
    if (this._networkUsers === 1 || Object.keys(options).length > 0) {
      await this.sendCommand('Network.enable', options);
    }
  }

  async releaseNetworkDomain() {
    this._networkUsers = Math.max(0, this._networkUsers - 1);
    if (this._networkUsers === 0 && this.debugger.isAttached()) {
      await this.sendCommand('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }).catch(() => {});
    }
  }

  async refreshFrameAndHistory() {
    if (this._destroyed) return;
    try {
      const { frameTree } = await this.sendCommand('Page.getFrameTree');
      if (frameTree?.frame) {
        this._mainFrameId = frameTree.frame.id;
        this._frameIds.clear();
        const collect = node => {
          if (node?.frame?.id) this._frameIds.add(node.frame.id);
          for (const child of node?.childFrames || []) collect(child);
        };
        collect(frameTree);
        if (frameTree.frame.url) this._url = frameTree.frame.url;
      }
    } catch {}
    await this.refreshHistory();
  }

  async refreshHistory() {
    if (this._destroyed) return;
    try {
      const nav = await this.sendCommand('Page.getNavigationHistory');
      if (Array.isArray(nav?.entries)) {
        this._historyEntries = nav.entries;
        this._historyIndex = Number.isInteger(nav.currentIndex) ? nav.currentIndex : 0;
        const current = nav.entries[this._historyIndex];
        if (current?.url) this._url = current.url;
        if (typeof current?.title === 'string') this._title = current.title;
      }
    } catch {}
  }

  async sendCommand(method, params = {}, childSessionId) {
    if (this._destroyed || !this.transport.isOpen()) {
      throw Object.assign(new Error('The tab is closed.'), { code: 'target_closed' });
    }
    const targetSession = childSessionId || this.sessionId;
    return this.transport.send(method, params, targetSession);
  }

  updateTargetInfo(info) {
    if (!info || this._destroyed) return;
    if (typeof info.url === 'string' && info.url) this._url = info.url;
    if (typeof info.title === 'string' && info.title !== this._title) {
      this._title = info.title;
      this.emit('page-title-updated', {}, this._title);
    }
  }

  // Called O(1) by runtime router with already-parsed CDP event.
  handleCdpEvent(method, params = {}, rawSessionId) {
    if (this._destroyed) return;
    const isMainSession = !rawSessionId || rawSessionId === this.sessionId;
    const exposedSessionId = isMainSession ? '' : rawSessionId;

    if (method === 'Target.attachedToTarget' && params?.sessionId) {
      this._childSessions.add(params.sessionId);
      this.onChildSessionAttach?.(params.sessionId, this);
    } else if (method === 'Target.detachedFromTarget' && params?.sessionId) {
      if (this._childSessions.delete(params.sessionId)) {
        this.onChildSessionDetach?.(params.sessionId);
      }
    }

    if (isMainSession) {
      this.handleMainSessionLifecycle(method, params);
    }

    if (this._attached) {
      this._debuggerEvents.emit('message', {}, method, params, exposedSessionId);
    }
  }

  handleMainSessionLifecycle(method, params) {
    if (method === 'Network.responseReceived') {
      const isMain = !this._mainFrameId || params.frameId === this._mainFrameId;
      if (isMain && params.type === 'Document' && Number.isInteger(params.response?.status)) {
        if (params.loaderId) {
          this._mainDocStatusByLoader.set(params.loaderId, params.response.status);
          while (this._mainDocStatusByLoader.size > 16) {
            this._mainDocStatusByLoader.delete(this._mainDocStatusByLoader.keys().next().value);
          }
        }
      }
      return;
    }
    if (method === 'Page.frameAttached' && params.frameId) {
      this._frameIds.add(params.frameId);
      return;
    }
    if (method === 'Page.frameDetached' && params.frameId) {
      this._frameIds.delete(params.frameId);
      return;
    }
    if (method === 'Page.frameStartedNavigating' || method === 'Page.frameRequestedNavigation') {
      const isMain = !this._mainFrameId || params.frameId === this._mainFrameId;
      if (isMain) {
        this._loadingMainFrame = true;
        const url = params.url || this._url;
        this.emit('did-start-navigation', { url, isSameDocument: false, isMainFrame: true }, url, false, true);
      }
    } else if (method === 'Page.frameNavigated') {
      const frame = params.frame;
      if (frame?.id) this._frameIds.add(frame.id);
      if (frame && !frame.parentId) {
        this._mainFrameId = frame.id;
        this._url = frame.url || this._url;
        const observedStatus = frame.loaderId && this._mainDocStatusByLoader.has(frame.loaderId)
          ? this._mainDocStatusByLoader.get(frame.loaderId)
          : (frame.unreachableUrl ? 0 : 200);
        if (frame.loaderId) this._mainDocStatusByLoader.delete(frame.loaderId);
        this.emit('did-navigate', {}, this._url, observedStatus);
        void this.refreshHistory();
      }
    } else if (method === 'Page.navigatedWithinDocument') {
      const isMain = !this._mainFrameId || params.frameId === this._mainFrameId;
      if (isMain) {
        this._url = params.url || this._url;
        this.emit('did-navigate-in-page', {}, this._url, true);
        void this.refreshHistory();
        void this.refreshTitle();
      } else {
        this.emit('did-navigate-in-page', {}, params.url || '', false);
      }
    } else if (method === 'Page.frameStoppedLoading') {
      const isMain = !this._mainFrameId || params.frameId === this._mainFrameId;
      if (isMain) {
        this._loadingMainFrame = false;
        this.emit('did-frame-finish-load', {}, true);
        this.emit('did-stop-loading');
        void this.refreshTitle();
      } else {
        this.emit('did-frame-finish-load', {}, false);
      }
    } else if (method === 'Page.loadEventFired') {
      this._loadingMainFrame = false;
      this.emit('did-finish-load');
      void this.refreshTitle();
    } else if (method === 'Page.javascriptDialogOpening' && params.type === 'beforeunload') {
      this.emit('beforeunload-dialog', params);
    } else if (method === 'Inspector.targetCrashed') {
      this._loadingMainFrame = false;
      this.emit('render-process-gone', {}, { reason: 'crashed' });
    } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      const text = (params.args || []).map(arg => arg.value ?? arg.description ?? '').join(' ').slice(0, 256);
      const frame = params.stackTrace?.callFrames?.[0];
      this.emit('console-message', {
        level: 'error',
        message: text,
        lineNumber: Number.isInteger(frame?.lineNumber) ? frame.lineNumber + 1 : 0,
        sourceId: frame?.url || this._url,
        frame: { url: this._url },
      });
    } else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails || {};
      const message = details.exception?.description || details.text || 'Error';
      this.emit('console-message', {
        level: 'error',
        message: String(message).slice(0, 256),
        lineNumber: Number.isInteger(details.lineNumber) ? details.lineNumber + 1 : 0,
        sourceId: details.url || this._url,
        frame: { url: this._url },
      });
    }
  }

  async refreshTitle() {
    if (this._destroyed) return;
    try {
      const { result } = await this.sendCommand('Runtime.evaluate', {
        expression: 'document.title',
        returnByValue: true,
      });
      if (typeof result?.value === 'string' && result.value !== this._title) {
        this._title = result.value;
        this.emit('page-title-updated', {}, this._title);
      }
    } catch {}
  }

  async loadURL(url, { timeoutMs = 30_000 } = {}) {
    if (this._destroyed) throw Object.assign(new Error('The tab is closed.'), { code: 'target_closed' });
    this._loadingMainFrame = true;
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(); // Allow SPA pages with pending slow subresources to settle cleanly.
      }, timeoutMs);
      timer.unref();
      const onStop = () => { cleanup(); resolve(); };
      const onGone = () => { cleanup(); reject(new Error('The tab closed during navigation.')); };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('did-stop-loading', onStop);
        this.off('did-finish-load', onStop);
        this.off('destroyed', onGone);
      };
      this.once('did-stop-loading', onStop);
      this.once('did-finish-load', onStop);
      this.once('destroyed', onGone);
    });
    const nav = await this.sendCommand('Page.navigate', { url });
    if (nav?.errorText) {
      this._loadingMainFrame = false;
      throw Object.assign(new Error(nav.errorText), { code: nav.errorText });
    }
    await loaded;
    await this.refreshFrameAndHistory();
    await this.refreshTitle();
  }

  reload() {
    if (this._destroyed) return;
    this._loadingMainFrame = true;
    void this.sendCommand('Page.reload', {}).catch(() => { this._loadingMainFrame = false; });
  }

  stop() {
    if (this._destroyed) return;
    this._loadingMainFrame = false;
    void this.sendCommand('Page.stopLoading').catch(() => {});
  }

  async executeJavaScriptInIsolatedWorld(worldId, scripts) {
    if (this._destroyed) throw Object.assign(new Error('The tab is closed.'), { code: 'target_closed' });
    if (!this._mainFrameId) await this.refreshFrameAndHistory();
    const { executionContextId } = await this.sendCommand('Page.createIsolatedWorld', {
      frameId: this._mainFrameId,
      worldName: `TaskMaster.isolated.${worldId}`,
      grantUniveralAccess: false,
    });
    const code = Array.isArray(scripts) ? scripts.map(s => s.code || '').join('\n') : String(scripts || '');
    const evaluated = await this.sendCommand('Runtime.evaluate', {
      contextId: executionContextId,
      expression: code,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evaluated?.exceptionDetails) {
      throw new Error(evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || 'Isolated world script failed.');
    }
    return evaluated?.result?.value;
  }

  async bringToFront() {
    if (this._destroyed) return;
    await this.sendCommand('Page.bringToFront').catch(() => {});
  }

  // Closes the tab while detecting beforeunload dialogs (#15) without discarding unsaved user edits,
  // unless waitForBeforeUnload is explicitly false (e.g. temporary tab discard).
  async close({ timeoutMs = 4000, waitForBeforeUnload = true } = {}) {
    if (this._destroyed) return { closed: true };
    if (!waitForBeforeUnload) {
      const waitDestroyed = new Promise(resolve => {
        const timer = setTimeout(() => {
          this.off('destroyed', onDestroyed);
          resolve({ closed: this._destroyed, ...(this._destroyed ? {} : { reason: 'close_timeout' }) });
        }, timeoutMs);
        timer.unref();
        const onDestroyed = () => { clearTimeout(timer); resolve({ closed: true }); };
        this.once('destroyed', onDestroyed);
      });
      if (this.onCloseTarget) {
        await this.onCloseTarget(this.targetId).catch(() => {});
      } else {
        await this.sendCommand('Page.close').catch(() => {});
      }
      return waitDestroyed;
    }

    let beforeunload = false;
    const waitResult = new Promise(resolve => {
      const timer = setTimeout(() => {
        cleanup();
        resolve({ closed: false, reason: 'close_timeout' });
      }, timeoutMs);
      timer.unref();
      const onDestroyed = () => { cleanup(); resolve({ closed: true }); };
      const onBeforeUnload = () => {
        beforeunload = true;
        cleanup();
        // Cancel beforeunload dismissal so the page stays open with user's unsaved form intact.
        void this.sendCommand('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
        this.emit('will-prevent-unload');
        resolve({ closed: false, reason: 'beforeunload' });
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('destroyed', onDestroyed);
        this.off('beforeunload-dialog', onBeforeUnload);
      };
      this.once('destroyed', onDestroyed);
      this.once('beforeunload-dialog', onBeforeUnload);
    });
    try {
      await this.sendCommand('Page.close');
    } catch {
      if (this._destroyed) return { closed: true };
      if (this.onCloseTarget) {
        await this.onCloseTarget(this.targetId).catch(() => {});
      }
    }
    const result = await waitResult;
    if (beforeunload) return { closed: false, reason: 'beforeunload' };
    return result;
  }

  markDestroyed(reason = 'target_closed') {
    if (this._destroyed) return;
    this._destroyed = true;
    this._loadingMainFrame = false;
    for (const childId of this._childSessions) {
      this.onChildSessionDetach?.(childId);
    }
    this._childSessions.clear();
    if (this._attached) {
      this._attached = false;
      this._debuggerEvents.emit('detach', {}, reason);
    }
    this.emit('destroyed');
  }
}

module.exports = { CdpPageAdapter };
