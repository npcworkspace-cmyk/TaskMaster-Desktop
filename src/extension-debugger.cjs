'use strict';

const path = require('node:path');

const COMMAND = 'taskmaster:extension-debugger';
const EVENT = 'taskmaster:extension-debugger-event';
const ALLOWED_COMMANDS = new Set([
  'Accessibility.enable', 'Accessibility.getFullAXTree', 'Accessibility.getPartialAXTree',
  'DOM.enable', 'DOM.getDocument', 'DOM.describeNode', 'DOM.getAttributes', 'DOM.getBoxModel',
  'DOM.getContentQuads', 'DOM.getNodeForLocation', 'DOM.getOuterHTML', 'DOM.querySelector',
  'DOM.querySelectorAll', 'DOM.focus', 'DOM.scrollIntoViewIfNeeded',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.dispatchTouchEvent', 'Input.insertText',
  'Page.enable', 'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Page.reload',
  'Runtime.enable', 'Runtime.evaluate', 'Runtime.getProperties', 'Runtime.releaseObject', 'Runtime.releaseObjectGroup',
]);

function extensionIdentity(raw) {
  const url = typeof raw === 'string' && URL.parse(raw);
  if (url?.protocol === 'chrome-extension:' && /^[a-p]{32}$/.test(url.hostname) && !url.port && !url.username && !url.password) {
    return url.hostname;
  }
}

