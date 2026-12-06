'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { EventEmitter } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');

const { NetworkJsonTap, rootDomain, projectFields } = require('../src/network-json.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { BrowserEngine } = require('../src/browser.cjs');
const { runAuthenticatedFanout } = require('../src/fanout.cjs');
const { toolsFor } = require('../tools/taskmaster.cjs');

test('NetworkJsonTap supports same-site subdomains, 512KB + pick projection, GraphQL operationName, and WS/SSE streams', async () => {
  assert.equal(rootDomain('api.reddit.com'), 'reddit.com');
  assert.equal(rootDomain('sub.shop.co.uk'), 'shop.co.uk');
  assert.deepEqual(
    projectFields({ data: { items: [{ email: 'a@x.com', noise: 1 }, { email: 'b@x.com', noise: 2 }], cursor: 'c2' } }, ['data.items[].email', 'data.cursor']),
    { 'data.items[].email': ['a@x.com', 'b@x.com'], 'data.cursor': 'c2' },
  );

  const target = new EventEmitter();
  target.isAttached = () => true;
  const contents = new EventEmitter();
  contents.debugger = target;
  contents.getURL = () => 'https://ads.example.com/dashboard';
  const bodies = new Map();
  const engine = {
    contents,
    async command(method, args) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: 'https://ads.example.com/dashboard' } } };
      if (method === 'Network.getResponseBody') return bodies.get(args.requestId);
      return {};
    },
  };
  target.sendCommand = (m, a) => engine.command(m, a);

  const tap = new NetworkJsonTap({ engine });
  await tap.request({
    mode: 'start',
    prefix: '/graphql',
    allowSubdomains: true,
    graphqlOperation: 'CampaignsQuery',
    pick: ['data.campaigns[].name'],
    includeStreams: true,
    maxBodyBytes: 512 * 1024,
  });

  // 1. Wrong GraphQL op -> ignored
  target.emit('message', {}, 'Network.requestWillBeSent', {
    requestId: 'r-skip',
    request: { url: 'https://api.example.com/graphql', postData: JSON.stringify({ operationName: 'OtherOp' }) },
  });
  target.emit('message', {}, 'Network.responseReceived', {
    requestId: 'r-skip', frameId: 'f1', loaderId: 'l1', type: 'Fetch',
    response: { url: 'https://api.example.com/graphql', mimeType: 'application/json', status: 200 },
  });
  bodies.set('r-skip', { body: JSON.stringify({ data: { campaigns: [{ name: 'Should Skip' }] } }), base64Encoded: false });
  target.emit('message', {}, 'Network.loadingFinished', { requestId: 'r-skip', encodedDataLength: 100 });

  // 2. Matching GraphQL op on same-site subdomain with >64KB body (projected down via pick!)
  const bigPayload = JSON.stringify({
    data: {
      campaigns: [{ name: 'US Search Q4', secret: 'leaked', padding: 'p'.repeat(90_000) }],
    },
  });
  target.emit('message', {}, 'Network.requestWillBeSent', {
    requestId: 'r-ok',
    request: { url: 'https://api.example.com/graphql', postData: JSON.stringify({ operationName: 'CampaignsQuery' }) },
  });
  target.emit('message', {}, 'Network.responseReceived', {
    requestId: 'r-ok', frameId: 'f1', loaderId: 'l1', type: 'Fetch',
    response: { url: 'https://api.example.com/graphql', mimeType: 'application/json', status: 200 },
  });
  bodies.set('r-ok', { body: bigPayload, base64Encoded: false });
  target.emit('message', {}, 'Network.loadingFinished', { requestId: 'r-ok', encodedDataLength: bigPayload.length });

  // 3. Cross-site subdomain -> strictly rejected!
  target.emit('message', {}, 'Network.requestWillBeSent', {
    requestId: 'r-evil',
    request: { url: 'https://api.evil.com/graphql', postData: JSON.stringify({ operationName: 'CampaignsQuery' }) },
  });
  target.emit('message', {}, 'Network.responseReceived', {
    requestId: 'r-evil', frameId: 'f1', loaderId: 'l1', type: 'Fetch',
    response: { url: 'https://api.evil.com/graphql', mimeType: 'application/json', status: 200 },
  });
  target.emit('message', {}, 'Network.loadingFinished', { requestId: 'r-evil', encodedDataLength: 50 });

  // 4. WebSocket & SSE messages
  target.emit('message', {}, 'Network.webSocketCreated', { requestId: 'ws-1', url: 'wss://api.example.com/graphql/ws' });
  target.emit('message', {}, 'Network.webSocketFrameReceived', {
    requestId: 'ws-1',
    response: { payloadData: JSON.stringify({ data: { campaigns: [{ name: 'WS Live Update' }] } }) },
  });
  target.emit('message', {}, 'Network.requestWillBeSent', {
    requestId: 'sse-1', frameId: 'f1', loaderId: 'l1', type: 'EventSource',
    request: { url: 'https://api.example.com/graphql/sse' },
  });
  target.emit('message', {}, 'Network.responseReceived', {
    requestId: 'sse-1', frameId: 'f1', loaderId: 'l1', type: 'EventSource',
    response: { url: 'https://api.example.com/graphql/sse', mimeType: 'text/event-stream', status: 200 },
  });
  target.emit('message', {}, 'Network.eventSourceMessageReceived', {
    requestId: 'sse-1',
    eventName: 'delta',
    data: JSON.stringify({ data: { campaigns: [{ name: 'SSE Live Update' }] } }),
  });

  await turn();
  const res = await tap.request({ mode: 'read', limit: 10, maxBytes: 65536 });
  assert.equal(res.rows.length, 3);
  assert.deepEqual(res.rows[0].data, { 'data.campaigns[].name': ['WS Live Update'] });
  assert.equal(res.rows[0].stream, 'ws');
  assert.equal(res.rows[1].stream, 'sse');
  assert.deepEqual(res.rows[2].data, { 'data.campaigns[].name': ['US Search Q4'] });
  assert.equal(res.rows[2].graphqlOperation, 'CampaignsQuery');
  await tap.request({ mode: 'stop' });
});

