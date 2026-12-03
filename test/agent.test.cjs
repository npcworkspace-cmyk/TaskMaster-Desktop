'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { runAgent } = require('../src/agent.cjs');

async function model(t, decisions) {
  const requests = [];
  const requestBodies = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    requestBodies.push(raw);
    const body = JSON.parse(raw.toString('utf8'));
    const decision = decisions[requests.length];
    const content = body.messages.at(-1).content;
    requests.push(JSON.parse(Array.isArray(content) ? content.find(part => part.type === 'text').text : content));
    if (!decision) return response.writeHead(500).end();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(decision) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections());
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { requests, requestBodies, settings: { endpoint: `http://127.0.0.1:${server.address().port}`, model: 'fixture' } };
}

test('the agent retains the unchanged target and pairs each action with its own receipt', async t => {
  const { requests, settings } = await model(t, [
    { action: 'click', ref: 'close', waitFor: { selector: '[role=dialog]', state: 'hidden' } },
    { action: 'click', ref: 'export', waitFor: { text: 'Export completed' } },
    { action: 'finish', message: 'Export completed' },
  ]);
  const target = { ref: 'export', role: 'button', name: 'Export', context: 'July actual results', frameId: 'billing' };
  const close = { ref: 'close', role: 'button', name: 'Close notice' };
  const status = { ref: 'status', role: 'status', name: 'Export completed' };
  const clicks = [];
  const result = await runAgent({ task: 'Export July actual results', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      if (action === 'find') return { mode: 'full', revision: 'one', cacheKey: 'a', elements: [target, close], removed: [] };
      assert.equal(action, 'act');
      clicks.push([args.ref, args.revision]);
      if (args.ref === 'close') return { ok: true, verified: true, feedback: 'Notice dismissed', dialogClosed: true,
        snapshot: { mode: 'delta', revision: 'two', cacheKey: 'b', elements: [], removed: ['close'] } };
      return { ok: true, verified: true, feedback: 'Export completed',
        snapshot: { mode: 'delta', revision: 'three', cacheKey: 'c', elements: [status], removed: [] } };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(clicks, [['close', 'one'], ['export', 'two']]);
  assert.deepEqual(requests[1].snapshot.elements, [target]);
  assert.deepEqual(requests[1].changes, { changed: [], removed: ['close'] });
  assert.deepEqual(requests[1].feedback, { dialogClosed: true });
  assert.equal(requests[1].snapshot.cacheKey, undefined);
  assert.deepEqual(requests[2].snapshot.elements, [target, status]);
  assert.deepEqual(requests[2].recentActions.map(({ ref, result: receipt }) => [ref, receipt]), [
    ['close', 'Notice dismissed'], ['export', 'Export completed'],
  ]);
});

test('an unrelated revision change cannot cause an unconfirmed click on the same control to be dispatched twice', async t => {
  const { requests, settings } = await model(t, [
    { action: 'click', ref: 'submit', waitFor: { text: 'Submitted' } },
    { action: 'inspect', ref: 'region' },
    { action: 'click', ref: 'submit', waitFor: { text: 'Submitted' } },
    { action: 'click', ref: 'submit', waitFor: { text: 'Submitted' } },
  ]);
  const snapshot = { mode: 'full', revision: 'one', cacheKey: 'a',
    elements: [{ ref: 'submit', role: 'button', name: 'Submit' }], removed: [] };
  let clicks = 0;
  const result = await runAgent({ task: 'Submit the form', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      if (action === 'find') return snapshot;
      if (action === 'observe') {
        assert.ok(['region', 'all'].includes(args.scope));
        return { ...snapshot, revision: 'two', cacheKey: 'b' };
      }
      assert.equal(action, 'act');
      clicks += 1;
      return { ok: true, verified: false, feedback: 'Submitted has not appeared', snapshot };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /结果还未确认/);
  assert.equal(clicks, 1);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].recentActions[0].verified, false);
  assert.match(requests[3].feedback.result, /已刷新结果/);
});

test('a long watch can surface the delayed status from the clicked region without a second click', async t => {
  const { requests, settings } = await model(t, [
    { action: 'watch', condition: { text: 'RUN-731 READY' }, timeoutMs: 180000 },
    { action: 'click', ref: 'claim', waitFor: { text: 'receipt' } },
    { action: 'finish', message: 'WATCH-4286' },
  ]);
  const base = { url: 'https://example.test/', mode: 'full', revision: 'one', cacheKey: 'a', removed: [], elements: [
    { ref: 'claim', role: 'button', name: 'receipt', context: 'Record RUN-731' },
    { ref: 'phase', role: 'status', name: 'RUN-731 READY', context: 'Record RUN-731' },
  ] };
  const signal = AbortSignal.timeout(6000);
  const actions = [];
  const states = [];
  const result = await runAgent({ task: 'Wait for RUN-731, then claim and report its actual receipt.', settings, signal,
    update: state => states.push(state.status),
    async dispatch(action, args) {
      actions.push(action);
      if (action === 'find') return base;
      if (action === 'watch') {
        assert.equal(args.signal, signal);
        assert.equal(args.timeoutMs, 180000);
        return { ok: true, verified: true, snapshot: base };
      }
      if (action === 'act') return { ok: true, verified: false, feedback: 'The text was already present.', snapshot: base };
      assert.equal(action, 'wait');
      assert.deepEqual(args.condition, { sceneChanged: true });
      assert.equal(args.since, 'a');
      return { ok: true, verified: true, snapshot: { ...base, mode: 'delta', revision: 'two', cacheKey: 'b', elements: [
        { ref: 'answer', role: 'status', name: 'WATCH-4286', context: 'Record RUN-731' },
        { ref: 'wrong', role: 'status', name: 'WRONG-124', context: 'Record RUN-137' },
      ] } };
    },
  });
  assert.equal(result.message, 'WATCH-4286');
  assert.deepEqual(actions, ['find', 'watch', 'act', 'wait']);
  assert.ok(states.includes('watching'));
  assert.deepEqual(requests[2].feedback.observedAfterClick, [{ ref: 'answer', text: 'WATCH-4286' }]);
  assert.equal(requests[2].recentActions[0].verified, false);
});

test('default model bodies retain qualification and hit exceptions, with full native geometry available on request', async t => {
  const { requests, requestBodies, settings } = await model(t, [
    { action: 'inspect', query: 'Approve batch', role: 'button', focused: true, geometry: true },
    { action: 'inspect', ref: 'treasury', image: true },
    { action: 'finish', message: '已核对' },
  ]);
  const bounds = { x: 246, y: 327, width: 120, height: 32 };
  const buttons = [
    { ref: 'archive', role: 'button', name: 'Approve batch', context: 'Archive queue', contextPath: ['Reconciliation'],
      description: 'Training record', frameId: 'archive-frame', matchedOn: ['name'], inView: true, actionable: true,
      visual: { viewportBounds: bounds, centerHit: 'target' } },
    { ref: 'treasury', role: 'button', name: 'Approve batch', context: 'Treasury queue', contextPath: ['Reconciliation'],
      description: 'Production record', frameId: 'billing-frame', matchedOn: ['name', 'context'], inView: true, actionable: false,
      visual: { viewportBounds: bounds, centerHit: 'occluded' } },
    { ref: 'hidden', role: 'button', name: 'Approve batch', inView: false, state: { disabled: true },
      visual: { viewportBounds: bounds, centerHit: 'no_hit' } },
  ];
  const frames = [{ frameId: 'billing-frame', name: 'Billing', crossProcess: true }];
  const dialogs = [{ ref: 'notice', role: 'dialog', name: 'Product notice', state: { modal: true },
    actions: [{ ref: 'dismiss', role: 'button', name: 'Dismiss notice' }] }];
  const snapshot = { mode: 'full', revision: 'current', cacheKey: 'private-cache', removed: [],
    visualSpace: 'renderer-css-viewport', elements: buttons, matching: 3, ambiguous: true, frames, dialogs };
  let finds = 0;
  const result = await runAgent({ task: '核对 Treasury 批次', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      if (action === 'find') {
        finds += 1;
        if (finds === 2) assert.equal(args.focused, false);
        return snapshot;
      }
      if (action === 'observe') {
        assert.equal(args.scope, 'treasury');
        return snapshot;
      }
      assert.equal(action, 'capture');
      assert.equal(args.ref, 'treasury');
      assert.equal(args.revision, 'current');
      return { mimeType: 'image/jpeg', data: 'AAAA' };
    },
  });
  assert.equal(result.ok, true);
  const first = requests[0].snapshot;
  assert.equal(first.ambiguous, true);
  assert.equal(first.matching, 3);
  assert.deepEqual(first.frames, frames);
  assert.deepEqual(first.dialogs, dialogs);
  assert.deepEqual(first.elements.map(({ ref, context, contextPath, frameId, matchedOn }) =>
    [ref, context, contextPath, frameId, matchedOn]), buttons.map(({ ref, context, contextPath, frameId, matchedOn }) =>
    [ref, context, contextPath, frameId, matchedOn]));
  assert.deepEqual(first.elements.map(({ visual }) => visual),
    [undefined, { centerHit: 'occluded' }, { centerHit: 'no_hit' }]);
  assert.equal(first.elements[0].actionable, true);
  assert.equal(first.elements[1].actionable, false);
  assert.equal(first.elements[2].inView, false);
  assert.equal(first.visualSpace, undefined);
  assert.equal(first.cacheKey, undefined);
  assert.equal(first.removed, undefined);
  assert.deepEqual(requests[1].snapshot.elements, buttons);
  assert.equal(requests[1].snapshot.visualSpace, snapshot.visualSpace);
  assert.deepEqual(requests[2].snapshot, first);
  assert.ok(requestBodies[1].length - requestBodies[0].length > 150);
  const image = JSON.parse(requestBodies[2].toString('utf8')).messages.at(-1).content.find(part => part.type === 'image_url');
  assert.equal(image.image_url.url, 'data:image/jpeg;base64,AAAA');
  assert.equal(result.performance.requestBytes, requestBodies.reduce((sum, body) => sum + body.length, 0));
});

