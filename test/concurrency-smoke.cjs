'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { makeClient, serveMcp } = require('../tools/taskmaster.cjs');

async function createMcp(gateway, agentName) {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = makeClient(gateway.endpointFile);
  const pending = new Map();
  let sequence = 0;
  const lines = createInterface({ input: output, crlfDelay: Infinity });
  lines.on('line', line => {
    const result = JSON.parse(line);
    const waiter = pending.get(result.id);
    if (!waiter) return;
    pending.delete(result.id);
    if (result.error || result.result?.isError) {
      const error = Error(result.error?.message || result.result.content[0].text);
      if (result.result?.content[1]?.type === 'text') Object.assign(error, JSON.parse(result.result.content[1].text));
      waiter.reject(error);
    } else waiter.resolve(result.result);
  });
  const serving = serveMcp(client, input, output, { agentName });
  const request = (method, params) => {
    const id = ++sequence;
    const receipt = Promise.withResolvers();
    pending.set(id, receipt);
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return receipt.promise;
  };
  await request('initialize', { protocolVersion: '2025-11-25' });
  return {
    async tool(name, args = {}) {
      const response = await request('tools/call', { name, arguments: args });
      return JSON.parse(response.content[0].text);
    },
    async close() {
      if (!input.writableEnded) input.end();
      try { await serving; }
      finally { client.close(); lines.close(); output.end(); }
    },
  };
}

