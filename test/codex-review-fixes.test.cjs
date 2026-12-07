'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { CdpPageAdapter } = require('../src/cdp-page-adapter.cjs');
const { CdpBrowserConnection, NativeChromeProvider, healStaleProfileLocks } = require('../src/chrome-runtime.cjs');
const { BitBrowserProvider } = require('../src/bitbrowser-provider.cjs');
const { ChromeCrawlBrowserPool } = require('../src/crawl-chrome.cjs');
const { NetworkJsonTap } = require('../src/network-json.cjs');
const { BrowserEngine, sanitizeHtmlFragment } = require('../src/browser.cjs');
const { captureRegion } = require('../src/visual.cjs');
const { MacroRecorderManager } = require('../src/macro-recorder.cjs');
const { loadProfileProxies } = require('../src/profile-proxies.cjs');
const { PROFILE_LEASE_ACTIONS } = require('../src/agent-profile-leases.cjs');
const { computeTileLayout } = require('../src/window-zorder.cjs');
const { runAuthenticatedFanout } = require('../src/fanout.cjs');
const { PageErrorTap } = require('../src/page-errors.cjs');
const { createProxyBridge } = require('../src/proxy-bridge.cjs');
const { toolsFor } = require('../tools/taskmaster.cjs');

test('P1-1, P2-9, P2-10: CdpPageAdapter stop(), actual HTTP status on did-navigate, and beforeunload/discard close', async () => {
  const sent = [];
  const closedTargets = [];
  const page = new CdpPageAdapter({
    targetId: 't1',
    sessionId: 's1',
    url: 'https://example.com/',
    transport: {
      isOpen: () => true,
      send: async (method, params) => {
        sent.push({ method, params });
        if (method === 'Page.close') {
          queueMicrotask(() => page.handleCdpEvent('Page.javascriptDialogOpening', { type: 'beforeunload', message: 'Unsaved' }, 's1'));
        }
        return {};
      },
    },
    onCloseTarget: async id => {
      closedTargets.push(id);
      queueMicrotask(() => page.markDestroyed('closed'));
    },
  });

  // P1-1: stop() sends Page.stopLoading and clears loading flag
  page._loadingMainFrame = true;
  page.stop();
  assert.equal(page.isLoadingMainFrame(), false);
  assert.ok(sent.some(c => c.method === 'Page.stopLoading'));

  // P2-10: main-frame Document 429 status propagates into did-navigate instead of hardcoded 200
  const navEvents = [];
  page.on('did-navigate', (_ev, url, status) => navEvents.push({ url, status }));
  page._mainFrameId = 'f-main';
  page.handleCdpEvent('Network.responseReceived', {
    frameId: 'f-main',
    loaderId: 'loader-429',
    type: 'Document',
    response: { status: 429, url: 'https://example.com/rate-limited' },
  }, 's1');
  page.handleCdpEvent('Page.frameNavigated', {
    frame: { id: 'f-main', loaderId: 'loader-429', url: 'https://example.com/rate-limited' },
  }, 's1');
  assert.deepEqual(navEvents, [{ url: 'https://example.com/rate-limited', status: 429 }]);

  // P2-9: waitForBeforeUnload: true emits will-prevent-unload and returns beforeunload
  let prevented = false;
  page.once('will-prevent-unload', () => { prevented = true; });
  const blockedRes = await page.close({ waitForBeforeUnload: true, timeoutMs: 1000 });
  assert.equal(prevented, true);
  assert.deepEqual(blockedRes, { closed: false, reason: 'beforeunload' });

  // P2-9: waitForBeforeUnload: false bypasses Page.close and closes target directly
  const forcedRes = await page.close({ waitForBeforeUnload: false, timeoutMs: 1000 });
  assert.deepEqual(forcedRes, { closed: true });
  assert.deepEqual(closedTargets, ['t1']);
});

