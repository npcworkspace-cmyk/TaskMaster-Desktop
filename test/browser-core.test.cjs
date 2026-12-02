'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BrowserEngine } = require('../src/browser.cjs');

function ax(id, role, name, parent, options = {}) {
  const node = { nodeId: String(id), role: { value: role }, name: { value: name }, backendDOMNodeId: id, ...options };
  if (parent) node.parentId = String(parent);
  return node;
}

function fixture({ compact = false, scale = 1, nativeScene = false, nativeTopology = false } = {}) {
  const state = { loaderId: 'doc-a', calls: [], sceneRequests: [], nodes: [
    ax(1, 'RootWebArea', 'Fixture'),
    ax(2, 'row', '', 1, { childIds: ['3', '4'] }),
    ax(3, 'cell', 'Order A-100', 2),
    ax(4, 'button', 'Details', 2),
    ax(5, 'textbox', 'Password', 1, { value: { value: 'should-not-be-in-snapshot' } }),
    ax(6, 'heading', 'Below the fold', 1),
  ] };
  const debuggerApi = {
    isAttached: () => true,
    async sendCommand(method, params, sessionId) {
      state.calls.push(method);
      switch (method) {
        case 'Page.getFrameTree': return { frameTree: state.frameTree?.(sessionId) || { frame: { id: 'frame-a', loaderId: state.loaderId } } };
        case 'Accessibility.getTaskmasterScene':
          state.sceneRequests.push([sessionId, params.sinceRevision]);
          if (!state.sceneReply) throw new Error("'Accessibility.getTaskmasterScene' wasn't found");
          return structuredClone(state.sceneReply(params, sessionId));
        case 'Accessibility.getCompactAXTree':
          if (!compact) throw new Error("'Accessibility.getCompactAXTree' wasn't found");
          if (nativeScene) {
            assert.equal(params.includeVisualEvidence, true);
            return { nodes: structuredClone(state.nodes).map(node => ({ ...node, childIds: [] })),
              visualEvidenceAvailable: true, visualEvidenceTruncated: Boolean(state.sceneTruncated) };
          }
          return { nodes: structuredClone(state.nodes).map((node) => ({ ...node, childIds: [] })), truncated: true };
        case 'Accessibility.getFullAXTree': {
          const nodes = structuredClone(state.nodes);
          state.afterAX?.();
          return { nodes };
        }
        case 'DOM.scrollIntoViewIfNeeded': return {};
        case 'DOM.validateTaskmasterTarget': return state.validateHit(params);
        case 'DOMSnapshot.captureSnapshot': return { strings: ['frame-a', 'type', 'password'], documents: [{
          frameId: 0,
          nodes: { backendNodeId: [4, 5, 6, 40], attributes: [[], [1, 2], [], []] },
          layout: { nodeIndex: [0, 1, 2, 3], bounds: [[0, 0, 50, 20], [80, 0, 50, 20], [0, 2000, 50, 20], [120, 0, 30, 30]]
            .map(rect => rect.map(value => value * scale)) },
        }] };
        case 'Page.getLayoutMetrics': return {
          cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 160, clientHeight: 90 },
          visualViewport: { pageX: 0, pageY: 0, clientWidth: 160 * scale, clientHeight: 90 * scale },
        };
        default: throw new Error(`Unexpected browser action ${method}`);
      }
    },
  };
  state.browser = new BrowserEngine({ id: 'test-engine', view: {
    webContents: { debugger: debuggerApi, getURL: () => 'http://localhost/example', getTitle: () => 'Fixture',
      ...(nativeTopology ? { getTaskmasterFrameTopology: () => JSON.stringify(state.frameLedger) } : {}),
      ...(nativeScene ? { getTaskmasterPageContent: () => { state.calls.push('APC fallback'); return null; } } : {}) },
  } });
  return state;
}

function rendererScene(revision, mode, nodes, other = {}) {
  return { revision, mode, nodes, visited: nodes.length, truncated: false, visualEvidenceAvailable: true, ...other };
}

