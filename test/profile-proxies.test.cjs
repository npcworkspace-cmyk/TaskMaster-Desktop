'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { loadProfileProxies } = require('../src/profile-proxies.cjs');

async function setup(t, request, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-proxies-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'proxies.json');
  const simulatedOsVault = new Map();
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(value) {
      const token = randomUUID();
      simulatedOsVault.set(token, value);
      return Buffer.from(token);
    },
    async decryptStringAsync(buffer) { return { result: simulatedOsVault.get(buffer.toString()) }; },
  };
  const sessions = new Map();
  const sessionFor = id => {
    if (!sessions.has(id)) sessions.set(id, {
      calls: [], async setProxy(config) { this.calls.push(config); },
      async closeAllConnections() {}, async clearAuthCache() {},
    });
    return sessions.get(id);
  };
  const load = () => loadProfileProxies(filename, safeStorage, { sessionFor, request, ...options });
  return { filename, sessionFor, load, service: await load() };
}

async function waitForExit(service, profileId, expected) {
  for (let index = 0; index < 100; index++) {
    const current = service.status(profileId);
    if (current.egressStatus === expected) return current;
    await delay(10);
  }
  assert.equal(service.status(profileId).egressStatus, expected);
}

test('one encrypted extraction is shared per workspace and authentication is session scoped', async t => {
  let calls = 0;
  const { service, filename, sessionFor, load } = await setup(t, async (url, options) => {
    assert.equal(url, 'https://kookeey.net/extract?credential=mock-secret');
    assert.equal(options.redirect, 'error');
    calls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return Response.json({ success: true, code: 0, data: [{ ip: 'proxy.example.com', port: 9000 + calls }] });
  });
  const profileId = randomUUID();
  const otherId = randomUUID();
  const settings = await service.save({ profileId, mode: 'extract', protocol: 'http',
    source: 'https://kookeey.net/extract?credential=mock-secret', username: 'mock-user', password: 'mock-pass' });
  assert.equal(settings.configured, true);
  assert.doesNotMatch(JSON.stringify(settings) + await readFile(filename, 'utf8'), /kookeey\.net|mock-secret|mock-user|mock-pass/);
  await Promise.all([service.prepare(profileId), service.prepare(profileId), service.prepare(otherId)]);
  assert.equal(calls, 1);
  assert.deepEqual(sessionFor(profileId).calls, [{ mode: 'fixed_servers', proxyRules: 'http://proxy.example.com:9001' }]);
  assert.deepEqual(sessionFor(otherId).calls, []);
  assert.equal(service.status(profileId).inUse, true);
  const challenge = { isProxy: true, host: 'proxy.example.com', port: 9001 };
  const credentials = { username: 'mock-user', password: 'mock-pass' };
  assert.deepEqual(service.credentialsFor(sessionFor(profileId), { firstAuthAttempt: true }, challenge), credentials);
  assert.equal(service.credentialsFor(sessionFor(otherId), {}, challenge), undefined);
  assert.equal(service.credentialsFor(sessionFor(profileId), {}, { ...challenge, isProxy: false }), undefined);
  assert.equal(service.credentialsFor(sessionFor(profileId), {}, { ...challenge, port: 9002 }), undefined);
  assert.equal(service.credentialsFor(sessionFor(profileId), { firstAuthAttempt: false }, challenge), undefined);

  await service.release(profileId);
  await service.prepare(profileId);
  assert.equal(calls, 2);
  assert.equal(sessionFor(profileId).calls.at(-1).proxyRules, 'http://proxy.example.com:9002');
  const reopened = await load();
  assert.equal(reopened.status(profileId).hasCredentials, true);
  await reopened.prepare(profileId);
  assert.equal(calls, 3);
});

test('saved changes take effect when reopening a workspace and invalid extraction fails closed', async t => {
  let calls = 0;
  const { service, sessionFor } = await setup(t, async () => {
    calls++;
    return new Response('provider-specific diagnostic: secret/private-value', { status: 503 });
  });
  const profileId = randomUUID();
  await service.prepare(profileId);
  const status = await service.save({ profileId, mode: 'fixed', protocol: 'http', source: 'proxy.example.com:8080' });
  assert.equal(status.restartRequired, true);
  await service.prepare(profileId);
  assert.deepEqual(sessionFor(profileId).calls, []);
  await service.release(profileId);
  await service.prepare(profileId);
  assert.equal(sessionFor(profileId).calls.at(-1).proxyRules, 'http://proxy.example.com:8080');
  await service.save({ profileId, mode: 'extract', protocol: 'http', source: 'https://api.kookeey.com/extract?token=masked' });
  await service.release(profileId);
  const settled = await Promise.allSettled([service.prepare(profileId), service.prepare(profileId)]);
  assert.equal(calls, 1);
  for (const result of settled) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'profile_proxy_unavailable');
    assert.doesNotMatch(result.reason.message, /private-value|masked|kookeey\.com/);
  }
  assert.deepEqual(sessionFor(profileId).calls, [{ mode: 'fixed_servers', proxyRules: 'http://proxy.example.com:8080' }]);
  await service.save({ profileId, mode: 'system' });
  await service.prepare(profileId);
  assert.equal(sessionFor(profileId).calls.at(-1).mode, 'system');
});

test('invalid source links, malformed proxy endpoints and authenticated SOCKS are rejected', async t => {
  const { service } = await setup(t, async () => assert.fail('saving never fetches'));
  const profileId = randomUUID();
  for (const source of ['http://kookeey.com/', 'https://kookeey.com.evil.example/', 'https://me:pass@kookeey.com/']) {
    await assert.rejects(service.save({ profileId, mode: 'extract', protocol: 'http', source }), /HTTPS 提取链接/);
  }
  for (const source of ['http://p.example:99, direct://', 'proxy.example:99999', 'https://u:p@proxy.example:8080']) {
    await assert.rejects(service.save({ profileId, mode: 'fixed', protocol: 'http', source }), /代理主机和端口/);
  }
  await assert.rejects(service.save({ profileId, mode: 'fixed', protocol: 'socks5', source: 'proxy.example:1080',
    username: 'fixture', password: 'fixture-pass' }), /HTTP 或 HTTPS/);
});