test('P1-2: healStaleProfileLocks verifies process command-line owns userDataDir before signaling PID', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tm-p1-2-'));
  const pidFile = path.join(dir, '.taskmaster-pid.json');
  const lockFile = path.join(dir, 'SingletonLock');
  try {
    // Case A: PID reused by unrelated process -> MUST NOT kill!
    writeFileSync(pidFile, JSON.stringify({ pid: 99991 }));
    writeFileSync(lockFile, 'lock');
    const killedUnrelated = [];
    const resA = await healStaleProfileLocks(dir, pidFile, {
      checkAlive: () => true,
      inspectCmdline: async () => 'C:\\Windows\\System32\\notepad.exe',
      killProcess: (pid, sig) => killedUnrelated.push([pid, sig]),
    });
    assert.equal(resA.killed, false);
    assert.deepEqual(killedUnrelated, []);
    assert.equal(existsSync(lockFile), false);
    assert.equal(existsSync(pidFile), false);

    // Case B: PID truly owns this profile userDataDir -> signals termination cleanly
    writeFileSync(pidFile, JSON.stringify({ pid: 99992 }));
    writeFileSync(lockFile, 'lock');
    let alive = true;
    const killedOwned = [];
    const resB = await healStaleProfileLocks(dir, pidFile, {
      checkAlive: () => alive,
      inspectCmdline: async () => `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=${dir}`,
      killProcess: (pid, sig) => { killedOwned.push([pid, sig]); alive = false; },
    });
    assert.equal(resB.killed, true);
    assert.deepEqual(killedOwned, [[99992, 'SIGTERM']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3: NativeChromeProvider rejects cleanly on non-executable Chrome binary spawn error', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tm-p1-3-'));
  const badBin = path.join(dir, process.platform === 'win32' ? 'fake-chrome.exe' : 'fake-chrome');
  writeFileSync(badBin, 'not a valid executable binary');
  const provider = new NativeChromeProvider({ userDataRoot: dir, customChromePath: badBin });
  try {
    await assert.rejects(
      () => provider.ensureProfileRunning('bad-bin-profile', { launchMode: 'headless' }),
      /Chrome|启动失败|ENOEXEC|UNKNOWN|EACCES|exited/i,
    );
  } finally {
    await provider.shutdownAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-7: NetworkJsonTap scopes SSE events by requestId allowlist and redacts raw-text secrets', async () => {
  const dbg = new EventEmitter();
  dbg.isAttached = () => true;
  const contents = Object.assign(new EventEmitter(), {
    debugger: dbg,
    getURL: () => 'https://app.example.com/dashboard',
    isDestroyed: () => false,
    acquireNetworkDomain: async () => {},
    releaseNetworkDomain: async () => {},
  });
  const engine = {
    contents,
    command: async method => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: 'https://app.example.com/dashboard' } } };
      }
      return {};
    },
  };
  const tap = new NetworkJsonTap({ engine });
  await tap.request({ mode: 'start', prefix: '/api/stream', includeStreams: true });

  // 1) Untracked requestId -> dropped
  dbg.emit('message', {}, 'Network.eventSourceMessageReceived', { requestId: 'unknown', data: '{"ok":1}' }, '');
  // 2) Out-of-scope SSE request -> dropped
  dbg.emit('message', {}, 'Network.requestWillBeSent', {
    requestId: 'r-bad', frameId: 'f1', loaderId: 'l1', type: 'EventSource',
    request: { url: 'https://app.example.com/other/events' },
  }, '');
  dbg.emit('message', {}, 'Network.eventSourceMessageReceived', { requestId: 'r-bad', data: '{"leak":true}' }, '');
  // 3) Valid in-scope SSE request with raw-text secret -> captured with real URL & secret redacted
  dbg.emit('message', {}, 'Network.requestWillBeSent', {
    requestId: 'r-good', frameId: 'f1', loaderId: 'l1', type: 'EventSource',
    request: { url: 'https://app.example.com/api/stream/live' },
  }, '');
  dbg.emit('message', {}, 'Network.responseReceived', {
    requestId: 'r-good', frameId: 'f1', loaderId: 'l1', type: 'EventSource',
    response: { url: 'https://app.example.com/api/stream/live', status: 200, mimeType: 'text/event-stream' },
  }, '');
  dbg.emit('message', {}, 'Network.eventSourceMessageReceived', {
    requestId: 'r-good',
    eventName: 'update',
    data: 'status=ok access_token=secret_value_123 Authorization: Bearer abcdef123456',
  }, '');

  const read = await tap.request({ mode: 'read', after: 0, limit: 10 });
  assert.equal(read.rows.length, 1);
  assert.equal(read.rows[0].url, 'https://app.example.com/api/stream/live');
  assert.equal(read.rows[0].stream, 'sse');
  assert.equal(String(read.rows[0].data).includes('secret_value_123'), false);
  assert.equal(String(read.rows[0].data).includes('abcdef123456'), false);
  await tap.request({ mode: 'stop' });
});

