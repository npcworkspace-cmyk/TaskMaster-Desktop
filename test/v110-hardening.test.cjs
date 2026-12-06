'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BitBrowserProvider, detectLocalBitBrowserConfig } = require('../src/bitbrowser-provider.cjs');
const { runMultiProfileFanout } = require('../src/fanout.cjs');
const { upsertCodexToml, inspectAgentClients, installAgentClientConfig } = require('../src/agent-config-installer.cjs');
const { startGateway } = require('../src/gateway.cjs');
const { makeClient, toolsFor } = require('../tools/taskmaster.cjs');

test('v1.1.0: BitBrowserProvider launch semaphore caps simultaneous /browser/open at 2 and auto-closes on CDP failure', async () => {
  let inflightOpens = 0;
  let maxInflightOpens = 0;
  const closedIds = [];

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (url.endsWith('/browser/pids/alive') || url.endsWith('/browser/pids/all')) {
      return { status: 200, json: async () => ({ success: true, data: {} }) };
    }
    if (url.endsWith('/browser/open')) {
      inflightOpens++;
      maxInflightOpens = Math.max(maxInflightOpens, inflightOpens);
      await new Promise(r => setTimeout(r, 40));
      inflightOpens--;
      return { status: 200, json: async () => ({ success: true, data: { ws: `ws://127.0.0.1:9999/${body.id}` } }) };
    }
    if (url.endsWith('/browser/close')) {
      closedIds.push(body.id);
      return { status: 200, json: async () => ({ success: true, data: {} }) };
    }
    return { status: 200, json: async () => ({ success: true, data: {} }) };
  };

  const makeConn = () => ({
    isOpen: () => true,
    listPageTargets: async () => [],
    once: () => {},
    disconnect: () => {},
  });

  const bit = new BitBrowserProvider({
    minIntervalMs: 0,
    closeCooldownMs: 10,
    maxConcurrentLaunches: 2,
    fetchImpl: mockFetch,
    connectCdp: async wsUrl => {
      if (wsUrl.endsWith('/fail-cdp')) throw new Error('cdp_connect_failed');
      return makeConn();
    },
  });

  // Fire 5 concurrent launches — semaphore must cap active /browser/open calls at <= 2
  const results = await Promise.allSettled([
    bit.ensureProfileConnected('p1'),
    bit.ensureProfileConnected('p2'),
    bit.ensureProfileConnected('p3'),
    bit.ensureProfileConnected('p4'),
    bit.ensureProfileConnected('fail-cdp'),
  ]);
  assert.ok(maxInflightOpens <= 2, `Expected max simultaneous opens <= 2, got ${maxInflightOpens}`);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 4);
  assert.equal(results[4].status, 'rejected');
  // CDP failure after /browser/open MUST auto-close to prevent orphan concurrency leak
  assert.ok(closedIds.includes('fail-cdp'), 'Expected fail-cdp to be auto-closed via /browser/close');
  bit.detachAll();
});

test('v1.1.0: BitBrowserProvider updateProfileMeta strictly updates remark/group and cleanupIdleProfiles spares whitelist & user windows', async () => {
  const partialCalls = [];
  const closedIds = [];
  const aliveMap = { 'orphan-1': 1111, 'keep-1': 2222, 'user-1': 3333, 'active-1': 4444 };

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (url.endsWith('/group/list')) {
      return { status: 200, json: async () => ({ success: true, data: { list: [{ id: 'g-1', groupName: 'reddit大本营' }] } }) };
    }
    if (url.endsWith('/browser/update/partial')) {
      partialCalls.push(body);
      return { status: 200, json: async () => ({ success: true, data: {} }) };
    }
    if (url.endsWith('/browser/pids/all')) {
      return { status: 200, json: async () => ({ success: true, data: { ...aliveMap } }) };
    }
    if (url.endsWith('/browser/pids/alive')) {
      const id = body.ids?.[0];
      return { status: 200, json: async () => ({ success: true, data: aliveMap[id] ? { [id]: aliveMap[id] } : {} }) };
    }
    if (url.endsWith('/browser/close')) {
      closedIds.push(body.id);
      delete aliveMap[body.id];
      return { status: 200, json: async () => ({ success: true, data: {} }) };
    }
    return { status: 200, json: async () => ({ success: true, data: {} }) };
  };

  const bit = new BitBrowserProvider({ minIntervalMs: 0, closeCooldownMs: 5, fetchImpl: mockFetch });
  bit.configure({ keepOpenIds: ['keep-1'] });
  bit.connections.set('user-1', {
    profileId: 'user-1', openedByUser: true, closed: false,
    conn: { isOpen: () => true, disconnect: () => {} },
  });

  const upd = await bit.updateProfileMeta(['orphan-1'], { remark: '正常-2FA', groupName: 'reddit大本营' });
  assert.equal(upd.updated, 1);
  assert.deepEqual(partialCalls[0], { ids: ['orphan-1'], remark: '正常-2FA', groupId: 'g-1' });

  const clean = await bit.cleanupIdleProfiles({ activeProfileIds: new Set(['active-1']) });
  assert.deepEqual(clean.closedIds, ['orphan-1']);
  assert.equal(clean.keptIds.includes('keep-1'), true);
  assert.equal(clean.keptIds.includes('user-1'), true);
  assert.equal(clean.keptIds.includes('active-1'), true);
  assert.deepEqual(closedIds, ['orphan-1']);
});

