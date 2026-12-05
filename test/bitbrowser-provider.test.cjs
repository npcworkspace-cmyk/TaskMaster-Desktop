'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { BitBrowserProvider, isBitBuiltinUrl, normalizeBaseUrl } = require('../src/bitbrowser-provider.cjs');
const { buildKernelDiagnosisReport, scanInstalledBitKernels } = require('../src/cdp-compat-probe.cjs');
const { locateChrome } = require('../src/chrome-locator.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');

test('BitBrowserProvider rejects non-loopback endpoints and filters built-in startup URLs', () => {
  assert.throws(() => normalizeBaseUrl('http://192.168.1.50:54345'), /回环地址/);
  assert.equal(normalizeBaseUrl('http://127.0.0.1:54345/'), 'http://127.0.0.1:54345');
  assert.equal(isBitBuiltinUrl('https://whoer.net/'), true);
  assert.equal(isBitBuiltinUrl('chrome://newtab/'), true);
  assert.equal(isBitBuiltinUrl('https://ads.google.com/aw/overview'), false);
});

test('BitBrowserProvider handles pagination, 429 backoff, auto-close policy, keepOpen whitelist, user window protection & cooldown', async () => {
  const calls = [];
  let rateLimitedOnce = false;
  const alivePids = { 'bit-user-open': 99999 };
  const fakeConnections = new Map();

  const mockApi = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ url: req.url, body, apiKey: req.headers['x-api-key'] });

    if (req.url === '/browser/list' && !rateLimitedOnce) {
      rateLimitedOnce = true;
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, msg: 'too many requests' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/browser/pids/all') {
      res.end(JSON.stringify({ success: true, data: alivePids }));
      return;
    }
    if (req.url === '/browser/pids/alive') {
      if (!Array.isArray(body.ids)) {
        res.end(JSON.stringify({ success: false, msg: 'ids参数为数组必传' }));
        return;
      }
      const subset = {};
      for (const id of body.ids) if (alivePids[id]) subset[id] = alivePids[id];
      res.end(JSON.stringify({ success: true, data: subset }));
      return;
    }
    if (req.url === '/browser/list') {
      res.end(JSON.stringify({
        success: true,
        data: {
          totalNum: 3,
          list: [
            { id: 'bit-reddit-1', name: 'Reddit-01', groupName: '社媒运营', remark: '美区主号', browserFingerPrint: { coreVersion: '136' } },
            { id: 'bit-ads-1', name: 'GoogleAds-主户', groupName: '广告投放', remark: '常驻投放', browserFingerPrint: { coreVersion: '134' } },
            { id: 'bit-user-open', name: '人工邮箱', groupName: '红人开发', remark: '', browserFingerPrint: { coreVersion: '118' } },
          ],
        },
      }));
      return;
    }
    if (req.url === '/browser/open') {
      alivePids[body.id] = 42420;
      res.end(JSON.stringify({ success: true, data: { ws: `ws://127.0.0.1:49999/devtools/browser/${body.id}` } }));
      return;
    }
    if (req.url === '/browser/close') {
      delete alivePids[body.id];
      res.end(JSON.stringify({ success: true, data: {} }));
      return;
    }
    res.end(JSON.stringify({ success: false, msg: 'unknown endpoint' }));
  });
  await new Promise(resolve => mockApi.listen(0, '127.0.0.1', resolve));

  function makeFakeConn(wsUrl) {
    let open = true;
    const listeners = new Map();
    const conn = {
      wsUrl,
      isOpen: () => open,
      listPageTargets: async () => [{ targetId: 't0', url: 'https://bitbrowser.cn/check' }],
      createPage: async ({ url }) => {
        const page = {
          targetId: 't-' + Math.random().toString(16).slice(2),
          _url: url,
          getURL: () => page._url,
          loadURL: async next => { page._url = next; },
          once: () => {},
        };
        return page;
      },
      once: (ev, fn) => listeners.set(ev, fn),
      disconnect: () => {
        if (!open) return;
        open = false;
        listeners.get('close')?.('disconnected');
      },
    };
    fakeConnections.set(wsUrl, conn);
    return conn;
  }

  const provider = new BitBrowserProvider({
    baseUrl: `http://127.0.0.1:${mockApi.address().port}`,
    apiToken: 'secret-token',
    minIntervalMs: 10,
    closeCooldownMs: 150,
    maxConcurrentWindows: 2,
    connectCdp: async wsUrl => makeFakeConn(wsUrl),
  });
  provider.configure({ keepOpenGroups: ['广告投放'] });

  try {
    // 1. Read-only list with automatic 429 backoff retry
    const profiles = await provider.listProfiles();
    assert.equal(profiles.length, 3);
    assert.equal(profiles[0].coreMajor, 136);
    assert.equal(profiles[1].keepOpenAfterTask, true);
    assert.equal(profiles[2].running, true);
    assert.ok(calls.some(c => c.apiKey === 'secret-token'));

    // 2. Agent-opened non-ads profile -> auto-closes cleanly via POST /browser/close on finish
    const openedReddit = await provider.openTab('bit-reddit-1', { url: 'https://www.reddit.com/' });
    assert.equal(openedReddit.page.getURL(), 'https://www.reddit.com/');
    const finReddit = await provider.handleTaskFinished('bit-reddit-1');
    assert.equal(finReddit.action, 'closed_via_api');
    assert.ok(calls.some(c => c.url === '/browser/close' && c.body.id === 'bit-reddit-1'));
    assert.ok(provider.closingUntil.get('bit-reddit-1') > Date.now(), 'Must enforce cloud-sync close cooldown');

    // 3. Ads profile in keepOpenGroups -> stays open on finish (never calls /browser/close)
    await provider.openTab('bit-ads-1', { url: 'https://ads.google.com/' });
    const finAds = await provider.handleTaskFinished('bit-ads-1');
    assert.equal(finAds.action, 'kept_open_policy');
    assert.ok(!calls.some(c => c.url === '/browser/close' && c.body.id === 'bit-ads-1'));

    // 4. User manually pre-opened window (Attach Existing) -> protected from auto-close
    await provider.openTab('bit-user-open', { url: 'https://mail.google.com/' });
    const finUser = await provider.handleTaskFinished('bit-user-open');
    assert.equal(finUser.action, 'kept_open_user_window');

    // 5. Soft concurrency ceiling enforced (#29)
    await assert.rejects(
      () => provider.openTab('bit-reddit-1', { url: 'https://www.reddit.com/' }),
      err => err.code === 'bitbrowser_concurrency_limit',
    );

    // 6. App quit detachAll() ONLY disconnects WebSockets, NEVER calls /browser/close (#3)
    const closeCallsBeforeDetach = calls.filter(c => c.url === '/browser/close').length;
    provider.detachAll();
    assert.equal(calls.filter(c => c.url === '/browser/close').length, closeCallsBeforeDetach);
  } finally {
    await new Promise(resolve => mockApi.close(resolve));
  }
});