test('reports each proxy workspace egress through its live session without cookies or redirects', async t => {
  const changes = [];
  const { service, sessionFor } = await setup(t, undefined, { onStatusChange: id => changes.push(id) });
  const traceUrl = 'https://www.cloudflare.com/cdn-cgi/trace';
  for (const [port, protocol, resolution, ip, country] of [
    [8080, 'http', 'PROXY', '203.0.113.19', 'CA'],
    [8443, 'https', 'HTTPS', '2001:db8::19', 'JP'],
  ]) {
    const profileId = randomUUID();
    const browser = sessionFor(profileId);
    const network = Promise.withResolvers();
    let probes = 0;
    browser.resolveProxy = async url => {
      assert.equal(url, traceUrl);
      return `${resolution} proxy.example.com:${port}`;
    };
    browser.fetch = async (url, { signal, ...options }) => {
      assert.equal(url, traceUrl);
      assert.equal(signal.aborted, false);
      assert.deepEqual(options, { credentials: 'omit', redirect: 'error', bypassCustomProtocolHandlers: true });
      probes++;
      return network.promise;
    };
    await service.save({ profileId, mode: 'fixed', protocol, source: `proxy.example.com:${port}` });
    await Promise.all([service.prepare(profileId), service.prepare(profileId)]);
    assert.equal(service.status(profileId).active, true);
    assert.equal(service.status(profileId).egressStatus, 'checking');
    network.resolve(new Response(`ip=${ip}\r\nloc=${country}\r\nuag=do-not-expose\r\n`));
    const ready = await waitForExit(service, profileId, 'ready');
    assert.deepEqual(ready.egress, { ip, country });
    assert.doesNotMatch(JSON.stringify(ready), /proxy\.example\.com|do-not-expose/);
    await service.prepare(profileId);
    assert.equal(probes, 1);
    assert.deepEqual(changes.filter(id => id === profileId), [profileId, profileId]);
    await service.release(profileId);
    assert.deepEqual(service.status(profileId).egress, null);
    assert.equal(service.status(profileId).egressStatus, 'inactive');
  }
});

test('does not probe system, direct, mixed fallback or unrelated routes and rejects invalid egress fields', async t => {
  let probes = 0;
  const exitUrl = 'http://taskmaster-test.invalid/trace';
  const { service, sessionFor } = await setup(t, undefined, { exitUrl, requestExit: async ({ url, credentials }) => {
    assert.equal(url, exitUrl);
    assert.equal(credentials, undefined);
    probes++;
    return new Response('ip=not-an-ip\nloc=ca\ntoken=do-not-expose');
  } });
  const profileId = randomUUID();
  const browser = sessionFor(profileId);
  let routeChecks = 0;
  browser.resolveProxy = async () => { routeChecks++; return 'DIRECT'; };
  await service.prepare(profileId);
  assert.equal(routeChecks, 0);
  assert.equal(service.status(profileId).egressStatus, 'inactive');
  await service.release(profileId);
  await service.save({ profileId, mode: 'fixed', protocol: 'http', source: 'proxy.example.com:8080' });
  for (const route of ['DIRECT', 'PROXY proxy.example.com:8080; DIRECT', 'PROXY unrelated.example.com:8080']) {
    browser.resolveProxy = async () => route;
    await service.prepare(profileId);
    const status = await waitForExit(service, profileId, 'unavailable');
    assert.equal(status.active, true);
    assert.equal(status.egress, null);
    assert.equal(probes, 0);
    await service.release(profileId);
  }
  browser.resolveProxy = async () => 'PROXY proxy.example.com:8080';
  await service.prepare(profileId);
  const invalid = await waitForExit(service, profileId, 'unavailable');
  assert.equal(probes, 1);
  assert.equal(invalid.egress, null);
  assert.doesNotMatch(JSON.stringify(invalid), /not-an-ip|do-not-expose/);
});

test('aborts an old proxy session probe and never publishes its result after reactivation', async t => {
  const oldAnswer = Promise.withResolvers();
  let firstSignal;
  const { service, sessionFor } = await setup(t, undefined, { requestExit: async ({ endpoint, signal }) => {
    if (endpoint.port === 8080) {
      firstSignal = signal;
      return oldAnswer.promise;
    }
    return new Response('ip=203.0.113.30\nloc=AU\n');
  } });
  const profileId = randomUUID();
  const browser = sessionFor(profileId);
  browser.resolveProxy = async () => 'PROXY ' + browser.calls.at(-1).proxyRules.slice('http://'.length);
  await service.save({ profileId, mode: 'fixed', protocol: 'http', source: 'proxy.example.com:8080' });
  await service.prepare(profileId);
  assert.ok(firstSignal);
  await service.save({ profileId, mode: 'fixed', protocol: 'http', source: 'proxy.example.com:9090' });
  assert.equal(service.status(profileId).restartRequired, true);
  await service.release(profileId);
  assert.equal(firstSignal.aborted, true);
  await service.prepare(profileId);
  const ready = await waitForExit(service, profileId, 'ready');
  assert.deepEqual(ready.egress, { ip: '203.0.113.30', country: 'AU' });
  oldAnswer.resolve(new Response('ip=203.0.113.9\nloc=GB\n'));
  await delay(10);
  assert.deepEqual(service.status(profileId).egress, ready.egress);
});
