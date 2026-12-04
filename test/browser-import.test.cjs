'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtemp, mkdir, writeFile, readFile, readdir, unlink, rmdir, stat } = require('node:fs/promises');
const { DatabaseSync } = require('node:sqlite');
const { discoverChromiumProfiles, importChromiumProfile } = require('../src/browser-import.cjs');

const baseTime = 13_374_595_200_000_000n;
function date(value) { return new Date(Number(value / 1000n) - 11_644_473_600_000).toISOString(); }

async function privateDirectory(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-import-test-'));
  t.after(async () => {
    async function clean(root) {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        const child = path.join(root, entry.name);
        if (entry.isDirectory()) await clean(child);
        else await unlink(child);
      }
      await rmdir(root);
    }
    await clean(directory);
  });
  return directory;
}

function writeHistory(directory) {
  const database = new DatabaseSync(path.join(directory, 'History'));
  database.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE urls(id INTEGER PRIMARY KEY,url TEXT,title TEXT);
    CREATE TABLE visits(id INTEGER PRIMARY KEY,url INTEGER,visit_time INTEGER);
    INSERT INTO urls VALUES (1,'https://history.example/entry?q=lookup#part','A visit'),
      (2,'chrome://settings','Internal'), (3,'https://other.example/x?token=private','Second location');`);
  const visit = database.prepare('INSERT INTO visits(url,visit_time) VALUES (?,?)');
  visit.run(1, baseTime);
  visit.run(2, baseTime + 60_000_000n);
  visit.run(3, baseTime + 120_000_000n);
  return database;
}

test('imports Chromium bookmarks and committed WAL history from a selected custom profile', async t => {
  const directory = await privateDirectory(t);
  await writeFile(path.join(directory, 'Bookmarks'), JSON.stringify({ roots: { bookmark_bar: { name: 'Favorites', children: [
    { type: 'folder', name: 'Reports', children: [{ type: 'url', name: 'Sales', url: 'https://bookmarks.example/search?q=report&access_token=private',
      date_added: String(baseTime) }] },
    { type: 'url', name: 'Internal', url: 'javascript:alert(1)' },
    { type: 'url', name: 'Private link', url: 'https://user:password@internal.example/' },
  ] } } }));
  await writeFile(path.join(directory, 'Cookies'), 'isolated fixture never opened');
  await writeFile(path.join(directory, 'Login Data'), 'isolated fixture never opened');
  const database = writeHistory(directory);
  try {
    assert.ok((await stat(path.join(directory, 'History-wal'))).size > 0);
    const historySource = await readFile(path.join(directory, 'History'));
    const outcome = await importChromiumProfile(directory);
    assert.deepEqual(outcome.bookmarks, [{ title: 'Sales', url: 'https://bookmarks.example/search?q=report',
      folder: ['Favorites', 'Reports'], addedAt: date(baseTime) }]);
    assert.deepEqual(outcome.history, [
      { title: 'Second location', url: 'https://other.example/x', visitedAt: date(baseTime + 120_000_000n) },
      { title: 'A visit', url: 'https://history.example/entry', visitedAt: date(baseTime) },
    ]);
    assert.deepEqual(outcome.sites, [{ origin: 'https://other.example' }, { origin: 'https://history.example' }, { origin: 'https://bookmarks.example' }]);
    assert.deepEqual(outcome.issues, []);
    assert.deepEqual(await readFile(path.join(directory, 'History')), historySource);
    assert.doesNotMatch(JSON.stringify(outcome), /access_token|private|Login Data/);
  } finally { database.close(); }
});

test('keeps valid source data when another source is invalid, and skips deselected files', async t => {
  const directory = await privateDirectory(t);
  await writeFile(path.join(directory, 'Bookmarks'), 'invalid JSON');
  const database = writeHistory(directory);
  database.close();
  const partial = await importChromiumProfile(directory);
  assert.deepEqual(partial.issues, [{ source: 'bookmarks', code: 'invalid' }]);
  assert.equal(partial.history.length, 2);
  const selected = await importChromiumProfile(directory, { bookmarks: false });
  assert.equal(selected.history.length, 2);
  assert.deepEqual(selected.issues, []);
  await assert.rejects(importChromiumProfile('relative-path'), error => error.code === 'invalid_directory');
});

test('discovers common Chromium browser locations without reading other profile data', async t => {
  const home = await privateDirectory(t);
  const brave = path.join(home, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Profile 2');
  const edge = path.join(home, 'Microsoft', 'Edge', 'User Data', 'Default');
  const empty = path.join(home, 'Google', 'Chrome', 'User Data', 'Default');
  for (const directory of [brave, edge, empty]) await mkdir(directory, { recursive: true });
  await writeFile(path.join(brave, 'Bookmarks'), '{}');
  await writeFile(path.join(edge, 'History'), 'fixture');
  await writeFile(path.join(empty, 'Cookies'), 'never a discovery signal');
  assert.deepEqual(await discoverChromiumProfiles({ platform: 'win32', home, env: { LOCALAPPDATA: home } }), [
    { browser: 'Microsoft Edge', name: 'Default', directory: edge }, { browser: 'Brave', name: 'Profile 2', directory: brave },
  ]);
});
