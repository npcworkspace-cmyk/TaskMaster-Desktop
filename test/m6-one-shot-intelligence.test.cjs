'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { BrowserEngine } = require('../src/browser.cjs');
const { FrameSessions } = require('../src/frame-sessions.cjs');
const { buildSemanticDiff } = require('../src/action-evidence.cjs');

test('FrameSessions isolates chrome-extension:// child frames by default and reveals on includeExtensions: true (#30)', async () => {
  const mockDebugger = { on() {} };
  const cmd = async (method) => {
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'main', url: 'https://www.linkedin.com/in/creator' },
          childFrames: [
            { frame: { id: 'ext-1', url: 'chrome-extension://apollo-sidebar-id/panel.html' } },
            { frame: { id: 'biz-1', url: 'https://www.linkedin.com/embed/widget' } },
          ],
        },
      };
    }
    return {};
  };
  const fs = new FrameSessions(mockDebugger, cmd, { start() {}, stop() {}, changed() {} });
  const isolated = await fs.read();
  assert.equal(isolated.frames.length, 2);
  assert.equal(isolated.hiddenExtensionFrames, 1);
  assert.equal(isolated.frames.some(f => f.id === 'ext-1'), false);

  const included = await fs.read({ includeExtensions: true });
  assert.equal(included.frames.length, 3);
  assert.equal(included.hiddenExtensionFrames, 0);
  assert.equal(included.frames.some(f => f.id === 'ext-1'), true);
});

test('buildSemanticDiff summarizes url/title/dialog/toast/value/mutation changes compactly (#8, #10)', () => {
  const before = {
    url: 'https://ads.example.test/campaigns',
    title: 'Campaigns',
    elements: [
      { data: { ref: 'e1', role: 'textbox', name: 'Budget', value: '$10.00', inView: true } },
    ],
  };
  const after = {
    url: 'https://ads.example.test/campaigns/123',
    title: 'Campaign 123',
    elements: [
      { data: { ref: 'e1', role: 'textbox', name: 'Budget', value: '$50.00', inView: true } },
      { data: { ref: 'e2', role: 'status', name: 'Saved successfully', inView: true } },
    ],
  };
  const diff = buildSemanticDiff(before, after, [{ method: 'POST', status: 200, path: '/api/campaigns' }]);
  assert.equal(diff.urlChanged, 'https://ads.example.test/campaigns/123');
  assert.deepEqual(diff.toasts, ['Saved successfully']);
  assert.equal(diff.changedValues[0].value, '$50.00');
  assert.equal(diff.mutations[0].method, 'POST');
  assert.equal(diff.mutations[0].status, 200);
});