test('v1.1.0: detectLocalBitBrowserConfig reads local config.json safely', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-bitcfg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'BitBrowser'), { recursive: true });
  await fs.writeFile(path.join(dir, 'BitBrowser', 'config.json'), JSON.stringify({
    localServerAddress: 'http://127.0.0.1:54445',
    enableAuth: true,
    authToken: 'secret-tok',
  }), 'utf8');

  const detected = detectLocalBitBrowserConfig({ env: { APPDATA: dir }, platform: 'win32' });
  assert.equal(detected.found, true);
  assert.equal(detected.baseUrl, 'http://127.0.0.1:54445');
  assert.equal(detected.apiToken, 'secret-tok');
});

test('v1.1.0: runMultiProfileFanout caps concurrency, streams progress, and always closes handles in finally', async () => {
  const closed = [];
  const progressEvents = [];
  let active = 0;
  let maxActive = 0;

  const out = await runMultiProfileFanout({
    profiles: [
      { id: 'bit:1', name: '号1' },
      { id: 'bit:2', name: '号2' },
      { id: 'bit:3', name: '号3' },
      { id: 'bit:4', name: '号4' },
    ],
    url: 'https://example.com/appeal',
    concurrency: 2,
    timeoutMs: 8000,
    onProgress: ev => progressEvents.push(ev),
    async openProfileTab(target, url) {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(r => setTimeout(r, 25));
      if (target.id === 'bit:3') {
        active--;
        throw Object.assign(new Error('页面加载超时（8s）'), { code: 'navigation_timeout' });
      }
      return {
        profileId: target.id,
        profileName: target.name,
        page: { getURL: () => url },
        engine: {
          extract: async () => ({ title: `OK-${target.name}`, text: 'healthy' }),
        },
      };
    },
    async closeProfileTab(handle) {
      closed.push(handle.profileId);
      active--;
    },
  });

  assert.equal(maxActive <= 2, true);
  assert.equal(out.total, 4);
  assert.equal(out.succeeded, 3);
  assert.equal(out.failed, 1);
  assert.deepEqual(closed.sort(), ['bit:1', 'bit:2', 'bit:4']);
  assert.equal(progressEvents.length, 4);
  assert.equal(progressEvents.at(-1).done, 4);
});

