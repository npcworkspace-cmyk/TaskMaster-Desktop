'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { app, BrowserWindow } = require('electron');
const { BrowserEngine } = require('../src/browser.cjs');

if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('no-proxy-server');

async function acceptance() {
  const timings = {};
  function timing(name, action) {
    assert.ok(Number.isInteger(action.elapsedMs) && action.elapsedMs >= 0, JSON.stringify(action));
    timings[name] = action.elapsedMs;
  }
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url.startsWith('/child')) {
      const requested = new URL(request.url, 'http://localhost').searchParams.get('variant');
      const variant = ['replacement', 'decoy'].includes(requested) ? requested : 'original';
      const depth = variant === 'replacement' ? 180 : 0;
      response.end(`<!doctype html>
        <body style="margin:0;min-height:900px">
        ${'<div>'.repeat(depth)}
        <button id="remote-button" style="position:absolute;top:20px;left:20px;width:190px;height:50px">Cross-site control</button>
        ${'</div>'.repeat(depth)}
        <input id="remote-field" aria-label="Cross-site text input" style="position:absolute;top:90px;left:20px">
        <p id="status" role="status" style="position:absolute;top:140px;left:20px">Awaiting input</p>
        <p id="variant" style="position:absolute;top:180px;left:20px">${variant}</p>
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
      <button id="primary-top" style="position:absolute;top:10px;left:12px;width:150px;height:36px">Top control</button>
      <p id="top-result" role="status" style="position:absolute;top:50px;left:12px">Top control pending</p>
      <button id="route-control" style="position:absolute;top:95px;left:12px">Open route</button>
      <iframe id="primary-child" src="http://localhost:${port}/child" style="position:absolute;top:120px;left:80px;width:410px;height:250px;border:0"></iframe>
      <div aria-hidden="true" id="cover" style="position:fixed;inset:95px auto auto 70px;width:440px;height:300px;z-index:10;background:white;transform:translateX(100vw)"></div>
      <dialog id="safety-gate" aria-label="Review notice" style="position:fixed;inset:0 auto auto 0;margin:0;width:320px;height:75px;z-index:50">
        <button id="dismiss-gate" style="margin-left:170px">Dismiss notice</button>
      </dialog>
      <dialog id="decoy-gate" aria-label="Unrelated notice" style="position:fixed;inset:0 auto auto 450px;margin:0;width:210px">
        <button id="dismiss-decoy">Dismiss notice</button>
      </dialog>
      <dialog id="route-gate" aria-label="Unexpected route review">
        <button id="dismiss-route">Dismiss notice</button>
      </dialog>
      <script>
        document.querySelector('#dismiss-gate').onclick = () => document.querySelector('#safety-gate').close();
        document.querySelector('#dismiss-decoy').onclick = () => {
          const dialog = document.querySelector('#decoy-gate');
          dialog.dataset.clicks = String(Number(dialog.dataset.clicks || 0) + 1);
          dialog.close();
        };
        document.querySelector('#dismiss-route').onclick = event => {
          const dialog = document.querySelector('#route-gate');
          dialog.dataset.clicks = String(Number(dialog.dataset.clicks || 0) + 1);
          dialog.dataset.trust = event.isTrusted ? 'trusted' : 'synthetic';
          dialog.close();
        };
        document.querySelector('#route-control').onclick = () => {
          history.pushState({}, '', '/unexpected-review');
          document.querySelector('#route-gate').showModal();
        };
        document.querySelector('#primary-top').onclick = event => {
          const result = document.querySelector('#top-result');
          result.textContent = event.isTrusted ? 'Trusted top click' : 'Synthetic top click';
          result.dataset.clicks = String(Number(result.dataset.clicks || 0) + 1);
        };
      </script>`);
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
    const topFrame = snapshot.frames.find(frame => frame.top);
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
    await page.executeJavaScript(`(() => { const cover = document.querySelector('#cover');
      cover.style.transform = 'translateX(0)'; return cover.getBoundingClientRect().left; })()`);
    action = await browser.act({ type: 'click', ref: button.ref, revision: snapshot.revision });
    assert.equal(action.ok, false, JSON.stringify(action));
    assert.equal(action.code, 'not_actionable', JSON.stringify(action));
    timing('movingCssCover', action);
    const afterCover = await browser.extract({ frameId: child.frameId, selector: '#status', fields: { status: { type: 'text' } } });
    assert.deepEqual(afterCover.rows, [{ status: 'Trusted frame input' }]);

    await page.executeJavaScript(`document.querySelector('#cover').remove(); window.scrollBy(0, 60)`);
    snapshot = await browser.observe();
    action = await browser.act({ type: 'click', ref: button.ref, revision: snapshot.revision,
      waitFor: { text: 'Trusted remote click', timeoutMs: 1000 } });
    assert.equal(action.verified, true, JSON.stringify(action));
    timing('clickAfterParentScroll', action);
    action = await browser.act({ type: 'scroll', frameId: child.frameId, direction: 'down', amount: 160 });
    assert.equal(action.verified, true, JSON.stringify(action));

    await page.executeJavaScript(`window.scrollTo(0, 0); document.querySelector('#safety-gate').show()`);
    snapshot = await browser.observe({ scope: 'all' });
    const covered = snapshot.elements.find(item => item.name === 'Top control');
    assert.ok(covered, JSON.stringify(snapshot));
    action = await browser.act({ type: 'click', ref: covered.ref, revision: snapshot.revision });
    assert.equal(action.ok, false, JSON.stringify(action));
    assert.equal(action.code, 'not_actionable', JSON.stringify(action));
    assert.equal(action.blocker?.kind, 'dialog', JSON.stringify(action));
    assert.equal(action.blocker?.name, 'Review notice', JSON.stringify(action));
    assert.equal(action.blocker?.frameId, topFrame.frameId, JSON.stringify(action));
    const dismiss = action.blocker.actions?.find(item => item.role === 'button' && item.name === 'Dismiss notice');
    assert.ok(dismiss?.ref, JSON.stringify(action));
    timing('namedDialogBlocked', action);
    const blockedTop = await browser.extract({ selector: '#top-result', fields: { status: { type: 'text' },
      clicks: { type: 'attribute', attribute: 'data-clicks' } } });
    assert.deepEqual(blockedTop.rows, [{ status: 'Top control pending', clicks: null }]);
    action = await browser.act({ type: 'click', ref: dismiss.ref, revision: action.snapshot?.revision || snapshot.revision,
      waitFor: { selector: '#safety-gate', state: 'hidden' } });
    assert.equal(action.verified, true, JSON.stringify(action));
    timing('dialogDismiss', action);
    await page.executeJavaScript("document.querySelector('#safety-gate').show()");
    snapshot = await browser.observe({ scope: 'all' });
    const review = snapshot.dialogs?.find(item => item.name === 'Review notice');
    const dismissAgain = review?.actions?.find(item => item.name === 'Dismiss notice');
    assert.ok(dismissAgain, JSON.stringify(snapshot));
    action = await browser.act({ type: 'click', ref: dismissAgain.ref, revision: snapshot.revision,
      waitFor: { text: 'Review notice', timeoutMs: 5000 } });
    assert.equal(action.ok, true, JSON.stringify(action));
    assert.equal(action.verified, false, JSON.stringify(action));
    assert.equal(action.dialogClosed?.name, 'Review notice', JSON.stringify(action));
    timing('dismissWithOldTitleAsExpectation', action);
    snapshot = await browser.observe({ scope: 'all' });
    const unblocked = snapshot.elements.find(item => item.name === 'Top control');
    action = await browser.act({ type: 'click', ref: unblocked.ref, revision: snapshot.revision,
      waitFor: { text: 'Trusted top click', timeoutMs: 1000 } });
    assert.equal(action.verified, true, JSON.stringify(action));
    timing('retryAfterDialog', action);
    const retriedTop = await browser.extract({ selector: '#top-result', fields: { status: { type: 'text' },
      clicks: { type: 'attribute', attribute: 'data-clicks' } } });
    assert.deepEqual(retriedTop.rows, [{ status: 'Trusted top click', clicks: '1' }]);

    await page.executeJavaScript("document.querySelector('#decoy-gate').show()");
    const preRoute = await browser.observe({ scope: 'all' });
    const routeControl = preRoute.elements.find(item => item.name === 'Open route');
    const preRouteTop = preRoute.elements.find(item => item.name === 'Top control');
    const sameNamedDecoy = preRoute.dialogs?.find(item => item.name === 'Unrelated notice')?.actions?.find(item => item.name === 'Dismiss notice');
    assert.ok(routeControl && preRouteTop && sameNamedDecoy, JSON.stringify(preRoute));
    action = await browser.act({ type: 'click', ref: routeControl.ref, revision: preRoute.revision,
      waitFor: { url: '/expected-review', timeoutMs: 150 } });
    assert.equal(action.ok, true, JSON.stringify(action));
    assert.equal(action.verified, false, JSON.stringify(action));
    assert.equal(action.blocker?.kind, 'dialog', JSON.stringify(action));
    assert.equal(action.blocker?.name, 'Unexpected route review');
    assert.ok(action.blocker.actions.some(item => item.name === 'Dismiss notice'));
    assert.match(action.snapshot?.url || '', /\/unexpected-review$/u);
    assert.equal(await page.executeJavaScript("document.querySelector('#route-gate').matches(':modal')"), true);
    timing('unexpectedRouteWithModal', action);

    action = await browser.act({ type: 'click', ref: preRouteTop.ref, revision: preRoute.revision });
    assert.equal(action.code, 'stale_ref', JSON.stringify(action));
    const routeDialog = action.snapshot?.dialogs?.find(item => item.name === 'Unexpected route review');
    const dismissRoute = routeDialog?.actions?.find(item => item.role === 'button' && item.name === 'Dismiss notice');
    assert.ok(dismissRoute?.ref && dismissRoute.ref !== sameNamedDecoy.ref, JSON.stringify(action));
    timing('topLayerStaleRef', action);
    action = await browser.act({ type: 'click', ref: dismissRoute.ref, revision: action.snapshot.revision,
      waitFor: { selector: '#route-gate', state: 'hidden' } });
    assert.equal(action.verified, true, JSON.stringify(action));
    timing('topLayerExactDismiss', action);
    const dialogReceipts = await browser.extract({ selector: '#decoy-gate,#route-gate', fields: {
      dialog: { type: 'attribute', attribute: 'id' }, clicks: { type: 'attribute', attribute: 'data-clicks' },
      trust: { type: 'attribute', attribute: 'data-trust' } } });
    assert.deepEqual(dialogReceipts.rows, [
      { dialog: 'decoy-gate', clicks: null, trust: null },
      { dialog: 'route-gate', clicks: '1', trust: 'trusted' },
    ]);
    const topAfterModal = await browser.extract({ selector: '#top-result', fields: {
      clicks: { type: 'attribute', attribute: 'data-clicks' } } });
    assert.deepEqual(topAfterModal.rows, [{ clicks: '1' }]);
    await page.executeJavaScript("document.querySelector('#decoy-gate').close(); history.replaceState({}, '', '/main')");

    const originalFrame = child.frameId;
    await page.executeJavaScript(`(async () => {
      const original = document.querySelector('#primary-child');
      const add = (variant, left) => {
        const replacement = original.cloneNode(false);
        replacement.id = variant;
        replacement.style.left = left + 'px';
        const loaded = new Promise(resolve => replacement.addEventListener('load', resolve, { once: true }));
        const url = new URL(original.src);
        url.searchParams.set('variant', variant);
        replacement.src = url.href;
        return { replacement, loaded };
      };
      const next = add('replacement', 55), decoy = add('decoy', 505);
      original.replaceWith(next.replacement);
      document.body.append(decoy.replacement);
      await Promise.all([next.loaded, decoy.loaded]);
    })()`);
    snapshot = await browser.observe({ scope: 'all' });
    assert.ok(!snapshot.elements.some(item => item.ref === button.ref));
    const duplicate = snapshot.elements.filter(item => item.name === 'Cross-site control');
    assert.equal(duplicate.length, 2, JSON.stringify(snapshot));
    assert.ok(duplicate.every(item => item.frameId && item.frameId !== originalFrame));
    const variants = await Promise.all(duplicate.map(async item => ({ item,
      value: (await browser.extract({ frameId: item.frameId, selector: '#variant', fields: { variant: { type: 'text' } } })).rows[0].variant })));
    const replacement = variants.find(entry => entry.value === 'replacement')?.item;
    const decoy = variants.find(entry => entry.value === 'decoy')?.item;
    assert.ok(replacement && decoy && replacement.frameId !== decoy.frameId, JSON.stringify(variants));
    action = await browser.act({ type: 'click', ref: button.ref, revision: snapshot.revision });
    assert.equal(action.code, 'stale_ref');
    timing('replacedFrameOldRef', action);
    action = await browser.act({ type: 'click', ref: replacement.ref, revision: snapshot.revision,
      waitFor: { text: 'Trusted remote click', timeoutMs: 1000 } });
    assert.equal(action.verified, true, JSON.stringify(action));
    timing('deepFrameReplacementClick', action);
    const untouchedDecoy = await browser.extract({ frameId: decoy.frameId, selector: '#status', fields: { text: { type: 'text' } } });
    assert.deepEqual(untouchedDecoy.rows, [{ text: 'Awaiting input' }]);
    await page.executeJavaScript(`(() => {
      for (const name of ['Sponsored content', 'Checkout authentication']) {
        const frame = document.createElement('iframe');
        frame.name = name;
        frame.srcdoc = '<p>Frame fixture</p>';
        document.body.append(frame);
      }
    })()`);
    snapshot = await browser.observe({ scope: 'all' });
    const sponsored = snapshot.frames.find(frame => frame.name === 'Sponsored content');
    const checkout = snapshot.frames.find(frame => frame.name === 'Checkout authentication');
    assert.deepEqual(sponsored?.resource, { kind: 'ad-like', confidence: 'medium', evidence: ['ad_disclosure'] });
    assert.ok(checkout);
    assert.equal(checkout.resource, undefined);
    console.log(JSON.stringify({ source: snapshot.source, scopedReading: true, trustedClick: true, trustedFill: true,
      overlayRejected: true, namedDialogEvidence: true, dialogRetryExactlyOnce: true, scrollVerified: true,
      afterNavigationGuard: true, dynamicDuplicateUntouched: true, replacementDomDepth: 180,
      unexpectedRouteReported: true, topLayerDialogScopedAndDismissed: true,
      labelledAdDistinguishedFromCheckout: true, remoteCrop: 'explicitly_scoped', timingsMs: timings }));
  } finally {
    view.destroy();
    server.close();
  }
}

app.whenReady().then(acceptance).then(() => app.exit(0), error => {
  console.error(error.stack || error);
  app.exit(1);
});
