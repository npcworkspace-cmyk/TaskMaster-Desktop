'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { access, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openBrowserLibrary } = require('../src/browser-library.cjs');

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-extension-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'library.json');
  const root = path.join(directory, 'packages');
  const source = path.join(directory, 'source');
  await mkdir(source);
  await writeFile(path.join(source, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'Separate test extension',
    version: '1',
    options_page: 'options.html',
    action: { default_popup: 'popup.html' },
  }));
  const profiles = new Map();
  const openProfiles = new Set();
  function profileSession(id) {
    if (profiles.has(id)) return profiles.get(id);
    const active = new Map();
    const profile = {
      extensions: {
        getAllExtensions: () => [...active.values()],
        async loadExtension(directory) {
          const id = path.basename(path.dirname(directory));
          const extension = { id, path: directory, url: 'chrome-extension://' + id + '/',
            manifest: JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')) };
          active.set(id, extension);
          return extension;
        },
        removeExtension(id) { active.delete(id); },
      },
    };
    profiles.set(id, profile);
    return profile;
  }
  const windows = [];
  function createWindow(profile, visible = true) {
    const window = new EventEmitter();
    let destroyed = false;
    Object.assign(window, {
      isDestroyed: () => destroyed,
      destroy() { destroyed = true; window.emit('closed'); },
      loadURL: async url => { window.url = url; },
      profile,
      webContents: { executeJavaScript: async () => ({ values: {}, issues: [] }) },
    });
    if (visible) windows.push(window);
    return window;
  }
  const reopen = () => openBrowserLibrary({ filename, root, profileSession, isProfileOpen: id => openProfiles.has(id),
    createSettingsWindow: (profile, visible) => createWindow(profile, visible === true) });
  return { filename, root, source, windows, profileSession, openProfiles, createWindow, reopen, library: await reopen() };
}

test('legacy and newly imported bookmarks are shared, deduplicated and independent of Profile deletion', async t => {
  const { filename, root, reopen } = await fixture(t);
  const firstProfile = randomUUID(), secondProfile = randomUUID(), oldBookmarkId = randomUUID();
  await writeFile(filename, JSON.stringify({ extensions: [], personal: [
    { id: oldBookmarkId, title: 'Legacy personal', url: 'https://example.test/legacy', profileId: firstProfile },
    { id: randomUUID(), title: 'Legacy copy', url: 'https://example.test/legacy', profileId: secondProfile },
  ], collections: [{ id: randomUUID(), profiles: [secondProfile], links: [{ title: 'Legacy import', url: 'https://example.test/imported' }] }] }));
  const shared = await reopen();
  assert.deepEqual(shared.bookmarks().map(item => item.title), ['Legacy personal', 'Legacy import']);
  const file = path.join(root, 'fixture-bookmarks.json');
  await writeFile(file, JSON.stringify({ roots: [
    { name: 'Duplicate import', url: 'https://example.test/imported' },
    { name: 'New collection', url: 'https://example.test/new-collection' },
  ] }));
  await shared.import(file);
  await shared.addBookmark('Shared shortcut', 'https://example.test/pin');
  await shared.removeProfile(firstProfile);
  assert.deepEqual(shared.bookmarks().map(item => item.title), ['Legacy personal', 'Shared shortcut', 'Legacy import', 'New collection']);
  await shared.removeBookmark(oldBookmarkId);
  assert.deepEqual(await shared.importBookmarks('Imported browser', [
    { title: 'Existing personal entry', url: 'https://example.test/pin' },
    { title: 'Browser entry', url: 'https://example.test/browser' },
    { title: 'Duplicate browser entry', url: 'https://example.test/browser' },
  ]), { count: 1 });
  assert.deepEqual((await reopen()).bookmarks().map(item => item.title), ['Shared shortcut', 'Legacy import', 'New collection', 'Browser entry']);
});

test('detach closes windows only for the selected Profile and uninstall clears the whole extension', async t => {
  const { library, root, source, profileSession, openProfiles, createWindow, windows, reopen } = await fixture(t);
  const { id, kind } = await library.import(source);
  const second = await library.import(source);
  const firstProfile = randomUUID(), secondProfile = randomUUID();
  openProfiles.add(firstProfile).add(secondProfile);
  const targets = [firstProfile, secondProfile];
  await library.apply({ id, kind, targets });
  await library.apply({ ...second, targets });
  await library.popup(id, firstProfile, createWindow);
  await library.popup(id, secondProfile, createWindow);
  await library.popup(second.id, firstProfile, createWindow);
  let settingsClosed = 0;
  await library.configure({ extensionId: id, profileId: firstProfile }, () => { settingsClosed++; });
  const [firstPopup, secondPopup, unrelatedPopup, firstSettings] = windows;

  assert.deepEqual(await library.detachExtension(id, firstProfile), { id, profileId: firstProfile, removed: true });
  await library.flush();
  assert.equal(settingsClosed, 0);
  assert.equal(firstPopup.isDestroyed(), true);
  assert.equal(firstSettings.isDestroyed(), true);
  assert.equal(secondPopup.isDestroyed(), false);
  assert.equal(unrelatedPopup.isDestroyed(), false);
  assert.deepEqual(library.state().extensions.find(item => item.id === id).profiles, [secondProfile]);
  assert.deepEqual(profileSession(firstProfile).extensions.getAllExtensions().map(item => item.id), [second.id]);
  assert.deepEqual(profileSession(secondProfile).extensions.getAllExtensions().map(item => item.id), [id, second.id]);
  await access(path.join(root, id, 'package', 'manifest.json'));
  assert.deepEqual(await library.detachExtension(id, firstProfile), { id, profileId: firstProfile, removed: false });

  await library.configure({ extensionId: id, profileId: secondProfile }, () => { settingsClosed++; });
  const secondSettings = windows.at(-1);
  const uninstall = library.removeExtension(id);
  const queuedPopup = assert.rejects(library.popup(id, secondProfile, createWindow), /找不到/);
  assert.deepEqual(await uninstall, { id, removed: true });
  await queuedPopup;
  await library.flush({ syncOpen: true });
  assert.equal(settingsClosed, 0);
  assert.equal(secondPopup.isDestroyed(), true);
  assert.equal(secondSettings.isDestroyed(), true);
  assert.equal(unrelatedPopup.isDestroyed(), false);
  assert.deepEqual((await reopen()).state().extensions.map(item => item.id), [second.id]);
  assert.deepEqual(profileSession(secondProfile).extensions.getAllExtensions().map(item => item.id), [second.id]);
  await assert.rejects(access(path.join(root, id)), { code: 'ENOENT' });
  await assert.rejects(access(path.join(root, '.removing-' + id)), { code: 'ENOENT' });
  await access(path.join(root, second.id, 'package', 'manifest.json'));
  assert.deepEqual(await library.removeExtension(id), { id, removed: false });
});