test('browser_fanout is strictly isolated to crawl/full toolsets and NEVER in interactive (<=25 tools)', () => {
  const interactiveNames = toolsFor('interactive').map(t => t.tool.name);
  const crawlNames = toolsFor('crawl').map(t => t.tool.name);
  const fullNames = toolsFor('full').map(t => t.tool.name);
  assert.ok(interactiveNames.length <= 25, `interactive must stay <= 25 tools, got ${interactiveNames.length}`);
  assert.equal(interactiveNames.includes('browser_fanout'), false, 'browser_fanout MUST NOT pollute interactive toolset');
  assert.equal(crawlNames.includes('browser_fanout'), true);
  assert.equal(fullNames.includes('browser_fanout'), true);
});

test('M8 live Chrome: extract(article/table/pdf) and logged-in multi-tab browser_fanout with zero tab leaks', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m8-live-'));
  const server = createServer((req, res) => {
    const loggedIn = String(req.headers.cookie || '').includes('tm_auth=vip_user');
    if (req.url === '/login') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'tm_auth=vip_user; Path=/; HttpOnly',
      });
      return res.end('<h1>Logged In</h1>');
    }
    if (req.url === '/report') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>Creator Directory Q4</title></head><body>
        <nav>Skip Navigation Menu</nav>
        <article>
          <h1>Top Creators 2026</h1>
          <p>Reach out via <a href="mailto:alice@studio.test">Alice Studio</a> or <a href="tel:+1-555-0199">Phone</a>.</p>
          <ul><li>TikTok & YouTube Partner</li></ul>
        </article>
        <table>
          <thead><tr><th>Creator</th><th>Contact</th><th>Spend</th></tr></thead>
          <tbody>
            <tr><td>Alice</td><td><a href="mailto:alice@studio.test">Email Alice</a></td><td>$12,000</td></tr>
            <tr><td>Bob</td><td><a href="tel:+1-555-0200">Call Bob</a></td><td>$8,500</td></tr>
          </tbody>
        </table>
      </body></html>`);
    }
    const m = /^\/private\/(\d+)$/.exec(req.url);
    if (m) {
      if (!loggedIn) { res.writeHead(401); return res.end('Unauthorized'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<article><h1>Private Lead #${m[1]}</h1><p>Email: <a href="mailto:lead${m[1]}@vip.test">lead${m[1]}@vip.test</a></p></article>`);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const { instance, page } = await provider.openTab('m8-prof', { url: `${baseUrl}/login`, launchMode: 'headless' });
    await page.loadURL(`${baseUrl}/report`);
    const engine = new BrowserEngine({ view: { webContents: page }, id: 'm8-win' });

    // 1. extract mode: 'article'
    const art = await engine.extract({ mode: 'article' });
    assert.equal(art.mode, 'article');
    assert.ok(art.markdown.includes('# Top Creators 2026'));
    assert.ok(art.markdown.includes('mailto:alice@studio.test'));
    assert.ok(art.markdown.includes('tel:+1-555-0199'));
    assert.equal(art.markdown.includes('Skip Navigation Menu'), false, '<nav> must be stripped');

    // 2. extract mode: 'table'
    const tbl = await engine.extract({ mode: 'table' });
    assert.equal(tbl.mode, 'table');
    assert.deepEqual(tbl.headers, ['Creator', 'Contact', 'Spend']);
    assert.equal(tbl.rows.length, 2);
    assert.equal(tbl.rows[0].Creator, 'Alice');
    assert.equal(tbl.rows[0]._links[0].href, 'mailto:alice@studio.test');
    assert.equal(tbl.rows[1]._links[0].href, 'tel:+1-555-0200');

    // 3. extract mode: 'pdf' (CDP Page.printToPDF)
    const pdf = await engine.extract({ mode: 'pdf' });
    assert.equal(pdf.mode, 'pdf');
    assert.ok(pdf.bytes > 500 && existsSync(pdf.path));
    assert.equal(readFileSync(pdf.path).subarray(0, 5).toString('ascii'), '%PDF-');

    // 4. Logged-in parallel multi-tab fanout sharing HttpOnly cookie + zero tab leaks!
    const tabsBefore = (await instance.conn.listPageTargets()).length;
    const fan = await runAuthenticatedFanout({
      urls: [`${baseUrl}/private/1`, `${baseUrl}/private/2`, `${baseUrl}/private/3`],
      concurrency: 2,
      mode: 'article',
      async openWorkerTab(url, { timeoutMs }) {
        const p = await instance.conn.createPage({ url: 'about:blank', background: true });
        await p.loadURL(url, { timeoutMs });
        return { page: p, engine: new BrowserEngine({ view: { webContents: p }, id: 'w-' + url }) };
      },
      async closeWorkerTab({ page: p }) {
        await instance.conn.send('Target.closeTarget', { targetId: p.targetId });
      },
    });
    assert.equal(fan.ok, true);
    assert.equal(fan.succeeded, 3);
    assert.equal(fan.failed, 0);
    assert.ok(fan.results[0].markdown.includes('lead1@vip.test'));
    assert.ok(fan.results[2].markdown.includes('lead3@vip.test'));

    let tabsAfter = (await instance.conn.listPageTargets()).length;
    for (let i = 0; i < 40 && tabsAfter !== tabsBefore; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      tabsAfter = (await instance.conn.listPageTargets()).length;
    }
    assert.equal(tabsAfter, tabsBefore, 'All fanout worker tabs must be closed with zero leaks');
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => server.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
