'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { openBrowserLibrary } = require('../src/browser-library.cjs');
const { locateChrome } = require('../src/chrome-locator.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { ChromeCrawlBrowserPool } = require('../src/crawl-chrome.cjs');
const { CrawlManager } = require('../src/crawl.cjs');
const { loadProfileProxies, parseStaticProxyLines } = require('../src/profile-proxies.cjs');

function makeFakeSafeStorage() {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'dpapi',
    encryptStringAsync: async str => Buffer.from(str, 'utf8'),
    decryptStringAsync: async buf => ({ result: buf.toString('utf8') }),
  };
}

test('parseStaticProxyLines parses ip:port, user:pass, HTTP/HTTPS/SOCKS5 and flags invalid lines', () => {
  const parsed = parseStaticProxyLines([
    '# comment line',
    '1.2.3.4:8080',
    '5.6.7.8:3128:alice:pass123',
    'https://bob:s3cr3t@proxy.example.com:8443',
    'socks5://u1:p1@10.0.0.9:1080',
    'not-a-proxy',
  ].join('\n'));
  assert.equal(parsed.items.length, 4);
  assert.equal(parsed.errors.length, 1);
  assert.deepEqual(parsed.items[0].source, '1.2.3.4:8080');
  assert.equal(parsed.items[1].username, 'alice');
  assert.equal(parsed.items[1].password, 'pass123');
  assert.equal(parsed.items[2].protocol, 'https');
  assert.equal(parsed.items[3].protocol, 'socks5');
  assert.equal(parsed.items[3].hasCredentials, true);
});

