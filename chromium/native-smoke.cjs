'use strict';

const { strict: assert } = require('node:assert');
const { createServer } = require('node:http');
const { app, BrowserWindow } = require('electron');

if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('no-proxy-server');

async function verifyVisualEvidence(page, cdp, expected) {
  const options = { frameId: expected.frameId, roles: ['button'], maxNodes: 12, maxVisited: 512 };
  const read = (includeVisualEvidence) => cdp.sendCommand('Accessibility.getCompactAXTree', { ...options, includeVisualEvidence });
  const target = (projection) => {
    const node = projection.nodes.find(({ backendDOMNodeId }) => backendDOMNodeId === expected.backendDOMNodeId);
    assert.ok(node, JSON.stringify(projection));
    assert.equal(node.name?.value, 'Primary target');
    assert.equal(node.role?.value, 'button');
    assert.equal(node.ignored, false);
    assert.ok(!projection.nodes.some(({ name }) => name?.value === 'Hidden AX decoy'));
    return node;
  };
  const withVisuals = async (hit, paintedId) => {
    const projection = await read(true);
    assert.equal(projection.visualEvidenceAvailable, true, JSON.stringify(projection));
    assert.notEqual(projection.visualEvidenceTruncated, true, JSON.stringify(projection));
    const node = target(projection);
    const evidence = node.visualEvidence;
    assert.equal(evidence?.hit, hit, JSON.stringify(node));
    assert.equal(evidence.inViewport, true, JSON.stringify(evidence));
    assert.equal(evidence.password, false, JSON.stringify(evidence));
    const { x, y, width, height } = evidence.viewportBounds;
    for (const part of [x, y, width, height]) assert.ok(Number.isFinite(part), JSON.stringify(evidence));
    assert.ok(width > 0 && height > 0, JSON.stringify(evidence));

    // This independent DOM oracle runs after the native read, so it cannot
    // preflush the layout or paint state that the projection was meant to see.
    const oracle = await page.executeJavaScript(`(() => {
      const { x, y, width, height } = document.querySelector('#choose').getBoundingClientRect();
      const receiver = document.elementFromPoint(x + width / 2, y + height / 2);
      return { x, y, width, height, receiver: receiver?.id };
    })()`);
    for (const [axis, projected] of Object.entries(evidence.viewportBounds)) {
      if (Object.hasOwn(oracle, axis)) assert.ok(Math.abs(projected - oracle[axis]) <= 1, JSON.stringify({ evidence, oracle }));
    }
    assert.equal(oracle.receiver, paintedId, JSON.stringify(oracle));
    assert.ok(Number.isSafeInteger(evidence.hitBackendDOMNodeId) && evidence.hitBackendDOMNodeId > 0, JSON.stringify(evidence));
    return evidence;
  };

  assert.equal(target(await read(false)).visualEvidence, undefined);
  const clear = await withVisuals('target', 'choose');
  assert.equal(clear.hitBackendDOMNodeId, expected.backendDOMNodeId);
  await page.executeJavaScript("document.querySelector('#paint-cover').style.transform = 'translateX(0)'");
  const covered = await withVisuals('occluded', 'paint-cover');
  assert.deepEqual(covered.viewportBounds, clear.viewportBounds);
  assert.notEqual(covered.hitBackendDOMNodeId, expected.backendDOMNodeId);
  const { root } = await cdp.sendCommand('DOM.getDocument', { depth: 0 });
  const { nodeId } = await cdp.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#paint-cover' });
  const { node: blocker } = await cdp.sendCommand('DOM.describeNode', { nodeId });
  assert.equal(covered.hitBackendDOMNodeId, blocker.backendNodeId);

  await page.executeJavaScript("document.querySelector('#paint-cover').style.pointerEvents = 'none'");
  const passThrough = await withVisuals('target', 'choose');
  assert.deepEqual(passThrough.viewportBounds, clear.viewportBounds);
  assert.equal(passThrough.hitBackendDOMNodeId, expected.backendDOMNodeId);

  await page.executeJavaScript(`(() => {
    document.querySelector('#paint-cover').style.pointerEvents = 'auto';
    document.querySelector('#choose').style.transform = 'translate(220px, 74px)';
  })()`);
  const moved = await withVisuals('target', 'choose');
  assert.ok(Math.abs(moved.viewportBounds.x - clear.viewportBounds.x - 220) <= 1, JSON.stringify({ clear, moved }));
  assert.ok(Math.abs(moved.viewportBounds.y - clear.viewportBounds.y - 74) <= 1, JSON.stringify({ clear, moved }));
  assert.equal(moved.hitBackendDOMNodeId, expected.backendDOMNodeId);
  await page.executeJavaScript(`(() => {
    document.querySelector('#paint-cover').remove();
    document.querySelector('#choose').style.transform = '';
  })()`);
  return { visible: clear.hit, covered: covered.hit, passThrough: passThrough.hit, moved: moved.hit,
    initialBounds: clear.viewportBounds, movedBounds: moved.viewportBounds, preservedSemantics: true };
}

