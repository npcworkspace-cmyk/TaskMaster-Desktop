'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { locateChrome, validateBrowserBinary } = require('../src/chrome-locator.cjs');
const { createProxyBridge, probeBridgeExit, requestThroughHttpProxy } = require('../src/proxy-bridge.cjs');
const { computeProportionalBounds, computeTileLayout, dipToPhysicalRect } = require('../src/window-zorder.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { runTenPointCdpProbe } = require('../src/cdp-compat-probe.cjs');

test('chrome-locator discovers system browser and degrades cleanly when missing', async () => {
  const missing = await locateChrome({ platform: 'linux', env: {}, home: '/nonexistent-home-tm' });
  assert.equal(missing.available, false);
  assert.equal(missing.selected, null);
  assert.deepEqual(missing.candidates, []);

  const invalid = await validateBrowserBinary('relative/chrome.exe');
  assert.equal(invalid.ok, false);

  const local = await locateChrome();
  assert.equal(typeof local.available, 'boolean');
  if (local.available) {
    assert.ok(local.selected.path);
    assert.ok(['chrome', 'edge', 'chromium', 'chrome-for-testing'].includes(local.selected.brand));
  }
});

test('window-zorder computes proportional bounds and multi-monitor negative-coordinate tile layout', () => {
  const workArea = { x: -1920, y: 0, width: 1920, height: 1040 };
  const bounds = computeProportionalBounds({ x: -1600, y: 100, width: 1100, height: 780 }, workArea);
  assert.ok(bounds.left >= -1920 && bounds.left + bounds.width <= 0);
  assert.ok(bounds.width >= 720 && bounds.height >= 520);

  const tiles = computeTileLayout(4, workArea, { gap: 10 });
  assert.equal(tiles.length, 4);
  for (const tile of tiles) {
    assert.ok(tile.left >= -1920 && tile.left + tile.width <= 0);
    assert.ok(tile.top >= 0 && tile.top + tile.height <= 1040);
  }

  const physical = dipToPhysicalRect({ left: -100, top: 50, width: 800, height: 600 }, 1.5);
  assert.deepEqual(physical, { left: -150, top: 75, width: 1200, height: 900 });
});

test('proxy-bridge fails closed when upstream is missing and supports HTTP auth + hot IP rotation', async () => {
  const targetHits = [];
  const targetServer = http.createServer((req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok:' + req.url);
  });
  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = targetServer.address().port;

  function makeMockHttpProxy(label, expectedAuth) {
    const hits = [];
    const srv = http.createServer((req, res) => {
      if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
        res.writeHead(407).end('auth required');
        return;
      }
      hits.push(req.url);
      const parsed = new URL(req.url);
      const out = http.request({
        host: parsed.hostname,
        port: parsed.port,
        method: req.method,
        path: parsed.pathname + parsed.search,
      }, upstreamRes => {
        res.writeHead(upstreamRes.statusCode, { ...upstreamRes.headers, 'x-via-proxy': label });
        upstreamRes.pipe(res);
      });
      req.pipe(out);
    });
    return { srv, hits };
  }

  const expectedAuth = 'Basic ' + Buffer.from('alice:s3cr3t').toString('base64');
  const proxyA = makeMockHttpProxy('proxy-a', expectedAuth);
  const proxyB = makeMockHttpProxy('proxy-b', null);
  await new Promise(resolve => proxyA.srv.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => proxyB.srv.listen(0, '127.0.0.1', resolve));

  const bridge = await createProxyBridge({ upstream: null, allowLoopback: true });
  try {
    // 1. Fail closed when upstream is null (never falls back to direct!).
    const blocked = await requestThroughHttpProxy(bridge.port, `http://127.0.0.1:${targetPort}/blocked`);
    assert.equal(blocked.statusCode, 503);
    assert.equal(targetHits.length, 0);

    // 2. Attach authenticated HTTP upstream A.
    bridge.updateUpstream({ scheme: 'http', host: '127.0.0.1', port: proxyA.srv.address().port, username: 'alice', password: 's3cr3t' });
    const viaA = await requestThroughHttpProxy(bridge.port, `http://127.0.0.1:${targetPort}/first`);
    assert.equal(viaA.statusCode, 200);
    assert.equal(viaA.body, 'ok:/first');
    assert.equal(proxyA.hits.length, 1);

    // 3. Hot-rotate to upstream B without restarting bridge.
    bridge.updateUpstream({ scheme: 'http', host: '127.0.0.1', port: proxyB.srv.address().port });
    const viaB = await requestThroughHttpProxy(bridge.port, `http://127.0.0.1:${targetPort}/second`);
    assert.equal(viaB.statusCode, 200);
    assert.equal(viaB.body, 'ok:/second');
    assert.equal(proxyB.hits.length, 1);

    // 4. Exit probe parser (trace & JSON fallback).
    const traceServer = http.createServer((req, res) => {
      if (req.url === '/trace') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('fl=1\nip=203.0.113.42\nloc=US\n');
      } else {
        res.writeHead(500).end();
      }
    });
    await new Promise(resolve => traceServer.listen(0, '127.0.0.1', resolve));
    try {
      const exit = await probeBridgeExit(bridge.port, {
        primaryUrl: `http://127.0.0.1:${traceServer.address().port}/trace`,
        fallbackUrl: null,
      });
      assert.deepEqual(exit, { ok: true, state: 'verified', ip: '203.0.113.42', country: 'US' });
    } finally {
      await new Promise(resolve => traceServer.close(resolve));
    }
  } finally {
    await bridge.close();
    await new Promise(resolve => proxyA.srv.close(resolve));
    await new Promise(resolve => proxyB.srv.close(resolve));
    await new Promise(resolve => targetServer.close(resolve));
  }
});