function createExtensionDebugger({ ipcMain, tabs, canControl, run }) {
  const enabledSessions = new WeakSet();
  const connections = new Map();

  function contentFor(entry, session) {
    const page = entry.view.webContents;
    if (!page || page.isDestroyed() || page.session !== session || !/^https?:\/\//i.test(page.getURL()) || !canControl(entry)) return;
    return page;
  }

  function permitted(session, extensionId) {
    if (!enabledSessions.has(session)) return false;
    const permissions = session.extensions.getExtension(extensionId)?.manifest?.permissions;
    return Array.isArray(permissions) && permissions.includes('debugger');
  }

  function send(owner, event) {
    if (!owner.sender.isDestroyed()) {
      try { owner.sender.send(EVENT, event); }
      catch { /* The extension may have closed between the check and the send. */ }
    }
  }

  function detach(connection, reason) {
    if (connections.get(connection.tabId) !== connection) return;
    connections.delete(connection.tabId);
    const { owner, page, debuggerTarget, onMessage, onDetach } = connection;
    debuggerTarget.off('message', onMessage);
    debuggerTarget.off('detach', onDetach);
    page.off('destroyed', onDetach);
    owner.contents?.off('destroyed', onDetach);
    send(owner, { type: 'detach', source: { tabId: connection.tabId }, reason });
    connection.keepAlive?.end();
  }

  function targetTabId(target) {
    const { tabId, targetId } = target || {};
    const id = tabId ?? (/^[1-9]\d{0,8}$/.test(targetId ?? '') ? Number(targetId) : undefined);
    if (!Number.isSafeInteger(id) || id < 1 || (targetId && tabId)) throw Error('Specify one TaskMaster browser tab.');
    return id;
  }

  function findTab(owner, id) {
    for (const entry of tabs()) {
      if (contentFor(entry, owner.session)?.id === id) return entry;
    }
    throw Error('This tab is unavailable to the extension.');
  }

  function getOwner(event) {
    const worker = event.type === 'service-worker' ? event.serviceWorker : undefined;
    const frame = event.type === 'frame' ? event.senderFrame : undefined;
    const sender = worker ?? frame;
    const session = worker ? event.session : event.sender?.session;
    const id = extensionIdentity(worker?.scope ?? frame?.url);
    if (!sender || !id || (!worker && frame.parent) || !permitted(session, id)) {
      throw Error('The extension has no debugger access in this Profile.');
    }
    return { id, session, sender, worker, contents: frame ? event.sender : undefined };
  }

  async function command(owner, { op, target, version, method, params } = {}) {
    if (op === 'getTargets') {
      return Array.from(tabs()).flatMap(entry => {
        const page = contentFor(entry, owner.session);
        return page ? [{ id: String(page.id), tabId: page.id, type: 'page', title: page.getTitle(), url: page.getURL(),
          attached: connections.has(page.id) }] : [];
      });
    }
    const tabId = targetTabId(target);
    if (op === 'detach') {
      const connection = connections.get(tabId);
      if (connection?.owner.id !== owner.id || connection.owner.session !== owner.session) {
        throw Error('The extension is not attached to this tab.');
      }
      detach(connection, 'canceled_by_user');
      return;
    }
    const entry = findTab(owner, tabId);
    return run(entry, async () => {
      const page = contentFor(entry, owner.session);
      if (!page || page.id !== tabId || !permitted(owner.session, owner.id)) {
        throw Error('This tab is unavailable to the extension.');
      }
      const connection = connections.get(tabId);
      const owned = connection?.owner.id === owner.id && connection.owner.session === owner.session;
      if (op === 'attach') {
        if (!['1.1', '1.2', '1.3'].includes(version)) throw Error('Unsupported debugger protocol version.');
        if (owned) return;
        if (connection) throw Error('Another extension is already attached to this tab.');
        const debuggerTarget = page.debugger;
        if (!debuggerTarget.isAttached()) debuggerTarget.attach('1.3');
        const next = { owner, tabId, page, debuggerTarget, domains: new Set(), keepAlive: owner.worker?.startTask() };
        next.onDetach = () => detach(next, 'target_closed');
        next.onMessage = (_event, name, data, sessionId) => {
          if (!sessionId && next.domains.has(name.split('.')[0]) && canControl(entry) && permitted(owner.session, owner.id)) {
            send(owner, { type: 'event', source: { tabId }, method: name, params: data });
          }
        };
        debuggerTarget.on('message', next.onMessage);
        debuggerTarget.once('detach', next.onDetach);
        page.once('destroyed', next.onDetach);
        owner.contents?.once('destroyed', next.onDetach);
        connections.set(tabId, next);
        return;
      }
      if (!owned) throw Error('The extension is not attached to this tab.');
      if (op !== 'sendCommand' || !ALLOWED_COMMANDS.has(method) ||
          (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params)))) {
        throw Error('This debugger command is unavailable.');
      }
      const options = { ...params };
      if (method === 'Runtime.evaluate') {
        if (options.contextId !== undefined || options.uniqueContextId !== undefined) throw Error('Only the main page context is available.');
        options.timeout = 5000;
        options.awaitPromise = false;
        options.allowUnsafeEvalBlockedByCSP = false;
        options.includeCommandLineAPI = false;
        options.userGesture = false;
      }
      if (method === 'Page.captureScreenshot' && options.clip) {
        const { width, height, scale } = options.clip;
        if (![width, height, scale].every(Number.isFinite) || width <= 0 || height <= 0 || scale <= 0 ||
            width * scale > 4096 || height * scale > 4096) throw Error('The screenshot region is too large.');
      }
      if (method.endsWith('.enable')) connection.domains.add(method.split('.')[0]);
      return entry.engine.command(method, options);
    });
  }

  async function handle(event, request) {
    try {
      const owner = getOwner(event);
      if (!request || typeof request !== 'object' || Array.isArray(request) || JSON.stringify(request).length > 65536) {
        throw Error('Invalid debugger request.');
      }
      return { ok: true, value: await command(owner, request) };
    } catch (error) {
      return { ok: false, error: typeof error?.message === 'string' ? error.message.slice(0, 240) : 'Debugger request failed.' };
    }
  }

  ipcMain.handle(COMMAND, handle);
  function register(session) {
    if (enabledSessions.has(session)) return;
    const preload = { filePath: path.join(__dirname, 'extension-debugger-client.js'), includeGlobs: ['chrome-extension://*/*'] };
    session.registerPreloadScript({ ...preload, type: 'service-worker' });
    session.registerPreloadScript({ ...preload, type: 'frame' });
    enabledSessions.add(session);
    const bound = new WeakSet();
    session.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (runningStatus === 'stopped') {
        for (const connection of connections.values()) {
          if (connection.owner.session === session && connection.owner.worker?.versionId === versionId) {
            detach(connection, 'target_closed');
          }
        }
        return;
      }
      const worker = session.serviceWorkers.getWorkerFromVersionID(versionId);
      if (worker && extensionIdentity(worker.scope) && !bound.has(worker)) {
        worker.ipc.handle(COMMAND, handle);
        bound.add(worker);
      }
    });
    session.extensions.on('extension-unloaded', (_event, extension) => {
      for (const connection of connections.values()) {
        if (connection.owner.session === session && connection.owner.id === extension.id) detach(connection, 'target_closed');
      }
    });
  }

  return { register };
}

module.exports = { createExtensionDebugger };
