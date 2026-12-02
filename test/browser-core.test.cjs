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

function fixture({ compact = false, scale = 1, nativeScene = false } = {}) {
  const state = { loaderId: 'doc-a', calls: [], nodes: [
    ax(1, 'RootWebArea', 'Fixture'),
    ax(2, 'row', '', 1, { childIds: ['3', '4'] }),
    ax(3, 'cell', 'Order A-100', 2),
    ax(4, 'button', 'Details', 2),
    ax(5, 'textbox', 'Password', 1, { value: { value: 'should-not-be-in-snapshot' } }),
    ax(6, 'heading', 'Below the fold', 1),
  ] };
  const debuggerApi = {
    isAttached: () => true,
    async sendCommand(method, params) {
      state.calls.push(method);
      switch (method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'frame-a', loaderId: state.loaderId } } };
        case 'Accessibility.getCompactAXTree':
          if (!compact) throw new Error("'Accessibility.getCompactAXTree' wasn't found");
          if (nativeScene) {
            assert.equal(params.includeVisualEvidence, true);
            return { nodes: structuredClone(state.nodes).map(node => ({ ...node, childIds: [] })),
              visualEvidenceAvailable: true, visualEvidenceTruncated: Boolean(state.sceneTruncated) };
          }
          return { nodes: structuredClone(state.nodes).map((node) => ({ ...node, childIds: [] })), truncated: true };
        case 'Accessibility.getFullAXTree': return { nodes: structuredClone(state.nodes) };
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
      ...(nativeScene ? { getTaskmasterPageContent: () => { state.calls.push('APC fallback'); return null; } } : {}) },
  } });
  return state;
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
  nodes[3].visualEvidence = { inViewport: true, password: false, hit: 'target', viewportBounds: { x: 0, y: 0, width: 50, height: 20 } };
  nodes[4].visualEvidence = { inViewport: true, password: true, hit: 'target', viewportBounds: { x: 80, y: 0, width: 50, height: 20 } };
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