test('M6 live Chrome: formatted budget, Gmail chip, Closed Shadow DOM, Portal priority, dropFiles & semantic diff', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m6-live-'));
  const sampleFile = path.join(scratch, 'creative.txt');
  writeFileSync(sampleFile, 'ad creative payload', 'utf8');

  const server = createServer((req, res) => {
    if (req.url === '/api/save' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ saved: true }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><head><title>M6 One-Shot Lab</title>
      <style>
        body { font-family: sans-serif; padding: 16px; }
        #dropzone { width: 260px; height: 80px; border: 2px dashed #888; display: flex; align-items: center; justify-content: center; margin-top: 12px; }
      </style></head>
      <body>
        <label for="budget">Daily Budget</label>
        <input id="budget" type="text" />

        <div id="to-wrap" role="region" aria-label="Recipients">
          <div id="chips"></div>
          <label for="recipient">To</label>
          <input id="recipient" type="text" />
        </div>

        <button id="saveBtn">Save Campaign</button>
        <div id="toast" role="status"></div>

        <div id="shadow-host"></div>

        <div id="dropzone" role="button" tabindex="0" aria-label="Drop Creative Here">Drop Creative Here</div>
        <div id="drop-result"></div>

        <button id="openModalBtn">Open Modal</button>
        <div id="modal" role="dialog" aria-modal="true" aria-label="Confirm Dialog" style="display:none;position:fixed;inset:40px;background:#fff;border:2px solid #000;z-index:10">
          <button id="confirmModalBtn">Confirm Now</button>
          <button id="closeModalBtn">Close</button>
        </div>

        <script>
          // 1. Formatted budget field (#9): typing "50" immediately reformats to "$50.00"
          const budget = document.getElementById('budget');
          budget.addEventListener('input', () => {
            const raw = budget.value.replace(/[^0-9.]/g, '');
            if (raw && !budget.value.startsWith('$')) budget.value = '$' + Number(raw).toFixed(2);
          });

          // 2. Gmail recipient chip (#9): typing email clears input and appends a chip
          const rec = document.getElementById('recipient');
          rec.addEventListener('input', () => {
            if (rec.value.includes('@') && rec.value.endsWith('.test')) {
              const chip = document.createElement('span');
              chip.setAttribute('data-email', rec.value);
              chip.setAttribute('role', 'option');
              chip.textContent = rec.value;
              document.getElementById('chips').appendChild(chip);
              rec.value = '';
            }
          });

          // 3. Save button triggers POST /api/save + status toast
          document.getElementById('saveBtn').addEventListener('click', async () => {
            await fetch('/api/save', { method: 'POST', body: '{}' });
            document.getElementById('toast').textContent = 'Campaign Saved!';
          });

          // 4. Closed Shadow DOM button
          const host = document.getElementById('shadow-host');
          const closedRoot = host.attachShadow({ mode: 'closed' });
          const sBtn = document.createElement('button');
          sBtn.textContent = 'Closed Shadow Action';
          const sOut = document.createElement('span');
          sBtn.addEventListener('click', () => { sOut.textContent = 'Shadow Clicked'; });
          closedRoot.append(sBtn, sOut);

          // 5. HTML5 drag-and-drop file dropzone (#12)
          const dz = document.getElementById('dropzone');
          dz.addEventListener('dragover', e => e.preventDefault());
          dz.addEventListener('drop', e => {
            e.preventDefault();
            const names = Array.from(e.dataTransfer?.files || []).map(f => f.name);
            document.getElementById('drop-result').textContent = 'DROPPED:' + names.join(',');
          });

          // 6. Modal portal (#8)
          document.getElementById('openModalBtn').addEventListener('click', () => {
            document.getElementById('modal').style.display = 'block';
          });
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const { page } = await provider.openTab('m6-prof', { url: baseUrl, launchMode: 'headless' });
    const engine = new BrowserEngine({ view: { webContents: page }, id: 'm6-win' });
    // Enable network passively to test POST mutation capture in diff (#10)
    await page.acquireNetworkDomain();

    let obs = await engine.observe({ scope: 'all' });

    // 1. Formatted budget input ("50" -> "$50.00") verifies cleanly!
    const budgetRef = obs.elements.find(e => e.name === 'Daily Budget').ref;
    const fillBudget = await engine.act({ type: 'fill', ref: budgetRef, revision: obs.revision, text: '50' });
    assert.equal(fillBudget.ok, true);
    assert.equal(fillBudget.verified, true, 'Formatted currency $50.00 should verify against "50"');

    // 2. Gmail recipient chip input ("kol@creator.test" -> clears field & creates chip) verifies cleanly!
    obs = await engine.observe({ scope: 'all' });
    const toRef = obs.elements.find(e => e.name === 'To').ref;
    const fillTo = await engine.act({ type: 'fill', ref: toRef, revision: obs.revision, text: 'kol@creator.test' });
    assert.equal(fillTo.ok, true);
    assert.equal(fillTo.verified, true, 'Gmail recipient chip conversion should verify cleanly');

    // 3. Semantic diff + POST /api/save mutation status in browser_act receipt
    obs = await engine.observe({ scope: 'all' });
    const saveRef = obs.elements.find(e => e.name === 'Save Campaign').ref;
    const saveRes = await engine.act({ type: 'click', ref: saveRef, revision: obs.revision, waitFor: { text: 'Campaign Saved!' } });
    assert.equal(saveRes.verified, true);
    assert.ok(saveRes.diff, 'Receipt should include compact semantic diff');
    assert.ok(saveRes.diff.toasts?.includes('Campaign Saved!'));
    assert.ok(saveRes.diff.mutations?.some(m => m.method === 'POST' && m.status === 200 && m.path === '/api/save'));

    // 4. Closed Shadow DOM button click!
    obs = await engine.observe({ scope: 'all' });
    const shadowBtn = obs.elements.find(e => e.name === 'Closed Shadow Action');
    assert.ok(shadowBtn, 'AX tree discovers Closed Shadow DOM button');
    const shadowClick = await engine.act({ type: 'click', ref: shadowBtn.ref, revision: obs.revision, waitFor: { text: 'Shadow Clicked' } });
    assert.equal(shadowClick.verified, true, 'Closed Shadow DOM click should succeed');

    // 5. dropFiles onto HTML5 drag-and-drop dropzone without <input type="file">!
    obs = await engine.observe({ scope: 'all' });
    const dzRef = obs.elements.find(e => e.name === 'Drop Creative Here').ref;
    const dropRes = await engine.act({ type: 'dropFiles', ref: dzRef, revision: obs.revision, files: [sampleFile] });
    assert.equal(dropRes.ok, true);
    assert.equal(dropRes.upload.dropped, true);
    const dropEval = await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("drop-result").textContent', returnByValue: true });
    assert.equal(dropEval.result?.value, 'DROPPED:creative.txt');

    // 6. Portal priority (#8): open modal -> modal buttons float to top of visible snapshot!
    obs = await engine.observe({ scope: 'all' });
    const openModalRef = obs.elements.find(e => e.name === 'Open Modal').ref;
    await engine.act({ type: 'click', ref: openModalRef, revision: obs.revision, waitFor: { text: 'Confirm Now' } });
    const visibleObs = await engine.observe({ scope: 'visible', limit: 3 });
    assert.ok(visibleObs.elements.some(e => e.name === 'Confirm Now' || e.role === 'dialog'),
      'Active portal dialog controls must float to top even with tight limit=3');
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => server.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
