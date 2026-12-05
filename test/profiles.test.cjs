'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadProfiles } = require('../src/profiles.cjs');

async function dataFile(t, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-profiles-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

test('profiles keep their partition IDs across migration, rename, defaults and restart', async t => {
  const filename = await dataFile(t, 'profiles.json');
  const profiles = await loadProfiles(filename);
  const originalDefault = profiles.get();
  const legacy = { id: randomUUID(), title: '我的老窗口' };
  await profiles.ensureLegacy([legacy, legacy, { id: 'bad' }]);
  await profiles.ensureLegacy([{ ...legacy, title: 'The current page title' }]);
  assert.equal(profiles.get().id, originalDefault.id);
  assert.deepEqual(profiles.get(legacy.id), { id: legacy.id, name: '我的老窗口' });
  const [work, research] = await Promise.all([profiles.create('Work'), profiles.create('Research')]);
  await profiles.rename(legacy.id, '账号资料');
  await profiles.setDefault(work.id);
  await assert.rejects(profiles.setDefault(randomUUID()), /找不到/);
  const reopened = await loadProfiles(filename);
  assert.deepEqual(reopened.get(), work);
  assert.deepEqual(reopened.resolve('  ＷＯＲＫ  '), work);
  assert.deepEqual(reopened.resolve(research.id), research);
  assert.deepEqual(reopened.get(legacy.id), { id: legacy.id, name: '账号资料' });
  await reopened.create('work');
  assert.throws(() => reopened.resolve('Work'), /多份/);
  assert.deepEqual(reopened.resolve(work.id), work);
});

test('openProfileData automatically recovers from .bak when main JSON is corrupted (#24)', async t => {
  const filename = await dataFile(t, 'profiles.json');
  const profiles = await loadProfiles(filename);
  const created = await profiles.create('Saved Before Crash');
  await profiles.create('Second');
  // Corrupt the main profiles.json (simulating power-loss mid-write)
  await writeFile(filename, '{corrupted json!!!', 'utf8');
  const recovered = await loadProfiles(filename);
  assert.ok(recovered.list().profiles.some(p => p.id === created.id), 'Should recover profile from .bak');
});
