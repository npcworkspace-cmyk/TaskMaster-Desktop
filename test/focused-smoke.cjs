'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { performance } = require('node:perf_hooks');
const { app, BrowserWindow } = require('electron');
const { BrowserEngine } = require('../src/browser.cjs');

if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
process.env.TASKMASTER_AX_BACKEND = 'standard';
app.commandLine.appendSwitch('no-proxy-server');

const decorations = 10000;
const target = { query: 'Disburse', role: 'button', scope: 'all', limit: 1 };
const fixture = `<!doctype html><title>Focused geometry acceptance</title>
<style>
body { margin: 12px; font: 16px sans-serif }
button { width: 150px; min-height: 42px }
#decoration { display: grid; grid-template-columns: repeat(50, 1fr); gap: 1px }
#decoration span { height: 8px; background: #ccd }
#cover { position: fixed; left: 5px; top: 5px; width: 390px; height: 115px; z-index: 10; background: #ddd }
#cover[hidden] { display: none }
</style>
<main>
  <button id="disburse" type="button">Disburse</button>
  <p id="receipt" role="status">Awaiting approval</p>
  <div id="cover" aria-hidden="true" hidden></div>
  <div id="decoration" aria-hidden="true">${'<span></span>'.repeat(decorations)}</div>
</main>
<script>
const receipt = document.querySelector('#receipt');
document.querySelector('#disburse').addEventListener('click', event => {
  receipt.dataset.clicks = String(Number(receipt.dataset.clicks || 0) + 1);
  receipt.textContent = (event.isTrusted ? 'Trusted ' : 'Synthetic ') + 'approval ' + receipt.dataset.clicks;
});
</script>`;

function instrument(browser) {
  const command = browser.command.bind(browser);
  let recording;
  browser.command = async (method, params, sessionId) => {
    const current = recording;
    const result = await command(method, params, sessionId);
    current?.push({ method, result });
    return result;
  };
  return async (run) => {
    recording = [];
    try {
      const start = performance.now();
      const result = await run();
      const elapsed = performance.now() - start;
      const commands = {};
      let protocolBytes = 0;
      // Serialize after timing so size instrumentation does not inflate the latency being measured.
      for (const { method, result: reply } of recording) {
        commands[method] = (commands[method] || 0) + 1;
        protocolBytes += Buffer.byteLength(JSON.stringify(reply ?? null));
      }
      return { result, elapsed, commands, protocolBytes, resultBytes: Buffer.byteLength(JSON.stringify(result)) };
    } finally {
      recording = undefined;
    }
  };
}

function span(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2));
  return { p50: percentile(0.5), p95: percentile(0.95) };
}

function summarize(records) {
  return {
    samples: records.length,
    elapsedMs: span(records.map(record => record.elapsed)),
    protocolResponseBytes: span(records.map(record => record.protocolBytes)),
    resultBytes: span(records.map(record => record.resultBytes)),
    domSnapshots: span(records.map(record => record.commands['DOMSnapshot.captureSnapshot'] || 0)),
    contentQuads: span(records.map(record => record.commands['DOM.getContentQuads'] || 0)),
  };
}

function verifyFind(result, focused) {
  assert.equal(result.source, 'chromium-standard');
  assert.equal(result.focused === true, focused, JSON.stringify(result));
  assert.equal(result.revision.startsWith('focus_'), focused);
  assert.equal(result.elements.length, 1);
  assert.equal(result.elements[0].name, 'Disburse');
  assert.equal(result.elements[0].inView, true);
}