test('proxy-bridge supports authenticated SOCKS5h with remote hostname resolution', async () => {
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('socks5-ok:' + req.url);
  });
  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = targetServer.address().port;

  let observedAtyp = null;
  let observedHost = null;
  let observedCreds = null;

  const socksServer = net.createServer(client => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    client.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting' && buf.length >= 2) {
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = 'auth';
        client.write(Buffer.from([0x05, 0x02])); // Select RFC 1929 username/password
      }
      if (stage === 'auth' && buf.length >= 2) {
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString('utf8');
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        observedCreds = `${user}:${pass}`;
        buf = buf.subarray(3 + uLen + pLen);
        if (user !== 'tmuser' || pass !== 'tmpass') {
          client.end(Buffer.from([0x01, 0x01]));
          return;
        }
        stage = 'connect';
        client.write(Buffer.from([0x01, 0x00]));
      }
      if (stage === 'connect' && buf.length >= 5) {
        observedAtyp = buf[3];
        let destHost;
        let destPort;
        if (observedAtyp === 0x03) {
          const hLen = buf[4];
          if (buf.length < 5 + hLen + 2) return;
          destHost = buf.subarray(5, 5 + hLen).toString('utf8');
          destPort = buf.readUInt16BE(5 + hLen);
          buf = buf.subarray(5 + hLen + 2);
        } else if (observedAtyp === 0x01) {
          if (buf.length < 10) return;
          destHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          destPort = buf.readUInt16BE(8);
          buf = buf.subarray(10);
        } else {
          client.destroy();
          return;
        }
        observedHost = destHost;
        stage = 'piping';
        const upstream = net.connect(destPort, '127.0.0.1', () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (buf.length) upstream.write(buf);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
      }
    });
  });
  await new Promise(resolve => socksServer.listen(0, '127.0.0.1', resolve));

  const bridge = await createProxyBridge({
    upstream: {
      scheme: 'socks5',
      host: '127.0.0.1',
      port: socksServer.address().port,
      username: 'tmuser',
      password: 'tmpass',
    },
    allowLoopback: true,
  });

  try {
    const res = await requestThroughHttpProxy(bridge.port, `http://localhost:${targetPort}/hello`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, 'socks5-ok:/hello');
    assert.equal(observedCreds, 'tmuser:tmpass');
    assert.equal(observedAtyp, 0x03, 'Hostname must be forwarded as SOCKS5h ATYP=0x03 without local DNS leak');
    assert.equal(observedHost, 'localhost');
  } finally {
    await bridge.close();
    await new Promise(resolve => socksServer.close(resolve));
    await new Promise(resolve => targetServer.close(resolve));
  }
});