async function acceptance() {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url === '/child') {
      response.end('<button aria-label="Cross-site target" onclick="this.disabled=true">Go</button>');
      return;
    }
    const { port } = server.address();
    response.end(`<!doctype html>
      <style>
        button { width:150px; height:32px }
        #choose { position:absolute; top:12px; left:10px; text-align:left; padding-left:8px }
        #paint-cover { position:fixed; z-index:500; top:8px; left:4px; width:166px; height:42px;
          background:#a19bff; transform:translateX(110vw) }
      </style>
      <button id="choose" aria-label="Primary target" onclick="this.disabled=true">Choose</button>
      <button hidden aria-label="Hidden AX decoy">Decoy</button>
      <div id="paint-cover" aria-hidden="true"></div>
      <main style="margin-top:60px">Crawler text from the same document</main>
      <iframe src="http://127.0.0.1:${port}/child" style="width:400px;height:140px"></iframe>
      <input type="password" aria-label="Private field" value="native-smoke-password-proof">`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = new BrowserWindow({ width: 900, height: 610, show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  try {
    const page = browser.webContents;
    assert.equal(process.versions.chrome, '156.0.8078.109');
    assert.equal(typeof page.getTaskmasterPageContent, 'function', 'A patched Electron executable is required.');
    await page.loadURL(`http://localhost:${server.address().port}/`);
    const read = async (options) => JSON.parse(await page.getTaskmasterPageContent(options));
    const content = await read({ limit: 24, visibleOnly: false, includeText: true });
    assert.equal(content.source, 'chromium-apc');
    assert.ok(content.documentToken && content.frameId);
    assert.doesNotMatch(JSON.stringify(content), /native-smoke-password-proof/);
    const target = content.elements.find((element) => element.name === 'Primary target');
    const child = content.elements.find((element) => element.name === 'Cross-site target');
    assert.ok(target?.candidate && target.bounds?.width > 0, JSON.stringify(content));
    assert.ok(child?.candidate && child.frameId !== target.frameId && child.documentToken !== target.documentToken, JSON.stringify(content));
    assert.ok(content.elements.some((element) => element.name.includes('Crawler text')));
    const limited = await read({ limit: 1, visibleOnly: false });
    assert.ok(limited.elements.length <= 1 && limited.truncated);

    const cdp = page.debugger;
    cdp.attach('1.3');
    const { frameTree } = await cdp.sendCommand('Page.getFrameTree');
    assert.equal(target.frameId, frameTree.frame.id);
    const args = { backendDOMNodeId: target.backendDOMNodeId, frameId: target.frameId, x: 30, y: 25 };
    const hit = await cdp.sendCommand('DOM.validateTaskmasterTarget', args);
    assert.equal(hit.ready, true, JSON.stringify(hit));
    const axLayoutPaint = await verifyVisualEvidence(page, cdp, target);
    await page.executeJavaScript(`(() => {
      const dialog = document.createElement('dialog');
      dialog.id = 'native-smoke-modal';
      dialog.style.cssText = 'position:fixed;inset:0 auto auto 0;margin:0;width:120px;height:100px';
      document.body.append(dialog);
      dialog.showModal();
    })()`);
    const covered = await cdp.sendCommand('DOM.validateTaskmasterTarget', args);
    assert.equal(covered.ready, false, JSON.stringify(covered));
    assert.equal(covered.blockerKind, 'dialog', JSON.stringify(covered));
    assert.equal(covered.blockerTopLayer, true, JSON.stringify(covered));
    assert.ok(covered.blockerTag);
    await page.executeJavaScript(`document.querySelector('#native-smoke-modal').close()`);
    await page.executeJavaScript(`document.querySelector('#choose').disabled=true`);
    const blocked = await cdp.sendCommand('DOM.validateTaskmasterTarget', args);
    assert.equal(blocked.reason, 'disabled_or_inert', JSON.stringify(blocked));
    const projected = await cdp.sendCommand('Accessibility.getCompactAXTree', {
      roles: ['button'], maxNodes: 1, maxVisited: 10,
    });
    assert.equal(projected.nodes.length, 1);
    assert.equal(projected.truncated, true);
    console.log(JSON.stringify({ source: content.source, crossSite: true, guardedInput: true,
      nativeAx: true, nativeTopLayer: true, axLayoutPaint, emitted: content.elements.length, visited: content.visited }));
  } finally {
    browser.destroy();
    server.close();
  }
}

app.whenReady().then(acceptance).then(() => app.exit(0), (error) => {
  console.error(error.stack || error);
  app.exit(1);
});