test('cdp-compat-probe scans installed BitBrowser kernel folders and builds actionable diagnosis report', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-bit-kernels-'));
  try {
    mkdirSync(path.join(scratch, '136.0.7103.93'));
    mkdirSync(path.join(scratch, '126.0.6478.127'));
    mkdirSync(path.join(scratch, '118.0.5993.70'));

    const scan = await scanInstalledBitKernels({ customKernelDirs: [scratch], platform: 'linux', env: {}, home: scratch });
    assert.deepEqual(scan.installedKernels.map(k => k.major), [136, 126, 118]);
    assert.equal(scan.installedKernels[0].tier, 'golden');
    assert.equal(scan.installedKernels[1].tier, 'compatible');
    assert.equal(scan.installedKernels[2].tier, 'legacy');

    const report = buildKernelDiagnosisReport({
      profiles: [
        { id: 'p1', name: 'Shop-1', coreVersion: '136', coreMajor: 136 },
        { id: 'p2', name: 'Shop-2', coreVersion: '136', coreMajor: 136 },
        { id: 'p3', name: 'Old-1', coreVersion: '118', coreMajor: 118 },
      ],
      installedKernels: scan.installedKernels,
    });
    assert.equal(report.totalProfiles, 3);
    assert.equal(report.distinctKernels, 2);
    assert.equal(report.overallStatus, 'warn');
    assert.equal(report.recommendedTargetMajor, 136);
    assert.ok(report.recommendations.some(r => r.includes('118') || r.includes('偏旧')));
    assert.ok(report.recommendations.some(r => r.includes('136')));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('BitBrowserProvider bridges end-to-end onto a real Chrome CDP WebSocket', async t => {
  const located = await locateChrome();
  if (!located.available) {
    t.skip('No local Chrome binary available for live CDP bridge test.');
    return;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-bit-live-'));
  const chromeProvider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const inst = await chromeProvider.ensureProfileRunning('bit-sim-target', { launchMode: 'headless' });
    // Read actual DevToolsActivePort wsUrl from the live Chrome instance
    const { readFileSync } = require('node:fs');
    const lines = readFileSync(path.join(inst.userDataDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    const liveWs = `ws://127.0.0.1:${lines[0]}${lines[1]}`;

    const mockBitApi = http.createServer(async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/browser/pids/alive') return res.end(JSON.stringify({ success: true, data: {} }));
      if (req.url === '/browser/open') return res.end(JSON.stringify({ success: true, data: { ws: liveWs } }));
      if (req.url === '/browser/close') return res.end(JSON.stringify({ success: true, data: {} }));
      res.end(JSON.stringify({ success: true, data: {} }));
    });
    await new Promise(resolve => mockBitApi.listen(0, '127.0.0.1', resolve));

    const bit = new BitBrowserProvider({ baseUrl: `http://127.0.0.1:${mockBitApi.address().port}`, minIntervalMs: 5, closeCooldownMs: 50 });
    try {
      const { page } = await bit.openTab('sim-1', { url: 'data:text/html,<title>BitBridge</title><h1>Live</h1>' });
      assert.equal(page.getTitle(), 'BitBridge');
      const res = await bit.handleTaskFinished('sim-1');
      assert.equal(res.action, 'closed_via_api');
    } finally {
      bit.detachAll();
      await new Promise(resolve => mockBitApi.close(resolve));
    }

    // Verify logged-out BitBrowser Local API response maps to bitbrowser_logged_out
    const loggedOutBit = new BitBrowserProvider({
      minIntervalMs: 0,
      fetchImpl: async () => ({ status: 200, json: async () => ({ success: false, msg: 'Login out！' }) }),
    });
    await assert.rejects(
      () => loggedOutBit.apiRequest('/browser/list', {}),
      err => err.code === 'bitbrowser_logged_out',
    );
  } finally {
    await chromeProvider.shutdownAll();
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