async function checkConcurrency({ gateway, windows }) {
  const wave = 6;
  const arrival = new Map();
  const pendingNavigations = new Map();
  const allArrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = createServer(async (request, response) => {
    if (/^\/wave\/[1-6]$/.test(request.url)) {
      arrival.set(request.url, performance.now());
      if (arrival.size === wave) allArrived.resolve();
      await release.promise;
    }
    const pending = pendingNavigations.get(request.url.split('/')[2]);
    if (request.url.startsWith('/pending/') && pending) {
      pending.arrived++;
      await pending.release.promise;
    }
    if (request.url.startsWith('/timed/')) await delay(350);
    if (response.destroyed) return;
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<!doctype html><title>Task overlap fixture</title><main>Concurrency fixture ready</main>');
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  let first, second;
  try {
    [first, second] = await Promise.all([createMcp(gateway, '验收 Agent 甲'), createMcp(gateway, '验收 Agent 乙')]);
    const waveStart = performance.now();
    const opens = Promise.all(Array.from({ length: wave }, (_, index) => first.tool('browser_open', {
      taskId: 'concurrent-opens', url: origin + '/wave/' + (index + 1),
    })));
    const finish = first.tool('browser_finish_task', { taskId: 'concurrent-opens' });
    // Attach early so a broken barrier cannot cause unhandled rejections while the fixture waits.
    const completed = Promise.all([opens, finish]);
    completed.catch(() => {});
    const timer = new AbortController();
    try {
      await Promise.race([
        allArrived.promise,
        opens.then(() => {
          if (arrival.size !== wave) throw Error(`All opens completed but only ${arrival.size} reached the fixture.`);
        }),
        delay(8000, undefined, { signal: timer.signal, ref: false }).then(() => {
          throw Error(`Expected all ${wave} opens before releasing any response; arrived ${arrival.size}.`);
        }),
      ]);
    } finally { timer.abort(); release.resolve(); }
    const [tabs, closed] = await completed;
    assert.equal(new Set(tabs.map(({ id }) => id)).size, wave);
    assert.equal(closed.closed, wave);
    assert.deepEqual(closed.skipped, []);
    assert.ok(tabs.every(({ id }) => !windows.has(id)), 'the finish drains the whole parallel open wave');
    const parallelOpenMs = Math.round(performance.now() - waveStart);
    const requestSpreadMs = Math.round(Math.max(...arrival.values()) - Math.min(...arrival.values()));

    const [mine, theirs] = await Promise.all([
      first.tool('browser_open', { newProfile: '并行资料甲', taskId: 'owned-alpha', url: origin + '/owner-a' }),
      second.tool('browser_open', { newProfile: '并行资料乙', taskId: 'owned-beta', url: origin + '/owner-b' }),
    ]);
    assert.notEqual(mine.profileId, theirs.profileId);
    const otherTask = await first.tool('browser_open', { profile: mine.profileId, taskId: 'owned-alpha-second', url: origin + '/owner-a-second' });
    const occupancy = async (client, profileId) => {
      const listed = await client.tool('browser_profiles');
      return listed.profiles.find(profile => profile.id === profileId)?.occupancy;
    };
    assert.deepEqual(await occupancy(first, mine.profileId), { state: 'occupied', agentName: '验收 Agent 甲', ownedByCaller: true });
    assert.deepEqual(await occupancy(second, mine.profileId), { state: 'occupied', agentName: '验收 Agent 甲', ownedByCaller: false });
    await assert.rejects(second.tool('browser_open', { profile: mine.profileId, taskId: 'occupied-profile', url: origin + '/blocked' }), error => {
      assert.match(error.message, /profile_busy.*验收 Agent 甲/);
      assert.equal(error.profileConflict.profileId, mine.profileId);
      assert.ok(error.profileConflict.alternatives.some(item => item.isDefault));
      assert.ok(!error.profileConflict.alternatives.some(item => item.id === mine.profileId || item.id === theirs.profileId));
      return true;
    });
    await assert.rejects(second.tool('browser_observe', { id: mine.id }), /profile_busy/);
    assert.ok(!(await second.tool('browser_list', { limit: 100 })).some(item => item.id === mine.id));
    assert.ok(![...windows.values()].some(entry => entry.url === origin + '/blocked'), 'a busy Profile never silently opens using another login');
    await first.tool('browser_finish_task', { taskId: 'owned-alpha' });
    assert.equal((await occupancy(second, mine.profileId)).state, 'occupied');
    assert.ok(windows.has(otherTask.id));
    await first.tool('browser_finish_task', { taskId: 'owned-alpha-second' });
    assert.deepEqual(await occupancy(second, mine.profileId), { state: 'idle' });

    const openTemporary = (client, taskId) => client.tool('browser_open', {
      taskId, url: origin + '/private', ephemeral: true,
    });
    const current = await openTemporary(first, 'temporary-profile');
    const page = id => windows.get(id).view.webContents;
    const contents = page(current.id);
    assert.equal(current.ephemeral, true);
    assert.equal(contents.session.isPersistent(), false);
    await contents.executeJavaScript(`(() => {
      document.cookie = 'fixtureTask=shared-in-one-task; Path=/';
      localStorage.setItem('fixtureTask', 'shared-in-one-task');
    })()`);
    const readStorage = id => page(id).executeJavaScript(`({
      cookie: document.cookie.includes('fixtureTask=shared-in-one-task'),
      storage: localStorage.getItem('fixtureTask')
    })`);
    const [sibling, otherTemporaryTask, otherClient] = await Promise.all([
      openTemporary(first, 'temporary-profile'), openTemporary(first, 'isolated-task'), openTemporary(second, 'temporary-profile'),
    ]);
    assert.equal(sibling.profileId, current.profileId);
    assert.equal(page(sibling.id).session, contents.session);
    assert.notEqual(page(otherTemporaryTask.id).session, contents.session);
    assert.notEqual(page(otherClient.id).session, contents.session);
    assert.deepEqual(await readStorage(sibling.id), { cookie: true, storage: 'shared-in-one-task' });
    assert.deepEqual(await readStorage(otherTemporaryTask.id), { cookie: false, storage: null });
    assert.deepEqual(await readStorage(otherClient.id), { cookie: false, storage: null });
    await assert.rejects(second.tool('browser_observe', { id: current.id }));
    await assert.rejects(first.tool('browser_act', {
      id: current.id, taskId: 'isolated-task', type: 'navigate', url: origin + '/wrong-task',
    }), /temporary_task_mismatch/);
    assert.equal(page(current.id).getURL(), origin + '/private');
    const ownTabs = await first.tool('browser_list', { limit: 100 });
    assert.ok(ownTabs.some(entry => entry.id === current.id));
    assert.ok(!ownTabs.some(entry => entry.id === otherClient.id));
    const { profiles } = await first.tool('browser_profiles');
    for (const tab of [current, otherTemporaryTask, otherClient]) assert.ok(!profiles.some(profile => profile.id === tab.profileId));

    const oldSession = contents.session;
    const oldFinished = await first.tool('browser_finish_task', { taskId: 'temporary-profile' });
    assert.deepEqual(oldFinished, { closed: 2, skipped: [], temporaryProfilesReleased: 1 });
    const reused = await openTemporary(first, 'reused-slot');
    assert.notEqual(reused.profileId, current.profileId);
    assert.equal(page(reused.id).session, oldSession);
    assert.deepEqual(await readStorage(reused.id), { cookie: false, storage: null });
    await second.close();
    assert.ok(!windows.has(otherClient.id), 'MCP disconnect automatically closes its temporary view');
    assert.ok(!windows.has(theirs.id), 'MCP disconnect automatically closes its persistent task view');
    assert.deepEqual(await occupancy(first, theirs.profileId), { state: 'idle' });
    assert.ok(windows.has(reused.id) && windows.has(otherTemporaryTask.id), 'disconnect preserves other MCP tasks');
    for (const taskId of ['reused-slot', 'isolated-task']) {
      const done = await first.tool('browser_finish_task', { taskId });
      assert.deepEqual(done, { closed: 1, skipped: [], temporaryProfilesReleased: 1 });
    }

    for (const action of ['finishTask', 'disconnectTaskSession']) {
      const taskId = 'in-flight-' + action;
      const identity = { id: 'mcp-' + randomUUID(), name: 'Concurrency test' };
      const direct = makeClient(gateway.endpointFile, { identity });
      const fixture = { arrived: 0, release: Promise.withResolvers() };
      pendingNavigations.set(action, fixture);
      const open = index => direct.send('open', {
        taskId, ephemeral: true, url: `${origin}/pending/${action}/${index}`,
      });
      const ownedEntries = () => [...windows.values()].filter(entry =>
        entry.temporaryProfile?.scope.sessionId === identity.id);
      const opening = Promise.allSettled(Array.from({ length: wave + 1 }, (_, index) => open(index)));
      try {
        const queued = AbortSignal.timeout(8000);
        while (fixture.arrived !== wave || ownedEntries()[0]?.temporaryProfile.pending.size !== wave + 1) {
          await delay(20, undefined, { signal: queued });
        }
        const result = await direct.send(action, action === 'finishTask' ? { taskId } : {}, undefined, {
          signal: AbortSignal.timeout(8000),
        });
        assert.deepEqual(result, { closed: wave, skipped: [], temporaryProfilesReleased: 1 });
        const outcomes = await opening;
        const rejected = outcomes.filter(outcome => outcome.status === 'rejected');
        assert.equal(rejected.length, 1, 'queued navigation never mounts a seventh tab');
        assert.equal(rejected[0].reason.code, action === 'finishTask' ? 'task_closing' : 'task_closed');
        assert.equal(fixture.arrived, wave);
        assert.deepEqual(ownedEntries(), [], 'all previously admitted tabs have been closed');
        if (action === 'disconnectTaskSession') await assert.rejects(open(wave + 1), { code: 'task_closed' });
      } finally {
        fixture.release.resolve();
        pendingNavigations.delete(action);
        direct.close();
      }
    }

    let stress;
    if (process.env.TASKMASTER_SMOKE_CONCURRENCY_STRESS === '1') {
      const timings = {};
      for (const execution of ['sequential', 'parallel']) {
        const taskId = 'timed-' + execution;
        const sample = Array.from({ length: wave }, (_, index) => () => first.tool('browser_open', {
          taskId, url: origin + '/timed/' + execution + '/' + index,
        }));
        const started = performance.now();
        if (execution === 'parallel') await Promise.all(sample.map(open => open()));
        else for (const open of sample) await open();
        timings[execution + 'OpenMs'] = Math.round(performance.now() - started);
        assert.deepEqual(await first.tool('browser_finish_task', { taskId }), { closed: wave, skipped: [] });
      }
      const tasks = ['stress-a', 'stress-b'];
      const started = performance.now();
      const parallel = await Promise.all(tasks.flatMap(taskId =>
        Array.from({ length: 10 }, () => openTemporary(first, taskId))));
      assert.equal(new Set(parallel.map(({ id }) => id)).size, 20);
      assert.equal(new Set(parallel.map(({ profileId }) => profileId)).size, tasks.length);
      const releases = await Promise.all(tasks.map(taskId => first.tool('browser_finish_task', { taskId })));
      for (const receipt of releases) assert.deepEqual(receipt, { closed: 10, skipped: [], temporaryProfilesReleased: 1 });
      assert.ok(parallel.every(({ id }) => !windows.has(id)));
      stress = { tabs: 20, profiles: 2, elapsedMs: Math.round(performance.now() - started), timedFixture: timings };
    }

    return { parallel: { opened: tabs.length, elapsedMs: parallelOpenMs, requestSpreadMs }, persistentProfileOwnership: true,
      temporarySharedPerTask: true, temporaryScopeIsolated: true, temporarySlotScrubbed: true,
      releasedOnDisconnect: true, stoppedAdmittedAndQueued: true, ...(stress && { stress }) };
  } finally {
    release.resolve();
    await Promise.allSettled([first?.close(), second?.close()]);
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
}

module.exports = { checkConcurrency };
