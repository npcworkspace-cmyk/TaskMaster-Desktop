'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { historyUrl, loadBrowserHistory } = require('../src/browser-history.cjs');

test('history URLs retain ordinary queries and omit fragments and authentication parameters', () => {
  assert.equal(historyUrl('https://example.test/tickets?q=Hello&author=Lin&code=private&access_token=secret&state=opaque#anchor'),
    'https://example.test/tickets?q=Hello&author=Lin');
  assert.equal(historyUrl('https://person:secret@example.test/a'), undefined);
  assert.equal(historyUrl('chrome-extension://fixture/options'), undefined);
  const url = new URL('https://example.test/?q=kept');
  url.searchParams.set('continue', 'https://elsewhere.test/path#access_token=private-value');
  url.searchParams.set('credential_material', 'private-value');
  assert.equal(historyUrl(url.href), 'https://example.test/?q=kept');
});

test('history deduplicates visits, protects a newer title and persists the shared list', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-browser-history-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'history.json');
  const history = await loadBrowserHistory(filename);
  const earlier = history.record('https://example.test/search?q=city#private-fragment');
  history.setTitle(earlier, 'https://example.test/search?q=city#private-fragment', 'City search');
  history.record('https://example.test/another');
  const newest = history.record('https://example.test/search?q=city&oauth_code=private-code');
  history.setTitle(earlier, 'https://example.test/search?q=city', 'Stale title');
  history.setTitle(newest, 'https://example.test/different', 'Different tab document');
  assert.equal(history.list({ query: 'CITY', limit: 1 })[0].title, 'City search');
  history.setTitle(newest, 'https://example.test/search?q=city', '  Updated   city results  ');
  assert.deepEqual(history.list().map(({ url, title }) => [url, title]), [
    ['https://example.test/search?q=city', 'Updated city results'], ['https://example.test/another', 'https://example.test/another'],
  ]);
  await history.flush();
  assert.doesNotMatch(await readFile(filename, 'utf8'), /private-fragment|private-code|Stale title/);
  const reopened = await loadBrowserHistory(filename);
  assert.deepEqual(reopened.list(), history.list());
});

test('history import merges visits by newest timestamp and persists the redacted result', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-history-import-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'history.json');
  const history = await loadBrowserHistory(filename);
  assert.equal(await history.importVisits([
    { url: 'https://example.test/archive?token=private', title: 'Older archive', visitedAt: '2025-01-01T00:00:00Z' },
    { url: 'https://example.test/notes', title: 'Notes', visitedAt: '2025-01-09T00:00:00Z' },
    { url: 'https://example.test/archive#sensitive', title: 'Newer archive', visitedAt: '2025-01-11T00:00:00Z' },
    { url: 'https://example.test/archive', title: 'Bad timestamp', visitedAt: 'invalid' },
  ]), 2);
  assert.equal(await history.importVisits([
    { url: 'https://example.test/archive', title: 'Stale', visitedAt: '2025-01-01T00:00:00Z' },
  ]), 0);
  const reopened = await loadBrowserHistory(filename);
  assert.deepEqual(reopened.list().map(({ url, title, visitedAt }) => [url, title, visitedAt]), [
    ['https://example.test/archive', 'Newer archive', '2025-01-11T00:00:00.000Z'],
    ['https://example.test/notes', 'Notes', '2025-01-09T00:00:00.000Z'],
  ]);
});
