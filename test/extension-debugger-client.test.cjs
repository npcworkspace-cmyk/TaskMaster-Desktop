'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { createContext, runInContext, runInNewContext } = require('node:vm');
const { installExtensionDebugger } = require('../src/extension-debugger-client.js');

function extensionFixture(extension, transport, invokeInstaller = true) {
  const installed = runInNewContext(`(${installExtensionDebugger.toString()})('transport')`, {
    chrome: extension, transport, queueMicrotask,
  });
  assert.equal(installed, invokeInstaller);
  return extension.debugger;
}

test('the serialized debugger client preserves native APIs and only installs in an extension', () => {
  const native = { attach() {} };
  const transport = { invoke() { assert.fail('the installer never dispatches a command'); } };
  assert.equal(extensionFixture({ runtime: { id: 'extension' }, debugger: native }, transport, false), native);
  assert.equal(extensionFixture({ runtime: {} }, transport, false), undefined);
});

test('debugger commands use a shared transport and support callback and promise callers', async () => {
  const calls = [];
  const extension = { runtime: { id: 'extension' } };
  const tab = { tabId: 8 };
  const api = extensionFixture(extension, { async invoke(message) {
    calls.push(JSON.parse(JSON.stringify(message)));
    if (message.op === 'attach' || message.op === 'detach') return { ok: true };
    if (message.op === 'getTargets') return { ok: true, value: [tab] };
    if (message.method === 'Page.getFrameTree') return { ok: true, value: { frameTree: {} } };
    return { ok: false, error: 'The command is unavailable.' };
  } });
  assert.equal(await api.attach(tab, '1.3'), undefined);
  assert.deepEqual(await api.getTargets(), [tab]);
  const callbackValue = await new Promise(resolve => {
    assert.equal(api.sendCommand(tab, 'Page.getFrameTree', resolve), undefined);
  });
  assert.deepEqual(callbackValue, { frameTree: {} });
  const callbackError = await new Promise(resolve => api.sendCommand(tab, 'Other.method', {}, (...args) => {
    assert.equal(args.length, 0);
    resolve(extension.runtime.lastError?.message);
  }));
  assert.equal(callbackError, 'The command is unavailable.');
  assert.equal(extension.runtime.lastError, undefined);
  await assert.rejects(api.sendCommand(tab, 'Other.method', {}), /command is unavailable/);
  await api.detach(tab);
  assert.deepEqual(calls, [
    { op: 'attach', target: tab, version: '1.3' }, { op: 'getTargets' },
    { op: 'sendCommand', target: tab, method: 'Page.getFrameTree' },
    { op: 'sendCommand', target: tab, method: 'Other.method', params: {} },
    { op: 'sendCommand', target: tab, method: 'Other.method', params: {} }, { op: 'detach', target: tab },
  ]);
});

test('the debugger client starts one event subscription and releases it when listeners are removed', () => {
  let deliver, subscriptions = 0, removals = 0;
  const api = extensionFixture({ runtime: { id: 'extension' } }, {
    invoke() {}, subscribe(callback) { subscriptions++; deliver = callback; return () => { removals++; }; },
  });
  const seen = [];
  const onEvent = (...args) => seen.push(args);
  const onDetach = (...args) => seen.push(args);
  const tab = { tabId: 8 };
  api.onEvent.addListener(onEvent);
  api.onEvent.addListener(onEvent);
  api.onDetach.addListener(onDetach);
  assert.equal(subscriptions, 1);
  assert.ok(api.onEvent.hasListener(onEvent) && api.onDetach.hasListeners());
  deliver({ type: 'event', source: tab, method: 'Page.loadEventFired', params: { timestamp: 1 } });
  api.onEvent.removeListener(onEvent);
  assert.equal(removals, 0);
  deliver({ type: 'detach', source: tab, reason: 'target_closed' });
  api.onDetach.removeListener(onDetach);
  assert.equal(removals, 1);
  assert.deepEqual(seen, [[tab, 'Page.loadEventFired', { timestamp: 1 }], [tab, 'target_closed']]);
});

test('the preload exposes a scoped debugger only to eligible extension contexts', async () => {
  const source = readFileSync(require.resolve('../src/extension-debugger-client.js'), 'utf8');
  const calls = [];
  function preload({ protocol = 'chrome-extension:', permissions = ['debugger'], embedded = false } = {}) {
    const chrome = { runtime: { id: 'extension', getManifest: () => ({ permissions }) } };
    const mainWorld = createContext({ chrome, location: { protocol }, ...(embedded && { window: { top: {} } }) });
    const contextBridge = {
      executeInMainWorld: ({ func, args = [] }) => runInContext(`(${func.toString()})(...${JSON.stringify(args)})`, mainWorld),
      exposeInMainWorld: (key, value) => { mainWorld[key] = value; },
    };
    const ipcRenderer = { async invoke(channel, message) {
      calls.push([channel, message.op]);
      return { ok: true, value: [] };
    } };
    runInNewContext(source, {
      process: { versions: { electron: '45.5.0' }, sandboxed: true },
      require: module => {
        assert.equal(module, 'electron');
        return { contextBridge, ipcRenderer };
      },
    });
    return chrome.debugger;
  }

  assert.equal(preload({ protocol: 'https:' }), undefined);
  assert.equal(preload({ permissions: [] }), undefined);
  assert.equal(preload({ embedded: true }), undefined);
  assert.deepEqual(await preload().getTargets(), []);
  assert.deepEqual(calls, [['taskmaster:extension-debugger', 'getTargets']]);
});
