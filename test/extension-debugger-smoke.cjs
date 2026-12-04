'use strict';

const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const extensionName = 'TaskMaster local debugger fixture';

async function createExtension(folder, name, hasDebugger) {
  await mkdir(folder);
  await writeFile(path.join(folder, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name, version: '1.0.0', permissions: hasDebugger ? ['debugger', 'tabs'] : ['tabs'],
    background: { service_worker: 'worker.js' },
  }));
  await writeFile(path.join(folder, 'fixture.html'), '<title>Local extension debugger fixture</title>');
  await writeFile(path.join(folder, 'worker.js'), `
    const startup = typeof chrome.debugger === 'object'
      ? chrome.debugger.getTargets().then(value => ({ ok: true, value }), error => ({ ok: false, error: String(error) }))
      : Promise.resolve({ ok: false, error: 'Debugger API is unavailable.' });
    chrome.runtime.onMessage.addListener((message, _sender, send) => {
      async function run() {
        if (message.op === 'startup') return startup;
        if (message.op === 'query') return chrome.tabs.query({});
        if (!chrome.debugger) throw Error('Debugger API is unavailable.');
        const target = { tabId: message.tabId };
        if (message.op === 'targets') return chrome.debugger.getTargets();
        if (message.op === 'attach') return chrome.debugger.attach(target, '1.3');
        if (message.op === 'detach') return new Promise(resolve => chrome.debugger.detach(target, () =>
          resolve({ lastError: chrome.runtime.lastError?.message })));
        if (message.op === 'read') return chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: 'document.title', returnByValue: true,
        });
        if (message.op === 'click') {
          let listener, timer;
          const observed = new Promise(resolve => {
            listener = (source, method, event) => {
              if (source.tabId === target.tabId && method === 'Runtime.consoleAPICalled' &&
                  event.args?.[0]?.value === 'extension-fixture-click') resolve(true);
            };
            timer = setTimeout(() => resolve(false), 800);
            chrome.debugger.onEvent.addListener(listener);
          });
          try {
            await chrome.debugger.sendCommand(target, 'Runtime.enable');
            for (const type of ['mousePressed', 'mouseReleased']) {
              await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                type, ...message.point, button: 'left', clickCount: 1,
              });
            }
            return await observed;
          } finally {
            clearTimeout(timer);
            chrome.debugger.onEvent.removeListener(listener);
          }
        }
        if (message.op === 'unsupported') return chrome.debugger.sendCommand(target, 'Browser.getVersion');
        throw Error('Unexpected fixture action.');
      }
      run().then(value => send({ok: true, value}), error => send({ok: false, error: String(error)}));
      return true;
    });
  `);
}