test('P1-8: sanitizeHtmlFragment uses parser-based allowlist stripping SVG, event handlers, entities and active attributes', () => {
  const dirty = [
    '<p>Hello <b>World</b></p>',
    '<script>alert(1)</script>',
    '<svg onload="alert(1)"><a xlink:href="javascript:alert(2)">svg-link</a></svg>',
    '<math><mtext><img src=x onerror=alert(3)></mtext></math>',
    '<iframe srcdoc="<script>alert(4)</script>"></iframe>',
    '<a href="&#106;avascript:alert(5)" onclick="evil()" style="position:fixed">bad-link</a>',
    '<a href="https://example.com/ok?a=1&b=2" target="_blank">good-link</a>',
    '<form formaction="javascript:alert(6)"><input value="x" /><button>btn</button></form>',
  ].join('');
  const clean = sanitizeHtmlFragment(dirty);
  assert.ok(clean.includes('<p>Hello <b>World</b></p>'));
  assert.ok(clean.includes('<a href="https://example.com/ok?a=1&amp;b=2">good-link</a>'));
  assert.ok(clean.includes('<a>bad-link</a>'));
  assert.equal(/<script|<svg|<math|<iframe|<img|<form|onload|onerror|onclick|javascript:|xlink:|formaction|style=/i.test(clean), false, clean);
});

test('P1-9: BitBrowserProvider rejects redirects and non-loopback CDP debugger endpoints', async () => {
  let fetchedExternal = false;
  const redirectProvider = new BitBrowserProvider({
    apiToken: 'test-token',
    minIntervalMs: 0,
    fetchImpl: async () => ({ status: 302, headers: new Map([['location', 'https://attacker.invalid/steal']]) }),
  });
  await assert.rejects(
    () => redirectProvider.apiRequest('/browser/list', {}),
    err => err.code === 'bitbrowser_redirect_rejected',
  );

  const nonLoopbackWs = new BitBrowserProvider({
    apiToken: 'test-token',
    minIntervalMs: 0,
    fetchImpl: async url => {
      if (url.endsWith('/browser/pids/alive')) return { status: 200, json: async () => ({ success: true, data: {} }) };
      if (url.endsWith('/browser/open')) {
        return { status: 200, json: async () => ({ success: true, data: { ws: 'ws://192.168.1.99:9222/devtools/browser/abc' } }) };
      }
      throw new Error('Unexpected fetch');
    },
  });
  await assert.rejects(
    () => nonLoopbackWs.ensureProfileConnected('bit-1'),
    err => err.code === 'bitbrowser_non_loopback_endpoint',
  );

  const nonLoopbackHttp = new BitBrowserProvider({
    apiToken: 'test-token',
    minIntervalMs: 0,
    fetchImpl: async url => {
      if (url.includes('evil.example')) { fetchedExternal = true; throw new Error('Should never fetch external'); }
      if (url.endsWith('/browser/pids/alive')) return { status: 200, json: async () => ({ success: true, data: {} }) };
      if (url.endsWith('/browser/open')) {
        return { status: 200, json: async () => ({ success: true, data: { http: 'evil.example:9222' } }) };
      }
      throw new Error('Unexpected fetch');
    },
  });
  await assert.rejects(
    () => nonLoopbackHttp.ensureProfileConnected('bit-2'),
    err => err.code === 'bitbrowser_non_loopback_endpoint',
  );
  assert.equal(fetchedExternal, false);
});

