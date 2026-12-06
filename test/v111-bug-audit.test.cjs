'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const { BitBrowserProvider } = require('../src/bitbrowser-provider.cjs');
const { FloatingMacroHud, computeHudBounds, clampToWorkArea } = require('../src/floating-hud.cjs');
const { runMultiProfileFanout } = require('../src/fanout.cjs');
const { createAgentProfileLeases } = require('../src/agent-profile-leases.cjs');
const { inspectAgentClients, upsertCodexToml } = require('../src/agent-config-installer.cjs');
const { startGateway } = require('../src/gateway.cjs');
const { makeClient } = require('../tools/taskmaster.cjs');

function mockConn(id) {
  let open = true;
  const listeners = new Map();
  const closedTargets = [];
  return {
    id,
    closedTargets,
    isOpen: () => open,
    once(ev, fn) { listeners.set(ev, fn); },
    async listPageTargets() { return []; },
    async createPage() {
      const targetListeners = new Map();
      return {
        targetId: `t-${id}`,
        once(ev, fn) { targetListeners.set(ev, fn); },
        async loadURL() { throw new Error('ERR_CONNECTION_TIMED_OUT'); },
      };
    },
    async send(method, params) {
      if (method === 'Target.closeTarget') closedTargets.push(params.targetId);
      return {};
    },
    disconnect() {
      if (!open) return;
      open = false;
      listeners.get('close')?.('disconnected');
    },
  };
}

test('v1.1.1 Bug #1: Floating HUD CSP forbids unsafe-inline script and hud.js escapes XSS payloads', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'hud.html'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, '..', 'src', 'hud.js'), 'utf8');

  assert.match(html, /script-src 'self';/, 'hud.html CSP must restrict script-src strictly to self');
  assert.doesNotMatch(html, /script-src[^;]*'unsafe-inline'/, 'hud.html CSP must NEVER allow unsafe-inline scripts');
  assert.match(html, /<script src="\.\/hud\.js"><\/script>/);
  assert.doesNotMatch(html, /<script>\s*\S/, 'hud.html must not contain inline script bodies');
  assert.match(js, /function escapeHtml\(/);
  assert.match(js, /escapeHtml\(m\.name\)/);
  assert.match(js, /escapeHtml\(m\.id\)/);
});

test('v1.1.1 Bug #13: Floating HUD supports negative multi-monitor coords and closes zombie HUD even after manual drag', async () => {
  // Negative-coordinate secondary monitor to the left of primary
  const leftWorkArea = { x: -1920, y: -1080, width: 1920, height: 1080 };
  const targetBounds = { left: -1600, top: -900, width: 1200, height: 800 };
  const pos = computeHudBounds(targetBounds, leftWorkArea, { width: 168, height: 44 });
  assert.equal(pos.x, -1600 + 1200 - 168 - 18); // -586 (MUST NOT clamp to 0!)
  assert.equal(pos.y, -900 + 800 - 44 - 22);    // -166 (MUST NOT clamp to 0!)

  const clamped = clampToWorkArea(-2500, -1500, 168, 44, leftWorkArea);
  assert.equal(clamped.x, -1920);
  assert.equal(clamped.y, -1080);

  // Zombie HUD cleanup after user dragged HUD (manualPosition=true) and target browser closed
  let closed = false;
  let alive = true;
  const hud = new FloatingMacroHud({
    getWindowEntry: () => (alive ? { profileId: 'p1', page: { isDestroyed: () => false } } : null),
    getProfileName: () => 'Test',
    getMacros: () => ({ macros: [] }),
  });
  hud.targetWindowId = 'win-1';
  hud.manualPosition = true;
  hud.win = {
    isDestroyed: () => closed,
    close() { closed = true; },
  };
  await hud.syncPosition();
  assert.equal(closed, false, 'HUD stays open while target browser is alive');

  alive = false;
  await hud.syncPosition();
  assert.equal(closed, true, 'HUD MUST auto-close when target browser dies even if user manually dragged it');
});

test('v1.1.1 Bug #4: listAlivePids() empty {} purges dead zombie connections; API outage null preserves live ones', async () => {
  let pidsMode = 'empty';
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (url.endsWith('/browser/pids/all') || url.endsWith('/browser/pids/alive')) {
      if (pidsMode === 'error') throw new Error('ECONNREFUSED');
      return { status: 200, async json() { return { success: true, data: {} }; } };
    }
    if (url.endsWith('/browser/open')) {
      return { status: 200, async json() { return { success: true, data: { ws: `ws://127.0.0.1:9222/devtools/browser/${body.id}` } }; } };
    }
    return { status: 200, async json() { return { success: true, data: {} }; } };
  };

  const provider = new BitBrowserProvider({
    baseUrl: 'http://127.0.0.1:54345',
    minIntervalMs: 0,
    maxConcurrentWindows: 2,
    fetchImpl,
    connectCdp: async wsUrl => mockConn(wsUrl),
  });

  // Seed 2 zombie connections that look open locally but are actually dead in BitBrowser
  provider.connections.set('dead1', { profileId: 'dead1', conn: mockConn('dead1'), closed: false });
  provider.connections.set('dead2', { profileId: 'dead2', conn: mockConn('dead2'), closed: false });

  // When BitBrowser returns {} (0 alive), dead1 & dead2 MUST be purged so p3 succeeds!
  const entry = await provider.ensureProfileConnected('p3');
  assert.equal(entry.profileId, 'p3');
  assert.equal(provider.connections.has('dead1'), false);
  assert.equal(provider.connections.has('dead2'), false);
  assert.deepEqual(provider.listConnectedProfileIds(), ['p3']);

  // Conversely, if BitBrowser API is unreachable (returns null), do NOT falsely wipe live connections
  pidsMode = 'error';
  const reconciled = await provider.reconcileDeadConnections();
  assert.equal(reconciled, false);
  assert.deepEqual(provider.listConnectedProfileIds(), ['p3']);
});