function rendererNodes(nodes) {
  return nodes.map(node => ({ ...node, childIds: [] }));
}

function addVisualEvidence(nodes) {
  nodes[3].visualEvidence = { inViewport: true, password: false, hit: 'target', viewportBounds: { x: 0, y: 0, width: 50, height: 20 } };
  nodes[4].visualEvidence = { inViewport: true, password: true, hit: 'target', viewportBounds: { x: 80, y: 0, width: 50, height: 20 } };
}

function frameLedger(...children) {
  return { complete: true, frames: [{ frameId: 'frame-a', loaderId: 'doc-a' }, ...children] };
}

test('snapshots bind refs to current elements and return compact deltas without password values', async () => {
  const { browser, calls, nodes } = fixture();
  const first = await browser.observe();
  assert.equal(first.source, 'chromium-standard');
  assert.equal(first.mode, 'full');
  const details = first.elements.find((node) => node.name === 'Details');
  assert.equal(details.context, 'Order A-100');
  assert.ok(first.elements.find((node) => node.name === 'Password'));
  assert.doesNotMatch(JSON.stringify(first), /should-not-be-in-snapshot|Below the fold/);
  const again = await browser.observe({ since: first.cacheKey });
  assert.equal(again.mode, 'unchanged');
  assert.deepEqual(again.elements, []);
  assert.equal(calls.filter((name) => name === 'Accessibility.getCompactAXTree').length, 1);
  const measured = await browser.observe({ metrics: true });
  assert.equal(measured.metrics.axNodes, nodes.length);
  assert.equal(measured.metrics.geometryNodes, 3);
  assert.ok(measured.metrics.rawAxBytes > measured.metrics.payloadBytes);
  assert.equal(first.metrics, undefined);

  nodes[3].name.value = 'View details';
  const changed = await browser.observe({ since: again.cacheKey });
  assert.equal(changed.mode, 'delta');
  assert.deepEqual(changed.elements.map((node) => [node.ref, node.name]), [[details.ref, 'View details']]);
  assert.ok((await browser.observe({ scope: 'all' })).elements.find((node) => node.name === 'Below the fold'));
});

test('a fresh document prevents a prior ref from dispatching any action', async () => {
  const state = fixture();
  const before = await state.browser.observe();
  state.loaderId = 'doc-b';
  const stale = await state.browser.act({ type: 'click', ref: before.elements[0].ref, revision: before.revision });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'stale_ref');
  assert.equal(stale.snapshot.mode, 'full');
  assert.notEqual(stale.snapshot.elements[0].ref, before.elements[0].ref);
  assert.ok(!state.calls.some((name) => name.startsWith('Input.')));
});

test('native topology fences a replacing frame even when the CDP primary tree is unchanged', async () => {
  const state = fixture({ nativeTopology: true });
  const child = { frameId: 'remote', loaderId: 'old-child', parentFrameId: 'frame-a' };
  state.frameLedger = frameLedger(child);
  state.afterAX = () => {
    state.afterAX = undefined;
    state.frameLedger = frameLedger({ ...child, loaderId: 'new-child' });
    state.nodes[3].name.value = 'New generation';
  };
  const read = await state.browser.observe();
  assert.equal(state.calls.filter(method => method === 'Accessibility.getFullAXTree').length, 2);
  assert.equal(read.elements.find(node => node.role === 'button').name, 'New generation');
  assert.equal(read.truncated, true, 'Unmapped authoritative child must be accounted for.');
});

