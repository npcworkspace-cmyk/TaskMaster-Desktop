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

function waitForSceneChange(cdp, previous) {
  return new Promise((resolve, reject) => {
    const finish = (error, revision) => {
      clearTimeout(timeout);
      cdp.off('message', onMessage);
      if (error) reject(error);
      else resolve(revision);
    };
    const onMessage = (_event, method, params) => {
      if (method === 'Accessibility.taskmasterSceneChanged' && params.revision !== previous) {
        finish(null, params.revision);
      }
    };
    const timeout = setTimeout(() => finish(Error('Blink did not publish a scene change without polling')), 6000);
    cdp.on('message', onMessage);
  });
}

function verifyNamedSectionContext({ nodes }) {
  const sections = ['Inbound reports', 'Outbound reports'].map(label =>
    nodes.find(node => node.name?.value === label && node.role?.value === 'region'));
  assert.ok(sections.every(Boolean), 'named HTML sections retained as regions');
  const sameLabel = nodes.filter(node => node.name?.value === 'Open report' && node.role?.value === 'button');
  assert.equal(sameLabel.length, 2);
  assert.deepEqual(new Set(sameLabel.map(node => node.parentId)), new Set(sections.map(node => node.nodeId)));
  return sections[0];
}

async function verifyVisualBudget(page, cdp, frameId) {
  await page.executeJavaScript(`(() => {
    const group = document.createElement('div');
    group.id = 'visual-budget-fixture';
    for (let index = 0; index < 52; ++index) {
      const button = document.createElement('button');
      button.textContent = 'Budget control ' + index;
      group.append(button);
    }
    const status = document.createElement('div');
    status.id = 'dense-layout-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-label', 'Dense layout status');
    status.style.cssText = 'position:fixed;top:24px;left:32px;width:80px;height:25px';
    group.append(status);
    const password = document.createElement('input');
    password.type = 'password';
    password.value = 'dummy-native-smoke-secret';
    password.setAttribute('aria-label', 'Dense layout password');
    password.style.cssText = 'position:fixed;top:56px;left:32px';
    group.append(password);
    document.body.append(group);
  })()`);
  try {
    const options = { frameId, roles: ['button'], maxNodes: 96, maxVisited: 1024 };
    const compact = await cdp.sendCommand('Accessibility.getCompactAXTree', {
      ...options, includeVisualEvidence: true,
    });
    const retained = await cdp.sendCommand('Accessibility.getTaskmasterScene', options);
    for (const result of [compact, retained]) {
      assert.equal(result.truncated, false);
      assert.equal(result.visualEvidenceAvailable, true);
      assert.equal(result.visualEvidenceTruncated, true);
    }
    assert.equal(compact.nodes.filter(node => node.visualEvidence).length, 48);
    assert.deepEqual(retained.nodes.map(node => node.nodeId), compact.nodes.map(node => node.nodeId));
    assert.ok(retained.nodes.every(node => !node.visualEvidence));

    const layoutOptions = { ...options, roles: ['button', 'status', 'textbox'], includeLayoutEvidence: true };
    const dense = await cdp.sendCommand('Accessibility.getTaskmasterScene', layoutOptions);
    const fresh = await cdp.sendCommand('Accessibility.getCompactAXTree', { ...layoutOptions, includeVisualEvidence: true });
    const layoutOnly = await cdp.sendCommand('Accessibility.getCompactAXTree', layoutOptions);
    const geometry = ({ nodes }) => nodes.filter(node => node.layoutEvidence)
      .map(node => [node.backendDOMNodeId, node.layoutEvidence]);
    const stock = await cdp.sendCommand('DOMSnapshot.captureSnapshot', { computedStyles: [] });
    const { visualViewport } = await cdp.sendCommand('Page.getLayoutMetrics');
    const root = stock.documents[0];
    assert.equal(stock.strings[root.frameId], frameId);
    const stockVisibility = new Map(root.layout.bounds.map(([x, y, width, height], index) => [
      root.nodes.backendNodeId[root.layout.nodeIndex[index]],
      width > 0 && height > 0 && x - visualViewport.pageX + width > 0 &&
        y - visualViewport.pageY + height > 0 && x - visualViewport.pageX < visualViewport.clientWidth &&
        y - visualViewport.pageY < visualViewport.clientHeight,
    ]));
    assert.ok(geometry(dense).length >= 54);
    for (const result of [dense, fresh, layoutOnly]) {
      assert.equal(result.truncated, false);
      assert.equal(result.layoutEvidenceAvailable, true);
      assert.ok(result.nodes.every(node => !node.visualEvidence));
      assert.deepEqual(geometry(result), geometry(dense));
      for (const [id, evidence] of geometry(result)) assert.equal(evidence.inViewport, stockVisibility.get(id));
      const password = result.nodes.find(node => node.name?.value === 'Dense layout password');
      assert.deepEqual(password?.layoutEvidence, { inViewport: true, password: true });
      assert.equal(password.value, undefined);
      assert.doesNotMatch(JSON.stringify(result), /dummy-native-smoke-secret/);
    }
    assert.equal(dense.visualEvidenceTruncated, true);
    assert.equal(fresh.visualEvidenceTruncated, true);
    assert.equal(layoutOnly.visualEvidenceAvailable, undefined);

    const status = dense.nodes.find(node => node.name?.value === 'Dense layout status');
    assert.deepEqual(status?.layoutEvidence, { inViewport: true, password: false });
    const changed = waitForSceneChange(cdp, dense.revision);
    await page.executeJavaScript("document.querySelector('#dense-layout-status').style.top = '10000px'");
    const revision = await changed;
    const delta = await cdp.sendCommand('Accessibility.getTaskmasterScene', { ...layoutOptions, sinceRevision: dense.revision });
    assert.equal(delta.revision, revision);
    assert.equal(delta.mode, 'delta');
    assert.equal(delta.layoutEvidenceAvailable, true);
    assert.deepEqual(delta.nodes.find(node => node.nodeId === status.nodeId)?.layoutEvidence,
      { inViewport: false, password: false });
  } finally {
    await page.executeJavaScript("document.querySelector('#visual-budget-fixture').remove()");
  }
}

