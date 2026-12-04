'use strict';

// The function is serialized by Electron and must be self-contained.
function installExtensionDebugger(transportKey) {
  const extension = globalThis.chrome;
  const transport = globalThis[transportKey];
  if (!extension?.runtime?.id || extension.debugger || typeof transport?.invoke !== 'function') return false;

  async function request(message) {
    const result = await transport.invoke(message);
    if (result?.ok !== true) throw Error(result?.error || 'The debugger request failed.');
    return result.value;
  }

  function callbackError(callback, error) {
    const runtime = extension.runtime;
    const previous = Object.getOwnPropertyDescriptor(runtime, 'lastError');
    try {
      Object.defineProperty(runtime, 'lastError', { value: { message: error.message }, configurable: true });
    } catch (propertyError) {
      // Preserve native runtime fields if this Electron version makes them immutable.
      if (!(propertyError instanceof TypeError)) throw propertyError;
      callback();
      return;
    }
    try { callback(); }
    finally {
      if (previous) Object.defineProperty(runtime, 'lastError', previous);
      else Reflect.deleteProperty(runtime, 'lastError');
    }
  }

  function complete(message, callback) {
    if (callback === undefined) return request(message);
    if (typeof callback !== 'function') throw TypeError('The debugger callback must be a function.');
    void request(message).then(value => value === undefined ? callback() : callback(value),
      error => callbackError(callback, error));
  }

  let unsubscribe;
  const eventListeners = new Set();
  const detachListeners = new Set();
  function receive(row) {
    const detaching = row?.type === 'detach';
    if (!detaching && row?.type !== 'event') return;
    const listeners = detaching ? detachListeners : eventListeners;
    const argumentsList = detaching ? [row.source, row.reason] : [row.source, row.method, row.params];
    for (const listener of [...listeners]) {
      try { listener(...argumentsList); }
      catch (error) { queueMicrotask(() => { throw error; }); }
    }
  }

  function event(listeners) {
    return Object.freeze({
      addListener(listener) {
        if (typeof listener !== 'function') throw TypeError('The debugger event listener must be a function.');
        listeners.add(listener);
        if (!unsubscribe && typeof transport.subscribe === 'function') unsubscribe = transport.subscribe(receive);
      },
      removeListener(listener) {
        listeners.delete(listener);
        if (eventListeners.size || detachListeners.size || !unsubscribe) return;
        unsubscribe();
        unsubscribe = undefined;
      },
      hasListener(listener) { return listeners.has(listener); },
      hasListeners() { return listeners.size > 0; },
    });
  }

  Object.defineProperty(extension, 'debugger', {
    configurable: true,
    enumerable: true,
    value: Object.freeze({
      attach(target, version, callback) { return complete({ op: 'attach', target, version }, callback); },
      detach(target, callback) { return complete({ op: 'detach', target }, callback); },
      sendCommand(target, method, params, callback) {
        if (typeof params === 'function') { callback = params; params = undefined; }
        return complete({ op: 'sendCommand', target, method, params }, callback);
      },
      getTargets(callback) { return complete({ op: 'getTargets' }, callback); },
      onEvent: event(eventListeners),
      onDetach: event(detachListeners),
    }),
  });
  return true;
}

if (typeof module === 'object' && module.exports) module.exports = { installExtensionDebugger };

if (typeof process === 'object' && process.versions?.electron &&
    (process.sandboxed || process.type === 'renderer' || process.type === 'worker')) {
  const { contextBridge, ipcRenderer } = require('electron');
  const eligible = contextBridge.executeInMainWorld({ func: () => {
    if (globalThis.location?.protocol !== 'chrome-extension:' || globalThis.chrome?.debugger) return false;
    if (typeof window === 'object' && window.top !== window) return false;
    return globalThis.chrome?.runtime?.getManifest?.()?.permissions?.includes('debugger') === true;
  } });
  if (eligible) {
    const transportKey = '__taskmasterExtensionDebuggerTransport';
    const eventChannel = 'taskmaster:extension-debugger-event';
    contextBridge.exposeInMainWorld(transportKey, {
      invoke: request => ipcRenderer.invoke('taskmaster:extension-debugger', request),
      subscribe(listener) {
        const relay = (_event, row) => listener(row);
        ipcRenderer.on(eventChannel, relay);
        return () => ipcRenderer.removeListener(eventChannel, relay);
      },
    });
    contextBridge.executeInMainWorld({ func: installExtensionDebugger, args: [transportKey] });
  }
}
