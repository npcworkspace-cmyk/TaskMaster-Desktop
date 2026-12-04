'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { createServer, get } = require('node:https');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, session } = require('electron');
const { createUserAgentLab } = require('../src/user-agent-lab.cjs');

const ownedName = 'owned.taskmaster-ua.test';
const assetName = 'asset.taskmaster-ua.test';
const scratch = mkdtempSync(path.join(tmpdir(), 'taskmaster-ua-lab-smoke-'));
app.setPath('userData', scratch);
app.on('window-all-closed', () => {});

function fixtureCertificate() {
  const config = path.join(scratch, 'openssl.cnf');
  const key = path.join(scratch, 'fixture-key.pem');
  const cert = path.join(scratch, 'fixture-cert.pem');
  writeFileSync(config, `[req]
distinguished_name = dn
x509_extensions = extensions
prompt = no
[dn]
CN = ${ownedName}
[extensions]
subjectAltName = DNS:${ownedName},DNS:${assetName}`);
  const bundled = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'openssl.exe');
  const openssl = process.platform === 'win32' && existsSync(bundled) ? bundled : 'openssl';
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-sha256',
    '-config', config, '-keyout', key, '-out', cert], { windowsHide: true, stdio: 'pipe' });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const tls = fixtureCertificate();
const pins = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' });
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('host-resolver-rules', `MAP ${ownedName} 127.0.0.1, MAP ${assetName} 127.0.0.1`);
app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', createHash('sha256').update(pins).digest('base64'));