test('failed inputs send a full latest warning and blocker once, without affecting action-cache scope', async t => {
  const { requests, settings } = await model(t, [
    { action: 'click', ref: 'approve' },
    { action: 'handoff', message: '需要人工检查' },
  ]);
  const snapshot = { mode: 'full', revision: 'one', cacheKey: 'scope-baseline',
    elements: [{ ref: 'approve', role: 'button', name: 'Approve' }], removed: [] };
  const warning = 'The approval is covered. '.repeat(8) + 'Ask the user to review permissions.';
  const blocker = { ref: 'notice', name: 'Permission notice', kind: 'dialog', actions: [] };
  const result = await runAgent({ task: 'Approve', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      if (action === 'find') return snapshot;
      assert.equal(action, 'act');
      assert.equal(args.since, 'scope-baseline');
      assert.equal(args.fullAfter, false);
      return { ok: false, verified: false, code: 'not_actionable', error: warning, blocker,
        snapshot: { mode: 'unchanged', revision: 'one', cacheKey: 'scope-baseline', elements: [], removed: [] } };
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(requests[1].feedback, { blocker });
  assert.deepEqual(requests[1].recentActions, [{ action: 'click', ref: 'approve', ok: false, verified: false,
    code: 'not_actionable', result: warning }]);
  assert.deepEqual(requests[1].snapshot.elements, snapshot.elements);
});

test('a model sees relevant changed controls and cannot claim an unconfirmed row result', async t => {
  const { requests, settings } = await model(t, [
    { action: 'click', ref: 'pause', waitFor: { targetText: '已暂停' } },
    { action: 'finish', message: '已暂停该活动' },
  ]);
  const target = { ref: 'pause', role: 'button', name: '暂停', record: '活动 A-821', context: '春季活动' };
  const elements = Array.from({ length: 23 }, (_, index) => ({ ref: 'other-' + index, role: 'button', name: '其他操作 ' + index }));
  elements.push(target);
  const initial = { mode: 'full', revision: 'initial', cacheKey: 'initial', url: 'https://example.com', elements, removed: [] };
  let operationId;
  const dispatched = [];
  const result = await runAgent({ task: '暂停春季活动', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      dispatched.push(action);
      if (action === 'find') return initial;
      if (action === 'act') {
        operationId = args.operationId;
        assert.equal(args.receiptOnly, true);
        return { ok: true, verified: false, outcome: { state: 'unknown', record: '活动 A-821', dispatched: true,
          after: ['活动 A-821', '投放中'] }, snapshot: { ...initial, mode: 'delta', revision: 'after', cacheKey: 'after',
          elements: [{ ...target, description: '状态投放中' }] } };
      }
      assert.equal(action, 'checkActionOutcome');
      assert.equal(args.operationId, operationId);
      return { verified: false };
    }
  });
  assert.deepEqual(dispatched, ['find', 'act', 'checkActionOutcome']);
  assert.equal(requests[0].snapshot.elements.length, 24);
  assert.equal(requests[1].snapshot.elements.length, 10);
  assert.equal(requests[1].snapshot.scope, 'task');
  assert.equal(requests[1].snapshot.elements[0].ref, 'pause');
  assert.equal(requests[1].recentActions[0].outcome.state, 'unknown');
  assert.equal(result.ok, false);
  assert.match(result.message, /未确认目标状态/);
});

test('a confirmation click verifies the original row without a second model read', async t => {
  const { requests, settings } = await model(t, [
    { action: 'click', ref: 'pause', waitFor: { text: '活动 A-821' } },
    { action: 'click', match: { name: '确认暂停', role: 'button', context: '确认暂停活动 A-821' },
      waitFor: { targetText: '已暂停' }, finishOnVerified: '已暂停活动 A-821' },
  ]);
  const approve = { ref: 'confirm', role: 'button', name: '确认暂停' };
  const dialog = { kind: 'dialog', ref: 'approval', name: '确认暂停活动 A-821', actions: [approve] };
  const snapshot = { mode: 'full', url: 'https://example.test/campaigns', revision: 'table',
    elements: [{ ref: 'pause', role: 'button', name: '暂停', record: '活动 A-821' }] };
  let initialOperation;
  const actions = [];
  const result = await runAgent({ task: '暂停并确认活动 A-821', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      if (action === 'find') return snapshot;
      if (action === 'checkActionOutcome') {
        assert.equal(args.operationId, initialOperation);
        assert.equal(args.expectedText, '已暂停');
        assert.ok(args.timeoutMs > 0);
        return { verified: true, record: '活动 A-821', after: ['已暂停'],
          evidence: { record: '活动 A-821', source: 'target_row', text: '已暂停' } };
      }
      assert.equal(action, 'act');
      actions.push(args.ref);
      if (args.ref === 'pause') {
        initialOperation = args.operationId;
        return { ok: true, verified: false, outcome: { state: 'awaiting_confirmation', record: '活动 A-821', dispatched: true },
          blocker: dialog, snapshot: { ...snapshot, revision: 'approval', elements: [approve], dialogs: [dialog] } };
      }
      assert.equal(args.revision, 'approval');
      assert.equal(args.waitFor, undefined);
      return { ok: true, verified: false, outcome: { state: 'unknown', dispatched: true } };
    },
  });
  assert.deepEqual(actions, ['pause', 'confirm']);
  assert.equal(requests.length, 2);
  assert.equal(result.ok, true);
  assert.equal(result.message, '已暂停活动 A-821');
});
