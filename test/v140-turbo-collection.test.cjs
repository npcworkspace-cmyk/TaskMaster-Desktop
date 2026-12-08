'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { BrowserEngine } = require('../src/browser.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { ChromeCrawlBrowserPool } = require('../src/crawl-chrome.cjs');
const { CrawlManager } = require('../src/crawl.cjs');
const { runAuthenticatedFanout, FanoutJobManager } = require('../src/fanout.cjs');
const { JobManager } = require('../src/jobs.cjs');
const { exportJobResults } = require('../src/export-results.cjs');
const { toolsFor } = require('../tools/taskmaster.cjs');
const { mcpGuides } = require('../tools/mcp-guides.cjs');

async function waitDone(check, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = check();
    if (val) return val;
    await delay(50);
  }
  assert.fail('Timed out waiting for collection job to settle');
}

test('v1.4.0 schema & MJS contract: interactive stays 25 tools, contract ships standard driver SDK & 3 minimal templates, require() rejected', () => {
  const interactive = toolsFor('interactive').map(t => t.tool.name);
  assert.equal(interactive.length, 25, 'interactive tool budget must stay strictly 25');
  assert.equal(interactive.includes('browser_fanout'), false);

  const full = toolsFor('full').map(t => t.tool);
  const crawlTool = full.find(t => t.name === 'browser_crawl');
  assert.ok(crawlTool.inputSchema.properties.project.properties.authenticated);
  assert.ok(crawlTool.inputSchema.properties.project.properties.resourcePolicy);
  assert.ok(crawlTool.inputSchema.properties.project.properties.extractMode);

  const fanoutTool = full.find(t => t.name === 'browser_fanout');
  assert.ok(fanoutTool.inputSchema.properties.group);
  assert.ok(fanoutTool.inputSchema.properties.targets);
  assert.ok(fanoutTool.inputSchema.properties.background);
  assert.ok(fanoutTool.inputSchema.properties.fastLoad);

  const rowsTool = full.find(t => t.name === 'browser_crawl_rows');
  assert.ok(rowsTool.inputSchema.properties.exportFormat);
  assert.deepEqual(rowsTool.inputSchema.required, ['jobId']);

  const resumeTool = full.find(t => t.name === 'browser_resume_job');
  assert.ok(resumeTool.inputSchema.properties.retryFailed);

  const guides = mcpGuides('full');
  const contract = guides.resources.get('taskmaster://docs/job-contract')?.text || '';
  assert.match(contract, /setResourceBlocking/);
  assert.match(contract, /api\.goto/);
  assert.match(contract, /api\.emitBatch/);
  assert.match(contract, /api\.step/);
  assert.match(contract, /模板 1/);
  assert.match(contract, /模板 2/);
  assert.match(contract, /模板 3/);
});

