'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createActivityLog } = require('../src/activity-log.cjs');

const maxFileBytes = 4 * 1024 * 1024;
const savedTime = '2026-01-02T03:04:05.678Z';
const savedLine = id => JSON.stringify({ id, at: savedTime, action: 'previous' }) + '\n';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-activity-test-'));
  t.after(async () => {
    assert.ok(path.basename(root).startsWith('tm-activity-test-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, directory: path.join(root, 'logs') };
}

test('local activity logging assigns ordered IDs and sanitizes bounded metadata', async t => {
  const { directory } = await fixture(t);
  const log = createActivityLog(directory);
  assert.deepEqual(await log.recent(), []);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  assert.equal(log.record({
    id: 500, at: savedTime, source: 'mcp', action: 'act', phase: 'complete', status: 'ok',
    origin: 'https://fake-user:fake-pass@example.test/private?token=fixture-query',
    profile: '会话 A', requestId: 'request-1', elapsedMs: 8.8,
    title: '名'.repeat(400),
    detail: 'URL https://example.test/private?token=fixture-query Authorization: Bearer fixtureAuthorizationKey',
    password: 'fixture-body-secret', args: { password: 'fixture-request-body' },
  }), true);
  assert.equal(log.record({ action: 'observe', source: 'user', phase: 'complete' }), true);
  assert.equal(log.record({ password: 'fixture-body-secret' }), false);
  await log.flush();

  const rows = await log.recent({ limit: 200 });
  assert.deepEqual(rows.map(row => row.id), [2, 1]);
  assert.ok(rows.every(row => new Date(row.at).toISOString() === row.at && row.at !== savedTime));
  assert.equal(rows[1].origin, 'https://example.test');
  assert.equal(rows[1].elapsedMs, 9);
  assert.equal(rows[1].title.length, 160);
  assert.equal(rows[1].detail, 'URL https://example.test Authorization: [redacted]');
  const filename = path.join(directory, 'activity.jsonl');
  const raw = await fs.readFile(filename, 'utf8');
  assert.doesNotMatch(raw, /fake-user|fake-pass|\/private|fixture-query|fixtureAuthorizationKey|fixture-body-secret|fixture-request-body/);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
  }
});

test('activity logging recovers after a partial final line and preserves ordering across restart', async t => {
  const { directory } = await fixture(t);
  await fs.mkdir(directory);
  const filename = path.join(directory, 'activity.jsonl');
  await fs.writeFile(filename, savedLine(41) + '{"id":42,"action":');
  let log = createActivityLog(directory);
  assert.deepEqual((await log.recent()).map(row => row.id), [41]);
  assert.equal(log.record({ action: 'recovered' }), true);
  await log.flush();
  log = createActivityLog(directory);
  assert.equal(log.record({ action: 'restarted' }), true);
  assert.deepEqual((await log.recent()).map(row => row.id), [43, 42, 41]);
  await log.flush();
});

test('activity logging rotates an almost-full log and keeps only three history segments', async t => {
  const { directory } = await fixture(t);
  await fs.mkdir(directory);
  const latest = savedLine(10);
  await fs.writeFile(path.join(directory, 'activity.jsonl'), ' '.repeat(maxFileBytes - latest.length - 2) + '\n' + latest);
  for (let index = 1; index <= 3; index++) {
    await fs.writeFile(path.join(directory, 'activity.jsonl.' + index), savedLine(10 - index));
  }
  const log = createActivityLog(directory);
  assert.equal(log.record({ action: 'rotated' }), true);
  await log.flush();
  const artifacts = await fs.readdir(directory);
  assert.deepEqual(artifacts.sort(), ['activity.jsonl', 'activity.jsonl.1', 'activity.jsonl.2', 'activity.jsonl.3']);
  assert.deepEqual((await log.recent()).map(row => row.id), [11, 10, 9, 8]);
  for (const name of artifacts) assert.ok((await fs.stat(path.join(directory, name))).size <= maxFileBytes);
});

test('activity logging bounds pending records and journals a burst once when capacity returns', async t => {
  const { directory } = await fixture(t);
  const log = createActivityLog(directory);
  for (let index = 0; index < 512; index++) assert.equal(log.record({ action: 'observe' }), true);
  for (let index = 0; index < 3; index++) assert.equal(log.record({ action: 'observe' }), false);
  const rows = await log.recent({ limit: 1000 });
  assert.equal(rows.length, 200);
  assert.match(rows[0].detail, /3 条/);
  assert.deepEqual([rows[0].id, rows[0].source, rows[0].action, rows[0].droppedCount],
    [513, 'system', 'activity_log_overflow', 3]);
  assert.equal(rows.filter(row => row.action === 'activity_log_overflow').length, 1);
  assert.equal(rows.at(-1).id, 314);
  assert.equal(log.record({ action: 'next' }), true);
  assert.equal((await log.recent({ limit: 1 }))[0].id, 514);
  for (let index = 0; index < 512; index++) assert.equal(log.record({ action: 'another' }), true);
  for (let index = 0; index < 2; index++) assert.equal(log.record({ action: 'another' }), false);
  await log.flush();
  await log.flush();
  const persisted = (await fs.readFile(path.join(directory, 'activity.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(persisted.filter(row => row.action === 'activity_log_overflow').map(row => [row.id, row.droppedCount]),
    [[513, 3], [1027, 2]]);
  assert.equal(persisted.at(-1).action, 'activity_log_overflow');
});

test('activity logging rejects unsafe file aliases without changing their targets', async t => {
  const { root, directory } = await fixture(t);
  await fs.mkdir(directory);
  const other = path.join(root, 'separate-file.txt');
  await fs.writeFile(other, 'outside content');
  await fs.link(other, path.join(directory, 'activity.jsonl'));
  const log = createActivityLog(directory);
  assert.equal(log.record({ action: 'unsafe' }), true);
  await assert.rejects(log.flush(), /private regular file/);
  assert.equal(await fs.readFile(other, 'utf8'), 'outside content');
});