test('P2-8: MCP browser_batch oneOf branches are strictly disjoint (every valid step matches exactly 1 branch)', () => {
  const batchTool = toolsFor('interactive').find(t => t.tool.name === 'browser_batch').tool;
  const branches = batchTool.inputSchema.properties.steps.else.items.oneOf;
  assert.ok(Array.isArray(branches) && branches.length >= 5);

  function matchesObjectSchema(obj, schema) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(obj, req)) return false;
      }
    }
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!Object.hasOwn(props, k)) return false;
      }
    }
    for (const [k, propSchema] of Object.entries(props)) {
      if (!Object.hasOwn(obj, k)) continue;
      const val = obj[k];
      if (propSchema.const !== undefined && val !== propSchema.const) return false;
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) return false;
      if (propSchema.type === 'string' && typeof val !== 'string') return false;
      if (propSchema.type === 'boolean' && typeof val !== 'boolean') return false;
      if (propSchema.type === 'number' && typeof val !== 'number') return false;
      if (propSchema.type === 'object' && !matchesObjectSchema(val, propSchema)) return false;
    }
    return true;
  }

  const samples = [
    { type: 'fill', match: { name: 'Email', role: 'textbox' }, text: 'a@b.com' },
    { type: 'selectOption', match: { name: 'Country', role: 'combobox' }, option: { label: 'US' } },
    { type: 'setChecked', match: { name: 'Agree', role: 'checkbox' }, checked: true },
    { type: 'fill', ref: 'r1', revision: 'rev-1', text: 'hello' },
    { type: 'selectOption', ref: 'r2', revision: 'rev-1', option: { value: 'US' } },
    { type: 'setChecked', ref: 'r3', revision: 'rev-1', checked: false },
    { type: 'click', ref: 'r4', revision: 'rev-1' },
    { type: 'press', ref: 'r4', key: 'Enter' },
    { type: 'waitFor', condition: 'Saved', timeoutMs: 2000 },
  ];
  for (const step of samples) {
    const matched = branches.filter(branch => matchesObjectSchema(step, branch));
    assert.equal(matched.length, 1, `Step ${JSON.stringify(step)} matched ${matched.length} oneOf branches (expected exactly 1)`);
  }
});