test('v1.1.0: agent-config-installer safely upserts Codex TOML and JSON configs with .bak backup', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-home-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.mkdir(path.join(home, '.cursor'), { recursive: true });

  const origToml = [
    'model = "gpt-6.2-sol"',
    '',
    '[mcp_servers.other]',
    'url = "http://127.0.0.1:9999"',
    '',
  ].join('\n');
  await fs.writeFile(path.join(home, '.codex', 'config.toml'), origToml, 'utf8');
  await fs.writeFile(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { keep: { command: 'echo' } } }), 'utf8');

  const conn = {
    available: true,
    serverName: 'taskmaster',
    spec: {
      command: 'C:\\Apps\\TaskMaster Desktop.exe',
      args: ['C:\\Apps\\resources\\app.asar\\tools\\taskmaster.cjs', 'mcp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
  };

  const before = inspectAgentClients(conn, { homedir: home, platform: 'win32', env: { APPDATA: home } });
  assert.equal(before.find(c => c.id === 'codex').status, 'not_configured');

  const resCodex = await installAgentClientConfig('codex', conn, { homedir: home, platform: 'win32', env: { APPDATA: home } });
  assert.equal(resCodex.status, 'connected');
  const updatedToml = await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.match(updatedToml, /\[mcp_servers\.other\]/);
  assert.match(updatedToml, /\[mcp_servers\.taskmaster\]/);
  assert.match(updatedToml, /ELECTRON_RUN_AS_NODE = "1"/);
  // Idempotent second upsert must not duplicate sections
  const twice = upsertCodexToml(updatedToml, 'taskmaster', conn.spec);
  assert.equal((twice.match(/\[mcp_servers\.taskmaster\]/g) || []).length, 1);

  const resCursor = await installAgentClientConfig('cursor', conn, { homedir: home, platform: 'win32', env: { APPDATA: home } });
  assert.equal(resCursor.status, 'connected');
  const updatedCursor = JSON.parse(await fs.readFile(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
  assert.deepEqual(updatedCursor.mcpServers.keep, { command: 'echo' });
  assert.equal(updatedCursor.mcpServers.taskmaster.command, conn.spec.command);

  const after = inspectAgentClients(conn, { homedir: home, platform: 'win32', env: { APPDATA: home } });
  assert.equal(after.find(c => c.id === 'codex').status, 'connected');
  assert.equal(after.find(c => c.id === 'cursor').status, 'connected');
});

test('v1.1.0: makeClient transparently reconnects after Desktop gateway restarts on a new port and token', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-reconnect-'));
  const endpointFile = path.join(dir, 'endpoint.json');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const gw1 = await startGateway({ endpointFile, dispatch: () => ({ gen: 1 }) });
  const client = makeClient(endpointFile);
  t.after(() => client.close());

  assert.deepEqual(await client.send('service', {}), { gen: 1 });
  // Simulate Desktop restart on brand-new port & Bearer token
  await gw1.close();
  const gw2 = await startGateway({ endpointFile, dispatch: () => ({ gen: 2 }) });
  t.after(() => gw2.close());

  assert.deepEqual(await client.send('service', {}), { gen: 2 });
});

test('v1.1.0: gateway enforces strict updateProfile whitelist and interactive toolset stays within 25-tool budget', async t => {
  assert.equal(toolsFor('interactive').length, 25);
  assert.equal(toolsFor('interactive').some(e => e.tool.name === 'browser_update_profile'), true);
  assert.equal(toolsFor('interactive').some(e => e.tool.name === 'browser_fanout'), false);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-gw110-'));
  const endpointFile = path.join(dir, 'endpoint.json');
  const calls = [];
  const gw = await startGateway({ endpointFile, dispatch: (action, args) => { calls.push([action, args]); return { ok: true }; } });
  t.after(async () => { await gw.close(); await fs.rm(dir, { recursive: true, force: true }); });

  const client = makeClient(endpointFile);
  t.after(() => client.close());

  // Valid filtered profiles & whitelisted updateProfile & orphan profile close & multi-profile fanout
  await client.send('profiles', { group: 'reddit大本营', refresh: true, limit: 50, includeNotes: false });
  await client.send('updateProfile', { profile: 'bit:abc', notes: '正常', group: 'reddit大本营' });
  await client.send('close', { profile: 'bit:abc' });
  await client.send('open', { profile: 'bit:abc', url: 'https://example.com', timeoutMs: 10000 });
  await client.send('fanout', { profiles: ['bit:1', 'bit:2'], url: 'https://example.com', concurrency: 2, timeoutMs: 10000 });

  // Forbidden proxy/fingerprint/delete keys on updateProfile MUST be rejected with 400
  await assert.rejects(
    () => client.send('updateProfile', { profile: 'bit:abc', notes: 'ok', proxy: '1.2.3.4:8080' }),
    err => err.httpStatus === 400,
  );
  await assert.rejects(
    () => client.send('updateProfile', { profile: 'bit:abc' }),
    err => err.httpStatus === 400,
  );
});
