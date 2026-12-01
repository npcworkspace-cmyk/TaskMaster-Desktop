'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { NetworkJsonTap } = require('../src/network-json.cjs');

function fixture() {
  const target = new EventEmitter();
  let attached = true;
  target.isAttached = () => attached;
  const contents = new EventEmitter();
  contents.debugger = target;
  let pageUrl = 'https://sample.test/report';
  const body = new Map();
  const calls = [];
  const engine = {
    contents,
    async command(method, args) {
      calls.push([method, args]);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'test-frame', loaderId: 'test-doc', url: pageUrl } } };
      if (method === 'Network.getResponseBody') return body.get(args.requestId);
      return {};
    },
  };
  target.sendCommand = (method, args) => engine.command(method, args);
  contents.getURL = () => pageUrl;
  function message(event, data) { target.emit('message', {}, event, data); }
  function receive(requestId, { url = '/sample/feed', type = 'Fetch', mime = 'application/json',
    status = 200, frameId = 'test-frame', loaderId = 'test-doc' } = {}) {
    message('Network.responseReceived', { requestId, frameId, loaderId, type,
      response: { url: new URL(url, pageUrl).href, mimeType: mime, status,
        headers: { authorization: 'header must never be exposed' } } });
  }
  function finish(requestId, data, bytes = 50, binary = false) {
    body.set(requestId, data instanceof Promise ? data : {
      body: typeof data === 'string' ? data : JSON.stringify(data), base64Encoded: binary,
    });
    message('Network.loadingFinished', { requestId, encodedDataLength: bytes });
  }
  return {
    tap: new NetworkJsonTap({ engine }), target, contents, calls, receive, finish, message,
    page(url) { pageUrl = url; },
    detach() { attached = false; target.emit('detach'); },
  };
}

test('captures only completed scoped JSON and advances a compact cursor between reads', async () => {
  const { tap, receive, finish, calls } = fixture();
  assert.deepEqual(await tap.request({ mode: 'start', prefix: '/sample/feed' }),
    { active: true, prefix: '/sample/feed', rows: [], next: 0, dropped: 0 });
  receive('first', { url: '/sample/feed?page=2', type: 'XHR', mime: 'application/vnd.demo+json' });
  assert.equal(calls.filter(([name]) => name === 'Network.getResponseBody').length, 0);
  assert.deepEqual((await tap.request({ mode: 'read' })).rows, []);
  finish('first', { items: [1, 2], nested: { password: 'hidden' }, accessToken: 'never sent' });
  await turn();
  const first = await tap.request({ mode: 'read' });
  assert.equal(first.next, 1);
  assert.deepEqual(first.rows, [{
    seq: 1, url: 'https://sample.test/sample/feed', status: 200,
    data: { items: [1, 2], nested: { password: '[已隐藏]' }, accessToken: '[已隐藏]' },
  }]);
  receive('duplicate', { url: '/sample/feed?page=3' });
  finish('duplicate', { items: [1, 2], nested: { password: 'another' }, accessToken: 'changed' });
  await turn();
  assert.deepEqual((await tap.request({ mode: 'read' })).rows, []);
  receive('second', { url: '/sample/feed/next' });
  finish('second', { items: [3] });
  await turn();
  const second = await tap.request({ mode: 'read', after: first.next });
  assert.deepEqual(second.rows.map(({ data }) => data.items), [[3]]);
  assert.equal(second.next, 2);
  assert.ok(calls.every(([name]) => ['Page.getFrameTree', 'Network.enable', 'Network.getResponseBody'].includes(name)));
  await tap.request({ mode: 'stop' });
});