test('native topology rejects a wrong initial CDP child generation and falls back for incomplete ledgers', async () => {
  const state = fixture({ nativeTopology: true });
  state.frameLedger = frameLedger({ frameId: 'inline', loaderId: 'new', parentFrameId: 'frame-a' });
  state.frameTree = () => ({ frame: { id: 'frame-a', loaderId: 'doc-a' }, childFrames: [
    { frame: { id: 'inline', loaderId: 'old', parentId: 'frame-a' } },
  ] });
  await assert.rejects(state.browser.observe(), { code: 'page_changed' });
  assert.ok(!state.calls.includes('Accessibility.getFullAXTree'));

  state.frameLedger.complete = false;
  const read = await state.browser.observe({ frameId: 'inline' });
  assert.equal(read.elements.find(node => node.role === 'button').frameId, 'inline');
  await state.browser.checkTargetDocument({ document: 'root:inline:old', frameId: 'inline' });
  await assert.rejects(state.browser.checkTargetDocument({ document: 'root:inline:new', frameId: 'inline' }), { code: 'stale_ref' });
});

test('the current native topology cancels a click after hit proof and before input', async () => {
  const state = fixture({ compact: true, nativeScene: true, nativeTopology: true });
  state.frameLedger = frameLedger();
  addVisualEvidence(state.nodes);
  const { browser, calls } = state;
  browser.withNode = (_target, run) => run(async () => ({ x: 15, y: 10 }));
  state.validateHit = params => {
    assert.deepEqual(params, { backendDOMNodeId: 4, frameId: 'frame-a', loaderId: 'doc-a', x: 15, y: 10 });
    state.frameLedger.frames[0].loaderId = 'replacement';
    return { ready: true };
  };
  const first = await browser.observe();
  const target = first.elements.find(node => node.role === 'button');
  const clicked = await browser.act({ type: 'click', ref: target.ref, revision: first.revision });
  assert.ok(calls.includes('DOM.validateTaskmasterTarget'));
  assert.equal(clicked.code, 'stale_ref');
  assert.ok(!calls.some(method => method.startsWith('Input.')));
});

test('the native topology and CDP both guard a routed frame before input', async () => {
  const state = fixture({ nativeTopology: true });
  const target = { document: 'remote-session:remote:child', sessionId: 'remote-session', frameId: 'remote' };
  const primary = { document: 'root:frame-a:doc-a', frameId: 'frame-a' };
  state.browser.frameSessions.sessions.set(target.sessionId, {});
  state.frameLedger = frameLedger({ frameId: 'remote', loaderId: 'child', parentFrameId: 'frame-a' });
  state.frameTree = (sessionId) => {
    assert.equal(sessionId, target.sessionId);
    return { frame: { id: 'remote', loaderId: 'child' } };
  };
  await state.browser.checkTargetDocument(primary);
  assert.ok(!state.calls.includes('Page.getFrameTree'));
  await state.browser.checkTargetDocument(target);
  assert.equal(state.calls.filter(method => method === 'Page.getFrameTree').length, 1);

  state.frameTree = () => {
    state.frameLedger = frameLedger();
    return { frame: { id: 'remote', loaderId: 'child' } };
  };
  await assert.rejects(state.browser.checkTargetDocument(target), { code: 'stale_ref' });
  const cdpReads = state.calls.length;
  await assert.rejects(state.browser.checkTargetDocument(target), { code: 'stale_ref' });
  assert.equal(state.calls.length, cdpReads, 'An authoritative missing frame should fail before the routing read.');
});

test('visible snapshots keep controls on a high-DPI viewport', async () => {
  const { browser } = fixture({ scale: 2 });
  const snapshot = await browser.observe();
  assert.equal(snapshot.elements.find(element => element.name === 'Password')?.inView, true);
  assert.ok(!snapshot.elements.some(element => element.name === 'Below the fold'));
});

test('patched protocol retains row context and communicates a traversal limit', async () => {
  const state = fixture({ compact: true });
  const snapshot = await state.browser.observe();
  assert.equal(snapshot.source, 'chromium-compact');
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.elements.find((node) => node.name === 'Details').context, 'Order A-100');
  assert.ok(!state.calls.includes('Accessibility.getFullAXTree'));
});

