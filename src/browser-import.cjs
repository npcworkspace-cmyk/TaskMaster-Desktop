'use strict';

const path = require('node:path');
const { homedir, tmpdir } = require('node:os');
const { constants, createWriteStream } = require('node:fs');
const { lstat, open, realpath, readdir, mkdtemp, unlink, rmdir } = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const MiB = 1024 ** 2;
const BOOKMARK_LIMIT = 10_000;
const HISTORY_LIMIT = 5_000;
const FILE_LIMIT = { Bookmarks: 16 * MiB, History: 128 * MiB, 'History-wal': 32 * MiB, 'History-journal': 32 * MiB };
const CHROMIUM_EPOCH = 11_644_473_600_000;
const PROFILE_FOLDER = /^(?:Default|Profile [1-9]\d*)$/;
const SENSITIVE_QUERY = /token|session|password|passwd|secret|signature|credential|assertion|oauth|auth|saml|ticket|(?:^|[_-])(?:code|key|sig)(?:$|[_-])/i;

function failure(code, message) { return Object.assign(Error(message), { code }); }

function browserRoots(platform, home, env) {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [['Google Chrome', 'Google/Chrome/User Data'], ['Microsoft Edge', 'Microsoft/Edge/User Data'],
      ['Chromium', 'Chromium/User Data'], ['Brave', 'BraveSoftware/Brave-Browser/User Data'],
      ['Vivaldi', 'Vivaldi/User Data']].map(([browser, suffix]) => [browser, path.join(base, suffix)]);
  }
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return [['Google Chrome', 'Google/Chrome'], ['Microsoft Edge', 'Microsoft Edge'], ['Chromium', 'Chromium'],
      ['Brave', 'BraveSoftware/Brave-Browser'], ['Vivaldi', 'Vivaldi']].map(([browser, suffix]) => [browser, path.join(base, suffix)]);
  }
  return [];
}

async function discoverChromiumProfiles({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  const roots = browserRoots(platform, home, env);
  const groups = await Promise.all(roots.map(async ([browser, base]) => {
    const children = await readdir(base, { withFileTypes: true }).catch(() => []);
    return (await Promise.all(children.filter(child => child.isDirectory() && PROFILE_FOLDER.test(child.name))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true })).slice(0, 64).map(async child => {
        const directory = path.join(base, child.name);
        const available = await Promise.all(['Bookmarks', 'History'].map(file => lstat(path.join(directory, file))
          .then(info => info.isFile(), () => false)));
        return available.some(Boolean) ? { browser, name: child.name, directory } : undefined;
      }))).filter(Boolean);
  }));
  return groups.flat();
}

async function selectedDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw failure('invalid_directory', '请选择浏览器资料文件夹。');
  const info = await lstat(directory).catch(() => null);
  if (!info?.isDirectory()) throw failure('invalid_directory', '无法读取所选的浏览器资料文件夹。');
  return realpath(directory);
}

async function sourceStat(directory, file) {
  const filename = path.join(directory, file);
  const info = await lstat(filename, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!info) return null;
  if (!info.isFile() || path.relative(directory, await realpath(filename)) !== file) {
    throw failure('unsafe_file', '浏览器资料文件不是资料文件夹中的普通文件。');
  }
  if (info.size > BigInt(FILE_LIMIT[file])) throw failure('too_large', '浏览器资料文件超过可导入的大小。');
  return info;
}

function sameSource(before, after) {
  if (!before || !after) return before === after;
  return before.size === after.size && before.ino === after.ino && before.dev === after.dev &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function readSource(directory, file, info, reader) {
  const handle = await open(path.join(directory, file), constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    if (!sameSource(info, await handle.stat({ bigint: true }))) throw failure('busy', '浏览器资料正在更新，请重试。');
    return await reader(handle);
  } finally { await handle.close(); }
}

function cleanText(value, limit = 500) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit) : '';
}

function cleanUrl(value, history = false) {
  if (typeof value !== 'string' || value.length > 4096) return;
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  const keys = [...url.searchParams.keys()];
  if (history) url.search = '';
  else for (const key of keys) if (SENSITIVE_QUERY.test(key)) url.searchParams.delete(key);
  if (history || /[=?&]/.test(url.hash)) url.hash = '';
  return url.href;
}

function chromiumDate(value) {
  if (typeof value === 'string' && /^\d{1,18}$/.test(value)) value = BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = BigInt(value);
  if (typeof value !== 'bigint' || value <= 0n) return undefined;
  const millis = Number(value / 1000n) - CHROMIUM_EPOCH;
  if (millis < 0 || millis > 253_402_300_799_999) return undefined;
  return new Date(millis).toISOString();
}