async function verifyRetainedScene(page, cdp, expected) {
  const options = { frameId: expected.frameId, roles: ['button', 'textbox', 'region'], maxNodes: 24, maxVisited: 512 };
  const read = (sinceRevision) => cdp.sendCommand('Accessibility.getTaskmasterScene', {
    ...options, ...(sinceRevision ? { sinceRevision } : {}),
  });
  await page.executeJavaScript(`(() => {
    const cover = document.createElement('div');
    cover.id = 'retained-scene-cover';
    cover.setAttribute('aria-hidden', 'true');
    cover.style.cssText = 'position:fixed;z-index:500;top:8px;left:4px;width:166px;height:42px;background:purple;transform:translateX(110vw)';
    document.body.append(cover);
  })()`);
  const initial = await read();
  assert.equal(initial.mode, 'full', JSON.stringify(initial));
  assert.ok(initial.revision);
  assert.equal(initial.visualEvidenceAvailable, true, JSON.stringify(initial));
  const target = initial.nodes.find(({ backendDOMNodeId }) => backendDOMNodeId === expected.backendDOMNodeId);
  const section = verifyNamedSectionContext(initial);
  assert.equal(target?.name?.value, 'Primary target');
  assert.equal(target.visualEvidence?.hit, 'target');
  assert.doesNotMatch(JSON.stringify(initial), /native-smoke-password-proof/);
  const unchanged = await read(initial.revision);
  assert.equal(unchanged.mode, 'unchanged');
  assert.deepEqual(unchanged.nodes, []);

  const [paintRevision] = await Promise.all([waitForSceneChange(cdp, initial.revision),
    page.executeJavaScript("document.querySelector('#retained-scene-cover').style.transform = 'translateX(0)'")]);
  const paintDelta = await read(initial.revision);
  assert.equal(paintDelta.mode, 'delta', JSON.stringify(paintDelta));
  assert.equal(paintDelta.revision, paintRevision);
  const covered = paintDelta.nodes.find(({ nodeId }) => nodeId === target.nodeId);
  assert.equal(covered?.name?.value, target.name.value);
  assert.equal(covered.visualEvidence?.hit, 'occluded');
  assert.deepEqual(covered.visualEvidence.viewportBounds, target.visualEvidence.viewportBounds);

  const [advanced] = await Promise.all([waitForSceneChange(cdp, paintDelta.revision), page.executeJavaScript(`(() => {
    const target = document.querySelector('#choose');
    target.setAttribute('aria-label', 'Renamed retained target');
    target.style.transform = 'translateX(200px)';
    document.querySelector('#inbound-reports').setAttribute('aria-label', 'Inbound reports updated');
    const added = document.createElement('button');
    added.id = 'retained-scene-added';
    added.textContent = 'New retained control';
    target.before(added);
  })()`)]);
  const delta = await read(paintDelta.revision);
  assert.equal(delta.mode, 'delta', JSON.stringify(delta));
  assert.equal(delta.revision, advanced);
  const changed = delta.nodes.find(({ nodeId }) => nodeId === target.nodeId);
  const changedSection = delta.nodes.find(({ nodeId }) => nodeId === section.nodeId);
  assert.equal(changedSection?.role?.value, 'region');
  assert.equal(changedSection?.name?.value, 'Inbound reports updated');
  assert.equal(changed?.name?.value, 'Renamed retained target');
  assert.ok(Math.abs(changed.visualEvidence.viewportBounds.x - target.visualEvidence.viewportBounds.x - 200) <= 1);
  const added = delta.nodes.find(({ name }) => name?.value === 'New retained control');
  assert.ok(added && delta.nodeOrder?.includes(added.nodeId), JSON.stringify(delta));
  assert.ok(delta.nodes.length < initial.nodes.length + 1);

  const [removedRevision] = await Promise.all([waitForSceneChange(cdp, delta.revision), page.executeJavaScript(`(() => {
    document.querySelector('#retained-scene-added').remove();
    document.querySelector('#retained-scene-cover').remove();
    const target = document.querySelector('#choose');
    target.setAttribute('aria-label', 'Primary target');
    target.style.transform = '';
    document.querySelector('#inbound-reports').setAttribute('aria-label', 'Inbound reports');
  })()`)]);
  const removal = await read(delta.revision);
  assert.equal(removal.mode, 'delta', JSON.stringify(removal));
  assert.equal(removal.revision, removedRevision);
  assert.ok(removal.removedNodeIds?.includes(added.nodeId), JSON.stringify(removal));
  assert.ok(!removal.nodeOrder?.includes(added.nodeId), JSON.stringify(removal));
  const resync = await read(initial.revision);
  assert.equal(resync.mode, 'full');
  assert.ok(!resync.nodes.some(({ nodeId }) => nodeId === added.nodeId));
  assert.doesNotMatch(JSON.stringify(resync), /native-smoke-password-proof/);
  return { options, revision: resync.revision, eventWithoutPolling: true, paintOnlyChange: true,
    unchanged: true, delta: true, namedSectionDelta: true, removal: true, staleBaselineResync: true };
}