test('a complete renderer scene supplies semantics, layout, and changing hit evidence without a second geometry read', async () => {
  const { browser, nodes, calls } = fixture({ compact: true, nativeScene: true });
  addVisualEvidence(nodes);
  const first = await browser.observe();
  const details = first.elements.find(node => node.name === 'Details');
  assert.equal(first.source, 'chromium-scene');
  assert.equal(first.visualSpace, 'renderer-css-viewport');
  assert.equal(details.context, 'Order A-100');
  assert.deepEqual(details.visual, { viewportBounds: { x: 0, y: 0, width: 50, height: 20 }, centerHit: 'target' });
  assert.doesNotMatch(JSON.stringify(first), /should-not-be-in-snapshot/);
  assert.ok(!calls.includes('APC fallback') && !calls.includes('DOMSnapshot.captureSnapshot'));

  const watching = browser.wait({ condition: { sceneChanged: true }, since: first.cacheKey, timeoutMs: 400 });
  const mutation = setTimeout(() => {
    nodes[3].visualEvidence.hit = 'occluded';
    browser.signals.changed();
  }, 25);
  const result = await watching.finally(() => clearTimeout(mutation));
  assert.equal(result.verified, true);
  const next = result.snapshot;
  assert.equal(next.mode, 'delta');
  assert.deepEqual(next.elements.map(node => [node.ref, node.visual?.centerHit]), [[details.ref, 'occluded']]);
  assert.equal(calls.filter(method => method === 'Accessibility.getTaskmasterScene').length, 1);
});

test('revisioned renderer scenes rebuild AX context, measure deltas, and retain canonical order', async () => {
  const state = fixture({ compact: true, nativeScene: true });
  const { browser, calls, nodes, sceneRequests } = state;
  addVisualEvidence(nodes);
  let reply = rendererScene('native-1', 'full', rendererNodes(nodes));
  state.sceneReply = () => reply;

  const first = await browser.observe({ scope: 'all', metrics: true });
  assert.equal(first.source, 'chromium-scene');
  assert.notEqual(first.revision, 'native-1');
  const details = first.elements.find(node => node.name === 'Details');
  assert.equal(details.context, 'Order A-100');
  assert.doesNotMatch(JSON.stringify(first), /should-not-be-in-snapshot/);

  reply = rendererScene('native-1', 'unchanged', []);
  const same = await browser.observe({ scope: 'all', since: first.cacheKey, metrics: true });
  assert.equal(same.revision, first.revision);
  assert.equal(same.mode, 'unchanged');
  assert.equal(same.metrics.axNodes, nodes.length);
  assert.ok(same.metrics.rawAxBytes < first.metrics.rawAxBytes);

  nodes[3].name.value = 'View details';
  nodes[3].visualEvidence.hit = 'occluded';
  reply = rendererScene('native-2', 'delta', rendererNodes([nodes[3]]));
  const next = await browser.observe({ scope: 'all', since: same.cacheKey });
  assert.equal(next.mode, 'delta');
  assert.deepEqual(next.elements.map(({ ref, name, context, visual }) => [ref, name, context, visual.centerHit]),
    [[details.ref, 'View details', 'Order A-100', 'occluded']]);

  reply = rendererScene('native-3', 'delta', [], { nodeOrder: ['1', '6', '2', '3', '4', '5'] });
  const reordered = await browser.observe({ scope: 'all', since: next.cacheKey });
  assert.equal(reordered.mode, 'full');
  assert.deepEqual(reordered.elements.map(node => node.ref), [first.elements[2].ref, details.ref, first.elements[1].ref]);
  assert.deepEqual(reordered.removed, []);

  const added = ax(8, 'heading', 'New first heading', 1);
  reply = rendererScene('native-4', 'delta', [added], {
    removedNodeIds: ['6'], nodeOrder: ['1', '8', '2', '3', '4', '5'],
  });
  const ordered = await browser.observe({ scope: 'all', since: reordered.cacheKey });
  assert.equal(ordered.mode, 'full');
  assert.deepEqual(ordered.elements.map(node => node.name), ['New first heading', 'View details', 'Password']);

  reply = rendererScene('native-5', 'delta', [ax(9, 'heading', 'New last heading', 1)], {
    nodeOrder: ['1', '8', '2', '3', '4', '5', '9'],
  });
  const appended = await browser.observe({ scope: 'all', since: ordered.cacheKey });
  assert.equal(appended.mode, 'delta');
  assert.deepEqual(appended.elements.map(node => node.name), ['New last heading']);
  assert.deepEqual(appended.removed, []);
  assert.deepEqual(sceneRequests, [[undefined, undefined], [undefined, 'native-1'],
    [undefined, 'native-1'], [undefined, 'native-2'], [undefined, 'native-3'], [undefined, 'native-4']]);
  assert.ok(!calls.includes('Accessibility.getCompactAXTree') && !calls.includes('DOMSnapshot.captureSnapshot'));
});