async function loopback(hostname, handler) {
  const requests = [];
  const server = createServer(tls, (req, res) => {
    const request = { path: req.url, userAgent: req.headers['user-agent'], nonce: req.headers['x-taskmaster-ua-test'] };
    requests.push(request);
    res.setHeader('cache-control', 'no-store');
    handler(request, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    origin: `https://${hostname}:${server.address().port}`,
    requests,
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}

function html(response, document) {
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(document);
}

async function waitForRequest(fixture, route) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const match = fixture.requests.find(request => request.path === route);
    if (match) return match;
    await delay(50);
  }
  assert.fail('The fixture did not receive ' + route);
}

async function acceptance() {
  const proofFiles = new Map();
  const foreign = await loopback(assetName, ({ path: route }, response) => {
    if (route.startsWith('/style.css')) {
      response.setHeader('content-type', 'text/css');
      response.end('body { color: rgb(12, 23, 34) }');
      return;
    }
    html(response, '<!doctype html><title>Other origin</title>');
  });
  const local = await loopback(ownedName, ({ path: route, userAgent, nonce }, response) => {
    if (proofFiles.has(route)) {
      response.setHeader('content-type', 'text/plain');
      response.end(proofFiles.get(route));
      return;
    }
    if (route.startsWith('/.well-known/')) {
      response.writeHead(404).end();
      return;
    }
    if (route === '/redirect-out') {
      response.writeHead(302, { Location: foreign.origin + '/redirect-target' }).end();
      return;
    }
    if (route === '/receipt/redirect-in') {
      response.writeHead(302, { Location: '/receipt/redirect-final' }).end();
      return;
    }
    if (nonce && route !== '/receipt/missing') {
      response.setHeader('X-TaskMaster-UA-Test', route === '/receipt/wrong-nonce' ? 'incorrect' : nonce);
      response.setHeader('X-TaskMaster-UA-Received', route === '/receipt/mismatch' ? 'ServerReported/other' : userAgent);
    }
    const caseName = route === '/preview/alpha' ? 'alpha' : route === '/preview/beta' ? 'beta' : '';
    if (caseName) {
      const variant = userAgent === `TaskMasterDebug/${caseName}` ? caseName : 'ordinary';
      html(response, `<!doctype html><title>UA echo</title>
        <link rel="stylesheet" href="/local.css?${caseName}">
        <link rel="stylesheet" href="${foreign.origin}/style.css?${caseName}">
        <p id="variant">${variant}</p>
        <iframe src="${foreign.origin}/frame?${caseName}"></iframe>`);
      return;
    }
    if (route.startsWith('/local.css')) {
      response.setHeader('content-type', 'text/css');
      response.end('');
      return;
    }
    html(response, '<!doctype html><title>Ordinary window</title>');
  });
  const lab = createUserAgentLab({
    async fetchProof(rawUrl, { redirect, signal }) {
      const url = new URL(rawUrl);
      assert.equal(url.origin, local.origin);
      assert.equal(redirect, 'error');
      const request = get({
        hostname: '127.0.0.1', port: url.port, servername: url.hostname,
        path: url.pathname + url.search, headers: { Host: url.host }, ca: tls.cert, signal,
      });
      const [response] = await once(request, 'response');
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      return new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers });
    },
  });
  const ordinary = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    const baseline = session.defaultSession.getUserAgent();
    await ordinary.loadURL(local.origin + '/ordinary-before');
    assert.equal((await waitForRequest(local, '/ordinary-before')).userAgent, baseline);

    const initial = { url: local.origin + '/preview/alpha', userAgent: 'TaskMasterDebug/alpha' };
    await assert.rejects(lab.open(initial));
    assert.ok(!local.requests.some(request => request.path === '/preview/alpha'));
    const challenge = await lab.prepare({ url: initial.url });
    assert.equal(challenge.origin, local.origin);
    assert.equal(challenge.approved, false);
    const proofUrl = new URL(challenge.proofUrl);
    assert.equal(proofUrl.origin, local.origin);
    assert.ok(challenge.proofText);
    await assert.rejects(lab.verify({ url: initial.url }));
    proofFiles.set(proofUrl.pathname + proofUrl.search, 'not the issued proof');
    await assert.rejects(lab.verify({ url: initial.url }));
    proofFiles.set(proofUrl.pathname + proofUrl.search, challenge.proofText);
    const verified = await lab.verify({ url: initial.url });
    assert.equal(verified.origin, local.origin);
    assert.equal(verified.approved, true);
    await assert.rejects(lab.open({ url: foreign.origin + '/unverified', userAgent: 'TaskMasterDebug/invalid' }));

    const previewSessions = new Set();
    let activePreview;
    for (const caseName of ['alpha', 'beta']) {
      const url = local.origin + '/preview/' + caseName;
      const userAgent = 'TaskMasterDebug/' + caseName;
      const result = await lab.open({ url, userAgent });
      assert.equal(result.origin, local.origin);
      assert.equal(result.url, url);
      assert.equal(result.requestUserAgent, userAgent);
      assert.equal(result.pageUserAgent, userAgent);
      assert.equal(result.selectedUserAgent, userAgent);
      assert.equal(result.serverUserAgent, userAgent);
      assert.equal(result.serverStatus, 'match');
      assert.ok(Object.hasOwn(result, 'clientHints'), 'Include the observed Client Hints even when absent.');
      const preview = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === url);
      assert.ok(preview, 'Find the visible UA preview for the test page.');
      assert.notEqual(preview.webContents.session, session.defaultSession);
      previewSessions.add(preview.webContents.session);
      activePreview = preview;

      const documentRequest = await waitForRequest(local, '/preview/' + caseName);
      assert.equal(documentRequest.userAgent, userAgent);
      assert.match(documentRequest.nonce, /^[0-9a-f]+$/i);
      assert.equal((await waitForRequest(local, '/local.css?' + caseName)).userAgent, userAgent);
      const assetRequest = await waitForRequest(foreign, '/style.css?' + caseName);
      assert.equal(assetRequest.userAgent, baseline);
      assert.equal(assetRequest.nonce, undefined, 'The proof marker is not sent to another origin.');
      const page = await preview.webContents.executeJavaScript(`({
        ua: navigator.userAgent,
        variant: document.getElementById('variant').textContent,
        color: getComputedStyle(document.body).color,
      })`);
      assert.deepEqual(page, { ua: userAgent, variant: caseName, color: 'rgb(12, 23, 34)' });
      if (caseName === 'alpha') preview.destroy();
    }
    assert.equal(previewSessions.size, 1, 'The preview reuses only its dedicated memory session.');

    const popupUrl = foreign.origin + '/popup';
    const sameOriginPopupUrl = local.origin + '/same-origin-popup';
    const navUrl = foreign.origin + '/top-nav';
    const windowCount = BrowserWindow.getAllWindows().length;
    await activePreview.webContents.executeJavaScript(`window.open(${JSON.stringify(popupUrl)}); undefined`);
    await activePreview.webContents.executeJavaScript(`window.open(${JSON.stringify(sameOriginPopupUrl)}); undefined`);
    await activePreview.webContents.executeJavaScript(`location.assign(${JSON.stringify(navUrl)}); undefined`).catch(() => {});
    await delay(100);
    assert.equal(activePreview.webContents.getURL(), local.origin + '/preview/beta');
    assert.equal(BrowserWindow.getAllWindows().length, windowCount);
    await assert.rejects(lab.open({ url: local.origin + '/redirect-out', userAgent: 'TaskMasterDebug/blocked' }));
    assert.deepEqual(BrowserWindow.getAllWindows(), [ordinary], 'The unsuccessful redirect closes its preview.');
    assert.deepEqual(foreign.requests.map(request => request.path).sort(), ['/style.css?alpha', '/style.css?beta']);
    assert.ok(!local.requests.some(request => request.path === '/same-origin-popup'));

    const chromium = await lab.open({ url: local.origin + '/receipt/chromium', preset: 'chromium' });
    assert.ok(chromium.selectedUserAgent.includes(`Chrome/${process.versions.chrome} `));
    assert.doesNotMatch(chromium.selectedUserAgent, /(?:Electron|TaskMaster-?Desktop)\//i);
    assert.equal(chromium.requestUserAgent, chromium.selectedUserAgent);
    assert.equal(chromium.pageUserAgent, chromium.selectedUserAgent);
    assert.equal(chromium.serverUserAgent, chromium.selectedUserAgent);
    assert.equal(chromium.serverStatus, 'match');

    const echoUa = 'TaskMasterDebug/echo';
    const echoCases = [
      ['mismatch', 'mismatch', 'ServerReported/other'],
      ['missing', 'unavailable', null],
      ['wrong-nonce', 'unavailable', null],
      ['redirect-in', 'match', echoUa],
    ];
    for (const [route, expectedStatus, expectedUserAgent] of echoCases) {
      const result = await lab.open({ url: local.origin + '/receipt/' + route, userAgent: echoUa });
      assert.equal(result.serverStatus, expectedStatus);
      assert.equal(result.serverUserAgent, expectedUserAgent);
      if (route === 'redirect-in') assert.equal(result.url, local.origin + '/receipt/redirect-final');
      const preview = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === result.url);
      assert.ok(preview);
      preview.destroy();
    }

    await assert.rejects(lab.open({ url: 'file:///ua-fixture.html', userAgent: 'TaskMasterDebug/invalid' }));
    await assert.rejects(lab.open({ url: 'https://127.0.0.1/invalid', userAgent: 'TaskMasterDebug/invalid' }));
    await assert.rejects(lab.open({ url: 'http://' + ownedName + '/invalid', userAgent: 'TaskMasterDebug/invalid' }));
    await assert.rejects(lab.open({ url: local.origin + '/invalid-ua', userAgent: 'TaskMasterDebug\r\nBad: value' }));
    assert.ok(!local.requests.some(request => request.path === '/invalid-ua'));
    assert.equal(session.defaultSession.getUserAgent(), baseline);
    const normalPage = ordinary.webContents;
    await normalPage.loadURL(local.origin + '/ordinary-after');
    assert.equal((await waitForRequest(local, '/ordinary-after')).userAgent, baseline);
    assert.equal(await normalPage.executeJavaScript('navigator.userAgent'), baseline);

    await lab.close();
    assert.deepEqual(BrowserWindow.getAllWindows(), [ordinary]);
    console.log(JSON.stringify({
      previewUserAgents: 2,
      chromiumPreset: true,
      ownershipRequired: true,
      serverEchoMatchMismatchAndUnavailable: true,
      verifiedOriginAssets: true,
      foreignAssetsUsedDefaultUserAgent: true,
      foreignFramesNavigationAndPopupsBlocked: true,
      invalidInputsRejected: true,
      ordinaryWindowUnchanged: true,
      previewCleanup: true,
    }));
  } finally {
    await lab.close();
    ordinary.destroy();
    await Promise.all([local.close(), foreign.close()]);
  }
}

const deadline = setTimeout(() => {
  console.error('UA preview smoke timed out.');
  app.exit(1);
}, 25000);
app.whenReady().then(acceptance).then(() => {
  clearTimeout(deadline);
  app.exit(0);
}, error => {
  clearTimeout(deadline);
  console.error(error);
  app.exit(1);
});