async function acceptance() {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.url.split('?')[0] === '/child') {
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
      <input type="password" aria-label="Private field" value="native-smoke-password-proof">
      <section id="inbound-reports" aria-label="Inbound reports"><button>Open report</button></section>
      <section aria-label="Outbound reports"><button>Open report</button></section>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = new BrowserWindow({ width: 900, height: 610, show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  try {
    const page = browser.webContents;
    assert.equal(process.versions.chrome, '156.0.8078.109');
    assert.equal(typeof page.getTaskmasterPageContent, 'function', 'A patched Electron executable is required.');
    assert.equal(typeof page.getTaskmasterFrameTopology, 'function');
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
    const frameTopology = () => JSON.parse(page.getTaskmasterFrameTopology());
    const frameAt = (topology, frameId) => topology.frames.find(frame => frame.frameId === frameId);
    const beforeFrameNavigation = frameTopology();
    const mainFrame = frameAt(beforeFrameNavigation, target.frameId);
    const childFrame = frameAt(beforeFrameNavigation, child.frameId);
    assert.equal(beforeFrameNavigation.complete, true, JSON.stringify(beforeFrameNavigation));
    assert.equal(mainFrame.loaderId, frameTree.frame.loaderId);
    assert.equal(childFrame.parentFrameId, target.frameId);
    assert.ok(childFrame.loaderId && childFrame.loaderId !== mainFrame.loaderId);

    const args = { backendDOMNodeId: target.backendDOMNodeId, frameId: target.frameId,
      loaderId: mainFrame.loaderId, x: 30, y: 25 };
    const wrongDocument = await cdp.sendCommand('DOM.validateTaskmasterTarget', { ...args, loaderId: childFrame.loaderId });
    assert.equal(wrongDocument.ready, false, JSON.stringify(wrongDocument));
    assert.equal(wrongDocument.reason, 'stale_ref');
    const hit = await cdp.sendCommand('DOM.validateTaskmasterTarget', args);
    assert.equal(hit.ready, true, JSON.stringify(hit));
    const axLayoutPaint = await verifyVisualEvidence(page, cdp, target);
    const section = verifyNamedSectionContext(await cdp.sendCommand('Accessibility.getCompactAXTree', {
      frameId: target.frameId, roles: ['button', 'region'], maxNodes: 24, maxVisited: 512,
    }));
    const rawAlias = await cdp.sendCommand('Accessibility.getCompactAXTree', {
      frameId: target.frameId, roles: ['section'], maxNodes: 24, maxVisited: 512,
    });
    assert.ok(rawAlias.nodes.some(node => node.nodeId === section.nodeId && node.role?.value === 'region'), JSON.stringify(rawAlias));
    await verifyVisualBudget(page, cdp, target.frameId);
    const { options: sceneOptions, revision: sceneRevision, ...retainedScene } = await verifyRetainedScene(page, cdp, target);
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

    const childDestination = `http://127.0.0.1:${server.address().port}/child?frame-only-navigation`;
    await page.executeJavaScript(`new Promise((resolve, reject) => {
      const frame = document.querySelector('iframe');
      const timeout = setTimeout(() => reject(Error('Child frame did not load')), 6000);
      frame.addEventListener('load', () => { clearTimeout(timeout); resolve(true); }, { once: true });
      frame.src = ${JSON.stringify(childDestination)};
    })`);
    const afterFrameNavigation = frameTopology();
    assert.equal(afterFrameNavigation.complete, true, JSON.stringify(afterFrameNavigation));
    assert.deepEqual(frameAt(afterFrameNavigation, target.frameId), mainFrame);
    const reloadedChild = frameAt(afterFrameNavigation, child.frameId);
    assert.equal(reloadedChild.parentFrameId, target.frameId);
    assert.notEqual(reloadedChild.loaderId, childFrame.loaderId);

    await page.loadURL(`http://localhost:${server.address().port}/?retained-scene-navigation`);
    const afterNavigation = await cdp.sendCommand('Accessibility.getTaskmasterScene', { ...sceneOptions, sinceRevision: sceneRevision });
    assert.equal(afterNavigation.mode, 'full', JSON.stringify(afterNavigation));
    assert.notEqual(afterNavigation.revision, sceneRevision);
    retainedScene.navigationReset = true;
    console.log(JSON.stringify({ source: content.source, crossSite: true, guardedInput: true,
      nativeAx: true, nativeTopLayer: true, namedSectionContext: true, denseSceneBudget: true, denseLayoutParity: true,
      axLayoutPaint, retainedScene, frameDocumentGuard: true,
      emitted: content.elements.length, visited: content.visited }));
  } finally {
    browser.destroy();
    server.close();
  }
}

app.whenReady().then(acceptance).then(() => app.exit(0), (error) => {
  console.error(error.stack || error);
  app.exit(1);
});
