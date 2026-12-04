'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { BrowserEngine } = require('../src/browser.cjs');
const { PageSignals } = require('../src/page-signals.cjs');

function browserWith(sendCommand) {
  const webContents = {
    debugger: { isAttached: () => true, sendCommand },
    getURL: () => 'https://fixture.test/',
    getTitle: () => 'Memory fixture',
  };
  return new BrowserEngine({ view: { webContents }, id: 'fixture' });
}

test('scoped observations discard detached document refs and retain live siblings', async () => {
  const engine = browserWith(async () => ({}));
  const main = { id: 'main', loaderId: 'main-doc' };
  const sibling = { id: 'sibling', parentId: main.id, loaderId: 'sibling-doc' };
  let frames = [main, sibling];
  let incomplete = false;
  engine.frameSessions.read = async () => ({ frames, incomplete });
  engine.readFrameAX = async frame => ({ nodes: [{
    nodeId: frame.id, backendDOMNodeId: 1, role: { value: 'button' }, name: { value: frame.id },
  }] });

  await engine.capture(false, true, sibling.id);
  const siblingKey = 'root:sibling:sibling-doc:1';
  const siblingRef = engine.refs.get(siblingKey);
  assert.ok(siblingRef);
  for (let index = 0; index < 4; index++) {
    const child = { id: 'child-' + index, parentId: main.id, loaderId: 'child-doc', sessionId: 'route-' + index };
    frames = [main, sibling, child];
    await engine.capture(false, index % 2 === 0, child.id);
    assert.equal(engine.refs.size, 3);
    assert.equal(engine.refs.get(siblingKey), siblingRef);
  }

  frames = [main];
  incomplete = true;
  await engine.capture(false, true, main.id);
  assert.equal(engine.refs.get(siblingKey), siblingRef);
  incomplete = false;
  await engine.capture(false, true, main.id);
  assert.equal(engine.refs.size, 1);
});

test('browser evaluations release returned exception handles in the originating session', async () => {
  const releases = [];
  const engine = browserWith(async (method, { objectId }, sessionId) => {
    switch (method) {
      case 'Page.createIsolatedWorld': return { executionContextId: 1 };
      case 'Runtime.evaluate': return { result: { objectId: 'eval-result' }, exceptionDetails: {
        exception: { objectId: 'eval-error', description: 'SyntaxError' },
      } };
      case 'DOM.resolveNode': return { object: { objectId: 'dom-object' } };
      case 'Runtime.callFunctionOn': return { result: { objectId: 'call-result' }, exceptionDetails: {
        exception: { objectId: 'call-error' },
      } };
      case 'Runtime.releaseObject': releases.push([sessionId, objectId]); return {};
      default: throw new Error(method);
    }
  });
  await assert.rejects(engine.pageEval('frame', () => {}, [], 'eval-route'), { code: 'invalid_selector' });
  await assert.rejects(engine.withNode({ backendId: 1, sessionId: 'node-route' }, call => call(() => {})), { code: 'stale_ref' });
  assert.deepEqual(releases, [
    ['eval-route', 'eval-result'], ['eval-route', 'eval-error'],
    ['node-route', 'call-result'], ['node-route', 'call-error'], ['node-route', 'dom-object'],
  ]);
});

test('console handles are released once per dirty session and stopped targets cancel cleanup', async () => {
  const contents = Object.assign(new EventEmitter(), { debugger: new EventEmitter() });
  const releases = [];
  const signals = new PageSignals(contents, async (method, params, sessionId) => {
    releases.push([method, params, sessionId]);
  });
  const log = (args, sessionId) => contents.debugger.emit('message', null, 'Runtime.consoleAPICalled', { args }, sessionId);
  const object = [{ objectId: 'logged-value' }];
  for (let index = 0; index < 200; index++) log(object);
  contents.debugger.emit('message', null, 'Runtime.exceptionThrown', {
    exceptionDetails: { exception: { objectId: 'thrown-value' } },
  }, 'live');
  log(object, 'gone');
  signals.stop('gone');
  log([{ value: 'text' }], 'primitive');
  await delay(280);
  assert.deepEqual(releases, [
    ['Runtime.releaseObjectGroup', { objectGroup: 'console' }, undefined],
    ['Runtime.releaseObjectGroup', { objectGroup: 'console' }, 'live'],
  ]);
  log(object);
  contents.debugger.emit('detach');
  assert.equal(signals.consoleReleases.size, 0);
});