test('only uncaught extension worker errors affect the owning Profile until a fresh worker starts', async t => {
  const { library, source, profileSession, openProfiles } = await fixture(t);
  const manifestPath = path.join(source, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, background: { service_worker: 'worker.js' } }));
  await writeFile(path.join(source, 'worker.js'), '');
  const extension = await library.import(source);
  const first = randomUUID(), second = randomUUID();
  const id = 'a'.repeat(32);
  const scope = `chrome-extension://${id}/`;
  for (const profileId of [first, second]) {
    openProfiles.add(profileId);
    const profile = profileSession(profileId);
    const load = profile.extensions.loadExtension;
    profile.extensions.loadExtension = async directory => Object.assign(await load(directory), { id });
    profile.serviceWorkers = Object.assign(new EventEmitter(), {
      getWorkerFromVersionID: versionId => ({ scope: versionId === 1 ? scope : 'https://page.example/' }),
      getAllRunning: () => ({ 1: { scope } }),
    });
  }
  assert.deepEqual((await library.apply({ ...extension, targets: [first, second] })).failures, []);
  const workers = profileSession(first).serviceWorkers;
  const reported = (versionId, source = 'javascript') => workers.emit('console-message', {}, {
    versionId, source, level: 3, message: 'Uncaught Error: private fixture details', sourceUrl: scope + 'worker.js',
  });
  workers.emit('running-status-changed', { versionId: 1, runningStatus: 'starting' });
  reported(1, 'console-api');
  reported(2);
  const status = profileId => library.extensionStatus(profileId)[0];
  assert.equal(status(first).worker, 'running');
  assert.equal(status(first).workerError, undefined);
  reported(1);
  assert.equal(status(first).workerError, true);
  assert.equal(status(second).workerError, undefined);
  assert.doesNotMatch(JSON.stringify(status(first)), /private fixture details/);
  workers.emit('running-status-changed', { versionId: 1, runningStatus: 'stopped' });
  assert.equal(status(first).workerError, true);
  workers.emit('running-status-changed', { versionId: 1, runningStatus: 'starting' });
  assert.equal(status(first).workerError, undefined);
});

test('uninstall restores the installed package and running extension if saving the library fails', async t => {
  const { library, filename, root, source, profileSession, openProfiles } = await fixture(t);
  const { id, kind } = await library.import(source);
  const profileId = randomUUID();
  openProfiles.add(profileId);
  await library.apply({ id, kind, targets: [profileId] });
  const backup = filename + '.saved';
  await rename(filename, backup);
  await mkdir(filename);
  try {
    await assert.rejects(library.removeExtension(id));
    await access(path.join(root, id, 'package', 'manifest.json'));
    await assert.rejects(access(path.join(root, '.removing-' + id)), { code: 'ENOENT' });
    assert.deepEqual(library.state().extensions[0].profiles, [profileId]);
    assert.deepEqual(profileSession(profileId).extensions.getAllExtensions().map(item => item.id), [id]);
  } finally {
    await rmdir(filename);
    await rename(backup, filename);
  }
  assert.deepEqual(await library.removeExtension(id), { id, removed: true });
});

test('startup restores a staged uninstall with a live record and reclaims committed staging files', async t => {
  const { library, filename, root, source, reopen } = await fixture(t);
  const before = await library.import(source);
  const after = await library.import(source);
  await rename(path.join(root, before.id), path.join(root, '.removing-' + before.id));
  await rename(path.join(root, after.id), path.join(root, '.removing-' + after.id));
  const data = JSON.parse(await readFile(filename, 'utf8'));
  data.extensions = data.extensions.filter(item => item.id !== after.id);
  await writeFile(filename, JSON.stringify(data));
  assert.deepEqual((await reopen()).state().extensions.map(item => item.id), [before.id]);
  await access(path.join(root, before.id, 'package', 'manifest.json'));
  await assert.rejects(access(path.join(root, '.removing-' + before.id)), { code: 'ENOENT' });
  await assert.rejects(access(path.join(root, '.removing-' + after.id)), { code: 'ENOENT' });
});