async function checkExtensionDebugger({ shellRequest, createWindow, windows, demoBase }) {
  const fixture = await mkdtemp(path.join(app.getPath('userData'), 'extension-debugger-fixture-'));
  const installed = [];
  const extensionViews = [];
  let source, isolated;
  try {
    source = await shellRequest('profileCreate', { name: '扩展调试验收' });
    isolated = await shellRequest('profileCreate', { name: '扩展调试隔离验收' });
    const local = await createWindow({ profileId: source.id, url: demoBase });
    const other = await createWindow({ profileId: isolated.id, url: demoBase });
    const entry = windows.get(local.id);
    const page = entry.view.webContents;
    const otherPage = windows.get(other.id).view.webContents;
    const run = (view, op, tabId = page.id, options) => view.webContents.executeJavaScript(
      `chrome.runtime.sendMessage(${JSON.stringify({ op, tabId, ...options })})`);
    const openExtension = async (name, hasDebugger) => {
      const folder = path.join(fixture, hasDebugger ? 'permitted' : 'unpermitted');
      await createExtension(folder, name, hasDebugger);
      const imported = await shellRequest('libraryImport', { file: folder });
      installed.push(imported);
      assert.deepEqual((await shellRequest('libraryApply', { ...imported, targets: [source.id] })).failures, []);
      const extension = page.session.extensions.getAllExtensions().find(item => item.name === name);
      assert.ok(extension, 'the plugin is installed in the fixture Profile');
      const view = new BrowserWindow({ show: false, webPreferences: {
        session: page.session, sandbox: true, contextIsolation: true, nodeIntegration: false,
      } });
      extensionViews.push(view);
      await view.loadURL(new URL('fixture.html', extension.url).href);
      return { view, imported, extension };
    };
    const unpermitted = await openExtension(extensionName + ' without debugger permission', false);
    assert.equal((await run(unpermitted.view, 'startup')).value.ok, false);
    assert.equal((await run(unpermitted.view, 'attach')).ok, false);

    const { view: extensionView, imported, extension } = await openExtension(extensionName, true);
    const send = (op, id, options) => run(extensionView, op, id, options);
    const value = async (op, id, options) => {
      const result = await send(op, id, options);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.value;
    };
    const deny = async (op, id) => {
      const result = await send(op, id);
      assert.equal(result.ok, false, JSON.stringify(result));
    };

    const startup = await value('startup');
    assert.equal(startup.ok, true, JSON.stringify(startup));
    assert.ok((await value('query')).some(tab => tab.id === page.id));
    const targets = await value('targets');
    assert.ok(targets.some(target => target.tabId === page.id), 'the approved extension sees its Profile tab');
    assert.ok(!targets.some(target => target.tabId === otherPage.id), 'other Profile targets are excluded');
    assert.ok(!targets.some(target => target.tabId === extensionView.webContents.id), 'extension and desktop content are excluded');
    await deny('attach', otherPage.id);

    await value('attach');
    assert.equal((await value('read')).result.value, page.getTitle());
    await deny('unsupported');
    assert.equal(await page.executeJavaScript('typeof globalThis.chrome?.debugger'), 'undefined', 'ordinary pages get no plugin API');
    await shellRequest('select', { id: local.id });
    await shellRequest('layout', { id: local.id, x: 8, y: 120, width: 700, height: 510 });
    const point = await page.executeJavaScript(`(() => {
      const button = document.createElement('button');
      button.id = 'extension-click-proof';
      button.textContent = 'Debugger fixture button';
      button.style.cssText = 'position:fixed;inset:30px auto auto 30px;z-index:2147483647';
      document.body.append(button);
      button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        button.dataset.clicks = String(Number(button.dataset.clicks || 0) + 1);
        console.log('extension-fixture-click');
      });
      const rect = button.getBoundingClientRect();
      return {x:Math.round(rect.x + rect.width / 2), y:Math.round(rect.y + rect.height / 2)};
    })()`);
    assert.equal(await value('click', undefined, { point }), true, 'the worker receives a debugger event after trusted input');
    assert.equal(await page.executeJavaScript("document.querySelector('#extension-click-proof').dataset.clicks"), '1');

    entry.handoff.request('局部验证码验收');
    try { await deny('read'); }
    finally { await shellRequest('manual', { id: local.id }); }

    assert.deepEqual(await value('detach'), {}, 'callback-compatible detach cleared the plugin attachment');
    await deny('read');
    const topFrameTitle = await extensionView.webContents.executeJavaScript(`(async () => {
      const target = {tabId: ${page.id}};
      await chrome.debugger.attach(target, '1.3');
      try { return (await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
        expression: 'document.title', returnByValue: true,
      })).result.value; }
      finally { await chrome.debugger.detach(target); }
    })()`);
    assert.equal(topFrameTitle, page.getTitle(), 'the extension popup context can use its own adapter');
    assert.ok((await entry.engine.observe({ scope: 'all' })).elements.length, 'ordinary page observation still works');
    assert.deepEqual((await shellRequest('libraryApply', { ...imported, targets: [] })).failures, []);
    assert.ok(!page.session.extensions.getAllExtensions().some(item => item.id === extension.id));
    return { realMv3Worker: true, extensionFrame: true, manifestPermissionRequired: true, profileScoped: true,
      readTitle: true, trustedClickAndEvent: true, commandAllowlist: true, verificationPaused: true,
      revoked: true, browserObservationPreserved: true };
  } finally {
    for (const view of extensionViews) if (!view.isDestroyed()) view.destroy();
    for (const item of installed) await shellRequest('libraryRemoveExtension', { id: item.id });
    for (const profile of [source, isolated]) {
      if (profile) await shellRequest('profileDelete', { id: profile.id });
    }
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { checkExtensionDebugger };