test('v1.1.1 Bug #5: parallel burst cannot overshoot maxConcurrentWindows cap (atomic slot reservation)', async () => {
  let openApiCalls = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (url.endsWith('/browser/pids/alive') || url.endsWith('/browser/pids/all')) {
      return { status: 200, async json() { return { success: true, data: {} }; } };
    }
    if (url.endsWith('/browser/open')) {
      openApiCalls++;
      await delay(30);
      return { status: 200, async json() { return { success: true, data: { ws: `ws://127.0.0.1:9222/devtools/browser/${body.id}` } }; } };
    }
    return { status: 200, async json() { return { success: true, data: {} }; } };
  };

  const provider = new BitBrowserProvider({
    baseUrl: 'http://127.0.0.1:54345',
    minIntervalMs: 0,
    maxConcurrentWindows: 2,
    maxConcurrentLaunches: 2,
    fetchImpl,
    connectCdp: async wsUrl => {
      await delay(20);
      return mockConn(wsUrl);
    },
  });

  const results = await Promise.allSettled(['p1', 'p2', 'p3', 'p4', 'p5'].map(id => provider.ensureProfileConnected(id)));
  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');

  assert.equal(fulfilled.length, 2, 'Exactly maxConcurrentWindows=2 profiles may open');
  assert.equal(openApiCalls, 2, 'Must NOT fire /browser/open for profiles exceeding concurrency ceiling');
  assert.equal(rejected.length, 3);
  for (const r of rejected) {
    assert.equal(r.reason?.code, 'bitbrowser_concurrency_limit');
  }
  assert.equal(provider.inFlightOpens.size, 0, 'inFlightOpens must be fully drained');
});

test('v1.1.1 Bug #8 & #17: BitBrowser openTab closes target on loadURL error and listProfiles preserves 300-char remarks', async () => {
  const longRemark = 'R'.repeat(260);
  let connInstance;
  const fetchImpl = async url => {
    if (url.endsWith('/browser/pids/all') || url.endsWith('/browser/pids/alive')) {
      return { status: 200, async json() { return { success: true, data: {} }; } };
    }
    if (url.endsWith('/browser/list')) {
      return {
        status: 200,
        async json() {
          return {
            success: true,
            data: { totalNum: 1, list: [{ id: 'b1', name: 'Env1', remark: longRemark, browserFingerPrint: { coreVersion: '158' } }] },
          };
        },
      };
    }
    if (url.endsWith('/browser/open')) {
      return { status: 200, async json() { return { success: true, data: { ws: 'ws://127.0.0.1:9222/devtools/browser/b1' } }; } };
    }
    return { status: 200, async json() { return { success: true, data: {} }; } };
  };

  const provider = new BitBrowserProvider({
    baseUrl: 'http://127.0.0.1:54345',
    minIntervalMs: 0,
    fetchImpl,
    connectCdp: async wsUrl => {
      connInstance = mockConn(wsUrl);
      return connInstance;
    },
  });

  const listed = await provider.listProfiles();
  assert.equal(listed[0].notes.length, 260, 'listProfiles must not prematurely truncate remarks at 120 chars');

  await assert.rejects(() => provider.openTab('b1', { url: 'https://slow.example' }), /ERR_CONNECTION_TIMED_OUT/);
  assert.equal(connInstance.closedTargets.length, 1, 'Failed loadURL in openTab must close created CDP target');
  assert.equal(provider.getConnection('b1').agentTargetIds.size, 0);
});

