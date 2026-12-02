'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { runAgent } = require('../src/agent.cjs');

async function model(t, decisions) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const decision = decisions[requests.length];
    requests.push(JSON.parse(body.messages.at(-1).content));
    if (!decision) return response.writeHead(500).end();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(decision) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections());
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { requests, settings: { endpoint: `http://127.0.0.1:${server.address().port}`, model: 'fixture' } };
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
      if (args.ref === 'close') return { ok: true, verified: true, feedback: 'Notice dismissed',
        snapshot: { mode: 'delta', revision: 'two', cacheKey: 'b', elements: [], removed: ['close'] } };
      return { ok: true, verified: true, feedback: 'Export completed',
        snapshot: { mode: 'delta', revision: 'three', cacheKey: 'c', elements: [status], removed: [] } };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(clicks, [['close', 'one'], ['export', 'two']]);
  assert.deepEqual(requests[1].snapshot.elements, [target]);
  assert.deepEqual(requests[1].changes, { changed: [], removed: ['close'] });
  assert.deepEqual(requests[2].recentActions.map(({ ref, result: receipt }) => [ref, receipt]), [
    ['close', 'Notice dismissed'], ['export', 'Export completed'],
  ]);
});

test('an unrelated revision change cannot cause an unconfirmed click on the same control to be dispatched twice', async t => {
  const { requests, settings } = await model(t, [
    { action: 'click', ref: 'submit', waitFor: { text: 'Submitted' } },
    { action: 'inspect', ref: 'region' },
    { action: 'click', ref: 'submit', waitFor: { text: 'Submitted' } },
  ]);
  const snapshot = { mode: 'full', revision: 'one', cacheKey: 'a',
    elements: [{ ref: 'submit', role: 'button', name: 'Submit' }], removed: [] };
  let clicks = 0;
  const result = await runAgent({ task: 'Submit the form', settings, signal: AbortSignal.timeout(6000), update() {},
    async dispatch(action, args) {
      if (action === 'find') return snapshot;
      if (action === 'observe') {
        assert.equal(args.scope, 'region');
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
  assert.equal(requests.length, 3);
  assert.equal(requests[2].recentActions[0].verified, false);
});