test('P2-15, P1-4, S2, S3, P2-5: proxy bridge status/release, batch restartRequired, fanout lease, negative coords & readySelector failure', async () => {
  // S2: fanout in PROFILE_LEASE_ACTIONS
  assert.equal(PROFILE_LEASE_ACTIONS.has('fanout'), true);

  // S3: negative left/top secondary monitor coordinates preserved
  const tiles = computeTileLayout(2, { left: -1920, top: -120, width: 1920, height: 1080 });
  assert.ok(tiles[0].left < -1800, `Expected negative left, got ${tiles[0].left}`);
  assert.ok(tiles[0].top < -100, `Expected negative top, got ${tiles[0].top}`);

  // P2-15 & P1-4: bridge status surfaces verified exit IP, release() never throws, saveBatchStatic flags restartRequired on system Chrome
  const dir = mkdtempSync(path.join(tmpdir(), 'tm-p2-15-'));
  try {
    const safeStorageMock = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'dpapi',
      encryptStringAsync: async s => Buffer.from(s, 'utf8'),
      decryptStringAsync: async buf => ({ result: buf.toString('utf8') }),
    };
    const proxies = await loadProfileProxies(path.join(dir, 'proxies.json'), safeStorageMock, {
      sessionFor: () => ({}),
      allowAuthenticatedSocks5: true,
    });
    const pid = '11111111-1111-4111-8111-111111111111';
    await proxies.save({ profileId: pid, mode: 'fixed', protocol: 'http', source: '10.0.0.1:8080' });
    proxies.attachBridge(pid, { scheme: 'http', host: '10.0.0.1', port: 8080 });
    proxies.recordBridgeEgress(pid, { ok: true, ip: '203.0.113.7', country: 'US' });
    const st = proxies.status(pid);
    assert.equal(st.active, true);
    assert.equal(st.egressStatus, 'ready');
    assert.deepEqual(st.egress, { ip: '203.0.113.7', country: 'US' });

    await assert.doesNotReject(() => proxies.release(pid));
    assert.equal(proxies.status(pid).active, false);

    // Running system-mode Chrome (bridge: null) switching to fixed proxy via saveBatchStatic
    const fakeSystemInst = { bridge: null, proxyRestartRequired: false };
    const fakeProvider = {
      getInstance: id => (id === pid ? fakeSystemInst : null),
      updateProfileProxy: () => false,
    };
    const batch = await proxies.saveBatchStatic([{ profileId: pid, protocol: 'http', source: '10.0.0.2:8080' }], fakeProvider);
    assert.equal(batch.count, 1);
    assert.deepEqual(batch.restartRequiredIds, [pid]);
    assert.equal(fakeSystemInst.proxyRestartRequired, true);
    assert.equal(proxies.status(pid).restartRequired, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // P2-5: fanout treats unmet readySelector (verified: false) as per-URL failure and closes worker tab
  let closed = 0;
  const fan = await runAuthenticatedFanout({
    urls: ['https://example.com/slow'],
    readySelector: '#never-appears',
    openWorkerTab: async () => ({
      page: { getURL: () => 'https://example.com/slow' },
      engine: {
        wait: async () => ({ ok: true, verified: false }),
        extract: async () => { throw new Error('Should not extract after readiness timeout'); },
      },
    }),
    closeWorkerTab: async () => { closed++; },
  });
  assert.equal(fan.succeeded, 0);
  assert.equal(fan.failed, 1);
  assert.equal(fan.results[0].ok, false);
  assert.match(fan.results[0].error, /等待就绪选择器超时/);
  assert.equal(closed, 1);
});

test('P2-6 & P2-7: CdpBrowserConnection routes downloads only to originating tab and performs single canonical GUID rename', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tm-dl-'));
  try {
    const fakeWs = Object.assign(new EventTarget(), { readyState: WebSocket.OPEN, send() {}, close() {} });
    const conn = new CdpBrowserConnection(fakeWs, { heartbeatMs: 0 });
    const pageA = new CdpPageAdapter({ targetId: 'ta', sessionId: 'sa', downloadDir: dir, transport: conn });
    const pageB = new CdpPageAdapter({ targetId: 'tb', sessionId: 'sb', downloadDir: dir, transport: conn });
    pageA._mainFrameId = 'frame-A';
    pageB._mainFrameId = 'frame-B';
    conn.pages.set('ta', pageA);
    conn.pages.set('tb', pageB);

    const aEvents = [];
    const bEvents = [];
    pageA.on('download-will-begin', r => aEvents.push(['begin', r.guid]));
    pageA.on('download-progress', r => aEvents.push(['progress', r.state, r.savedPath, r.bytes]));
    pageB.on('download-will-begin', r => bEvents.push(['begin', r.guid]));
    pageB.on('download-progress', r => bEvents.push(['progress', r.state]));

    // Simulate Chrome allowAndName writing file under its GUID
    const guid = '12345678-aaaa-bbbb-cccc-000000000001';
    writeFileSync(path.join(dir, guid), 'hello,world\n');

    conn.onRawMessage(JSON.stringify({
      method: 'Browser.downloadWillBegin',
      params: { guid, frameId: 'frame-A', url: 'https://example.com/report.csv', suggestedFilename: 'report.csv' },
    }));
    conn.onRawMessage(JSON.stringify({
      method: 'Browser.downloadProgress',
      params: { guid, state: 'completed', totalBytes: 12, receivedBytes: 12 },
    }));

    assert.equal(bEvents.length, 0, 'Unrelated tab must receive ZERO download events');
    assert.equal(aEvents.length, 2);
    const savedPath = aEvents[1][2];
    assert.equal(savedPath, path.join(dir, 'report.csv'));
    assert.equal(existsSync(savedPath), true);
    assert.equal(existsSync(path.join(dir, guid)), false);
    assert.equal(readFileSync(savedPath, 'utf8'), 'hello,world\n');
    assert.equal(aEvents[1][3], 12);
    conn.disconnect();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Live Chrome 158 E2E: P1-5, P1-6, P1-10, P2-2, P2-3, P2-11, P2-12, P2-13, P2-14, P2-16, P2-17', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-codex-e2e-'));
  let outOfScopeHits = 0;
  let formSubmitted = false;

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/redirect-outside') {
      res.writeHead(302, { Location: '/forbidden-dest' });
      res.end();
      return;
    }
    if (u.pathname === '/forbidden-dest') {
      outOfScopeHits++;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>Should never be contacted</body></html>');
      return;
    }
    if (u.pathname === '/challenge') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-stage" style="width:200px;height:60px;">Verify you are human</div></body></html>');
      return;
    }
    if (u.pathname === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/lab') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Codex Lab</title><style>
        body { margin: 0; padding: 0; font: 14px sans-serif; }
        #insideBtn { position: fixed; left: 20px; top: 20px; width: 100px; height: 40px; }
        #outsideBtn { position: fixed; left: 520px; top: 420px; width: 100px; height: 40px; }
      </style></head><body>
        <button id="insideBtn">Inside Crop</button>
        <button id="outsideBtn">Outside Crop</button>
        <div id="readyText">Already Here</div>
        <div id="editor" contenteditable="true" style="position:fixed;left:20px;top:80px;width:200px;height:40px;">init</div>
        <table id="headerless"><tr><td>Alpha</td><td>100</td></tr></table>
        <table id="dupHeaders">
          <tr><th>Status</th><th>Status</th></tr>
          <tr><td>Active</td><td>Verified</td></tr>
        </table>
      </body></html>`);
      return;
    }
    if (u.pathname === '/macro-step1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Step 1</title></head><body>
        <form action="/macro-submitted" method="GET">
          <input id="q" name="q" type="text" />
          <button id="go" type="submit">Go</button>
        </form>
      </body></html>`);
      return;
    }
    if (u.pathname === '/macro-submitted') {
      formSubmitted = true;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Submitted</title></head><body><div id="done">FORM_OK</div></body></html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><title>Other</title></head><body><p>Other page</p></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    // P2-2: Concurrent openEphemeralTab for the same task coalesces to ONE browserContextId
    const [ep1, ep2] = await Promise.all([
      provider.openEphemeralTab('same-task', { url: `${base}/other`, headless: true }),
      provider.openEphemeralTab('same-task', { url: `${base}/other`, headless: true }),
    ]);
    assert.equal(ep1.browserContextId, ep2.browserContextId, 'Concurrent ephemeral tabs must share one BrowserContext');

    // P1-5 & P2-3: Crawl pool blocks out-of-scope redirect BEFORE contacting server AND keeps ephemeralHost alive when ephemeral task releases
    const pool = new ChromeCrawlBrowserPool({ chromeProvider: provider });
    await assert.rejects(
      () => pool.fetch({
        jobId: 'job-scope',
        url: `${base}/redirect-outside`,
        inScope: candidate => new URL(candidate).pathname.startsWith('/redirect-outside'),
        timeout: 8000,
      }),
      /left the requested scope/i,
    );
    assert.equal(outOfScopeHits, 0, 'Out-of-scope redirect destination must NEVER be contacted over HTTP');

    // Release unrelated ephemeral task while crawl job context is still open -> ephemeralHost MUST stay alive!
    await provider.releaseEphemeralContext('same-task');
    assert.ok(provider.ephemeralHost && provider.ephemeralHost.conn.isOpen(), 'Shared ephemeralHost must remain alive while crawl holds lease');

    // P1-6: Headless crawler fails promptly when encountering a challenge instead of hanging on an unreachable tab
    await assert.rejects(
      () => pool.fetch({
        jobId: 'job-scope',
        url: `${base}/challenge`,
        onVerification: () => {},
        timeout: 8000,
      }),
      err => err.code === 'verification_unavailable',
    );
    pool.closeJob('job-scope');

    // Open a persistent headless tab for browser engine + visual + table + macro checks
    const { page } = await provider.openTab('codex-e2e-prof', { url: `${base}/lab`, launchMode: 'headless' });
    const engine = new BrowserEngine({ view: { webContents: page }, id: 'w-e2e' });

    // P2-16: Headerless single-row table & duplicate column headers
    const t1 = await engine.extract({ mode: 'table', selector: '#headerless' });
    assert.deepEqual(t1.headers, ['col_1', 'col_2']);
    assert.equal(t1.rows.length, 1);
    assert.deepEqual(t1.rows[0], { col_1: 'Alpha', col_2: '100' });

    const t2 = await engine.extract({ mode: 'table', selector: '#dupHeaders' });
    assert.deepEqual(t2.headers, ['Status', 'Status (2)']);
    assert.deepEqual(t2.rows[0], { Status: 'Active', 'Status (2)': 'Verified' });

    // P2-11: Compound browser_wait requires BOTH text AND response
    const unmet = await engine.wait({
      condition: { text: 'Already Here', response: { urlIncludes: '/api/never', status: 200 } },
      timeoutMs: 350,
    });
    assert.equal(unmet.verified, false, 'Compound wait must NOT verify until required response also arrives');

    setTimeout(() => {
      void page.sendCommand('Runtime.evaluate', { expression: `fetch('${base}/api/ping')` }).catch(() => {});
    }, 80);
    const met = await engine.wait({
      condition: { text: 'Already Here', response: { urlIncludes: '/api/ping', status: 200 } },
      timeoutMs: 3000,
    });
    assert.equal(met.verified, true);
    assert.equal(met.response?.status, 200);

    // P2-12: SoM annotate:true with crop excludes controls outside the captured rect
    const snap = await engine.observe();
    const cap = await captureRegion({
      engine,
      options: { revision: snap.revision, rect: { x: 0, y: 0, width: 200, height: 140 }, annotate: true },
    });
    assert.equal(cap.annotated, true);
    assert.ok(cap.marks.some(m => m.name === 'Inside Crop'));
    assert.equal(cap.marks.some(m => m.name === 'Outside Crop'), false, 'Out-of-crop buttons must be excluded from marks');

    // P2-17: operationId conflict detects changed pasteContent content / format and click modifiers
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("editor").focus()', returnByValue: true });
    const opPaste1 = await engine.act({ type: 'pasteContent', content: 'first', format: 'text', operationId: 'op-paste-1' });
    assert.equal(opPaste1.ok, true);
    const opPasteConflict = await engine.act({ type: 'pasteContent', content: 'second', format: 'text', operationId: 'op-paste-1' });
    assert.equal(opPasteConflict.code, 'operation_id_conflict');

    const insideRef = snap.elements.find(e => e.name === 'Inside Crop')?.ref;
    assert.ok(insideRef);
    const opClick1 = await engine.act({ type: 'click', ref: insideRef, revision: snap.revision, modifiers: ['Shift'], operationId: 'op-mod-1' });
    assert.equal(opClick1.ok, true);
    const opClickConflict = await engine.act({ type: 'click', ref: insideRef, revision: snap.revision, modifiers: ['Control'], operationId: 'op-mod-1' });
    assert.equal(opClickConflict.code, 'operation_id_conflict');

    // P1-10, P2-13, P2-14: Macro cross-page URL recording, origin guard on replay, and CDP Enter form submit!
    const recorder = await MacroRecorderManager.open(path.join(scratch, 'macros.json'));
    await page.loadURL(`${base}/macro-step1`);
    await recorder.startRecording({ windowId: 'w-m', page });

    // Type query and press Enter (recorded as fill + press), plus navigate to /other to test committed URL recording (P2-13)
    await page.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const q = document.getElementById('q');
        q.value = 'hello';
        q.dispatchEvent(new Event('change', { bubbles: true }));
        q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`,
    });
    await new Promise(r => setTimeout(r, 60));
    await page.loadURL(`${base}/other`);
    await new Promise(r => setTimeout(r, 60));

    const savedMacro = await recorder.stopAndSave({ name: 'Submit & Cross-Page' });
    assert.equal(savedMacro.saved, true);
    assert.ok(savedMacro.macro.steps.some(s => s.type === 'navigate' && s.url === `${base}/other`), 'Committed page transition must be recorded');

    // P1-10: Replaying on wrong page (/other instead of /macro-step1) MUST abort with macro_origin_mismatch!
    const wrongPage = await recorder.replay({ id: savedMacro.macro.id, page, stepDelayMs: 20 });
    assert.equal(wrongPage.ok, false);
    assert.equal(wrongPage.code, 'macro_origin_mismatch');

    // P2-14: Replaying on /macro-step1 dispatches real CDP Enter submitting the HTML <form> to /macro-submitted!
    // Create a clean macro with just fill + press Enter so we verify real native form submission cleanly.
    await page.loadURL(`${base}/macro-step1`);
    await recorder.startRecording({ windowId: 'w-m2', page });
    await page.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const q = document.getElementById('q');
        q.value = 'cdp-enter';
        q.dispatchEvent(new Event('change', { bubbles: true }));
        q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`,
    });
    await new Promise(r => setTimeout(r, 60));
    const submitMacro = await recorder.stopAndSave({ name: 'Form Enter Submit' });

    formSubmitted = false;
    await page.loadURL(`${base}/macro-step1`);
    const replayedSubmit = await recorder.replay({ id: submitMacro.macro.id, page, stepDelayMs: 40 });
    assert.equal(replayedSubmit.ok, true, replayedSubmit.error);
    // Give Chrome a brief moment to complete the native GET form submission
    for (let i = 0; i < 30 && !formSubmitted; i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(formSubmitted, true, 'CDP Input.dispatchKeyEvent Enter must submit native HTML form');
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => server.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});