test('ignores incomplete, out-of-scope, auth, binary, oversized, and non-JSON responses', async () => {
  const { tap, receive, finish, message, calls } = fixture();
  await tap.request({ mode: 'start', prefix: '/sample/feed' });
  receive('unfinished');
  receive('failed');
  message('Network.loadingFailed', { requestId: 'failed' });
  finish('failed', { ignored: 1 });
  receive('out-of-scope', { url: '/sample/feeding' });
  finish('out-of-scope', { ignored: 2 });
  receive('other-origin', { url: 'https://different.test/sample/feed' });
  finish('other-origin', { ignored: 3 });
  receive('auth-path', { url: '/sample/feed/token' });
  finish('auth-path', { ignored: 4 });
  receive('auth-query', { url: '/sample/feed?api_key=hidden' });
  finish('auth-query', { ignored: 5 });
  receive('html', { mime: 'text/html' });
  finish('html', '<title>Wrong type</title>');
  receive('subframe', { frameId: 'another' });
  finish('subframe', { ignored: 6 });
  receive('other-doc', { loaderId: 'other-doc' });
  finish('other-doc', { ignored: 7 });
  receive('document', { type: 'Document' });
  finish('document', { ignored: 8 });
  receive('too-big-wire');
  finish('too-big-wire', { ignored: 9 }, 33000);
  receive('binary');
  finish('binary', '{"a":1}', 50, true);
  receive('bad-json');
  finish('bad-json', '{');
  receive('large-decoded');
  finish('large-decoded', { text: 'x'.repeat(33000) });
  await turn();
  assert.deepEqual((await tap.request({ mode: 'read' })).rows, []);
  assert.deepEqual(calls.filter(([name]) => name === 'Network.getResponseBody').map(([, args]) => args.requestId),
    ['binary', 'bad-json', 'large-decoded']);
  await tap.request({ mode: 'stop' });
});

test('bounds returned bytes and reports a gap after the record ring rolls over', async () => {
  const { tap, receive, finish } = fixture();
  await tap.request({ mode: 'start', prefix: '/sample/feed' });
  for (let i = 1; i <= 40; i += 1) {
    receive('row-' + i);
    finish('row-' + i, { i, text: 'x'.repeat(1200) });
    await turn();
  }
  const small = await tap.request({ mode: 'read', maxBytes: 512, limit: 10 });
  assert.equal(small.dropped, 8);
  assert.equal(small.rows[0].seq, 9);
  assert.equal(small.rows[0].dataOmitted, true);
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 512);
  const next = await tap.request({ mode: 'read', maxBytes: 4000, limit: 2 });
  assert.deepEqual(next.rows.map((row) => row.data.i), [10, 11]);
  assert.equal(next.next, 11);
  await tap.request({ mode: 'stop' });
});

test('clears pending bodies and listeners on top-level navigation, stop and debugger detach', async () => {
  const { tap, receive, finish, contents, target, calls, page, detach } = fixture();
  await tap.request({ mode: 'start', prefix: '/sample/feed' });
  assert.equal(target.listenerCount('message'), 1);
  contents.emit('did-start-navigation', { isMainFrame: false });
  assert.equal((await tap.request({ mode: 'read' })).active, true);
  const deferred = Promise.withResolvers();
  receive('late');
  finish('late', deferred.promise);
  contents.emit('did-start-navigation', { isMainFrame: true });
  page('https://other.test/elsewhere');
  deferred.resolve({ body: '{"mustNotLeak":true}', base64Encoded: false });
  await turn();
  assert.equal(target.listenerCount('message'), 0);
  assert.equal(contents.listenerCount('did-start-navigation'), 0);
  assert.deepEqual((await tap.request({ mode: 'read' })).rows, []);
  assert.equal(calls.filter(([name]) => name === 'Network.disable').length, 1);
  await tap.request({ mode: 'start', prefix: '/sample/feed' });
  await tap.request({ mode: 'stop' });
  assert.equal(target.listenerCount('message'), 0);
  assert.equal(calls.filter(([name]) => name === 'Network.disable').length, 2);
  await tap.request({ mode: 'start', prefix: '/sample/feed' });
  detach();
  assert.equal((await tap.request({ mode: 'read' })).active, false);
  assert.equal(target.listenerCount('detach'), 0);
  assert.equal(calls.filter(([name]) => name === 'Network.disable').length, 2);
});

test('requires a concrete HTTP path and rejects broad or authentication subscriptions', async () => {
  const { tap, page } = fixture();
  for (const prefix of ['/', '//other.test/path', 'https://sample.test/feed', '/feed?data=1', '/feed/../scope', '/auth/token']) {
    await assert.rejects(tap.request({ mode: 'start', prefix }));
  }
  page('about:blank');
  await assert.rejects(tap.request({ mode: 'start', prefix: '/sample/feed' }), /打开网页/);
});
