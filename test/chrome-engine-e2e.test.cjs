'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { mkdtempSync, writeFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { BrowserEngine } = require('../src/browser.cjs');
const { locateChrome } = require('../src/chrome-locator.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { NativeDialogs } = require('../src/native-dialogs.cjs');
const { NetworkJsonTap } = require('../src/network-json.cjs');
const { PageErrorTap } = require('../src/page-errors.cjs');
const { observeVerification } = require('../src/verification-watch.cjs');
const { captureRegion } = require('../src/visual.cjs');

test('M2 full hardcore automation suite runs natively on real Chrome via CdpPageAdapter', async t => {
  const located = await locateChrome();
  if (!located.available) {
    t.skip('No local Chrome binary available.');
    return;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m2-e2e-'));
  const uploadPath = path.join(scratch, 'sample.txt');
  writeFileSync(uploadPath, 'taskmaster-cdp-upload');
  // Minimal valid 1x1 PNG for pasteImage without touching OS clipboard (#7)
  const pngPath = path.join(scratch, 'tiny.png');
  writeFileSync(pngPath, Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex',
  ));

  const server = http.createServer((req, res) => {
    if (req.url === '/api/leads') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [{ creator: '@alice', rate: 500 }], token: 'should-redact' }));
      return;
    }
    if (req.url === '/download/report.csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="report.csv"',
      });
      res.end('name,email\nalice,alice@example.com\n');
      return;
    }
    if (req.url === '/missing.png') {
      res.writeHead(404).end('not found');
      return;
    }
    if (req.url === '/err500') {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Server 500</title><h1>Oops 500</h1><img src="/missing.png"><script>throw new TypeError("boom-on-load");</script>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>M2 Suite</title>
<main>
  <h1>M2 Suite</h1>
  <form id="f">
    <label for="title">Campaign Name</label><input id="title" type="text">
    <label for="country">Country</label>
    <select id="country"><option value="us">United States</option><option value="uk">United Kingdom</option></select>
    <label><input id="agree" type="checkbox"> Enable Auto</label>
    <label for="up">Upload File</label><input id="up" type="file">
    <button type="button" id="submitBtn">Save Campaign</button>
    <p id="statusText"></p>
  </form>
  <div id="editor" contenteditable="true" role="textbox" aria-label="Post Editor" style="min-height:40px;border:1px solid #888"></div>
  <p id="pasteLog"></p>
  <button type="button" id="fetchBtn">Load Leads</button>
  <a id="dlLink" href="/download/report.csv">Download CSV</a>
  <button type="button" id="alertBtn">Trigger Alert</button>
  <ul class="contacts">
    <li class="contact"><span class="cname">Alice</span><a class="cmail" href="mailto:alice@creator.io">Email</a><a class="ctel" href="tel:+1-555-0100">Call</a></li>
  </ul>
</main>
<script>
document.getElementById('submitBtn').onclick = () => {
  document.getElementById('statusText').textContent = 'Saved:' + document.getElementById('title').value + ':' + document.getElementById('country').value + ':' + document.getElementById('agree').checked;
};
document.getElementById('fetchBtn').onclick = () => fetch('/api/leads').then(r => r.json());
document.getElementById('alertBtn').onclick = () => { alert('native-cdp-alert'); };
document.getElementById('editor').addEventListener('paste', e => {
  const f = e.clipboardData?.files?.[0];
  if (f) document.getElementById('pasteLog').textContent = 'pasted:' + f.name + ':' + f.type;
});
</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const { page } = await provider.openTab('m2-prof', { url: `${base}/`, launchMode: 'headless' });
    const entry = { view: { webContents: page }, navigationVersion: 1 };
    const engine = new BrowserEngine({ view: entry.view, id: 'win-m2' });
    const dialogs = new NativeDialogs(page, { canKeepOpen: () => false, onChange: () => {}, offscreen: true });
    const feed = new NetworkJsonTap({ engine });
    const errors = new PageErrorTap(page);

    // 1. Observe + form fill / selectOption / setChecked / click
    const snap = await engine.observe({ limit: 80 });
    assert.equal(snap.title, 'M2 Suite');
    const titleRef = snap.elements.find(e => e.name === 'Campaign Name')?.ref;
    const countryRef = snap.elements.find(e => e.name === 'Country')?.ref;
    const upRef = snap.elements.find(e => e.fileInput === true)?.ref;
    const saveRef = snap.elements.find(e => e.role === 'button' && e.name === 'Save Campaign')?.ref;
    assert.ok(titleRef && countryRef && upRef && saveRef);

    const fillRes = await engine.act({ type: 'fill', ref: titleRef, revision: snap.revision, text: 'Q4 Launch' });
    assert.equal(fillRes.ok, true);
    const selRes = await engine.act({ type: 'selectOption', ref: countryRef, revision: fillRes.snapshot.revision, option: { value: 'uk' } });
    assert.equal(selRes.ok, true);
    const chkRes = await engine.act({ type: 'setChecked', match: { role: 'checkbox', name: 'Enable Auto' }, checked: true });
    assert.equal(chkRes.ok, true);
    assert.equal(chkRes.checked, true);

    // 2. Upload file via CDP
    const upRes = await engine.act({ type: 'upload', ref: upRef, revision: chkRes.snapshot.revision, files: [uploadPath] });
    assert.equal(upRes.ok, true);

    // 3. Submit & verify resulting text
    const saveRes = await engine.act({ type: 'click', ref: saveRef, revision: upRes.snapshot.revision, waitFor: { text: 'Saved:Q4 Launch:uk:true' } });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.verified, true);

    // 4. Focus contenteditable + pasteImage without touching OS clipboard (#7)
    const edObs = await engine.observe({ limit: 80, focus: true });
    const edRef = edObs.elements.find(e => e.name === 'Post Editor')?.ref;
    const clickEd = await engine.act({ type: 'click', ref: edRef, revision: edObs.revision });
    assert.equal(clickEd.ok, true);
    const focusedObs = await engine.observe({ limit: 80, focus: true });
    assert.ok(focusedObs.focus?.focusId, 'Should expose focusId for contenteditable');
    const pasteRes = await engine.act({
      type: 'pasteImage',
      focusId: focusedObs.focus.focusId,
      imagePath: pngPath,
      waitFor: { text: 'pasted:tiny.png:image/png' },
    });
    assert.equal(pasteRes.ok, true);
    assert.equal(pasteRes.verified, true);

    // 5. browser_extract with mailto: and tel: links (#31)
    const extRes = await engine.extract({
      selector: '.contact',
      revision: pasteRes.snapshot.revision,
      fields: {
        name: { type: 'text', selector: '.cname' },
        email: { type: 'link', selector: '.cmail' },
        phone: { type: 'link', selector: '.ctel' },
      },
    });
    assert.deepEqual(extRes.rows, [{ name: 'Alice', email: 'mailto:alice@creator.io', phone: 'tel:+1-555-0100' }]);

    // 6. Simultaneous NetworkJsonTap (browser_feed) + PageErrorTap (shared network ref-count!)
    const errStart = errors.request({ mode: 'start' });
    assert.equal(errStart.active, true);
    const feedStart = await feed.request({ mode: 'start', prefix: '/api' });
    assert.equal(feedStart.active, true);
    const feedObs = await engine.observe({ limit: 80 });
    const fetchBtnRef = feedObs.elements.find(e => e.name === 'Load Leads')?.ref;
    assert.ok(fetchBtnRef);
    const fetchClick = await engine.act({ type: 'click', ref: fetchBtnRef, revision: feedObs.revision });
    assert.equal(fetchClick.ok, true);
    await new Promise(r => setTimeout(r, 250));
    const feedRows = await feed.request({ mode: 'read' });
    assert.equal(feedRows.rows.length, 1);
    assert.equal(feedRows.rows[0].data.token, '[已隐藏]');
    await feed.request({ mode: 'stop' });

    // 7. Real file download receipt via CDP (#15)
    const dlObs = await engine.observe({ limit: 80 });
    const dlRef = dlObs.elements.find(e => e.name === 'Download CSV')?.ref;
    const dlRes = await engine.act({ type: 'click', ref: dlRef, revision: dlObs.revision, waitFor: { download: 'report.csv' } });
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.download?.state, 'completed');
    assert.ok(dlRes.download?.path && existsSync(dlRes.download.path), 'Downloaded CSV should exist at reported path');
    assert.ok(dlRes.download?.bytes > 10);

    // 8. Native JS dialog interception without deadlock
    const alertObs = await engine.observe({ limit: 80 });
    const alertRef = alertObs.elements.find(e => e.name === 'Trigger Alert')?.ref;
    const alertRes = await dialogs.runAction({ type: 'click' }, signal =>
      engine.act({ type: 'click', ref: alertRef, revision: alertObs.revision }, { signal }));
    assert.equal(alertRes.code, 'native_dialog');
    assert.equal(alertRes.blocker?.message, 'native-cdp-alert');

    // 9. Visual capture via CDP
    const capObs = await engine.observe({ limit: 80 });
    const cap = await captureRegion({ engine, options: { revision: capObs.revision } });
    assert.equal(cap.mimeType, 'image/jpeg');
    assert.ok(cap.captureId);

    // 10. Verification watch isolated world probe (#35)
    const watchSignal = await observeVerification(entry, base);
    assert.equal(watchSignal?.ready, true);
    assert.equal(watchSignal?.challenge, false);

    // 11. PageErrorTap reload capture (mainFrame 500 + subresource 404 + console TypeError) on CDP
    await page.loadURL(`${base}/err500`);
    errors.request({ mode: 'start' });
    await engine.act({ type: 'reload', receiptOnly: true });
    await new Promise(r => setTimeout(r, 300));
    const errRead = errors.request({ mode: 'read', limit: 20 });
    assert.equal(errRead.active, true);
    assert.ok(errRead.rows.some(r => r.kind === 'http' && r.status === 500 && r.resourceType === 'mainFrame'),
      `Expected mainFrame 500 in ${JSON.stringify(errRead.rows)}`);
    assert.ok(errRead.rows.some(r => r.kind === 'http' && r.status === 404 && r.resourceType === 'image'),
      `Expected image 404 in ${JSON.stringify(errRead.rows)}`);
    assert.ok(errRead.rows.some(r => r.kind === 'console' && r.category === 'TypeError'),
      `Expected console TypeError in ${JSON.stringify(errRead.rows)}`);
    errors.request({ mode: 'stop' });
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => server.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