test('v1.4.0 HTTP crawl routes through Profile proxy when useProfileProxy:true & FanoutJobManager supports background resume + retryFailed + UTF-8 BOM CSV export', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v140-proxy-fan-'));
  let proxyHits = 0;

  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, path: req.url, label: '中文标题' }));
  });
  await new Promise(r => targetServer.listen(0, '127.0.0.1', r));
  const targetPort = targetServer.address().port;

  // Minimal HTTP forward proxy server
  const proxyServer = http.createServer((req, res) => {
    proxyHits++;
    const u = new URL(req.url);
    const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  await new Promise(r => proxyServer.listen(0, '127.0.0.1', r));
  const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

  const crawls = new CrawlManager({
    root: path.join(tmpDir, 'crawl'),
    getWindow: () => ({ id: 'w1', profileId: 'p1', collectionEnabled: true }),
    resolveHttpProxy: async pid => pid === 'p1' ? proxyUrl : null,
  });

  // FanoutJobManager with controlled transient failure on item #2 -> then retryFailed recovers it!
  let failOnce = true;
  const executedItems = [];
  const fanMgr = new FanoutJobManager({
    root: path.join(tmpDir, 'fanout'),
    async executeJob({ spec, onRow }) {
      for (const t of spec.targets || []) {
        executedItems.push(`${t.profile}:${t.url}`);
        if (t.profile === 'bit:acc2' && failOnce) {
          failOnce = false;
          await onRow({ profileId: t.profile, profileName: '比特账号2', url: t.url, ok: false, error: '代理超时' });
        } else {
          await onRow({
            profileId: t.profile,
            profileName: t.profile === 'bit:acc2' ? '比特账号2' : '本地账号1',
            url: t.url,
            ok: true,
            rows: [{ 账号: t.profile, 余额: '$128.50' }],
          });
        }
      }
    },
  });

  try {
    // 1. Proxied HTTP crawl
    const job = await crawls.submit({
      id: 'w1',
      project: {
        seeds: [`http://127.0.0.1:${targetPort}/proxied-check`],
        useProfileProxy: true,
        render: 'http',
      },
    });
    const settled = await waitDone(() => {
      const r = crawls.records.get(job.id);
      return r && !['running', 'stopping'].includes(r.status) ? r : null;
    });
    assert.equal(settled.status, 'completed', settled.error);
    assert.equal(settled.progress.succeeded, 1);
    assert.ok(proxyHits >= 1, 'HTTP crawl with useProfileProxy:true must traverse the Profile proxy');

    // 2. Background FanoutJobManager (mixed Chrome + BitBrowser targets) + retryFailed + CSV export!
    const fJob = await fanMgr.submit({
      kind: 'fanout_profiles',
      purpose: '双引擎账号余额巡检',
      spec: {
        targets: [
          { profile: 'chrome-1', url: `http://127.0.0.1:${targetPort}/a` },
          { profile: 'bit:acc2', url: `http://127.0.0.1:${targetPort}/b` },
        ],
      },
    });
    const fDone1 = await waitDone(() => {
      const r = fanMgr.records.get(fJob.id);
      return r && !['running', 'stopping'].includes(r.status) ? r : null;
    });
    assert.equal(fDone1.status, 'completed');
    assert.equal(fDone1.progress.succeeded, 1);
    assert.equal(fDone1.progress.failed, 1);

    // Retry ONLY the failed BitBrowser profile (chrome-1 must NOT run again!)
    executedItems.length = 0;
    await fanMgr.resume({ jobId: fJob.id, retryFailed: true });
    const fDone2 = await waitDone(() => {
      const r = fanMgr.records.get(fJob.id);
      return r && !['running', 'stopping'].includes(r.status) ? r : null;
    });
    assert.equal(fDone2.status, 'completed');
    assert.equal(fDone2.progress.succeeded, 2);
    assert.equal(fDone2.progress.failed, 0);
    assert.deepEqual(executedItems, [`bit:acc2:http://127.0.0.1:${targetPort}/b`], 'retryFailed must run ONLY the failed profile');

    // Export flattened CSV with UTF-8 BOM for Excel!
    const csvPath = path.join(tmpDir, 'out.csv');
    const exp = await fanMgr.exportResults({ jobId: fJob.id, format: 'csv', outputPath: csvPath });
    assert.equal(exp.ok, true);
    assert.equal(exp.rowCount, 2);
    const csvText = await fsp.readFile(csvPath, 'utf8');
    assert.equal(csvText.charCodeAt(0), 0xFEFF, 'CSV must begin with UTF-8 BOM for Windows Excel');
    assert.match(csvText, /比特账号2/);
    assert.match(csvText, /\$128\.50/);
  } finally {
    await crawls.close();
    await fanMgr.close();
    targetServer.close();
    proxyServer.close();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
});

test('v1.4.0 Real Chrome 158 E2E: turbo resource blocking + domcontentloaded speed, authenticated structured crawl + urlPattern + scrollSteps + retryFailed, warm-tab fanout, and standardized MJS driver (goto/scroll/emitBatch/step/checkpoint)', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v140-chrome-'));
  let blockedAssetHits = 0;
  let item2ShouldFail = true;
  const pageHits = new Map();

  const server = http.createServer((req, res) => {
    pageHits.set(req.url, (pageHits.get(req.url) || 0) + 1);
    const hasVipCookie = String(req.headers.cookie || '').includes('tm_vip=secret42');

    // Intentionally stalled non-essential resources (10s delay!) to prove turbo blocking + domcontentloaded skip them!
    if (/\.(png|woff2|mp4)$/i.test(req.url)) {
      blockedAssetHits++;
      setTimeout(() => {
        if (!res.writableEnded) { res.writeHead(200); res.end('slow-asset'); }
      }, 10_000).unref();
      return;
    }

    if (req.url === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'tm_vip=secret42; Path=/',
      });
      res.end('<!doctype html><title>VIP Login</title><h1>Signed In</h1>');
      return;
    }

    if (req.url === '/catalog') {
      if (!hasVipCookie) { res.writeHead(403); res.end('Forbidden'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>VIP Catalog</title>
        <link rel="stylesheet" href="data:text/css,@font-face{font-family:Slow;src:url('/slow.woff2');}">
        <img src="/slow-hero.png" width="100" height="100">
        <video src="/slow.mp4"></video>
        <main id="ready" style="min-height:3000px">
          <div class="card"><span class="name">商品甲</span><span class="price">199</span><a href="/items/1">详情1</a></div>
          <div class="card"><span class="name">商品乙</span><span class="price">299</span><a href="/items/2">详情2</a></div>
          <a href="/ignored/privacy">隐私条款</a>
        </main>
        <script>
          let appended = false;
          window.addEventListener('scroll', () => {
            if (!appended && window.scrollY > 100) {
              appended = true;
              const d = document.createElement('div');
              d.className = 'card';
              d.innerHTML = '<span class="name">懒加载商品丙</span><span class="price">399</span>';
              document.getElementById('ready').appendChild(d);
            }
          });
        </script>`);
      return;
    }

    if (req.url === '/items/1') {
      if (!hasVipCookie) { res.writeHead(403); res.end('Forbidden'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Item 1</title><div id="ready"><div class="card"><span class="name">详情甲</span><span class="price">199</span></div></div>');
      return;
    }

    if (req.url === '/items/2') {
      if (!hasVipCookie) { res.writeHead(403); res.end('Forbidden'); return; }
      if (item2ShouldFail) {
        res.writeHead(500);
        res.end('Temporary Upstream Error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Item 2</title><div id="ready"><div class="card"><span class="name">详情乙</span><span class="price">299</span></div></div>');
      return;
    }

    if (req.url.startsWith('/mjs-page/')) {
      const p = Number(req.url.split('/').pop()) || 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>MJS Page ${p}</title>
        <img src="/slow-hero.png">
        <div id="listReady">
          <div class="row"><span class="t">记录_${p}_A</span><span class="v">${p * 10}</span></div>
          <div class="row"><span class="t">记录_${p}_B</span><span class="v">${p * 10 + 1}</span></div>
        </div>`);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Ignored</title><p>Should not be crawled</p>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const chrome = new NativeChromeProvider({ userDataRoot: tmpDir });
  const pool = new ChromeCrawlBrowserPool({
    chromeProvider: chrome,
    profileConnProvider: async ({ profileId }) => {
      const inst = chrome.getInstance(profileId);
      return inst ? { conn: inst.conn, provider: 'chrome', profileId } : null;
    },
  });

  try {
    // Login on real Profile 'vip-prof' so cookies live inside this Profile!
    const opened = await chrome.openTab('vip-prof', { url: `${base}/login`, launchMode: 'headless' });
    const page = opened.page;
    const engine = new BrowserEngine({ view: { webContents: page, getVisible: () => true }, id: 'vip-win' });
    const winState = { id: 'vip-win', profileId: 'vip-prof', page, view: { webContents: page }, engine, collectionEnabled: true, batchEnabled: true };

    const crawls = new CrawlManager({
      root: path.join(tmpDir, 'crawls'),
      getWindow: id => id === 'vip-win' ? winState : null,
      browserPage: details => pool.page(details),
      onJobEnd: jobId => pool.closeJob(jobId),
    });

    // 1. Authenticated Turbo Structured Crawl with urlPattern + scrollSteps + retryFailed + CSV export!
    const t0 = Date.now();
    const crawlJob = await crawls.submit({
      id: 'vip-win',
      project: {
        purpose: 'VIP 登录态极速结构化采集',
        seeds: [`${base}/catalog`],
        scope: [base],
        followLinks: true,
        urlPattern: '/items/\\d+$',
        render: 'browser',
        authenticated: true,
        resourcePolicy: 'turbo',
        extractMode: 'rows',
        selector: '.card',
        fields: {
          name: { type: 'text', selector: '.name' },
          price: { type: 'number', selector: '.price' },
        },
        readySelector: '#ready',
        scrollSteps: 2,
        scrollDelayMs: 200,
        retries: 0,
        concurrency: 2,
        maxPages: 10,
      },
    });
    const done1 = await waitDone(() => {
      const r = crawls.records.get(crawlJob.id);
      return r && !['running', 'stopping'].includes(r.status) ? r : null;
    });
    const elapsed1 = Date.now() - t0;
    assert.equal(done1.status, 'completed', done1.error);
    assert.ok(elapsed1 < 8000, `Turbo crawl must skip 10s stalled assets (took ${elapsed1}ms)`);
    assert.equal(blockedAssetHits, 0, `Turbo resourcePolicy must block .png/.woff2/.mp4 completely (got ${blockedAssetHits} hits)`);
    assert.equal(pageHits.has('/ignored/privacy'), false, 'urlPattern must filter out non-matching links');
    assert.equal(done1.progress.succeeded, 2, 'catalog + /items/1 should succeed with VIP cookie');
    assert.equal(done1.progress.failed, 1, '/items/2 intentionally failed once');

    const rowsRes1 = await crawls.rows({ id: 'vip-win', jobId: crawlJob.id, limit: 20 });
    const catalogRow = rowsRes1.rows.find(r => r.url.endsWith('/catalog'));
    assert.ok(catalogRow?.rows?.some(r => r.name === '懒加载商品丙' && r.price === 399), `scrollSteps must capture lazy-loaded card: ${JSON.stringify(catalogRow?.rows)}`);

    // Now heal /items/2 and run retryFailed — must NOT re-fetch /catalog or /items/1!
    item2ShouldFail = false;
    const beforeCatalogHits = pageHits.get('/catalog');
    await crawls.retryFailed({ id: 'vip-win', jobId: crawlJob.id }, { priorApproval: true });
    const done2 = await waitDone(() => {
      const r = crawls.records.get(crawlJob.id);
      return r && !['running', 'stopping'].includes(r.status) ? r : null;
    });
    assert.equal(done2.status, 'completed');
    assert.equal(done2.progress.succeeded, 3);
    assert.equal(done2.progress.failed, 0);
    assert.equal(pageHits.get('/catalog'), beforeCatalogHits, 'retryFailed must NOT re-crawl already succeeded /catalog');

    const crawlCsv = path.join(tmpDir, 'crawl.csv');
    const expCrawl = await crawls.exportResults({ jobId: crawlJob.id, format: 'csv', outputPath: crawlCsv });
    assert.equal(expCrawl.ok, true);
    assert.ok(expCrawl.rowCount >= 5, `CSV should flatten all extracted cards (got ${expCrawl.rowCount})`);
    const crawlCsvText = await fsp.readFile(crawlCsv, 'utf8');
    assert.match(crawlCsvText, /懒加载商品丙/);
    assert.match(crawlCsvText, /详情乙/);
    await crawls.close();

    // 2. Warm-Tab Pooling Authenticated Fanout (2 URLs on 1 worker -> creates ONLY 1 warm tab!)
    let tabsCreated = 0;
    let tabsClosed = 0;
    const conn = chrome.getInstance('vip-prof').conn;
    const fanRes = await runAuthenticatedFanout({
      urls: [`${base}/items/1`, `${base}/items/2`],
      concurrency: 1,
      mode: 'rows',
      selector: '.card',
      fields: { name: { type: 'text', selector: '.name' }, price: { type: 'number', selector: '.price' } },
      readySelector: '#ready',
      fastLoad: true,
      resourcePolicy: 'turbo',
      async acquireWorkerTab() {
        tabsCreated++;
        const p = await conn.createPage({ url: 'about:blank', background: true });
        return { page: p, engine: new BrowserEngine({ view: { webContents: p }, id: 'warm-' + tabsCreated }) };
      },
      async releaseWorkerTab({ page: p }) {
        tabsClosed++;
        await conn.send('Target.closeTarget', { targetId: p.targetId }).catch(() => {});
      },
    });
    assert.equal(fanRes.ok, true);
    assert.equal(fanRes.succeeded, 2);
    assert.equal(tabsCreated, 1, 'Warm worker pool with concurrency=1 must reuse 1 tab for all URLs');
    assert.equal(tabsClosed, 1, 'Warm worker tab must be closed cleanly in finally');

    // 3. Standardized MJS Driver SDK (setResourceBlocking, goto, scroll, sleep, emitBatch, step, checkpoint, exportResults) + require() linter
    const jobs = new JobManager({
      root: path.join(tmpDir, 'jobs'),
      getWindow: id => id === 'vip-win' ? winState : null,
    });
    const badScript = path.join(tmpDir, 'bad.mjs');
    await fsp.writeFile(badScript, 'export async function run() { const fs = require("fs"); return fs; }');
    await assert.rejects(() => jobs.submit({
      id: 'vip-win',
      filename: badScript,
      project: { background: true, customLogic: true, purpose: 'bad', range: 'r', stop: 's', output: 'o', recovery: 'rec' },
    }), /require/);

    const goodScript = path.join(tmpDir, 'driver.mjs');
    await fsp.writeFile(goodScript, `
      export async function run(api) {
        await api.setResourceBlocking('turbo');
        let page = api.recovered?.page ?? 1;
        let total = api.recovered?.total ?? 0;
        while (page <= 2) {
          await api.step('采集第 ' + page + ' 页');
          const nav = await api.goto(${JSON.stringify(base)} + '/mjs-page/' + page, {
            waitUntil: 'domcontentloaded',
            readySelector: '#listReady',
          });
          if (!nav.ok) throw new Error('nav failed');
          const res = await api.extract({
            selector: '.row',
            fields: {
              title: { type: 'text', selector: '.t' },
              val: { type: 'number', selector: '.v' },
            },
          });
          await api.emitBatch(res.rows);
          total += res.rows.length;
          page += 1;
          await api.checkpoint({ page, total });
          await api.progress({ done: page - 1, total: 2, emittedRows: total });
          await api.sleep(20);
        }
        return { pagesDone: 2, totalRows: total };
      }
    `);
    const mjsJob = await jobs.submit({
      id: 'vip-win',
      filename: goodScript,
      project: { background: true, customLogic: true, purpose: '标准 MJS 驱动测试', range: '2 页列表', stop: '到第 2 页停', output: '流式 NDJSON', recovery: '按页码续采' },
    });
    const mjsDone = await waitDone(() => {
      const r = jobs.records.get(mjsJob.id);
      return r && !['running', 'stopping'].includes(r.status) ? r : null;
    });
    assert.equal(mjsDone.status, 'completed', mjsDone.error);
    assert.equal(mjsDone.emittedRows, 4);
    assert.equal(blockedAssetHits, 0, 'MJS setResourceBlocking("turbo") must also block /slow-hero.png');

    const mjsRows = await jobs.rows({ jobId: mjsJob.id, after: 0, limit: 10 });
    assert.equal(mjsRows.rows.length, 4);
    assert.equal(mjsRows.rows[0].title, '记录_1_A');
    assert.equal(mjsRows.rows[3].val, 21);

    const mjsCsv = path.join(tmpDir, 'mjs.csv');
    const expMjs = await jobs.exportResults({ jobId: mjsJob.id, format: 'csv', outputPath: mjsCsv });
    assert.equal(expMjs.ok, true);
    assert.equal(expMjs.rowCount, 4);
    assert.match(await fsp.readFile(mjsCsv, 'utf8'), /记录_2_B,21/);
    await jobs.close();
  } finally {
    pool.close();
    await chrome.shutdownAll().catch(() => {});
    server.close();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
});