async function acceptance() {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(fixture);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const view = new BrowserWindow({ show: false, width: 980, height: 720, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  const page = view.webContents;
  const browser = new BrowserEngine({ view: { webContents: page, getVisible: () => true }, id: 'stock-focused' });
  const record = instrument(browser);
  const find = (focused) => browser.find({ ...target, focused });
  const findPair = async (index) => {
    const focusedFirst = index % 2 === 1;
    const a = await record(() => find(focusedFirst));
    const b = await record(() => find(!focusedFirst));
    const [full, focused] = focusedFirst ? [b, a] : [a, b];
    verifyFind(full.result, false);
    verifyFind(focused.result, true);
    assert.equal(full.result.matching, 1);
    assert.equal(focused.result.matching, 1);
    assert.deepEqual(focused.result.elements, full.result.elements);
    assert.equal(full.commands['DOMSnapshot.captureSnapshot'], 1);
    assert.equal(focused.commands['DOMSnapshot.captureSnapshot'] || 0, 0);
    assert.equal(focused.commands['DOM.getContentQuads'], 1);
    assert.ok(focused.protocolBytes < full.protocolBytes);
    return [full, focused];
  };

  try {
    await page.loadURL(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(await page.executeJavaScript("document.querySelector('#decoration').childElementCount"), decorations);
    await browser.signals.start();
    const findSamples = { full: [], focused: [] };
    for (let index = 0; index < 27; index += 1) {
      const [full, focused] = await findPair(index);
      if (index >= 3) {
        findSamples.full.push(full);
        findSamples.focused.push(focused);
      }
    }

    const serial = { full: [], focused: [] };
    let expectedClicks = 0;
    const runClick = async (focused) => {
      const result = await find(focused);
      verifyFind(result, focused);
      expectedClicks += 1;
      return browser.act({ type: 'click', ref: result.elements[0].ref, revision: result.revision,
        operationId: `focused-proof-${expectedClicks}`,
        waitFor: { text: `Trusted approval ${expectedClicks}`, timeoutMs: 1000 } });
    };
    for (const focused of [false, true, true, false, false, true, true, false, false, true]) {
      const action = await record(() => runClick(focused));
      assert.equal(action.result.ok, true, JSON.stringify(action.result));
      assert.equal(action.result.verified, true, JSON.stringify(action.result));
      assert.equal(action.commands['DOMSnapshot.captureSnapshot'], focused ? 2 : 3);
      assert.equal(action.commands['Input.dispatchMouseEvent'], 2);
      serial[focused ? 'focused' : 'full'].push(action);
    }
    const receipt = () => page.executeJavaScript("document.querySelector('#receipt').textContent");
    assert.equal(await receipt(), 'Trusted approval 10');

    const denied = async (before, operationId, codes) => {
      const action = await record(() => browser.act({ type: 'click', ref: before.elements[0].ref,
        revision: before.revision, operationId, waitFor: { text: 'Unexpected click', timeoutMs: 100 } }));
      assert.equal(action.result.ok, false, JSON.stringify(action.result));
      assert.ok(codes.includes(action.result.code), JSON.stringify(action.result));
      assert.equal(action.commands['Input.dispatchMouseEvent'] || 0, 0);
      assert.equal(await receipt(), 'Trusted approval 10');
      return action.result.code;
    };
    const beforeMutation = await find(true);
    verifyFind(beforeMutation, true);
    const observed = await browser.observe({ scope: 'all' });
    const watching = browser.wait({ condition: { sceneChanged: true }, since: observed.cacheKey, timeoutMs: 1500 });
    await page.executeJavaScript("document.querySelector('#disburse').textContent = 'Changed target'");
    const update = await watching;
    assert.equal(update.verified, true, JSON.stringify(update));
    assert.equal(update.snapshot.mode, 'delta', JSON.stringify(update));
    assert.ok(update.snapshot.elements.some(node => node.ref === beforeMutation.elements[0].ref && node.name === 'Changed target'));
    const mutationCode = await denied(beforeMutation, 'changed-target', ['stale_ref']);
    await page.executeJavaScript("document.querySelector('#disburse').textContent = 'Disburse'");

    const beforeDuplicate = await find(true);
    verifyFind(beforeDuplicate, true);
    await page.executeJavaScript(`(() => {
      const first = document.querySelector('#disburse');
      const copy = first.cloneNode(true);
      copy.id = 'duplicate';
      first.after(copy);
    })()`);
    const ambiguous = await record(() => find(true));
    verifyFind(ambiguous.result, true);
    assert.equal(ambiguous.result.matching, 2);
    assert.equal(ambiguous.result.ambiguous, true);
    assert.equal(ambiguous.commands['DOM.getContentQuads'], 2);
    const ambiguityCode = await denied(beforeDuplicate, 'new-lookalike', ['stale_ref']);
    await page.executeJavaScript("document.querySelector('#duplicate').remove()");

    const beforeOverlay = await find(true);
    verifyFind(beforeOverlay, true);
    await page.executeJavaScript("document.querySelector('#cover').hidden = false");
    const overlayCode = await denied(beforeOverlay, 'covered-target', ['target_covered', 'not_actionable', 'stale_ref']);

    await page.executeJavaScript(`(() => {
      document.querySelector('#cover').hidden = true;
      window.addDisburseCopies = (count) => {
        const first = document.querySelector('#disburse');
        for (let index = 0; index < count; index += 1) {
          const copy = first.cloneNode(true);
          copy.removeAttribute('id');
          first.after(copy);
        }
      };
      window.addDisburseCopies(7);
    })()`);
    const atProbeCap = await record(() => find(true));
    verifyFind(atProbeCap.result, true);
    assert.equal(atProbeCap.result.matching, 8);
    assert.equal(atProbeCap.commands['DOM.getContentQuads'], 8);
    assert.equal(atProbeCap.commands['DOMSnapshot.captureSnapshot'] || 0, 0);
    await page.executeJavaScript('window.addDisburseCopies(1)');
    const beyondProbeCap = await record(() => find(true));
    verifyFind(beyondProbeCap.result, false);
    assert.equal(beyondProbeCap.result.matching, 9);
    assert.equal(beyondProbeCap.commands['DOM.getContentQuads'] || 0, 0);
    assert.equal(beyondProbeCap.commands['DOMSnapshot.captureSnapshot'], 1);

    console.log(JSON.stringify({ electron: process.versions.electron, chromium: process.versions.chrome, decorations,
      find: { full: summarize(findSamples.full), focused: summarize(findSamples.focused) },
      serialFindAndClick: { full: summarize(serial.full), focused: summarize(serial.focused) },
      trustedClicks: expectedClicks, sceneChange: update.snapshot.mode, mutationCode, ambiguityCode, overlayCode,
      quadsAtCap: atProbeCap.commands['DOM.getContentQuads'], fullSnapshotsPastCap: beyondProbeCap.commands['DOMSnapshot.captureSnapshot'],
    }));
  } finally {
    view.destroy();
    server.close();
  }
}

app.whenReady().then(acceptance).then(() => app.exit(0), error => {
  console.error(error.stack || error);
  app.exit(1);
});
