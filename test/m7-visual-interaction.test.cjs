'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { BrowserEngine } = require('../src/browser.cjs');
const { captureRegion } = require('../src/visual.cjs');
const { validFormBatch, MAX_FORM_STEPS } = require('../src/form-batch.cjs');
const { keyInput, modifierMask } = require('../src/realtime-input.cjs');

test('form-batch accepts up to 8 mixed micro-pipeline steps and realtime-input maps shortcuts & modifiers', () => {
  assert.equal(MAX_FORM_STEPS, 8);
  assert.equal(validFormBatch([
    { type: 'fill', match: { name: 'Name', role: 'textbox' }, text: 'Alpha' },
    { type: 'setChecked', match: { name: 'Agree', role: 'checkbox' }, checked: true },
    { type: 'click', match: { name: 'Submit', role: 'button' } },
    { type: 'press', key: 'Ctrl+Enter' },
    { type: 'waitFor', condition: { response: { urlIncludes: '/api/submit', status: 200 } } },
  ]), true);
  assert.equal(modifierMask(['Shift', 'Control']), 10);
  assert.equal(keyInput('Ctrl+Shift+Z')?.commands?.[0], 'Redo');
  assert.equal(keyInput('Ctrl+Enter')?.windowsVirtualKeyCode, 13);
});

test('M7 live Chrome: SoM annotate capture (auto-clean), waitFor.response, scrollIntoView/scrollContainer, modifier click, pasteContent (zero OS clipboard) & readSelection', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m7-live-'));
  const server = createServer((req, res) => {
    if (req.url === '/api/publish' && req.method === 'POST') {
      setTimeout(() => {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ published: true }));
      }, 60);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><head><title>M7 Visual & Interaction Lab</title>
      <style>
        body { font-family: sans-serif; padding: 12px; }
        #scroller { width: 320px; height: 120px; overflow-y: auto; border: 1px solid #ccc; }
        #scroller-inner { height: 600px; padding: 8px; }
        #editor { min-height: 60px; border: 1px solid #333; padding: 6px; margin-top: 8px; }
      </style></head>
      <body>
        <button id="pubBtn">Publish Ad</button>
        <button id="modBtn">Select Row</button>
        <div id="modOut"></div>
        <div id="scroller" role="region" aria-label="Infinite Feed" tabindex="0">
          <div id="scroller-inner">Top Row<div style="margin-top:460px"><button id="deepBtn">Deep Button</button></div></div>
        </div>
        <div id="editor" contenteditable="true" role="textbox" aria-label="Rich Composer"></div>
        <input id="pwd" type="password" aria-label="Secret Pin" value="TopSecret999" />
        <p id="selectable">Creator Outreach Copy 2026</p>
        <script>
          document.getElementById('pubBtn').addEventListener('click', () => {
            fetch('/api/publish', { method: 'POST', body: '{}' });
          });
          document.getElementById('modBtn').addEventListener('click', e => {
            document.getElementById('modOut').textContent = 'SHIFT=' + e.shiftKey + ',CTRL=' + e.ctrlKey;
          });
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const { page } = await provider.openTab('m7-prof', { url: baseUrl, launchMode: 'headless' });
    const engine = new BrowserEngine({ view: { webContents: page }, id: 'm7-win' });

    let obs = await engine.observe({ scope: 'all' });

    // 1. SoM annotated capture (opt-in annotate: true) + zero DOM residue after capture (#17)
    const som = await captureRegion({ engine, options: { revision: obs.revision, annotate: true, maxWidth: 800, preferCDP: true } });
    assert.equal(som.annotated, true);
    assert.ok(Array.isArray(som.marks) && som.marks.length >= 2);
    assert.ok(som.marks.some(m => m.name.includes('Publish Ad') && Number.isInteger(m.point.x)));
    const residue = await page.sendCommand('Runtime.evaluate', { expression: 'Boolean(document.getElementById("__tm_som_overlay__"))', returnByValue: true });
    assert.equal(residue.result?.value, false, 'SoM overlay MUST be removed immediately after screenshot');

    // 2. waitFor.response deterministic HTTP 201 wait (#10)
    const pubRef = obs.elements.find(e => e.name === 'Publish Ad').ref;
    const pubRes = await engine.act({
      type: 'click',
      ref: pubRef,
      revision: obs.revision,
      waitFor: { response: { urlIncludes: '/api/publish', method: 'POST', status: 201 }, timeoutMs: 4000 },
    });
    assert.equal(pubRes.verified, true);
    assert.equal(pubRes.response?.status, 201);
    assert.equal(pubRes.response?.method, 'POST');

    // 3. Modifier click (Shift+Click)
    obs = await engine.observe({ scope: 'all' });
    const modRef = obs.elements.find(e => e.name === 'Select Row').ref;
    const modRes = await engine.act({
      type: 'click',
      ref: modRef,
      revision: obs.revision,
      modifiers: ['Shift'],
      waitFor: { text: 'SHIFT=true,CTRL=false' },
    });
    assert.equal(modRes.verified, true);

    // 4. scrollContainer returns accurate scrollTop/scrollHeight/atBottom + scrollIntoView brings deep button in view
    obs = await engine.observe({ scope: 'all' });
    const scrollerRef = obs.elements.find(e => e.name === 'Infinite Feed').ref;
    const scRes = await engine.act({ type: 'scrollContainer', ref: scrollerRef, revision: obs.revision, deltaY: 200 });
    assert.equal(scRes.ok, true);
    assert.ok(scRes.scroll.scrollTop > 0);
    assert.equal(scRes.scroll.atTop, false);

    obs = await engine.observe({ scope: 'all' });
    const deepRef = obs.elements.find(e => e.name === 'Deep Button').ref;
    const svRes = await engine.act({ type: 'scrollIntoView', ref: deepRef, revision: obs.revision });
    assert.equal(svRes.ok, true);
    assert.equal(svRes.verified, true);

    // 5. pasteContent (sanitized HTML with <script> & onclick stripped, zero OS clipboard #7/#34)
    obs = await engine.observe({ scope: 'all' });
    const edRef = obs.elements.find(e => e.name === 'Rich Composer').ref;
    const pasteRes = await engine.act({
      type: 'pasteContent',
      ref: edRef,
      revision: obs.revision,
      format: 'html',
      content: '<p onclick="evil()"><b>Hello Creator</b><script>window.__xss=1</script></p>',
    });
    assert.equal(pasteRes.verified, true);
    const edCheck = await page.sendCommand('Runtime.evaluate', {
      expression: '({ html: document.getElementById("editor").innerHTML, xss: Boolean(window.__xss) })',
      returnByValue: true,
    });
    assert.ok(edCheck.result.value.html.includes('Hello Creator'));
    assert.equal(edCheck.result.value.html.includes('onclick'), false, 'Inline event handlers must be stripped');
    assert.equal(edCheck.result.value.html.includes('<script'), false, 'Script tags must be stripped');
    assert.equal(edCheck.result.value.xss, false);

    // 6. readSelection reads ordinary selection AND redacts password input selection
    await page.sendCommand('Runtime.evaluate', {
      expression: '(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById("selectable")); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); })()',
    });
    const selOk = await engine.act({ type: 'readSelection' });
    assert.equal(selOk.selectionText, 'Creator Outreach Copy 2026');

    await page.sendCommand('Runtime.evaluate', {
      expression: '(() => { const p = document.getElementById("pwd"); p.focus(); p.select(); })()',
    });
    const selPwd = await engine.act({ type: 'readSelection' });
    assert.equal(selPwd.selectionText, '');
    assert.equal(selPwd.protected, true, 'Password selection must never be returned');
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => server.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