test('NativeChromeProvider runs real Chrome: multi-tab, incognito ephemeral, CDP extensions, beforeunload & 10-point probe', async t => {
  const located = await locateChrome();
  if (!located.available) {
    t.skip('No local Chrome/Edge binary found in this environment.');
    return;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-native-chrome-test-'));
  const extDir = path.join(scratch, 'probe-ext');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'TM Runtime Test Ext',
    version: '1.0.0',
    permissions: ['storage'],
    background: { service_worker: 'bg.js' },
  }));
  writeFileSync(path.join(extDir, 'bg.js'), 'chrome.runtime.onInstalled.addListener(() => chrome.storage.local.set({ ready: true }));\n');

  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/dirty') {
      res.end('<!doctype html><title>Dirty Form</title><input id="f"><script>window.addEventListener("beforeunload", e => { e.preventDefault(); e.returnValue = ""; });</script>');
    } else {
      res.end(`<!doctype html><title>Page ${req.url}</title><h1>Hello ${req.url}</h1>`);
    }
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    // 1. Persistent profile with preloaded extension + real URL navigation + 10-point CDP probe
    const { instance, page } = await provider.openTab('prof-1', {
      url: `${base}/one`,
      launchMode: 'headless',
      extensionDirs: [extDir],
    });
    assert.equal(page.getURL(), `${base}/one`);
    assert.equal(page.getTitle(), 'Page /one');

    // Verify extension loaded BEFORE first navigation and supports CDP storage sync
    const extId = instance.loadedExtensions.get(path.resolve(extDir));
    assert.ok(extId, 'Extension should be loaded via Extensions.loadUnpacked');
    await instance.conn.setExtensionStorage(extId, 'local', { syncedFromTest: 123 });
    const stored = await instance.conn.getExtensionStorage(extId, 'local');
    assert.equal(stored.syncedFromTest, 123);
    await instance.conn.uninstallExtension(extId);

    // 2. Run 10-point real CDP compatibility probe on Chrome
    const probe = await runTenPointCdpProbe(instance.conn);
    assert.equal(probe.total, 10);
    assert.equal(probe.passed, 10, `Expected 10/10 CDP checks, got ${probe.passed}/10: ${JSON.stringify(probe.checks)}`);

    // 3. Verify beforeunload close protection (#15)
    const { page: dirtyPage } = await provider.openTab('prof-1', { url: `${base}/dirty`, launchMode: 'headless' });
    // Trigger user activation so Chrome honors beforeunload dialog
    await dirtyPage.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 20, y: 20, button: 'left', clickCount: 1 });
    await dirtyPage.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 20, y: 20, button: 'left', clickCount: 1 });
    const closeResult = await dirtyPage.close({ timeoutMs: 2500 });
    assert.equal(closeResult.closed, false);
    assert.equal(closeResult.reason, 'beforeunload');

    await provider.closeProfile('prof-1');
    assert.equal(provider.getInstance('prof-1'), null);

    // 4. Ephemeral incognito browser context isolation & release
    const eph = await provider.openEphemeralTab('task-ephemeral-1', { url: `${base}/incog`, headless: true });
    assert.equal(eph.page.getURL(), `${base}/incog`);
    assert.ok(eph.browserContextId);
    const released = await provider.releaseEphemeralContext('task-ephemeral-1');
    assert.equal(released, true);
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => site.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
