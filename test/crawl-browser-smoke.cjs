'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { app } = require('electron');
const { CrawlBrowserPool } = require('../src/crawl-browser.cjs');
const { withinScope } = require('../src/crawl-url.cjs');

if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);

async function until(check) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  throw Error('Timed out waiting for renderer dispatch.');
}

async function checkFairQueue(origin, scope, holds, requests) {
  let available = 8 * 1024 ** 3;
  const pool = new CrawlBrowserPool(4, () => available);
  const page = (jobId, name, options) => pool.page({
    jobId, url: origin + '/catalog/pool/' + name, scope, inScope: url => withinScope(url, scope),
    maxBytes: 32000, requestTimeoutMs: 9000, ...options,
  });
  const settled = [];
  const run = (...args) => {
    const result = page(...args);
    settled.push(result);
    result.catch(() => {});
    return result;
  };
  try {
    const initial = ['a', 'b', 'c', 'd'].map(name => run(name, name));
    await until(() => holds.size === 4);
    assert.equal(pool.workers.filter(worker => worker.busy).length, 4);
    assert.equal(pool.slots.length, 4);
    available = 32 * 1024 ** 2;
    assert.equal(pool.capacity(), 1);
    available = 8 * 1024 ** 3;

    const continuation = run('a', 'next-a');
    const longTail = run('a', 'long-tail-a');
    const waiting = run('e', 'fresh-e', { requestTimeoutMs: 1500 });
    const cancel = new AbortController();
    const cancelled = run('cancelled', 'cancelled', { signal: cancel.signal });
    cancel.abort(Error('Test cancelled while queued.'));
    await assert.rejects(cancelled, /cancelled while queued/);
    await delay(1600);
    assert.ok(!requests.has('fresh-e'), 'waiting consumes no rendering request timeout');

    holds.get('a')(true);
    await initial[0];
    await until(() => holds.has('next-a'));
    assert.match(requests.get('next-a'), /poolFixture=retired/, 'a warm worker keeps its job-local state');
    holds.get('next-a')();
    await continuation;
    await until(() => holds.has('fresh-e'));
    assert.ok(!requests.has('long-tail-a'), 'a waiting job is served ahead of the continuing job’s backlog');
    holds.get('fresh-e')();
    const fresh = await waiting;
    assert.equal(fresh.status, 200);
    assert.equal(requests.get('fresh-e'), '', 'reassigned partition has no prior-job cookies');
    assert.ok(!requests.has('cancelled'));
    assert.equal(pool.slots.length, 4, 'renderers reuse the bounded number of partitions');

    for (const name of ['b', 'c', 'd']) holds.get(name)();
    await Promise.all(initial);
    await until(() => holds.has('long-tail-a'));
    holds.get('long-tail-a')();
    await longTail;
    const controller = new AbortController();
    const active = run('retired', 'close-during-capture', { signal: controller.signal });
    await until(() => holds.has('close-during-capture'));
    pool.closeJob('retired');
    await assert.rejects(active, /任务已结束/);

    const wakeAt = Date.now() + 1000;
    const cooling = run('cooling', 'cooling', { availableAt: () => wakeAt });
    const other = run('other', 'different');
    await until(() => holds.has('different'));
    assert.ok(!requests.has('cooling'), 'a rate-limited origin does not occupy a renderer');
    holds.get('different')();
    await other;
    await until(() => holds.has('cooling'));
    holds.get('cooling')();
    await cooling;
    return { peak: 4, pressureCapacity: 1, fairTurn: true, cancelledWhileQueued: true, wipedSession: true, originCooldown: true };
  } finally {
    pool.close();
    await Promise.allSettled(settled);
  }
}

