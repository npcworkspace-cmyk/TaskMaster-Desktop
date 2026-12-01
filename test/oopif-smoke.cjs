'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { app, BrowserWindow } = require('electron');
const { BrowserEngine } = require('../src/browser.cjs');

if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('no-proxy-server');

async function acceptance() {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url.startsWith('/child')) {
      response.end(`<!doctype html>
        <body style="margin:0;min-height:900px">
        <button id="remote-button" style="position:absolute;top:20px;left:20px;width:190px;height:50px">Cross-site control</button>
        <input id="remote-field" aria-label="Cross-site text input" style="position:absolute;top:90px;left:20px">
        <p id="status" role="status" style="position:absolute;top:140px;left:20px">Awaiting input</p>
        <script>
          const statusLine = document.querySelector('#status');
          document.querySelector('#remote-button').onclick = event => {
            statusLine.textContent = event.isTrusted ? 'Trusted remote click' : 'Synthetic remote click';
          };
          document.querySelector('#remote-field').oninput = event => {
            statusLine.textContent = (event.isTrusted ? 'Trusted ' : 'Synthetic ') + event.target.value;
          };
        </script>`);
      return;
    }
    const { port } = server.address();
    response.end(`<!doctype html>
      <body style="margin:0;min-height:1300px">
      <button style="position:absolute;top:10px;left:12px">Top control</button>
      <iframe src="http://localhost:${port}/child" style="position:absolute;top:120px;left:80px;width:410px;height:250px;border:0"></iframe>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const view = new BrowserWindow({ show: false, width: 930, height: 690, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  const page = view.webContents;
  try {
    const browser = new BrowserEngine({ view: { webContents: page, getVisible: () => true }, id: 'oopif-stock' });
    await page.loadURL(`http://127.0.0.1:${server.address().port}/main`);
    let snapshot = await browser.observe({ scope: 'all' });
    const child = snapshot.frames?.find(frame => frame.crossProcess);
    assert.ok(child, JSON.stringify(snapshot));
    const button = snapshot.elements.find(item => item.name === 'Cross-site control');
    assert.equal(button?.frameId, child.frameId);
    const matches = await browser.find({ query: 'Cross-site control', frameId: child.frameId });
    assert.equal(matches.elements[0]?.ref, button.ref);
    const extraction = await browser.extract({ frameId: child.frameId, selector: '#status', fields: { status: { type: 'text' } } });
    assert.deepEqual(extraction.rows, [{ status: 'Awaiting input' }]);
    const observed = await browser.wait({ frameId: child.frameId, condition: { selector: '#remote-field' }, timeoutMs: 500 });
    assert.equal(observed.verified, true);
    let action = await browser.act({ type: 'click', ref: button.ref, revision: matches.revision,
      waitFor: { text: 'Trusted remote click', timeoutMs: 1000 } });
    assert.equal(action.verified, true, JSON.stringify(action));
    snapshot = await browser.observe({ frameId: child.frameId });
    const input = snapshot.elements.find(item => item.name === 'Cross-site text input');
    action = await browser.act({ type: 'fill', ref: input.ref, revision: snapshot.revision, text: 'frame input',
      waitFor: { text: 'Trusted frame input', timeoutMs: 1000 } });
    assert.equal(action.verified, true, JSON.stringify(action));

    snapshot = await browser.observe();
    await assert.rejects(browser.resolveCaptureRegion({ ref: button.ref, revision: snapshot.revision }), { code: 'visual_frame_unavailable' });
    await page.executeJavaScript(`document.body.insertAdjacentHTML('beforeend',
      '<div id="cover" style="position:absolute;inset:100px auto auto 70px;width:440px;height:300px;z-index:10;background:white"></div>')`);
    action = await browser.act({ type: 'click', ref: button.ref, revision: snapshot.revision });
    assert.equal(action.ok, false, JSON.stringify(action));
    assert.equal(action.code, 'not_actionable', JSON.stringify(action));
    const afterCover = await browser.extract({ frameId: child.frameId, selector: '#status', fields: { status: { type: 'text' } } });
    assert.deepEqual(afterCover.rows, [{ status: 'Trusted frame input' }]);

    await page.executeJavaScript(`document.querySelector('#cover').remove(); window.scrollBy(0, 60)`);
    snapshot = await browser.observe();
    action = await browser.act({ type: 'click', ref: button.ref, revision: snapshot.revision,
      waitFor: { text: 'Trusted remote click', timeoutMs: 1000 } });
    assert.equal(action.verified, true, JSON.stringify(action));
    action = await browser.act({ type: 'scroll', frameId: child.frameId, direction: 'down', amount: 160 });
    assert.equal(action.verified, true, JSON.stringify(action));

    await page.executeJavaScript(`document.querySelector('iframe').remove()`);
    snapshot = await browser.observe({ scope: 'all' });
    assert.ok(!snapshot.elements.some(item => item.ref === button.ref));
    action = await browser.act({ type: 'click', ref: button.ref, revision: snapshot.revision });
    assert.equal(action.code, 'stale_ref');
    console.log(JSON.stringify({ source: snapshot.source, scopedReading: true, trustedClick: true, trustedFill: true,
      overlayRejected: true, scrollVerified: true, afterNavigationGuard: true, remoteCrop: 'explicitly_scoped' }));
  } finally {
    view.destroy();
    server.close();
  }
}

app.whenReady().then(acceptance).then(() => app.exit(0), error => {
  console.error(error.stack || error);
  app.exit(1);
});
