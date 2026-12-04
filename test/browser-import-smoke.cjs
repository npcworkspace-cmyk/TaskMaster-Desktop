'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { app, dialog } = require('electron');

async function waitFor(probe, label) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(35);
  }
  throw Error(`Timed out waiting for ${label}`);
}

async function checkBrowserImport({ host, windows, shellRequest }) {
  const data = app.getPath('userData');
  const fixture = path.join(data, 'synthetic-chromium-' + randomUUID());
  const originalDialog = dialog.showOpenDialog;
  const originalAppData = process.env.LOCALAPPDATA;
  const secret = 'not-a-real-credential-' + randomUUID();
  const bookmarkUrl = 'https://bookmarks.fixture.invalid/report';
  const historyUrl = 'https://history.fixture.invalid/entry';
  const exec = code => host.webContents.executeJavaScript(code);
  let pickerOpened = false;
  await mkdir(fixture);
  await writeFile(path.join(fixture, 'Bookmarks'), JSON.stringify({ roots: { bookmark_bar: { children: [
    { type: 'url', name: 'Synthetic imported bookmark', url: `${bookmarkUrl}?access_token=${secret}` },
  ] } } }));
  await writeFile(path.join(fixture, 'Cookies'), secret);
  await writeFile(path.join(fixture, 'Login Data'), secret);
  const database = new DatabaseSync(path.join(fixture, 'History'));
  try {
    database.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT);
      CREATE TABLE visits(id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER);`);
    database.prepare('INSERT INTO urls VALUES (1, ?, ?)').run(`${historyUrl}?q=${secret}`, 'Synthetic imported visit');
    const visitedMs = Date.now() - 60_000;
    const visitedAt = new Date(visitedMs).toISOString();
    database.prepare('INSERT INTO visits VALUES (1,1,?)').run((BigInt(visitedMs) + 11_644_473_600_000n) * 1000n);

    process.env.LOCALAPPDATA = data;
    dialog.showOpenDialog = async (_window, options) => {
      assert.ok(options.properties.includes('openDirectory'));
      pickerOpened = true;
      return { canceled: false, filePaths: [fixture] };
    };
    const tabsBefore = windows.size;
    await exec('document.querySelector("#overviewLink").click()');
    await waitFor(() => exec('!document.querySelector("#overview").hidden'), 'homepage');
    await exec('document.querySelector("#browserImportLink").click()');
    await waitFor(() => exec('!document.querySelector("#browserImportPage").hidden && document.querySelector("#browserImportSource").options.length > 0'), 'browser import page');
    await exec('document.querySelector("#browserImportFolder").click()');
    await waitFor(() => exec(`document.querySelector('#browserImportSource').value === ${JSON.stringify(fixture)}`), 'selected fixture folder');
    assert.equal(pickerOpened, true);
    await exec('document.querySelector("#browserImportForm").requestSubmit()');
    const summary = await waitFor(() => exec(`(() => {
      const notice = document.querySelector('#browserImportForm [data-notice]');
      return notice.hidden ? '' : notice.textContent;
    })()`), 'import receipt');
    assert.match(summary, /已导入 1 条书签、1 条浏览记录/);
    const suggestions = await exec('[...document.querySelectorAll("#browserImportSites strong")].map(node => node.textContent)');
    assert.deepEqual(new Set(suggestions), new Set(['bookmarks.fixture.invalid', 'history.fixture.invalid']));
    assert.equal(await exec('document.querySelector("#browserImportSignIn").hidden'), false);
    assert.ok(await exec('document.querySelector("#browserImportProfile").options.length > 1'));
    assert.equal(windows.size, tabsBefore, 'import only offers sign-in suggestions');

    await exec('document.querySelector("#sharedBookmarksLink").click()');
    await waitFor(() => exec('!document.querySelector("#bookmarksPage").hidden && document.querySelector("#bookmarkItems").textContent.includes("Synthetic imported bookmark")'), 'shared bookmark');
    await exec('document.querySelector("#historyLink").click()');
    await waitFor(() => exec('!document.querySelector("#historyPage").hidden && document.querySelector("#historyItems").textContent.includes("Synthetic imported visit")'), 'shared browsing history');
    assert.ok((await shellRequest('bookmarks')).some(entry => entry.url === bookmarkUrl));
    assert.ok((await shellRequest('browserHistory', {})).some(entry => entry.url === historyUrl && entry.visitedAt === visitedAt));
    const persisted = await Promise.all(['browser-library.json', 'browser-history.json'].map(file => readFile(path.join(data, file), 'utf8')));
    assert.ok(persisted.every(text => !text.includes(secret)));
    assert.deepEqual(await Promise.all(['Cookies', 'Login Data'].map(file => readFile(path.join(fixture, file), 'utf8'))), [secret, secret]);
    return { folderFlow: true, sharedBookmarks: true, sharedHistory: true, signInSuggestions: true, credentialsExcluded: true };
  } finally {
    database.close();
    dialog.showOpenDialog = originalDialog;
    if (originalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalAppData;
    await exec('document.querySelector("#overviewLink").click()');
    await waitFor(() => exec('!document.querySelector("#overview").hidden'), 'homepage after browser import');
  }
}

module.exports = { checkBrowserImport };
