'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { CrawlManager } = require('../src/crawl.cjs');

async function until(check, limit = 5000, describeTimeout = () => 'Crawl state did not settle') {
  const stop = Date.now() + limit;
  while (Date.now() < stop) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  assert.fail(describeTimeout());
}

async function fixture(t, route, options) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-crawl-'));
  const root = path.join(directory, 'data');
  const windows = { a: { collectionEnabled: true, batchEnabled: false }, b: { collectionEnabled: false, batchEnabled: true } };
  const counts = new Map();
  const server = http.createServer((req, res) => {
    counts.set(req.url, (counts.get(req.url) || 0) + 1);
    route(req, res, counts.get(req.url));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const create = () => new CrawlManager({ root, getWindow: (id) => windows[id], ...options });
  const crawler = create();
  t.after(async () => {
    await crawler.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });
  return { crawler, create, windows, counts, base };
}

function json(response, body) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function completed(manager, id) {
  // Completion includes durable disk writes, which can queue behind other test files on CI.
  const settleLimit = 15_000;
  let last;
  return until(() => {
    last = manager.list().find((job) => job.id === id);
    return last && !['running', 'stopping'].includes(last.status) && last;
  }, settleLimit, () => `Crawl ${id} did not finish within ${settleLimit}ms ` +
    `(${last?.status || 'not listed'}, ${last?.progress?.done ?? 0} committed rows)`);
}

test('manual per-window gate, streamed JSON and HTML, scoped links and redirects', async (t) => {
  const { crawler, windows, counts, base } = await fixture(t, (req, res) => {
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers.authorization, undefined);
    if (req.url === '/site') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write('<title>Report &amp; sales</title><h1>Sales ');
      res.write('reports</h1><script>invisible script</script><p>Caf');
      res.end('é</p><a href="/site/index#top">orders</a><a href="/site/index#again">duplicate</a><a href="/outside">escaped</a><a href="/site/jump">redirect</a><a href="/site/large">large</a>');
    } else if (req.url === '/site/index') {
      json(res, { items: [{ amount: 41 }], access_token: 'hidden', links: { next: { href: '/site/page/2' } } });
    } else if (req.url === '/site/page/2') json(res, { items: [42] });
    else if (req.url === '/site/jump') {
      res.writeHead(302, { location: '/outside' });
      res.end();
    } else if (req.url === '/site/large') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('A'.repeat(1000));
      res.end('B'.repeat(1000));
    } else json(res, { escaped: true });
  });
  const project = { seeds: [base + '/site', base + '/site#duplicates-removed'],
    followLinks: true, scope: [base + '/site'], maxPages: 10, maxBytes: 1024 };
  await assert.rejects(crawler.submit({ id: 'b', project }), /打开采集模式/);
  assert.equal(counts.size, 0);
  const job = await crawler.submit({ id: 'a', project });
  windows.a.collectionEnabled = false;
  const finished = await completed(crawler, job.id);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.progress.done, 5);
  assert.equal(finished.progress.succeeded, 3);
  assert.equal(finished.progress.failed, 2);
  assert.equal(counts.get('/site'), 1);
  assert.equal(counts.get('/site/index'), 1);
  assert.equal(counts.has('/outside'), false);
  const result = await crawler.rows({ id: 'a', jobId: job.id, limit: 3 });
  assert.equal(result.next, 3);
  assert.equal(result.done, false);
  const latter = await crawler.rows({ id: 'a', jobId: job.id, after: result.next });
  assert.equal(latter.done, true);
  const rows = [...result.rows, ...latter.rows];
  assert.equal(rows.find((row) => row.url.endsWith('/site')).title, 'Report & sales');
  assert.equal(rows.find((row) => row.url.endsWith('/site')).text.includes('invisible script'), false);
  assert.match(rows.find((row) => row.url.endsWith('/site')).text, /Café/);
  assert.deepEqual(rows.find((row) => row.url.endsWith('/site/index')).data.items, [{ amount: 41 }]);
  assert.equal(rows.find((row) => row.url.endsWith('/site/index')).data.access_token, '[已隐藏]');
  assert.match(rows.find((row) => row.url.endsWith('/site/jump')).error, /超出采集范围/);
  assert.match(rows.find((row) => row.url.endsWith('/site/large')).error, /字节上限/);
  assert.deepEqual(crawler.summaries('a')[0].project, { render: 'http', strategy: 'auto', seedCount: 1, maxPages: 10, concurrency: 8 });
  await assert.rejects(crawler.rows({ id: 'b', jobId: job.id }), /找不到/);
});

