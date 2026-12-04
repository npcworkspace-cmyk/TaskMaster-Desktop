'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { BrowserEngine } = require('../src/browser.cjs');
const { PageSignals } = require('../src/page-signals.cjs');

test('cancelling a long observation removes the event listener and timer', async () => {
  const contents = Object.assign(new EventEmitter(), { debugger: new EventEmitter() });
  const signals = new PageSignals(contents, async () => {});
  const controller = new AbortController();
  const pending = signals.wait(signals.version, 90000, controller.signal);
  assert.equal(signals.events.listenerCount('change'), 1);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(signals.events.listenerCount('change'), 0);
  const change = signals.wait(signals.version, 90000);
  signals.changed();
  await change;
  assert.equal(signals.events.listenerCount('change'), 0);
});

function ax(id, role, name, parent, options = {}) {
  const node = { nodeId: String(id), role: { value: role }, name: { value: name }, backendDOMNodeId: id, ...options };
  if (parent) node.parentId = String(parent);
  return node;
}

function fixture({ scale = 1 } = {}) {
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
    async sendCommand(method, params, sessionId) {
      state.calls.push(method);
      switch (method) {
        case 'Page.getFrameTree': return { frameTree: state.frameTree?.(sessionId) || { frame: { id: 'frame-a', loaderId: state.loaderId } } };
        case 'Accessibility.getFullAXTree': {
          const nodes = structuredClone(state.nodes);
          state.afterAX?.();
          return { nodes };
        }
        case 'DOM.scrollIntoViewIfNeeded': return {};
        case 'DOM.getNodeForLocation': return state.hitTarget();
        case 'Input.dispatchMouseEvent': state.onMouse(params); return {};
        case 'Accessibility.getPartialAXTree': return { nodes: structuredClone(state.nodes.filter(node =>
          node.backendDOMNodeId === params.backendNodeId)) };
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
    },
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
  assert.equal(calls.filter((name) => name === 'Accessibility.getFullAXTree').length, 2);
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

test('exact labels and named context disambiguate identical controls without broadening a miss', async () => {
  const { browser, nodes } = fixture();
  nodes.push(ax(8, 'row', 'Order B-200', 1), ax(9, 'button', 'Details', 8), ax(10, 'button', 'Details & export', 8));
  const query = { query: 'Details', role: 'button', exact: true };
  const named = await browser.find(query);
  assert.equal(named.matching, 2);
  const result = await browser.find({ ...query, context: 'order b-200' });
  assert.equal(result.matching, 1);
  assert.equal(result.elements[0].context, 'Order B-200');
  assert.ok(result.elements[0].matchedOn.includes('context'));
  const missing = await browser.find({ ...query, context: 'Other order' });
  assert.equal(missing.matching, 0);
});

test('the initial agent overview reuses its search snapshot on a miss', async () => {
  const { browser, calls } = fixture();
  const request = { query: 'warehouse', scope: 'visible', limit: 8 };
  const initial = await browser.find(request, 24);
  assert.equal(initial.mode, 'full');
  assert.ok(initial.cacheKey);
  assert.equal(initial.elements.some(node => node.name === 'Details'), true);
  assert.equal(initial.elements.some(node => node.name === 'Below the fold'), false);
  assert.equal(calls.filter(method => method === 'Accessibility.getFullAXTree').length, 1);
  const regular = await browser.find(request);
  assert.equal(regular.matching, 0);
  assert.deepEqual(regular.elements, []);
});

test('first task reads separate record IDs from exclusions and weak page words', async () => {
  const { browser, nodes } = fixture();
  nodes.push(ax(8, 'row', 'Order B-200', 1, { childIds: ['9'] }), ax(9, 'button', 'Details', 8), ax(10, 'link', '帮助页面', 1));
  const goal = await browser.find({ query: '打开 Order B-200 的详情，别动 Order A-100', task: true });
  assert.equal(goal.elements[0].record, 'Order B-200');
  assert.deepEqual(goal.excludedRecordIds, ['a-100']);
  assert.equal(goal.elements.some(item => item.record === 'Order A-100'), false);
  const weak = await browser.find({ query: '打开页面，查看 B-502 的退款金额', task: true });
  assert.equal(weak.matching, undefined);
  assert.ok(weak.elements.some(item => item.name === 'Details'));
  nodes.push(ax(11, 'button', 'Report 12', 1), ax(12, 'button', 'Report 1', 1));
  const number = await browser.find({ query: '1' });
  assert.deepEqual(number.elements.map(item => item.name), ['Report 1']);
});

test('a find cache key verifies the projected scene rather than unrelated content', async () => {
  const { browser, nodes } = fixture();
  const found = await browser.find({ query: 'Details', exact: true, role: 'button' });
  assert.ok(found.cacheKey);
  nodes.push(ax(8, 'heading', 'Unrelated notice', 1));
  const unchanged = await browser.wait({ condition: { sceneChanged: true }, since: found.cacheKey, timeoutMs: 50 });
  assert.equal(unchanged.verified, false);
  assert.equal(unchanged.snapshot.mode, 'unchanged');
  nodes[3].name.value = 'Moved details';
  const changed = await browser.wait({ condition: { sceneChanged: true }, since: found.cacheKey, timeoutMs: 50 });
  assert.equal(changed.verified, true);
  assert.deepEqual(changed.snapshot.elements, []);
});

test('one exact interactive click refuses ties and prefixes but verifies the uniquely qualified target', async () => {
  const { browser, nodes, calls } = fixture();
  nodes.push(ax(8, 'row', 'Order B-200', 1, { childIds: ['9', '10'] }), ax(9, 'button', 'Details', 8), ax(10, 'status', 'Pending', 8));
  nodes.push(ax(11, 'button', 'A'.repeat(120) + ' different action', 1));
  const clicked = [];
  browser.click = async target => { clicked.push(target.backendId); nodes.find(node => node.backendDOMNodeId === 10).name.value = 'Verified receipt B-200'; };
  const run = (name, context) => browser.act({ type: 'click', match: { name, role: 'button', context },
    waitFor: { text: 'Verified receipt B-200', timeoutMs: 200 } });
  const tie = await run('Details');
  assert.equal(tie.code, 'ambiguous_target');
  assert.equal(tie.matching, 2);
  assert.equal((await run('A'.repeat(120))).code, 'target_not_found');
  assert.deepEqual(clicked, []);
  const reads = calls.filter(method => method === 'Accessibility.getFullAXTree').length;
  const exact = await run('Details', 'Order B-200');
  assert.equal(exact.verified, true);
  assert.equal(exact.target.context, 'Order B-200');
  assert.deepEqual(clicked, [9]);
  assert.equal(calls.filter(method => method === 'Accessibility.getFullAXTree').length, reads + 2);
  assert.equal((await run('Details', 'Order B-200')).code, 'condition_already_present');
  assert.deepEqual(clicked, [9]);
});

test('an exact interactive click fails closed when not all candidates could be read', async () => {
  const { browser } = fixture();
  const readTopology = browser.frameSessions.read.bind(browser.frameSessions);
  browser.frameSessions.read = async () => ({ ...await readTopology(), incomplete: true });
  browser.click = async () => assert.fail('an incomplete candidate set must not dispatch');
  const result = await browser.act({ type: 'click', match: { name: 'Details', role: 'button' }, waitFor: { text: 'Result' } });
  assert.equal(result.code, 'incomplete_snapshot');
  assert.equal(result.verified, false);
});

test('setting one exact checkbox changes it once and safely confirms repeated requests', async () => {
  const state = fixture();
  const { browser, nodes, calls } = state;
  const checked = { name: 'checked', value: { value: 'false' } };
  nodes.push(ax(8, 'group', 'Filters', 1), ax(9, 'checkbox', 'Guidance', 8, { properties: [checked] }),
    ax(10, 'checkbox', 'Guidance', 1, { properties: [{ name: 'checked', value: { value: 'false' } }] }));
  browser.withNode = (_target, run) => run(async () => ({ x: 15, y: 10 }));
  state.hitTarget = () => ({ frameId: 'frame-a', backendNodeId: 9 });
  state.onMouse = ({ type }) => {
    if (type === 'mouseReleased') checked.value.value = checked.value.value === 'false' ? 'true' : 'false';
  };
  const input = { type: 'setChecked', checked: true, match: { name: 'Guidance', role: 'checkbox' } };
  assert.equal((await browser.act(input)).code, 'ambiguous_target');
  input.match.context = 'Filters';
  const selected = await browser.act({ ...input, operationId: 'guidance-checkbox' });
  assert.equal(selected.verified, true);
  assert.equal(selected.checked, true);
  assert.equal(selected.changed, true);
  assert.equal((await browser.act(input)).changed, false);
  assert.equal((await browser.act({ ...input, operationId: 'guidance-checkbox', checked: false })).code, 'operation_id_conflict');
  assert.equal(calls.filter(method => method === 'Input.dispatchMouseEvent').length, 2);
  const cleared = await browser.act({ ...input, checked: false });
  assert.deepEqual([cleared.verified, cleared.changed, cleared.checked], [true, true, false]);
});

test('a checkbox state change during hit validation stops the click before dispatch', async () => {
  const state = fixture();
  const checked = { name: 'checked', value: { value: false } };
  state.nodes.push(ax(9, 'checkbox', 'Guidance', 1, { properties: [checked] }));
  state.browser.withNode = (_target, run) => run(async () => ({ x: 15, y: 10 }));
  state.hitTarget = () => {
    checked.value.value = true;
    return { frameId: 'frame-a', backendNodeId: 9 };
  };
  const options = { type: 'setChecked', checked: true, match: { name: 'Guidance', role: 'checkbox' } };
  const result = await state.browser.act(options);
  assert.equal(result.code, 'state_changed');
  assert.ok(!state.calls.includes('Input.dispatchMouseEvent'));
  checked.value.value = 'mixed';
  assert.equal((await state.browser.act(options)).code, 'not_actionable');
});

test('stock frame tracking retries when a child document changes during capture', async () => {
  const state = fixture();
  let childLoader = 'old-child';
  state.frameTree = () => ({ frame: { id: 'frame-a', loaderId: 'doc-a' }, childFrames: [
    { frame: { id: 'inline', loaderId: childLoader, parentId: 'frame-a' } },
  ] });
  state.afterAX = () => {
    state.afterAX = undefined;
    childLoader = 'new-child';
    state.nodes[3].name.value = 'New generation';
  };
  const read = await state.browser.observe();
  assert.equal(state.calls.filter(method => method === 'Accessibility.getFullAXTree').length, 4);
  assert.equal(read.elements.find(node => node.role === 'button').name, 'New generation');
});

test('an explicitly scoped read survives unrelated frame navigation without reading that frame', async () => {
  const state = fixture();
  let childLoader = 'old-child';
  state.frameTree = () => ({ frame: { id: 'frame-a', loaderId: 'doc-a' }, childFrames: [
    { frame: { id: 'inline', loaderId: childLoader, parentId: 'frame-a' } },
  ] });
  state.afterAX = () => { childLoader = 'new-child'; };
  const read = await state.browser.observe({ frameId: 'frame-a' });
  assert.equal(state.calls.filter(method => method === 'Accessibility.getFullAXTree').length, 1);
  assert.equal(read.elements.find(node => node.role === 'button').name, 'Details');
});

test('the stock document check fences a navigation after hit proof and before input', async () => {
  const state = fixture();
  const { browser, calls } = state;
  browser.withNode = (_target, run) => run(async () => ({ x: 15, y: 10 }));
  state.hitTarget = () => {
    state.loaderId = 'replacement';
    return { backendNodeId: 4, frameId: 'frame-a' };
  };
  const first = await browser.observe();
  const target = first.elements.find(node => node.role === 'button');
  const clicked = await browser.act({ type: 'click', ref: target.ref, revision: first.revision });
  assert.ok(calls.includes('DOM.getNodeForLocation'));
  assert.equal(clicked.code, 'stale_ref');
  assert.ok(!calls.some(method => method.startsWith('Input.')));
});

test('the stock document check requires the current routed frame session and loader', async () => {
  const state = fixture();
  const target = { document: 'remote-session:remote:child', sessionId: 'remote-session', frameId: 'remote' };
  state.browser.frameSessions.sessions.set(target.sessionId, {});
  state.frameTree = (sessionId) => {
    assert.equal(sessionId, target.sessionId);
    return { frame: { id: 'remote', loaderId: 'child' } };
  };
  await state.browser.checkTargetDocument(target);
  state.frameTree = () => {
    state.browser.frameSessions.sessions.delete(target.sessionId);
    return { frame: { id: 'remote', loaderId: 'child' } };
  };
  await assert.rejects(state.browser.checkTargetDocument(target), { code: 'stale_ref' });
  const reads = state.calls.filter(method => method === 'Page.getFrameTree').length;
  await assert.rejects(state.browser.checkTargetDocument(target), { code: 'stale_ref' });
  assert.equal(state.calls.filter(method => method === 'Page.getFrameTree').length, reads);
});

test('visible snapshots keep controls on a high-DPI viewport', async () => {
  const { browser } = fixture({ scale: 2 });
  const snapshot = await browser.observe();
  assert.equal(snapshot.elements.find(element => element.name === 'Password')?.inView, true);
  assert.ok(!snapshot.elements.some(element => element.name === 'Below the fold'));
});

test('a status that was already visible does not verify another click', async () => {
  const { browser, nodes } = fixture();
  nodes.push(ax(7, 'status', 'Completed', 2));
  nodes[1].childIds.push('7');
  const before = await browser.observe();
  browser.click = async () => false;
  let waits = 0;
  browser.signals.wait = async () => { waits += 1; };
  const response = await browser.act({ type: 'click', ref: before.elements[0].ref, revision: before.revision,
    waitFor: { text: 'Completed', timeoutMs: 100 } });
  assert.equal(response.ok, true);
  assert.equal(response.verified, false);
  assert.match(response.feedback, /already present/);
  assert.equal(waits, 0);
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
  const { browser, calls } = fixture();
  const session = new EventEmitter();
  browser.contents.session = session;
  const before = await browser.observe();
  const savedReport = path.resolve('Downloads', 'TaskMaster', 'test-report', 'requested.csv');
  browser.click = async () => {
    const other = new EventEmitter();
    other.getFilename = () => 'unrelated.csv';
    const report = new EventEmitter();
    report.getFilename = () => 'requested.csv';
    report.getSavePath = () => savedReport;
    report.getReceivedBytes = () => 31;
    session.emit('will-download', {}, report, {});
    session.emit('will-download', {}, other, browser.contents);
    other.emit('done', {}, 'completed');
    session.emit('will-download', {}, report, browser.contents);
    report.emit('done', {}, 'completed');
    return false;
  };
  const initialReads = calls.filter(method => method === 'Accessibility.getFullAXTree').length;
  const response = await browser.act({ type: 'click', ref: before.elements[0].ref, revision: before.revision,
    waitFor: { download: 'requested.csv' }, receiptOnly: true });
  assert.equal(response.verified, true);
  assert.deepEqual(response.download, { name: 'requested.csv', state: 'completed', path: savedReport, bytes: 31 });
  assert.equal(response.snapshot, undefined);
  assert.equal(calls.filter(method => method === 'Accessibility.getFullAXTree').length, initialReads + 1);
  assert.equal(session.listenerCount('will-download'), 0);
});

test('focused stock exact find keeps the scoped context and refuses changed duplicates', async () => {
  const { browser, nodes, calls } = fixture();
  nodes[1].parentId = '70';
  nodes.push(ax(70, 'region', 'General information', 1), ax(71, 'region', 'Other tables', 1),
    ax(40, 'button', 'Ｄｅｔａｉｌｓ', 71));
  const debuggerApi = browser.contents.debugger;
  const fallbackCommand = debuggerApi.sendCommand.bind(debuggerApi);
  debuggerApi.sendCommand = async (method, params, sessionId) => {
    if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 50, 0, 50, 20, 0, 20]] };
    const result = await fallbackCommand(method, params, sessionId);
    if (method === 'Page.getLayoutMetrics') Object.assign(result.cssVisualViewport, { scale: 1, offsetX: 0, offsetY: 0 });
    return result;
  };
  const query = { query: 'Details', role: 'button', context: 'General information', focused: true, exact: true };
  const focused = await browser.find(query);
  assert.equal(focused.focused, true);
  assert.equal(focused.source, 'chromium-standard');
  assert.equal(focused.matching, 1);
  assert.deepEqual(focused.elements.map(({ context, contextPath }) => [context, contextPath]), [
    ['Order A-100', ['General information']],
  ]);
  assert.ok(!calls.includes('DOMSnapshot.captureSnapshot'));
  let dispatched = 0;
  browser.click = async target => {
    assert.equal(target.backendId, 4);
    dispatched += 1;
    nodes.push(ax(72, 'status', 'Completed operation', 2));
    nodes[1].childIds.push('72');
    return true;
  };
  const click = await browser.act({ type: 'click', ref: focused.elements[0].ref, revision: focused.revision,
    waitFor: { text: 'Completed operation' } });
  assert.equal(click.verified, true, JSON.stringify(click));
  assert.ok(calls.includes('DOMSnapshot.captureSnapshot'));
  const next = await browser.find(query);
  nodes.find(node => node.backendDOMNodeId === 71).name.value = 'General information';
  const stale = await browser.act({ type: 'click', ref: next.elements[0].ref, revision: next.revision });
  assert.equal(stale.code, 'stale_ref');
  assert.equal(dispatched, 1);
});