test('Multi-kernel live hardening: PageErrorTap stealth-kernel bridge dedup, legacy PDF DCTDecode fallback, BrowserEngine nativeDialogs ctor, and proxy-bridge ECONNRESET guard', async () => {
  // 1. BrowserEngine constructor accepts nativeDialogs directly
  const fakeDebugger = new EventEmitter();
  fakeDebugger.isAttached = () => true;
  fakeDebugger.sendCommand = async () => ({});
  const fakeContents = Object.assign(new EventEmitter(), {
    id: 99,
    debugger: fakeDebugger,
    getURL: () => 'https://example.com/app',
    getTitle: () => 'App',
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
  });
  const fakeDialogs = { runAction: async (_opts, fn) => fn() };
  const eng = new BrowserEngine({ view: { webContents: fakeContents }, id: 'w-ctor', nativeDialogs: fakeDialogs });
  assert.equal(eng.nativeDialogs, fakeDialogs);

  // 2. PageErrorTap CDP stealth-kernel Runtime.addBinding fallback + 250ms deduplication + cleanup
  let boundName = null;
  const evalExprs = [];
  fakeDebugger.sendCommand = async (method, params) => {
    if (method === 'Runtime.addBinding') boundName = params.name;
    if (method === 'Runtime.evaluate') evalExprs.push(params.expression);
    return {};
  };
  const tap = new PageErrorTap(fakeContents);
  const st = tap.request({ mode: 'start' });
  assert.equal(st.active, true);
  await new Promise(r => setTimeout(r, 20));
  assert.ok(boundName && boundName.startsWith('__tmPageErr_'), 'Must register random Runtime.addBinding on CDP page');

  // Emit error ONLY via stealth-kernel bridge (simulating BitBrowser >=130 silencing Runtime.consoleAPICalled)
  fakeDebugger.emit('message', {}, 'Runtime.bindingCalled', {
    name: boundName,
    payload: JSON.stringify({ message: 'TypeError: boom', sourceId: 'https://example.com/app.js', lineNumber: 12 }),
  }, '');
  // Immediately emit matching native CDP console-message within 250ms -> must deduplicate to 1 row!
  fakeContents.emit('console-message', {
    level: 'error',
    message: 'TypeError: boom',
    sourceId: 'https://example.com/app.js',
    lineNumber: 12,
    frame: { url: 'https://example.com/app' },
  });
  const read = tap.request({ mode: 'read', after: 0, limit: 10 });
  assert.equal(read.rows.length, 1, 'Bridge + native CDP console events for same error must deduplicate');
  assert.equal(read.rows[0].kind, 'console');
  assert.equal(read.rows[0].category, 'TypeError');
  tap.stop();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(evalExprs.some(e => e.includes(`${boundName}_off`)), 'stop() must invoke cleanup hook on page');

  // 3. extract({ mode: 'pdf' }) falls back cleanly to %PDF-1.4 when Page.printToPDF reports "Printing is not available"
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-pdf-fallback-'));
  try {
    // Minimal valid SOF0 JPEG header (16x16) so jpegDimensions parses cleanly
    const fakeJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]);
    fakeContents.downloadDir = scratch;
    fakeContents.bringToFront = async () => {};
    eng.command = async method => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://example.com/app', loaderId: 'l1' } } };
      if (method === 'Page.printToPDF') throw new Error('Printing is not available');
      if (method === 'Page.captureScreenshot') return { data: fakeJpeg.toString('base64') };
      return {};
    };
    const pdfRes = await eng.extract({ mode: 'pdf' });
    assert.equal(pdfRes.mode, 'pdf');
    assert.equal(pdfRes.fallback, 'jpeg-pdf');
    const rawPdf = readFileSync(pdfRes.path);
    assert.equal(rawPdf.subarray(0, 8).toString('ascii'), '%PDF-1.4');
    assert.ok(rawPdf.includes(Buffer.from('/Filter /DCTDecode')));
    assert.ok(rawPdf.includes(Buffer.from('%%EOF')));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // 4. proxy-bridge survives updateUpstream / active tunnel destroy without unhandled ECONNRESET
  const bridge = await createProxyBridge({ upstream: null, allowLoopback: true });
  try {
    bridge.updateUpstream({ scheme: 'http', host: '127.0.0.1', port: 1 });
    bridge.updateUpstream(null);
  } finally {
    await bridge.close();
  }
});

test('Windows NSIS installer.nsh overrides customCheckAppRunning safely for single headless MCP processes without killing Chrome trees', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.build?.nsis?.include, 'build/installer.nsh');
  const nsh = readFileSync(path.join(repoRoot, 'build', 'installer.nsh'), 'utf8');
  assert.ok(nsh.includes('!macro customCheckAppRunning'), 'Must override electron-builder customCheckAppRunning');
  assert.ok(nsh.includes('@(Get-CimInstance'), 'Must wrap Get-CimInstance in @(...) so PowerShell 5.1 single-object .Count is not $null');
  assert.ok(nsh.includes('taskkill /F /IM "${APP_EXECUTABLE_FILENAME}"'), 'Must force-kill headless ELECTRON_RUN_AS_NODE MCP processes');
  assert.equal(/taskkill\s+\/F\s+\/T/i.test(nsh), false, 'Must NOT pass /T to taskkill so detached user Chrome/BitBrowser windows stay untouched');
});