test('v1.1.1 Bug #6: runMultiProfileFanout runWithProfile holds transient lease and preserves existing task leases', async () => {
  const leases = createAgentProfileLeases();
  // Agent A already holds a persistent lease on p1 under task-main
  await leases.run('p1', { sessionId: 'mcp-a', name: 'AgentA', taskId: 'task-main' }, async () => 'ok');
  // Agent B holds a persistent lease on p2
  await leases.run('p2', { sessionId: 'mcp-b', name: 'AgentB', taskId: 'task-b' }, async () => 'ok');

  const closed = [];
  const res = await runMultiProfileFanout({
    profiles: [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }, { id: 'p3', name: 'P3' }],
    url: 'https://example.com',
    concurrency: 2,
    async runWithProfile(target, fn) {
      const fanKey = `fanout:test:${target.id}`;
      try {
        return await leases.run(target.id, { sessionId: 'mcp-a', name: 'AgentA', taskId: fanKey }, fn);
      } finally {
        for (const lease of leases.prepareFinish('mcp-a', fanKey, false)) {
          lease.release(() => false);
        }
      }
    },
    async openProfileTab(target) {
      return {
        profileId: target.id,
        profileName: target.name,
        page: { getURL: () => 'https://example.com' },
        engine: { async extract() { return { title: 'OK', text: 'hello' }; } },
      };
    },
    async closeProfileTab(handle) { closed.push(handle.profileId); },
  });

  assert.equal(res.succeeded, 2, 'p1 and p3 succeed for AgentA');
  assert.equal(res.failed, 1, 'p2 rejected as busy by AgentB');
  assert.equal(res.results.find(r => r.profileId === 'p2').code, 'profile_busy');
  assert.equal(leases.owner('p3'), undefined, 'Transient lease on p3 MUST be released immediately after sweep');
  assert.equal(leases.owner('p1')?.sessionId, 'mcp-a', 'Existing task-main lease on p1 MUST remain intact');
  assert.equal(leases.owner('p2')?.sessionId, 'mcp-b', 'AgentB lease on p2 MUST remain untouched');
  assert.deepEqual(closed.sort(), ['p1', 'p3']);
});

test('v1.1.1 Bug #7: gateway close rejects ambiguous id + profile combined payload', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v111-gw-'));
  const endpointFile = path.join(dir, 'endpoint.json');
  const gw = await startGateway({
    endpointFile,
    dispatch: async (action, args) => ({ action, args }),
  });
  const client = makeClient(endpointFile, { identity: { id: 'mcp-test', name: 'Test' } });
  try {
    await assert.rejects(
      () => client.send('close', { id: 'win-1', profile: 'bit:123' }),
      /not both/i,
    );
    const okById = await client.send('close', { id: 'win-1' });
    assert.equal(okById.args.id, 'win-1');
    const okByProfile = await client.send('close', { profile: 'bit:123' });
    assert.equal(okByProfile.args.profile, 'bit:123');
  } finally {
    client.close();
    await gw.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('v1.1.1 Bug #17: parseCodexTomlServerStatus detects stale args as outdated even when command matches', async () => {
  const fakeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v111-codex-'));
  try {
    const codexDir = path.join(fakeHome, '.codex');
    await fsp.mkdir(codexDir, { recursive: true });
    const oldSpec = {
      command: 'C:\\Apps\\TaskMaster Desktop.exe',
      args: ['C:\\Apps\\old-resources\\tools\\taskmaster.cjs', 'mcp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
    const newSpec = {
      command: 'C:\\Apps\\TaskMaster Desktop.exe',
      args: ['C:\\Apps\\resources\\app.asar\\tools\\taskmaster.cjs', 'mcp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
    const cfgPath = path.join(codexDir, 'config.toml');
    await fsp.writeFile(cfgPath, upsertCodexToml('', 'taskmaster', oldSpec), 'utf8');

    const before = inspectAgentClients({ available: true, serverName: 'taskmaster', spec: newSpec }, { homedir: fakeHome });
    assert.equal(before.find(c => c.id === 'codex').status, 'outdated', 'Changed args with same command MUST report outdated');

    await fsp.writeFile(cfgPath, upsertCodexToml('', 'taskmaster', newSpec), 'utf8');
    const after = inspectAgentClients({ available: true, serverName: 'taskmaster', spec: newSpec }, { homedir: fakeHome });
    assert.equal(after.find(c => c.id === 'codex').status, 'connected', 'Exact command + args match MUST report connected');
  } finally {
    await fsp.rm(fakeHome, { recursive: true, force: true });
  }
});

test('v1.1.1 main.cjs & desktop.js static regression checks for protected close, stale running state, and live verification handback', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  const desktopSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop.js'), 'utf8');

  assert.match(mainSrc, /const canCloseProfile = tabResult\.skipped\.length === 0 && !profileChanges\.has\(target\.id\);/);
  assert.match(mainSrc, /bitBrowser\.on\('profile-closed', \(\{ profileId \} = \{\}\) => \{\s*setBitProfileRunning\(profileId, false\);/);
  assert.match(mainSrc, /action:\s*'verificationCompleted',\s*verb:\s*'验证完成'/);
  assert.match(mainSrc, /apiToken:\s*detected\.enableAuth \? detected\.apiToken : ''/);
  assert.match(mainSrc, /if \(!wasAlive && connectedHere\)/);
  assert.match(desktopSrc, /b\.reachable \|\| b\.syncedCount > 0 \|\| b\.connectedCount > 0/);
});
