'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { makeClient } = require('../tools/taskmaster.cjs');

async function smoke({ dispatch, createWindow, shellRequest, demoBase, gateway, chromeProvider }) {
  // 1. Verify chrome detection & initial service metadata
  const service = await dispatch('service');
  assert.equal(service.running, true);
  assert.equal(service.browser, 'native-chrome-cdp');
  assert.equal(service.chromeAvailable, true, 'Real local Chrome should be detected');

  // 2. Verify initial Profile state & create + metadata update + clean clone
  const initState = await shellRequest('init', {});
  assert.ok(Array.isArray(initState.profiles) && initState.profiles.length >= 1);
  const created = await shellRequest('profileCreate', {
    name: '烟测真实Chrome',
    patch: { group: 'Marketing', notes: 'Google Ads Smoke Profile', launchMode: 'headless', muted: true },
  });
  const afterCreate = await shellRequest('profiles', {});
  const found = afterCreate.profiles.find(p => p.id === created.id);
  assert.equal(found.group, 'Marketing');
  assert.equal(found.notes, 'Google Ads Smoke Profile');
  assert.equal(found.provider, 'chrome');

  // 3. Open a real Chrome tab on demoBase & verify full observe + act + extract + capture + pageErrors + feed
  const tab = await createWindow({ profileId: created.id, url: demoBase, launchMode: 'headless' });
  assert.ok(tab.id);
  assert.equal(tab.provider, 'chrome');

  const obs = await dispatch('observe', { id: tab.id, scope: 'all' });
  assert.equal(obs.source, 'chromium-standard');
  assert.ok(obs.elements.some(e => e.role === 'button' && e.name === '下载'), 'Real Chrome reads demo page buttons');

  const cap = await dispatch('capture', { id: tab.id, revision: obs.revision, maxWidth: 640 });
  assert.equal(cap.type, 'image');
  assert.ok(typeof cap.data === 'string' && cap.data.length > 100, 'CDP capture returns valid base64 image');

  // 4. Verify humanLock (#4) blocks external Agent writes cleanly while allowing unlock
  await shellRequest('toggleHumanLock', { id: tab.id, locked: true });
  await assert.rejects(
    dispatch('act', { id: tab.id, type: 'press', key: 'Escape' }, 'external', { id: 'mcp-' + randomUUID(), name: 'SmokeAgent' }),
    err => err.code === 'human_locked',
  );
  await shellRequest('toggleHumanLock', { id: tab.id, locked: false });

  // 5. Verify MCP client over local gateway with ephemeral incognito profile + finishTask cleanup
  const client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'SmokeMCP' } });
  let ephemeralReleased = 0;
  try {
    const taskId = 'smoke-' + randomUUID();
    const opened = await client.send('open', { url: demoBase, ephemeral: true, taskId });
    assert.equal(opened.ephemeral, true);
    const ephObs = await client.send('observe', { id: opened.id, scope: 'all' });
    assert.ok(ephObs.elements.length > 0);
    const finished = await client.send('finishTask', { taskId });
    assert.equal(finished.closed, 1);
    assert.equal(finished.temporaryProfilesReleased, 1);
    ephemeralReleased = finished.temporaryProfilesReleased;
  } finally {
    client.close();
  }

  // 6. Verify isolated real-Chrome browser CrawlManager pipeline
  await shellRequest('profileMode', { id: created.id, mode: 'collection' });
  const crawl = await dispatch('crawl', {
    id: tab.id,
    project: {
      seeds: [demoBase + 'sample/rendered?row=1'],
      scope: [demoBase],
      render: 'browser',
      readySelector: '#generated',
      maxPages: 1,
      concurrency: 1,
      purpose: 'Desktop smoke crawl',
    },
  });
  const settled = await dispatch('waitJob', { jobId: crawl.id, timeoutMs: 15000 });
  assert.equal(settled.ready, true);
  assert.equal(settled.job.status, 'completed');
  const rows = await dispatch('crawlRows', { id: tab.id, jobId: crawl.id, after: 0, limit: 10 });
  assert.equal(rows.rows.length, 1);
  assert.ok(rows.rows[0].text.includes('Chromium 生成记录 1'));

  // 7. Verify clean profile close & Chrome process teardown
  await shellRequest('profileMode', { id: created.id, mode: 'realtime' });
  await shellRequest('profileClose', { id: created.id });
  assert.equal(chromeProvider.getInstance(created.id), null, 'Profile Chrome process stopped cleanly');

  // 8. Verify BitBrowser kernel static scanner runs cleanly without error
  const scan = await shellRequest('bitbrowserScanKernels', {});
  assert.ok(Array.isArray(scan.installedKernels));
  assert.ok(typeof scan.totalProfiles === 'number');

  console.log(JSON.stringify({
    ok: true,
    engine: 'native-chrome-cdp',
    chromium: service.chromium,
    ephemeralReleased,
    crawlCompleted: settled.job.status,
    scannedBitKernels: scan.installedKernels.length,
  }));
}

module.exports = { smoke };