async function readBookmarks(directory) {
  const info = await sourceStat(directory, 'Bookmarks');
  if (!info) throw failure('missing', '这个资料中没有书签文件。');
  const source = await readSource(directory, 'Bookmarks', info, async handle => {
    const buffer = Buffer.alloc(Number(info.size));
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead !== buffer.length) throw failure('busy', '书签正在更新，请重试。');
    return buffer.toString('utf8').replace(/^\uFEFF/, '');
  });
  if (!sameSource(info, await sourceStat(directory, 'Bookmarks'))) throw failure('busy', '书签正在更新，请重试。');
  const decoded = JSON.parse(source);
  if (!decoded?.roots || typeof decoded.roots !== 'object' || Array.isArray(decoded.roots)) throw Error('Invalid bookmarks');
  const entries = [], stack = Object.values(decoded.roots).reverse().map(node => ({ node, folder: [] }));
  while (stack.length && entries.length <= BOOKMARK_LIMIT) {
    const { node, folder } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node.children) && folder.length < 24) {
      const name = cleanText(node.name, 120);
      const childFolder = name ? [...folder, name] : folder;
      for (let index = node.children.length - 1; index >= 0; index--) stack.push({ node: node.children[index], folder: childFolder });
    } else if (node.type === 'url') {
      const url = cleanUrl(node.url);
      if (!url) continue;
      const addedAt = chromiumDate(node.date_added);
      entries.push({ title: cleanText(node.name) || url, url, folder, ...(addedAt && { addedAt }) });
    }
  }
  return { entries: entries.slice(0, BOOKMARK_LIMIT), truncated: entries.length > BOOKMARK_LIMIT };
}

async function snapshotHistory(directory, scratch) {
  const files = ['History', 'History-wal', 'History-journal'];
  const before = await Promise.all(files.map(file => sourceStat(directory, file)));
  if (!before[0]) throw failure('missing', '这个资料中没有历史记录文件。');
  for (const [index, file] of files.entries()) {
    const info = before[index];
    if (!info?.size) continue;
    await readSource(directory, file, info, handle => pipeline(handle.createReadStream({ autoClose: false, end: Number(info.size) - 1 }),
      createWriteStream(path.join(scratch, file), { flags: 'wx', mode: 0o600 })));
  }
  const after = await Promise.all(files.map(file => sourceStat(directory, file)));
  if (before.some((info, index) => !sameSource(info, after[index]))) throw failure('busy', '浏览器历史正在更新，请重试。');
}

function readHistorySnapshot(filename) {
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
  try {
    database.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
    const tables = database.prepare('PRAGMA table_list').all();
    if (!['urls', 'visits'].every(name => tables.some(table => table.schema === 'main' && table.name === name && table.type === 'table'))) {
      throw Error('Invalid Chromium history database');
    }
    const select = database.prepare(`SELECT substr(urls.url,1,4097) AS url, substr(urls.title,1,500) AS title,
      visits.visit_time AS visitTime FROM visits JOIN urls ON urls.id = visits.url ORDER BY visits.visit_time DESC LIMIT ?`);
    select.setReadBigInts(true);
    const rows = select.all(HISTORY_LIMIT + 1);
    const entries = rows.slice(0, HISTORY_LIMIT).flatMap(row => {
      const url = cleanUrl(row.url, true), visitedAt = chromiumDate(row.visitTime);
      return url && visitedAt ? [{ title: cleanText(row.title) || url, url, visitedAt }] : [];
    });
    return { entries, truncated: rows.length > HISTORY_LIMIT };
  } finally { database.close(); }
}

function queryHistory(filename) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { kind: 'chromium-history-import', filename } });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void worker.terminate().then(() => reject(failure('timeout', '读浏览器历史记录超时。')), reject);
    }, 12_000);
    worker.once('message', result => {
      clearTimeout(timer);
      if (timedOut) return;
      if (result.ok) resolve(result.data);
      else reject(failure('invalid', '无法识别这份浏览器历史记录。'));
    });
    worker.once('error', error => { clearTimeout(timer); if (!timedOut) reject(error); });
    worker.once('exit', () => { clearTimeout(timer); if (!timedOut) reject(failure('invalid', '无法读取这份浏览器历史记录。')); });
  });
}

async function readHistory(directory) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'taskmaster-browser-import-'));
  try {
    await snapshotHistory(directory, scratch);
    return await queryHistory(path.join(scratch, 'History'));
  } finally {
    for (const file of ['History', 'History-wal', 'History-shm', 'History-journal']) await unlink(path.join(scratch, file)).catch(() => {});
    await rmdir(scratch).catch(() => {});
  }
}

async function importChromiumProfile(directory, { bookmarks = true, history = true } = {}) {
  const root = await selectedDirectory(directory);
  const selected = [bookmarks && ['bookmarks', readBookmarks], history && ['history', readHistory]].filter(Boolean);
  const result = { bookmarks: [], history: [], sites: [], issues: [], truncated: { bookmarks: false, history: false } };
  const receipts = await Promise.allSettled(selected.map(([, reader]) => reader(root)));
  for (const [index, receipt] of receipts.entries()) {
    const [source] = selected[index];
    if (receipt.status === 'fulfilled') {
      result[source] = receipt.value.entries;
      result.truncated[source] = receipt.value.truncated;
    } else {
      const code = receipt.reason?.code;
      result.issues.push({ source, code: ['missing', 'unsafe_file', 'too_large', 'busy', 'timeout', 'invalid'].includes(code)
        ? code : receipt.reason instanceof SyntaxError ? 'invalid' : 'unreadable' });
    }
  }
  const origins = new Set();
  for (const record of [...result.history, ...result.bookmarks]) {
    if (origins.size >= 100) break;
    origins.add(new URL(record.url).origin);
  }
  result.sites = [...origins].map(origin => ({ origin }));
  return result;
}

if (!isMainThread && workerData?.kind === 'chromium-history-import') {
  try { parentPort.postMessage({ ok: true, data: readHistorySnapshot(workerData.filename) }); }
  catch { parentPort.postMessage({ ok: false }); }
}

module.exports = { discoverChromiumProfiles, importChromiumProfile };
