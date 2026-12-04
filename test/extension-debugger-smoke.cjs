'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const extensionName = 'TaskMaster local debugger fixture';
const autonomousPath = '/extension-autostart-fixture';
const autonomousTitle = 'Autonomous extension debugger test';

async function createExtension(folder, name, hasDebugger, autonomousUrl) {
  await mkdir(folder);
  await writeFile(path.join(folder, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name, version: '1.0.0', permissions: hasDebugger ? ['debugger', 'tabs'] : ['tabs'],
    background: { service_worker: 'worker.js' },
    ...(autonomousUrl && { content_scripts: [{ matches: ['http://127.0.0.1' + autonomousPath], js: ['autostart.js'] }] }),
  }));
  await writeFile(path.join(folder, 'fixture.html'), '<title>Local extension debugger fixture</title>');
  if (autonomousUrl) {
    await writeFile(path.join(folder, 'autostart.js'), `
      if (location.href === ${JSON.stringify(autonomousUrl)}) {
        // Navigation can finish before Chromium presents the new page's input surface.
        const displayed = new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        displayed.then(() => chrome.runtime.sendMessage({ op: 'autonomous' })).then(result => {
          document.documentElement.dataset.extensionReceipt = JSON.stringify(result);
        }, error => {
          document.documentElement.dataset.extensionReceipt = JSON.stringify({ ok: false, error: String(error) });
        });
      }
    `);
  }
  await writeFile(path.join(folder, 'worker.js'), `
    const startup = typeof chrome.debugger === 'object'
      ? chrome.debugger.getTargets().then(value => ({ ok: true, value }), error => ({ ok: false, error: String(error) }))
      : Promise.resolve({ ok: false, error: 'Debugger API is unavailable.' });
    chrome.runtime.onMessage.addListener((message, sender, send) => {
      async function run() {
        if (message.op === 'startup') return startup;
        if (message.op === 'query') return chrome.tabs.query({});
        if (!chrome.debugger) throw Error('Debugger API is unavailable.');
        const target = { tabId: message.tabId };
        if (message.op === 'targets') return chrome.debugger.getTargets();
        if (message.op === 'autonomous') {
          const url = ${JSON.stringify(autonomousUrl || null)};
          if (!url || sender.url !== url) throw Error('Unexpected autonomous fixture page.');
          const matching = (await chrome.debugger.getTargets()).filter(page => page.url === url);
          if (matching.length !== 1) throw Error('Could not identify the autonomous fixture tab.');
          const tab = { tabId: matching[0].tabId };
          await chrome.debugger.attach(tab, '1.3');
          let title;
          try {
            const read = await chrome.debugger.sendCommand(tab, 'Runtime.evaluate', {
              expression: \`(() => {
                const button = document.getElementById('extension-auto-button');
                const box = button.getBoundingClientRect();
                return { title: document.title, x: box.x + box.width / 2, y: box.y + box.height / 2 };
              })()\`,
              returnByValue: true,
            });
            const { x, y, title: pageTitle } = read.result.value;
            title = pageTitle;
            for (const type of ['mousePressed', 'mouseReleased']) {
              await chrome.debugger.sendCommand(tab, 'Input.dispatchMouseEvent', {
                type, x, y, button: 'left', clickCount: 1,
              });
            }
          } finally {
            await chrome.debugger.detach(tab);
          }
          const detached = (await chrome.debugger.getTargets()).find(page => page.tabId === tab.tabId)?.attached === false;
          return { title, detached };
        }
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
  const server = createServer((request, response) => {
    if (request.url !== autonomousPath) return response.writeHead(404).end();
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><title>${autonomousTitle}</title>
      <button id="extension-auto-button">Confirm local proof</button>
      <script>
        const button = document.getElementById('extension-auto-button');
        const events = [];
        for (const type of ['pointerdown', 'pointerup', 'click']) {
          document.addEventListener(type, event => {
            events.push([type, event.target.id || event.target.tagName, event.isTrusted]);
            button.dataset.events = JSON.stringify(events);
          }, true);
        }
        button.addEventListener('click', event => {
          if (event.isTrusted) button.dataset.clicks = String(Number(button.dataset.clicks || 0) + 1);
        });
      </script>`);
  });
  const installed = [];
  const extensionViews = [];
  let source, isolated;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const autonomousUrl = `http://127.0.0.1:${server.address().port}${autonomousPath}`;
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
      await createExtension(folder, name, hasDebugger, hasDebugger ? autonomousUrl : undefined);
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

    assert.ok(!targets.some(target => target.url === autonomousUrl), 'the autonomous fixture has not been opened yet');
    const autonomous = await createWindow({ profileId: source.id, url: 'about:blank' });
    await shellRequest('select', { id: autonomous.id });
    await shellRequest('layout', { id: autonomous.id, x: 8, y: 120, width: 700, height: 510 });
    const autonomousPage = windows.get(autonomous.id).view.webContents;
    // The fixture navigation is the only trigger. Inspect the content script's passive receipt afterward.
    await autonomousPage.loadURL(autonomousUrl);
    let receipt;
    const deadline = Date.now() + 5000;
    while (!receipt && Date.now() < deadline) {
      receipt = await autonomousPage.executeJavaScript('document.documentElement.dataset.extensionReceipt');
      if (!receipt) await delay(50);
    }
    assert.ok(receipt, 'the extension finishes its own workflow without a test message');
    assert.deepEqual(JSON.parse(receipt), { ok: true, value: { title: autonomousTitle, detached: true } });
    const clicks = () => autonomousPage.executeJavaScript("document.querySelector('#extension-auto-button').dataset.clicks");
    const clickDeadline = Date.now() + 1000;
    let clicked = await clicks();
    while (!clicked && Date.now() < clickDeadline) {
      await delay(50);
      clicked = await clicks();
    }
    if (clicked !== '1') {
      const events = await autonomousPage.executeJavaScript("document.querySelector('#extension-auto-button').dataset.events");
      assert.equal(clicked, '1', `The ordinary page receives one trusted click. Observed pointer events: ${events || 'none'}`);
    }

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
      autonomousWorkflow: true, revoked: true, browserObservationPreserved: true };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const view of extensionViews) if (!view.isDestroyed()) view.destroy();
    for (const item of installed) await shellRequest('libraryRemoveExtension', { id: item.id });
    for (const profile of [source, isolated]) {
      if (profile) await shellRequest('profileDelete', { id: profile.id });
    }
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { checkExtensionDebugger };