test('loadProfileProxies supports authenticated SOCKS5, batch static save, and live dynamic hot-rotation', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m3-proxy-'));
  const p1 = randomUUID();
  const p2 = randomUUID();
  let extractCount = 0;

  const extractServer = http.createServer((req, res) => {
    extractCount++;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(extractCount === 1 ? '127.0.0.1:41001' : '127.0.0.1:41002');
  });
  await new Promise(resolve => extractServer.listen(0, '127.0.0.1', resolve));

  try {
    const proxies = await loadProfileProxies(
      path.join(scratch, 'proxies.json'),
      makeFakeSafeStorage(),
      { allowLoopback: true, allowAuthenticatedSocks5: true },
    );

    // 1. Batch save static proxies including authenticated SOCKS5
    const batch = await proxies.saveBatchStatic([
      { profileId: p1, protocol: 'socks5', host: '198.51.100.10', port: 1080, username: 'suser', password: 'spass' },
      { profileId: p2, protocol: 'http', host: '198.51.100.20', port: 8080 },
    ]);
    assert.equal(batch.count, 2);
    const up1 = await proxies.resolveUpstream(p1);
    assert.deepEqual(up1, { scheme: 'socks5', host: '198.51.100.10', port: 1080, username: 'suser', password: 'spass' });

    // 2. Dynamic proxy hot-rotation via mock running Chrome instance bridge
    await proxies.save({
      profileId: p2,
      mode: 'extract',
      protocol: 'http',
      source: `http://127.0.0.1:${extractServer.address().port}/get`,
    });
    const firstUp = await proxies.resolveUpstream(p2);
    assert.equal(firstUp.port, 41001);

    let updatedTo = null;
    const fakeChrome = {
      getInstance: id => (id === p2 ? { bridge: { port: 0, updateUpstream: u => { updatedTo = u; } } } : null),
    };
    const rot = await proxies.rotateDynamicProxy(p2, fakeChrome, { primaryUrl: null, fallbackUrl: null });
    assert.equal(rot.rotated, true);
    assert.equal(rot.liveHotSwap, true);
    assert.equal(updatedTo.port, 41002);
  } finally {
    await new Promise(resolve => extractServer.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('M3 live Chrome: bulk extension hot-install, cross-profile CDP storage sync, hot-uninstall & ChromeCrawlBrowserPool', async t => {
  const located = await locateChrome();
  if (!located.available) {
    t.skip('No local Chrome binary available.');
    return;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m3-live-'));
  const libRoot = path.join(scratch, 'extensions');
  const extId = randomUUID();
  const pkgDir = path.join(libRoot, extId, 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'M3 Sync Ext',
    version: '1.0.0',
    permissions: ['storage'],
    background: { service_worker: 'bg.js' },
  }));
  writeFileSync(path.join(pkgDir, 'bg.js'), 'chrome.runtime.onInstalled.addListener(() => chrome.storage.local.set({ init: 1 }));\n');

  const pA = randomUUID();
  const pB = randomUUID();
  const libFile = path.join(scratch, 'library.json');
  writeFileSync(libFile, JSON.stringify({
    extensions: [{ id: extId, name: 'M3 Sync Ext', version: '1.0.0', profiles: [pA], compatibility: [], extensionId: null, popup: '' }],
    collections: [],
    personal: [],
  }));

  const crawlSite = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/p1') {
      res.end('<!doctype html><title>Crawl 1</title><div id="host"></div><a href="/p2">Next</a><script>setTimeout(() => { const d = document.createElement("div"); d.id = "ready"; d.textContent = "DYNAMIC-P1"; document.getElementById("host").appendChild(d); }, 40);</script>');
    } else {
      res.end('<!doctype html><title>Crawl 2</title><div id="ready">DYNAMIC-P2</div>');
    }
  });
  await new Promise(resolve => crawlSite.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${crawlSite.address().port}`;

  const chromeProvider = new NativeChromeProvider({ userDataRoot: scratch });
  const crawlPool = new ChromeCrawlBrowserPool({ chromeProvider });
  try {
    const library = await openBrowserLibrary({
      filename: libFile,
      root: libRoot,
      chromeProvider,
      isProfileOpen: id => Boolean(chromeProvider.getInstance(id)),
    });

    // Launch Profile A (with extension preloaded via extensionDirsForProfile) & Profile B (clean, extension debugging enabled for hot-load)
    const instA = await chromeProvider.ensureProfileRunning(pA, {
      launchMode: 'headless',
      extensionDirs: library.extensionDirsForProfile(pA),
    });
    const instB = await chromeProvider.ensureProfileRunning(pB, {
      launchMode: 'headless',
      enableExtensionDebugging: true,
    });

    const loadedA = instA.loadedExtensions.get(path.resolve(pkgDir));
    assert.ok(loadedA, 'Profile A should have extension loaded on startup');
    await instA.conn.setExtensionStorage(loadedA, 'local', { theme: 'dark', apiToken: 'secret-should-not-sync' });

    // Batch assign + sync settings from Profile A -> Profile B live without restarting Chrome B!
    const batchRes = await library.batchAssign({
      extensionIds: [extId],
      profileIds: [pA, pB],
      syncFromProfileId: pA,
    });
    assert.equal(batchRes[0].failures.length, 0);
    const loadedB = instB.loadedExtensions.get(path.resolve(pkgDir));
    assert.ok(loadedB, 'Profile B should hot-load extension without restart');
    const syncedB = await instB.conn.getExtensionStorage(loadedB, 'local');
    assert.equal(syncedB.theme, 'dark');
    assert.equal(syncedB.apiToken, undefined, 'Credential keys must never sync across profiles');

    // Hot-uninstall from Profile B
    const rem = await library.removeFromProfile({ id: extId, profileId: pB });
    assert.equal(rem.removed, true);
    assert.equal(instB.loadedExtensions.has(path.resolve(pkgDir)), false);

    // Run real CrawlManager with ChromeCrawlBrowserPool across dynamic JS pages
    const crawls = new CrawlManager({
      root: path.join(scratch, 'crawler'),
      getWindow: id => id === 'win-crawl' ? { id: 'win-crawl', profileId: pA, collectionEnabled: true } : null,
      browserPage: details => crawlPool.page(details),
    });
    const job = await crawls.submit({
      id: 'win-crawl',
      project: {
        seeds: [`${base}/p1`],
        scope: [base],
        followLinks: true,
        render: 'browser',
        readySelector: '#ready',
        maxPages: 2,
        concurrency: 1,
        purpose: 'M3 real Chrome crawl test',
      },
    });
    // Wait for crawl completion
    const deadline = Date.now() + 35_000;
    let settled = crawls.records.get(job.id);
    while (settled && ['running', 'stopping'].includes(settled.status) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 100));
      settled = crawls.records.get(job.id);
    }
    try {
      assert.equal(settled.status, 'completed', `Crawl failed: ${settled.error || settled.status}`);
      const rows = await crawls.rows({ id: 'win-crawl', jobId: job.id, after: 0, limit: 10 });
      assert.equal(rows.rows.length, 2);
      assert.ok(rows.rows.some(r => r.text.includes('DYNAMIC-P1')));
      assert.ok(rows.rows.some(r => r.text.includes('DYNAMIC-P2')));
    } finally {
      await crawls.close();
    }
  } finally {
    crawlPool.close();
    await chromeProvider.shutdownAll();
    await new Promise(resolve => crawlSite.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