test('pending, rejected, and outgoing renderer scenes never authorize stale input', async () => {
  const state = fixture({ compact: true, nativeScene: true });
  const { browser, calls, nodes, sceneRequests } = state;
  addVisualEvidence(nodes);
  let reply = rendererScene('native-1', 'full', rendererNodes(nodes));
  state.sceneReply = () => reply;
  const first = await browser.observe();

  nodes[3].name.value = 'Fresh target';
  reply = rendererScene('native-1', 'unchanged', [], { refreshPending: true });
  const fresh = await browser.observe();
  assert.ok(fresh.elements.some(node => node.name === 'Fresh target'));
  assert.equal(calls.filter(method => method === 'Accessibility.getCompactAXTree').length, 1);
  const action = await browser.act({ type: 'click', ref: first.elements[0].ref, revision: first.revision });
  assert.equal(action.code, 'stale_ref');
  assert.equal(sceneRequests.length, 2);
  assert.ok(!calls.some(method => method.startsWith('Input.')));

  const full = rendererScene('native-2', 'full', rendererNodes(nodes));
  state.sceneReply = ({ sinceRevision }) => sinceRevision
    ? rendererScene('native-2', 'delta', [], { removedNodeIds: ['missing'] }) : full;
  const recovered = await browser.observe();
  assert.deepEqual(recovered.elements, fresh.elements);
  assert.deepEqual(sceneRequests.slice(-2), [[undefined, 'native-1'], [undefined, undefined]]);

  state.loaderId = 'doc-b';
  const afterNavigation = await browser.observe();
  assert.deepEqual(sceneRequests.at(-1), [undefined, undefined]);
  assert.notEqual(afterNavigation.elements[0].ref, recovered.elements[0].ref);
});

test('a capped renderer scene falls back to the same projection used by fresh action validation', async () => {
  const state = fixture({ compact: true, nativeScene: true });
  const { browser, calls, nodes } = state;
  addVisualEvidence(nodes);
  nodes.push(ax(7, 'status', 'Pending', 1));
  state.sceneReply = () => rendererScene('capped', 'full', [nodes[0]], { truncated: true });
  const read = await browser.observe();
  assert.equal(read.truncated, false);
  assert.ok(read.elements.some(node => node.name === 'Pending'));

  browser.click = async () => { nodes[6].name.value = 'Confirmed'; };
  const clicked = await browser.act({ type: 'click', ref: read.elements.find(node => node.name === 'Details').ref,
    revision: read.revision, waitFor: { text: 'Confirmed' } });
  assert.equal(clicked.verified, true, JSON.stringify(clicked));
  assert.equal(calls.filter(method => method === 'Accessibility.getTaskmasterScene').length, 1);
  assert.equal(calls.filter(method => method === 'Accessibility.getCompactAXTree').length, 3);
});

