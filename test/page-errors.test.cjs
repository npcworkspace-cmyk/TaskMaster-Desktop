'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { PageErrorTap } = require('../src/page-errors.cjs');
const { startGateway } = require('../src/gateway.cjs');

const origin = 'https://test.example';
const request = { statusCode: 429, method: 'GET', resourceType: 'xhr', initiatorOrigin: origin,
  url: origin + '/secret-path?token=private-query', responseHeaders: { authorization: ['private-header'] },
};

function session() {
  return { webRequest: {
    onCompleted(filter, listener) { this.completed = listener; },
    onBeforeRedirect(filter, listener) { this.redirect = listener; },
  } };
}

function contents(id, currentSession = session()) {
  return Object.assign(new EventEmitter(), { id, session: currentSession,
    url: origin + '/app?token=private-page', getURL() { return this.url; },
  });
}

test('page error metadata omits raw console text, source and network data', () => {
  const page = contents(1);
  const tap = new PageErrorTap(page);
  try {
    assert.deepEqual(tap.request({ mode: 'start' }), { active: true, rows: [], next: 0, dropped: 0 });
    const emit = page.session.webRequest.completed;
    emit({ ...request, webContentsId: page.id });
    emit({ ...request, webContentsId: page.id, statusCode: 200 });
    emit({ ...request, webContentsId: page.id, initiatorOrigin: 'https://iframe.example' });
    emit({ ...request, webContentsId: page.id, url: 'https://external.example/resource' });
    emit({ ...request, webContentsId: page.id, resourceType: 'mainFrame' });
    emit({ ...request, webContentsId: 2 });
    page.emit('console-message', { level: 'error', message: 'TypeError: private-message',
      sourceId: origin + '/secret-script?auth=private-source', lineNumber: 23, frame: { url: page.url },
    });
    page.emit('console-message', { level: 'error', frame: { url: 'https://iframe.example' } });
    page.emit('console-message', { level: 'warning', frame: { url: page.url } });
    const first = tap.request({ mode: 'read', after: 0, limit: 1 });
    assert.deepEqual(first.rows, [{ seq: 1, kind: 'http', status: 429, resourceType: 'xhr', method: 'GET',
      routeId: first.rows[0].routeId }]);
    assert.match(first.rows[0].routeId, /^[a-f0-9]{12}$/);
    const second = tap.request({ mode: 'read', after: first.next });
    assert.deepEqual(second.rows, [{ seq: 2, kind: 'console', category: 'TypeError', line: 23, sourceId: second.rows[0].sourceId }]);
    assert.match(second.rows[0].sourceId, /^[a-f0-9]{12}$/);
    assert.equal(second.next, 2);
    assert.equal(tap.request({ mode: 'read' }).rows.length, 0);
    assert.doesNotMatch(JSON.stringify([first, second, tap.current.document]), /private|secret|https/i);
  } finally { tap.stop(); }
});

test('page errors multiplex tabs within a session and clear on top-level navigation', () => {
  const currentSession = session();
  const left = contents(1, currentSession), right = contents(2, currentSession);
  const a = new PageErrorTap(left), b = new PageErrorTap(right);
  try {
    a.start();
    b.start();
    currentSession.webRequest.redirect({ ...request, statusCode: 302, webContentsId: right.id });
    left.emit('did-start-navigation', { isMainFrame: false });
    left.emit('did-navigate-in-page', {}, origin + '/child#section', false, 111, 2);
    assert.equal(a.read().active, true);
    assert.equal(a.read().rows.length, 0);
    assert.equal(b.read().rows[0].status, 302);
    left.emit('did-navigate-in-page', {}, origin + '/app#section', true, 111, 1);
    assert.equal(a.read().active, false);
    currentSession.webRequest.completed({ ...request, webContentsId: right.id });
    assert.equal(b.read().rows[0].status, 429);
    right.emit('destroyed');
    assert.equal(b.read().active, false);
    assert.equal(currentSession.webRequest.completed, undefined);
    assert.equal(right.listenerCount('console-message'), 0);
  } finally { a.stop(); b.stop(); }
});

test('reloading the same document keeps the stream active and resets its cursor', () => {
  const page = contents(7);
  const tap = new PageErrorTap(page);
  try {
    tap.start();
    const emit = page.session.webRequest.completed;
    emit({ ...request, webContentsId: page.id });
    assert.equal(tap.read().next, 1);
    page.emit('did-start-navigation', { url: page.url, isMainFrame: true, isSameDocument: false });
    emit({ ...request, webContentsId: page.id }); // Work still finishing in the outgoing document.
    assert.deepEqual(tap.read(0), { active: true, rows: [], next: 1, dropped: 0 });
    page.emit('did-navigate', {}, page.url, 500);
    emit({ ...request, webContentsId: page.id, statusCode: 404 });
    const receipt = tap.read(0);
    assert.deepEqual(receipt.rows.map(({ seq, status, resourceType }) => ({ seq, status, resourceType })), [
      { seq: 2, status: 500, resourceType: 'mainFrame' }, { seq: 3, status: 404, resourceType: 'xhr' },
    ]);
    assert.equal(receipt.dropped, 0);
    page.emit('did-start-navigation', { url: page.url, isMainFrame: true, isSameDocument: false });
    page.emit('will-redirect', { url: 'https://elsewhere.example/', isMainFrame: true });
    emit({ ...request, webContentsId: page.id });
    assert.deepEqual(tap.read(0), { active: false, rows: [], next: 3, dropped: 0 });
  } finally { tap.stop(); }
});

test('page error cursors account for a bounded buffer and expiry', async () => {
  const page = contents(1);
  const tap = new PageErrorTap(page, { ttlMs: 200 });
  try {
    tap.start();
    for (let row = 0; row < 70; row++) page.session.webRequest.completed({ ...request, webContentsId: page.id });
    const first = tap.read(0, 20);
    assert.equal(first.dropped, 6);
    assert.equal(first.rows.length, 20);
    assert.equal(first.next, 26);
    assert.equal(tap.read(first.next, 1).rows[0].seq, 27);
    assert.throws(() => tap.read(0, 21), /cursor or row limit/);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.deepEqual(tap.read(0), { active: false, rows: [], next: 70, dropped: 0 });
  } finally { tap.stop(); }
});

test('gateway allows only start, stop, and bounded page error reads', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-page-errors-'));
  const gateway = await startGateway({ endpointFile: path.join(directory, 'endpoint.json'), dispatch() { return {}; } });
  t.after(async () => { await gateway.close(); await fs.rmdir(directory); });
  const { port, token } = JSON.parse(await fs.readFile(gateway.endpointFile, 'utf8'));
  const send = async (mode, args = {}) => (await fetch(`http://127.0.0.1:${port}/command`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ action: 'pageErrors', args: { id: 'tab-1', mode, ...args } }),
  })).status;
  assert.equal(await send('start'), 200);
  assert.equal(await send('read', { after: 12, limit: 20 }), 200);
  assert.equal(await send('read', { limit: 21 }), 400);
  assert.equal(await send('stop', { after: 12 }), 400);
  assert.equal(await send('start', { includeBody: true }), 400);
});