async function main() {
  let slowResponses = 0;
  const holds = new Map();
  const requests = new Map();
  const assets = new Set();
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const send = (status, content) => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      response.end(content);
    };
    if (pathname.startsWith('/catalog/pool/')) {
      const name = pathname.split('/').at(-1);
      requests.set(name, request.headers.cookie || '');
      const finish = retired => {
        if (retired) response.setHeader('set-cookie', 'poolFixture=retired; Path=/; HttpOnly');
        send(200, '<title>Pool fixture</title><p>Rendered.</p>');
      };
      holds.set(name, retired => {
        holds.delete(name);
        finish(retired);
      });
      return;
    }
    if (pathname.startsWith('/catalog/assets/')) {
      assets.add(pathname);
      const file = pathname.split('/').at(-1);
      if (file === 'style.css') {
        response.writeHead(200, { 'content-type': 'text/css' });
        response.end("@font-face{font-family:fixture;src:url('font.woff2')} body{font-family:fixture, sans-serif}");
      } else if (file === 'script.js') {
        response.writeHead(200, { 'content-type': 'application/javascript' });
        response.end("document.body.dataset.script = 'ran';");
      } else if (file === 'nested') {
        send(200, '<audio src="nested.wav" preload="auto" controls></audio>');
      } else response.writeHead(404).end();
      return;
    }
    if (pathname.startsWith('/catalog/resource-check/')) {
      const set = pathname.split('/').at(-1);
      const base = '/catalog/assets/' + set + '/';
      send(200, `<title>Resource fixture</title><link rel="stylesheet" href="${base}style.css">
        <main><p>Resource requests retained</p><img src="${base}image.png" alt="test image"></main>
        <script src="${base}script.js"></script>
        <audio src="${base}main.wav" preload="auto" controls></audio><iframe src="${base}nested"></iframe>`);
      return;
    }
    if (pathname.endsWith('/challenge')) {
      send(403, '<title>Fixture gate</title><main><form id="challenge-form"><button>Mock verification</button></form></main>' +
        '<!--' + 'fixture'.repeat(100) + '-->');
      return;
    }
    if (pathname.endsWith('/after-check') || pathname.endsWith('/queued-check') || pathname.endsWith('/cancelled-check')) {
      assets.add(pathname);
      send(200, '<title>Fixture data</title><main><h1 class="ready">Data available</h1></main>');
      return;
    }
    if (pathname.endsWith('/plain-forbidden')) return send(403, '<title>Denied</title><main><h1>Access denied</h1></main>');
    if (pathname.endsWith('/slow')) {
      const timer = setTimeout(() => {
        slowResponses += 1;
        send(200, 'Nonessential frame');
      }, 1800);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    if (pathname.endsWith('/unavailable')) {
      response.setHeader('retry-after', '2');
      send(503, '<iframe src="/catalog/slow"></iframe>Unavailable');
      return;
    }
    if (pathname.endsWith('/never-ready')) {
      send(200, '<title>Waiting for data</title>');
      return;
    }
    const outside = Array.from({ length: 260 }, (_, index) => `<a href="/outside/${index}">Outside</a>`).join('');
    const repeats = Array.from({ length: 260 }, (_, index) => `<a href="/catalog/repeated#${index}">Repeat</a>`).join('');
    send(200, `<title>Catalogue</title><link rel="next" href="/catalog/page-2">
      <iframe src="/catalog/slow"></iframe>${outside}${repeats}
      <a href="/catalog/target">A distinct product</a><a href="/catalog/private?access_token=sample">Private URL</a>
      <script>document.addEventListener('DOMContentLoaded', () => setTimeout(() => {
        const data = document.createElement('p'); data.className = 'ready';
        data.textContent = 'Inventory 37'; document.body.append(data);
      }, 50));</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pool = new CrawlBrowserPool(1);
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const scope = [{ origin, pathname: '/catalog' }];
    const read = (pathname, options = {}) => pool.page({ jobId: 'ready-smoke', url: origin + pathname,
      inScope: url => withinScope(url, scope), scope, maxBytes: 64000, requestTimeoutMs: 7000, ...options });
    const took = async (pathname, options) => {
      const started = performance.now();
      const result = await read(pathname, options);
      return { result, elapsedMs: Math.round(performance.now() - started) };
    };
    const ready = await took('/catalog/early', { readySelector: '.ready' });
    assert.equal(ready.result.status, 200);
    assert.match(ready.result.text, /Inventory 37/);
    assert.equal(slowResponses, 0, 'Ready-mode capture must finish before the unrelated frame responds');
    assert.deepEqual(ready.result.links, ['/catalog/page-2', '/catalog/repeated', '/catalog/target'].map(path => origin + path));

    const full = await took('/catalog/full');
    assert.equal(full.result.text, ready.result.text);
    assert.deepEqual(full.result.links, ready.result.links);
    assert.equal(slowResponses, 1, 'Capture without a readiness selector keeps full-load semantics');

    const failures = [];
    const unavailable = await took('/catalog/unavailable', { readySelector: '.ready', onResponse: failure => failures.push(failure) });
    assert.equal(unavailable.result.status, 503);
    assert.equal(unavailable.result.text, undefined);
    assert.equal(slowResponses, 1, 'HTTP failures cannot enter readiness waiting');
    assert.deepEqual(failures, [{ status: 503, url: origin + '/catalog/unavailable', retryAfter: '2' }]);

    await assert.rejects(read('/catalog/never-ready', { readySelector: '.ready', signal: AbortSignal.timeout(250) }));
    const recovered = await read('/catalog/recover', { readySelector: '.ready' });
    assert.match(recovered.text, /Inventory 37/);
    await read('/catalog/resource-check/fast');
    await read('/catalog/resource-check/cautious', { strategy: 'cautious' });
    for (const strategy of ['fast', 'cautious']) {
      for (const name of ['style.css', 'font.woff2', 'script.js', 'image.png', 'nested.wav']) {
        assert.ok(assets.has(`/catalog/assets/${strategy}/${name}`), `${strategy} must retain ${name}`);
      }
    }
    assert.ok(!assets.has('/catalog/assets/fast/main.wav'), 'Fast skips only main-document media');
    assert.ok(assets.has('/catalog/assets/cautious/main.wav'), 'Cautious permits main-document media');
    await assert.rejects(read('/catalog/resource-check/fast-timeout', { readySelector: '#missing', requestTimeoutMs: 850 }),
      { code: 'readiness_timeout', mediaBlocked: true });
    await assert.rejects(read('/catalog/never-ready', { readySelector: '#missing', requestTimeoutMs: 850 }),
      { code: 'readiness_timeout', mediaBlocked: false });
    const forbidden = await read('/catalog/plain-forbidden', { readySelector: '.ready', onVerification() {
      assert.fail('An ordinary HTTP 403 must not create a verification handoff');
    } });
    assert.equal(forbidden.status, 403);

    const handoff = new CrawlBrowserPool(2, () => 8 * 1024 ** 3);
    const visits = [];
    const render = (pathname, options = {}) => handoff.page({ jobId: 'gate-smoke', url: origin + pathname,
      inScope: url => withinScope(url, scope), scope, maxBytes: 64000, requestTimeoutMs: 1400, ...options });
    try {
      const challenged = render('/catalog/challenge', { readySelector: '.ready', onVerification: event => visits.push(event.state) });
      challenged.catch(() => {});
      await Promise.race([
        until(() => visits.includes('watching') && handoff.workers.some(worker => worker.window.isVisible())),
        challenged.then(result => { throw Error(`Expected a manual handoff, received status ${result.status}.`); }),
      ]);
      const visible = handoff.workers.find(worker => worker.window.isVisible());
      assert.equal(visible.window.getTitle(), '需要人工验证');
      const queued = render('/catalog/queued-check');
      queued.catch(() => {});
      await render('/catalog/after-check', { jobId: 'independent-job' });
      assert.ok(!assets.has('/catalog/queued-check'), 'The challenged job stays paused while a different job proceeds');
      // A controlled fixture navigation stands in for the user's interaction in this same native window.
      await visible.window.webContents.loadURL(origin + '/catalog/after-check');
      const resumed = await challenged;
      assert.equal(resumed.status, 200);
      assert.match(resumed.text, /Data available/);
      assert.deepEqual(visits, ['watching', 'cleared']);
      assert.equal((await queued).status, 200);
      assert.equal(visible.window.isVisible(), false);

      const cancelled = render('/catalog/challenge', { onVerification: event => visits.push(event.state) });
      cancelled.catch(() => {});
      await until(() => visits.length === 3 && handoff.workers.some(worker => worker.window.isVisible()));
      const pending = render('/catalog/cancelled-check');
      pending.catch(() => {});
      handoff.workers.find(worker => worker.window.isVisible()).window.close();
      await assert.rejects(cancelled, { code: 'verification_required' });
      await assert.rejects(pending, { code: 'verification_required' });
      assert.ok(!assets.has('/catalog/cancelled-check'));
      assert.deepEqual(visits, ['watching', 'cleared', 'watching', 'expired']);
    } finally { handoff.close(); }

    const expiryPool = new CrawlBrowserPool(1, () => 8 * 1024 ** 3, { verificationWaitMs: 70 });
    const expiredStages = [];
    try {
      const pending = expiryPool.page({ jobId: 'expiry-smoke', url: origin + '/catalog/challenge', scope,
        inScope: url => withinScope(url, scope), maxBytes: 64000, requestTimeoutMs: 1400, readySelector: '.ready',
        onVerification: event => expiredStages.push(event.state) });
      pending.catch(() => {});
      await until(() => expiredStages.includes('expired'));
      const visible = expiryPool.workers.find(worker => worker.window.isVisible());
      assert.ok(visible, 'The same verification window stays available after the observation expires');
      assert.equal(await expiryPool.confirmVerification('expiry-smoke'), false, 'Confirmation refuses a still-blocked page');
      await visible.window.webContents.loadURL(origin + '/catalog/after-check');
      await delay(1800);
      assert.deepEqual(expiredStages, ['watching', 'expired'], 'Automatic observation has stopped');
      assert.equal(await expiryPool.confirmVerification('expiry-smoke'), true);
      assert.match((await pending).text, /Data available/);
      assert.deepEqual(expiredStages, ['watching', 'expired', 'cleared']);
      assert.equal(await expiryPool.confirmVerification('expiry-smoke'), false);
    } finally { expiryPool.close(); }
    const scheduling = await checkFairQueue(origin, scope, holds, requests);
    console.log(JSON.stringify({ readyMs: ready.elapsedMs, fullMs: full.elapsedMs, failureMs: unavailable.elapsedMs,
      scopedUniqueLinks: ready.result.links.length, slowResponses, recovered: true, strategies: true,
      typedTimeout: true, verificationHandoff: true, confirmationAfterExpiry: true, scheduling }));
  } finally {
    pool.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

app.on('window-all-closed', () => {});
app.whenReady().then(main).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