test('an oversized row stays complete in NDJSON while the Agent page stays small', async (t) => {
  const { crawler, base } = await fixture(t, (req, res) => json(res, {
    url: req.url, values: Array.from({ length: 200 }, (_, index) => ('row-' + index + '-').padEnd(450, 'x'))
  }));
  const job = await crawler.submit({ id: 'a', project: { seeds: [base + '/first', base + '/second'] } });
  const final = await completed(crawler, job.id);
  assert.equal(final.progress.succeeded, 2);
  const first = await crawler.rows({ id: 'a', jobId: job.id, limit: 1 });
  assert.equal(first.next, 1);
  assert.equal(first.done, false);
  assert.equal(first.rows[0].truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 4096);
  const tail = await crawler.rows({ id: 'a', jobId: job.id, after: first.next, limit: 1 });
  assert.equal(tail.next, 2);
  assert.equal(tail.done, true);
  assert.notEqual(tail.rows[0].url, first.rows[0].url);
  const written = (await fs.readFile(final.resultFile, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(written[0].data.values.length, 200);
  assert.equal(written[1].data.values.length, 200);
});

test('row projections preserve the saved data and the running crawl emits a heartbeat with no results yet', async (t) => {
  let activeResponse;
  const { crawler, base } = await fixture(t, (_request, response) => { activeResponse = response; });
  const job = await crawler.submit({ id: 'a', project: { seeds: [base + '/first'] } });
  await until(() => activeResponse);
  const baseline = crawler.list('a')[0].updatedAt;
  const heartbeat = await until(() => {
    const record = crawler.list('a')[0];
    return record.updatedAt > baseline && record;
  });
  assert.equal(heartbeat.status, 'running');
  assert.equal(heartbeat.progress.done, 0);
  activeResponse.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  activeResponse.end('<main>Hi 🍦!<a href="/link"> next</a></main>');
  const finished = await completed(crawler, job.id);
  const args = { id: 'a', jobId: job.id };
  const original = await crawler.rows(args);
  const compact = await crawler.rows({ ...args, includeLinks: false, maxTextChars: 4 });
  const noText = await crawler.rows({ ...args, maxTextChars: 0 });
  assert.deepEqual(original.rows[0].links, [base + '/link']);
  assert.equal(compact.rows[0].text, 'Hi ');
  assert.equal(Object.hasOwn(compact.rows[0], 'links'), false);
  assert.equal(compact.rows[0].truncated, true);
  assert.equal(noText.rows[0].text, '');
  assert.equal(original.next, compact.next);
  assert.deepEqual(JSON.parse(await fs.readFile(finished.resultFile, 'utf8')), original.rows[0]);
  await assert.rejects(crawler.rows({ ...args, includeLinks: 'false' }), /includeLinks/);
  await assert.rejects(crawler.rows({ ...args, maxTextChars: -1 }), /每行正文/);
});

test('concurrency increases loopback rows per second while respecting the per-origin limit', async (t) => {
  let measuring = false;
  let open = 0;
  let peak = 0;
  const sockets = new Set();
  const { crawler, base } = await fixture(t, (req, res) => {
    if (measuring) sockets.add(req.socket);
    open += 1;
    peak = Math.max(peak, open);
    setTimeout(() => { open -= 1; json(res, { index: Number(req.url.split('/').pop()) }); }, 50);
  });
  const total = 28;
  const run = async (label, perOrigin) => {
    const seeds = Array.from({ length: total }, (_, index) => base + '/' + label + '/' + (index + 1));
    const started = Date.now();
    const job = await crawler.submit({ id: 'a', project: { seeds, maxPages: total, concurrency: 8, perOrigin } });
    const result = await completed(crawler, job.id);
    const output = await crawler.rows({ id: 'a', jobId: job.id, limit: total });
    assert.equal(result.status, 'completed', result.error);
    assert.equal(output.rows.length, total);
    assert.equal(new Set(output.rows.map((row) => row.data.index)).size, total);
    return Date.now() - started;
  };
  const sequential = await run('sequential', 1);
  assert.equal(peak, 1);
  peak = 0;
  measuring = true;
  const concurrent = await run('concurrent', 4);
  assert.equal(peak, 4);
  assert.ok(sockets.size < total, 'connections are reused by the HTTP client');
  assert.ok(sequential >= concurrent * 1.8, 'concurrent fixture should substantially beat sequential');
  t.diagnostic(JSON.stringify({ count: total, sequentialMs: sequential, concurrentMs: concurrent,
    sequentialRowsPerSecond: +(total / (sequential / 1000)).toFixed(2),
    concurrentRowsPerSecond: +(total / (concurrent / 1000)).toFixed(2), maxConcurrent: peak, reusedSockets: sockets.size }));
});

test('resume repairs an incomplete WAL tail and ignores stale metadata without crawling committed URLs again', async (t) => {
  const { crawler, create, windows, counts, base } = await fixture(t, (req, res) => {
    const value = Number(req.url.split('/').pop());
    setTimeout(() => json(res, { value, next: value < 6 ? '/rows/' + (value + 1) : null }), 100);
  });
  windows.a.profileId = 'original-test-profile';
  const job = await crawler.submit({ id: 'a', project: {
    seeds: [base + '/rows/1'], scope: [base + '/rows'], followLinks: true, maxPages: 6, concurrency: 1,
    purpose: 'Weekly report collection',
  } });
  await until(() => crawler.list('a')[0].progress.done >= 2);
  const stopped = await crawler.stop(job.id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.hasCheckpoint, true);
  const original = await crawler.rows({ id: 'a', jobId: job.id });
  const counters = new Map(counts);
  await crawler.close();
  const recordPath = path.join(path.dirname(job.resultFile), 'crawl.json');
  await fs.appendFile(job.resultFile, '{"requestedUrl":"uncommitted');
  await fs.writeFile(recordPath, JSON.stringify({ ...stopped, status: 'running', progress: { done: 0 } }));

  const recovered = create();
  t.after(() => recovered.close());
  assert.equal(recovered.list('a')[0].status, 'interrupted');
  assert.equal(recovered.summaries('a')[0].purpose, 'Weekly report collection');
  assert.equal(recovered.summaries('a')[0].profileId, 'original-test-profile');
  windows.b.collectionEnabled = true;
  await assert.rejects(recovered.resume({ id: 'b', jobId: job.id }), /找不到此窗口/);
  windows.a.collectionEnabled = false;
  await assert.rejects(recovered.resume({ id: 'a', jobId: job.id }), /打开采集模式/);
  windows.a.profileId = 'other-test-profile';
  await assert.rejects(recovered.resume({ id: 'a', jobId: job.id }, { priorApproval: true }), /返回原 Profile/);
  windows.a.profileId = 'original-test-profile';
  await recovered.resume({ id: 'a', jobId: job.id }, { priorApproval: true });
  assert.equal(windows.a.collectionEnabled, false, 'resume does not change the Profile mode');
  const finish = await completed(recovered, job.id);
  assert.equal(finish.status, 'completed', finish.error);
  const { rows } = await recovered.rows({ id: 'a', jobId: job.id });
  assert.deepEqual(rows.map((row) => row.data.value).sort(), [1, 2, 3, 4, 5, 6]);
  for (const row of original.rows) {
    const route = new URL(row.requestedUrl).pathname;
    assert.equal(counts.get(route), counters.get(route));
  }
  assert.equal((await fs.readFile(job.resultFile, 'utf8')).includes('uncommitted'), false);
});

test('honors Retry-After and never exceeds the durable daily request budget including retries', async (t) => {
  let firstFailure;
  let firstSuccess;
  const { crawler, create, base, counts } = await fixture(t, (_req, res, count) => {
    if (count === 1) {
      firstFailure = Date.now();
      res.writeHead(503, { 'retry-after': '1' });
      res.end();
    } else {
      firstSuccess = Date.now();
      json(res, { ok: true });
    }
  }, { maxRequestsPerDay: 2 });
  const first = await crawler.submit({ id: 'a', project: { seeds: [base + '/retry'], retries: 1, maxPages: 1 } });
  assert.equal((await completed(crawler, first.id)).progress.succeeded, 1);
  assert.ok(firstSuccess - firstFailure >= 950);
  assert.equal(counts.get('/retry'), 2);
  await crawler.close();
  const replacement = create();
  t.after(() => replacement.close());
  const second = await replacement.submit({ id: 'a', project: { seeds: [base + '/beyond'], maxPages: 1 } });
  const blocked = await completed(replacement, second.id);
  assert.equal(blocked.status, 'interrupted');
  assert.match(blocked.error, /每日 HTTP 请求上限/);
  assert.equal(counts.has('/beyond'), false);
});

test('releases idle origins after the last Retry-After expires without another request', async (t) => {
  const { crawler, base } = await fixture(t, (_req, res) => json(res, {}));
  await crawler.withOrigin(base, new AbortController().signal, state => {
    state.cooldown = Date.now() + 100;
  });
  assert.ok(crawler.origins.has(base));
  await until(() => crawler.origins.size === 0);
});

test('only invokes the explicitly selected Chromium bridge and checks the bridge scope', async (t) => {
  const calls = [];
  const { crawler, base, counts } = await fixture(t, (_req, res) => json(res, {}), {
    browserPage: async (options) => {
      calls.push(options);
      assert.equal(options.inScope(options.url), true);
      assert.equal(options.inScope(new URL('/outside', options.url).href), false);
      assert.deepEqual(options.scope, [{ origin: new URL(options.url).origin, pathname: '/site' }]);
      return { url: options.url, status: 200, title: 'Rendered', text: 'Dynamically loaded result', links: [] };
    },
  });
  const job = await crawler.submit({ id: 'a', project: {
    seeds: [base + '/site'], scope: [base + '/site'], maxPages: 1, render: 'browser',
    readySelector: '.data', concurrency: 12, requestTimeoutMs: 4000,
  } });
  assert.equal(job.project.concurrency, 12);
  assert.equal((await completed(crawler, job.id)).progress.succeeded, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].jobId, job.id);
  assert.equal(calls[0].requestTimeoutMs, 4000);
  assert.equal(calls[0].readySelector, '.data');
  assert.equal(counts.size, 0);
});

test('fast starts immediately, compatibility repair persists per origin and strict fast never switches', async t => {
  const calls = [];
  const { crawler, base } = await fixture(t, (_req, res) => json(res, {}), {
    browserPage: async ({ url, strategy }) => {
      const label = new URL(url).pathname;
      calls.push([label, strategy]);
      if (strategy === 'fast' && ['/dependent', '/strict'].includes(label)) {
        throw Object.assign(Error('Required content did not load'), { code: 'readiness_timeout', mediaBlocked: true });
      }
      if (label === '/denied') return { url, status: 403 };
      return { url, status: 200, text: 'Verified page data', links: [] };
    },
  });
  const crawl = async (paths, strategy) => {
    const job = await crawler.submit({ id: 'a', project: {
      seeds: paths.map(label => base + label), render: 'browser', strategy, readySelector: '.data',
      concurrency: 1, maxPages: paths.length, retries: 0,
    } });
    await completed(crawler, job.id);
    return (await crawler.rows({ id: 'a', jobId: job.id })).rows;
  };
  const rows = await crawl(['/dependent', '/next']);
  assert.deepEqual(calls.splice(0), [['/dependent', 'fast'], ['/dependent', 'cautious'], ['/next', 'cautious']]);
  assert.equal(rows[0].attempts, 2);
  assert.equal(rows[0].fallbackReason, 'media_filtered_readiness_timeout');
  assert.equal(rows[1].strategy, 'cautious');
  assert.equal((await crawl(['/strict'], 'fast'))[0].attempts, 1);
  assert.equal((await crawl(['/denied']))[0].status, 403);
  assert.equal((await crawl(['/normal'], 'cautious'))[0].strategy, 'cautious');
  assert.deepEqual(calls, [['/strict', 'fast'], ['/denied', 'fast'], ['/normal', 'cautious']]);
});

test('pauses the frontier during manual verification and preserves a checkpoint when observation ends', async t => {
  const calls = [];
  const release = Promise.withResolvers();
  const { crawler, base } = await fixture(t, (_req, res) => json(res, {}), {
    browserPage: async ({ url, onVerification, signal }) => {
      calls.push(url);
      onVerification({ url, state: 'watching' });
      await Promise.race([release.promise, delay(10_000, undefined, { signal, ref: false })]);
      onVerification({ url, state: 'expired' });
      throw Object.assign(Error('Verification ended'), { code: 'verification_required' });
    },
  });
  const job = await crawler.submit({ id: 'a', project: {
    seeds: [base + '/manual', base + '/next'], render: 'browser', retries: 4, concurrency: 1,
  } });
  await until(() => crawler.summaries()[0]?.verification?.state === 'watching');
  assert.deepEqual(calls, [base + '/manual']);
  release.resolve();
  const terminal = await completed(crawler, job.id);
  assert.equal(terminal.status, 'interrupted');
  assert.equal(terminal.verification.state, 'expired');
  assert.equal(terminal.hasCheckpoint, true);
  assert.equal(terminal.progress.done, 0);
  assert.equal(calls.length, 1);
});