test('native scene baselines are independent for inspected renderer roots', async () => {
  const state = fixture({ compact: true, nativeScene: true });
  const { browser, calls, nodes, sceneRequests } = state;
  addVisualEvidence(nodes);
  const roots = [
    { id: 'top', rootFrameId: 'top', loaderId: 'top-doc' },
    { id: 'inline', rootFrameId: 'top', parentId: 'top', loaderId: 'inline-doc' },
    { id: 'remote', rootFrameId: 'remote', parentId: 'top', loaderId: 'remote-doc', sessionId: 'oopif' },
  ];
  browser.frameSessions.read = async () => ({ frames: roots });
  state.sceneReply = ({ sinceRevision }, sessionId) => sinceRevision
    ? rendererScene(sinceRevision, 'unchanged', [])
    : rendererScene(sessionId ? 'remote-1' : 'top-1', 'full', rendererNodes(nodes));
  const first = await browser.observe({ scope: 'all' });
  const found = await browser.find({ query: 'Details', role: 'button', frameId: 'remote' });
  assert.equal(found.elements[0].ref, first.elements.find(node => node.name === 'Details' && node.frameId === 'remote').ref);
  assert.deepEqual(sceneRequests, [[undefined, undefined], ['oopif', undefined], [undefined, 'top-1'], ['oopif', 'remote-1']]);
  assert.equal(calls.filter(method => method === 'Accessibility.getCompactAXTree').length, 2);
});

test('the renderer budget triggers the existing geometry fallback', async () => {
  const state = fixture({ compact: true, nativeScene: true });
  state.sceneTruncated = true;
  const snapshot = await state.browser.observe();
  assert.equal(snapshot.source, 'chromium-compact');
  assert.ok(state.calls.includes('APC fallback') && state.calls.includes('DOMSnapshot.captureSnapshot'));
  assert.doesNotMatch(JSON.stringify(snapshot), /should-not-be-in-snapshot/);
});

test('a status that was already visible does not verify another click', async () => {
  const { browser, nodes } = fixture();
  nodes.push(ax(7, 'status', 'Completed', 1));
  const before = await browser.observe();
  browser.click = async () => false;
  const response = await browser.act({ type: 'click', ref: before.elements[0].ref, revision: before.revision,
    waitFor: { text: 'Completed', timeoutMs: 100 } });
  assert.equal(response.ok, true);
  assert.equal(response.verified, false);
  assert.match(response.feedback, /already present/);
});

test('the explicit selector condition is read once for each before and after snapshot', async () => {
  const { browser } = fixture();
  const before = await browser.observe();
  const target = before.elements.find(element => element.role === 'button');
  let clicked = false;
  let selectorChecks = 0;
  browser.click = async () => { clicked = true; return false; };
  browser.selectorMatches = async () => { selectorChecks += 1; return clicked; };
  const result = await browser.act({ type: 'click', ref: target.ref, revision: before.revision,
    waitFor: { selector: '#confirmed', state: 'visible', timeoutMs: 100 } });
  assert.equal(result.verified, true);
  assert.equal(selectorChecks, 2);
});

test('a requested download is verified from the matching browser view only', async () => {
  const { browser } = fixture();
  const session = new EventEmitter();
  browser.contents.session = session;
  const before = await browser.observe();
  browser.click = async () => {
    const other = new EventEmitter();
    other.getFilename = () => 'unrelated.csv';
    const report = new EventEmitter();
    report.getFilename = () => 'requested.csv';
    session.emit('will-download', {}, report, {});
    session.emit('will-download', {}, other, browser.contents);
    other.emit('done', {}, 'completed');
    session.emit('will-download', {}, report, browser.contents);
    report.emit('done', {}, 'completed');
    return false;
  };
  const response = await browser.act({ type: 'click', ref: before.elements[0].ref, revision: before.revision,
    waitFor: { download: 'requested.csv' } });
  assert.equal(response.verified, true);
  assert.deepEqual(response.download, { name: 'requested.csv', state: 'completed' });
  assert.equal(session.listenerCount('will-download'), 0);
});
