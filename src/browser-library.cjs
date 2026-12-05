'use strict';

const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const files = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { Parser } = require('htmlparser2');
const { fromBufferPromise, validateFileName } = require('yauzl');
const { isProfileId, openProfileData } = require('./profile-data.cjs');

const PACKAGE_LIMIT = 128 * 1024 * 1024;
const FILE_LIMIT = 5000;
const BOOKMARK_LIMIT = 10000;
const storagePage = id => 'taskmaster-settings-' + id + '.html';
const SETTING_AREAS = ['chromeLocal', 'chromeSync', 'local'];
const IDLE_STORAGE_GRACE_MS = 350;

async function extensionName(directory, manifest) {
  const key = manifest.name.match(/^__MSG_([\w@-]+)__$/i)?.[1]?.toLowerCase();
  if (!key || typeof manifest.default_locale !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(manifest.default_locale)) return manifest.name;
  const filename = path.join(directory, '_locales', manifest.default_locale, 'messages.json');
  try {
    const info = await files.lstat(filename);
    if (!info.isFile() || info.size > 1024 * 1024) return manifest.name;
    const entries = Object.entries(JSON.parse(await files.readFile(filename, 'utf8')));
    const message = entries.find(([id]) => id.toLowerCase() === key)?.[1]?.message;
    return typeof message === 'string' && message.trim() ? message : manifest.name;
  } catch { return manifest.name; }
}

function settingsChanges(before, after, excluded = {}) {
  return Object.fromEntries(Object.keys(after).flatMap(area => {
    const previous = before[area] || {};
    const current = after[area];
    const set = Object.entries(current).filter(([key, value]) =>
      !Object.hasOwn(previous, key) || !isDeepStrictEqual(previous[key], value));
    const remove = Object.keys(previous).filter(key => !Object.hasOwn(current, key) && !excluded[area]?.has(key));
    return set.length || remove.length ? [[area, { set: Object.fromEntries(set), remove }]] : [];
  }));
}

function mergeSettingsChanges(before = {}, changes = {}) {
  return Object.fromEntries(SETTING_AREAS.flatMap(area => {
    const previous = before[area], next = changes[area];
    if (!next) return previous ? [[area, previous]] : [];
    const set = new Map([...Object.entries(previous?.set || {}), ...Object.entries(next.set)]);
    const remove = new Set(previous?.remove || []);
    for (const key of Object.keys(next.set)) remove.delete(key);
    for (const key of next.remove) { set.delete(key); remove.add(key); }
    return [[area, { set: Object.fromEntries(set), remove: [...remove] }]];
  }));
}

function credentialKey(key) {
  return /^(?:auth|authentication|authorization|identity|login|loggedin|oauth|oauthstate|credentials?|secrets?|password|passwd|passphrase|cookie(?:s|jar|store)?|(?:access|refresh|id|auth|csrf|session|bearer|api)?tokens?|sessions?(?:id|key|data|state)?|api(?:key|secret|token)|privatekey|clientsecret)$/i
    .test(key.replace(/[^a-z\d]/gi, ''));
}

function containsCredential(value, depth = 0) {
  if (depth > 32) return true;
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^(?:Bearer |Basic |eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.|(?:session(?:id)?|(?:access|refresh)_token|authorization)=|https?:\/\/[^/@\s]+:[^/@\s]+@)/i.test(text)) return true;
    if (/^[{[]/.test(text)) {
      try { return containsCredential(JSON.parse(text), depth + 1); } catch { return false; }
    }
    return false;
  }
  return value !== null && typeof value === 'object' && Object.entries(value).some(([key, content]) =>
    credentialKey(key) || containsCredential(content, depth + 1));
}

function safeSettings(values) {
  const accepted = {}, excluded = {};
  for (const [area, fields] of Object.entries(values)) {
    const safe = [];
    const ignored = new Set();
    for (const [key, value] of Object.entries(fields || {})) {
      if (credentialKey(key) || containsCredential(value)) ignored.add(key);
      else safe.push([key, value]);
    }
    accepted[area] = Object.fromEntries(safe);
    if (ignored.size) excluded[area] = ignored;
  }
  return { values: accepted, excluded };
}

// This runs in our own extension-origin bridge page, never in a visited website.
async function extensionStorage({ writes, reads }) {
  const browserStorage = globalThis.chrome?.storage;
  const areas = {
    chromeLocal: browserStorage?.local,
    chromeSync: browserStorage?.sync,
    local: {
      get: keys => Object.fromEntries(Object.entries(localStorage).filter(([key]) => !keys || keys.includes(key))),
      set: values => { for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value); },
      remove: keys => { for (const key of keys) localStorage.removeItem(key); },
    },
  };
  const result = { values: {}, applied: [], issues: [] };
  for (const [area, storage] of Object.entries(areas)) {
    const change = writes?.[area];
    if ((writes && !change) || (reads && !Object.hasOwn(reads, area))) continue;
    if (!storage?.get || (change && (!storage.set || !storage.remove))) {
      result.issues.push({ area, reason: 'unavailable' });
      continue;
    }
    try {
      if (change) {
        if (Object.keys(change.set).length) await storage.set(change.set);
        if (change.remove.length) await storage.remove(change.remove);
        result.applied.push(area);
      } else result.values[area] = await storage.get(reads?.[area] ?? null);
    } catch {
      result.issues.push({ area, reason: change ? 'write_failed' : 'read_failed' });
    }
  }
  return result;
}

function checkedPath(root, relative) {
  if (validateFileName(relative) || relative.split('/').some(name =>
    /[:<>|"*?\u0000-\u001f]|[ .]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name))) {
    throw Error('扩展包中有无效的文件名。');
  }
  const target = path.resolve(root, relative);
  if (!target.startsWith(root + path.sep)) throw Error('扩展包中的路径超出了安装目录。');
  return target;
}

function zipBytes(buffer) {
  if (buffer.subarray(0, 4).toString() !== 'Cr24') return buffer;
  if (buffer.length < 16) throw Error('CRX 扩展包不完整。');
  const version = buffer.readUInt32LE(4);
  const offset = version === 3 ? 12 + buffer.readUInt32LE(8) :
    version === 2 ? 16 + buffer.readUInt32LE(8) + buffer.readUInt32LE(12) : 0;
  if (!offset || offset >= buffer.length) throw Error('CRX 扩展包头无效。');
  return buffer.subarray(offset);
}

async function unpack(filename, root) {
  const info = await files.lstat(filename);
  if (info.isFile()) {
    if (info.size > PACKAGE_LIMIT) throw Error('扩展包超过 128 MB。');
    const zip = await fromBufferPromise(zipBytes(await files.readFile(filename)), {
      strictFileNames: true, validateEntrySizes: true,
    });
    let count = 0, bytes = 0;
    try {
      for await (const entry of zip.eachEntry()) {
        count++;
        bytes += entry.uncompressedSize;
        const type = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (count > FILE_LIMIT || bytes > PACKAGE_LIMIT || (type !== 0 && type !== 0x4000 && type !== 0x8000)) {
          throw Error('扩展包内有链接、特殊文件或超出大小限制。');
        }
        const target = checkedPath(root, entry.fileName.replace(/\/$/, ''));
        if (entry.fileName.endsWith('/')) await files.mkdir(target, { recursive: true });
        else {
          await files.mkdir(path.dirname(target), { recursive: true });
          await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(target, { flags: 'wx' }));
        }
      }
    } finally { zip.close(); }
    return;
  }
  if (!info.isDirectory()) throw Error('请选择扩展文件夹、ZIP 或 CRX 包。');
  let count = 0, bytes = 0;
  async function copy(relative = '') {
    for (const item of await files.readdir(path.join(filename, relative), { withFileTypes: true })) {
      const child = relative ? relative + '/' + item.name : item.name;
      const target = checkedPath(root, child);
      if (++count > FILE_LIMIT) throw Error('扩展文件过多。');
      if (item.isDirectory()) {
        await files.mkdir(target);
        await copy(child);
      } else {
        if (!item.isFile()) throw Error('扩展文件夹不能包含链接或特殊文件。');
        const source = path.join(filename, child);
        bytes += (await files.lstat(source)).size;
        if (bytes > PACKAGE_LIMIT) throw Error('扩展文件超过 128 MB。');
        await files.copyFile(source, target);
      }
    }
  }
  await copy();
}

async function extensionManifest(root) {
  const read = directory => files.readFile(path.join(directory, 'manifest.json'), 'utf8').then(JSON.parse);
  try { return { directory: root, manifest: await read(root) }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const children = await files.readdir(root, { withFileTypes: true });
  const candidates = [];
  for (const child of children) {
    if (!child.isDirectory()) continue;
    const directory = path.join(root, child.name);
    try { candidates.push({ directory, manifest: await read(directory) }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (candidates.length !== 1) throw Error('扩展包需要一个 manifest.json。');
  return candidates[0];
}

function extensionCompatibility(manifest) {
  const permissions = [manifest.permissions, manifest.optional_permissions].filter(Array.isArray).flat();
  return [
    ...(manifest.side_panel || permissions.includes('sidePanel') ? ['sidePanel'] : []),
    ...(Array.isArray(manifest.optional_host_permissions) && manifest.optional_host_permissions.length ? ['optionalHostPermissions'] : []),
    ...(permissions.some(permission => typeof permission === 'string' && /^identity(?:\.|$)/.test(permission)) ? ['identity'] : []),
  ];
}

function keyedExtensionId(manifest) {
  if (typeof manifest.key !== 'string' || manifest.key.length > 16384) return null;
  const key = Buffer.from(manifest.key, 'base64');
  if (!key.length) return null;
  return Array.from(createHash('sha256').update(key).digest('hex').slice(0, 32),
    digit => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
}

function bookmark(title, url) {
  const address = typeof url === 'string' && url.length <= 4096 ? URL.parse(url) : null;
  if (!address || !['http:', 'https:'].includes(address.protocol) || address.username || address.password) return null;
  return { title: String(title || address.hostname).trim().slice(0, 250), url: address.href };
}

function parseBookmarks(source) {
  const links = new Map();
  const add = (title, url) => {
    const value = bookmark(title, url);
    if (value && links.size < BOOKMARK_LIMIT && !links.has(value.url)) links.set(value.url, value);
  };
  if (/^\s*[{[]/.test(source)) {
    const pending = [JSON.parse(source)];
    while (pending.length && links.size < BOOKMARK_LIMIT) {
      const node = pending.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.url) add(node.name || node.title, node.url);
      else for (const value of Object.values(node)) if (value && typeof value === 'object') pending.push(value);
    }
  } else {
    let item;
    const parser = new Parser({
      onopentag(name, attributes) { if (name === 'a') item = { url: attributes.href, title: '' }; },
      ontext(text) { if (item && item.title.length < 250) item.title += text; },
      onclosetag(name) {
        if (name !== 'a' || !item) return;
        add(item.title, item.url);
        item = undefined;
      },
    });
    parser.end(source);
  }
  return [...links.values()];
}

async function openBrowserLibrary({ filename, root, profileSession, isProfileOpen, createSettingsWindow, chromeProvider = null }) {
  await files.mkdir(root, { recursive: true });
  const store = await openProfileData(filename, () => ({ extensions: [], collections: [], personal: [] }), state =>
    ['extensions', 'collections', 'personal'].every(key => Array.isArray(state?.[key])) &&
    state.extensions.every(item => isProfileId(item.id) && Array.isArray(item.profiles)) &&
    state.collections.every(item => isProfileId(item.id) && Array.isArray(item.profiles) && Array.isArray(item.links)));
  const realRoot = await files.realpath(root);
  const installDirectory = id => path.join(root, id);
  const extensionPath = item => path.join(installDirectory(item.id), 'package');
  const removalDirectory = id => path.join(root, '.removing-' + id);
  async function packageDirectoryExists(directory) {
    try {
      const info = await files.lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() ||
          path.relative(realRoot, await files.realpath(directory)) !== path.basename(directory)) {
        throw Error('扩展安装目录超出了扩展库，无法卸载。');
      }
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  async function purgeRemoval(directory) {
    try {
      if (await packageDirectoryExists(directory)) {
        await files.rm(directory, { recursive: true, force: true, maxRetries: 3 });
      }
      return true;
    } catch { return false; }
  }
  // A crash between staging the package and committing its record must leave either the old install or its removable files.
  for (const name of await files.readdir(root)) {
    const id = name.startsWith('.removing-') ? name.slice('.removing-'.length) : '';
    if (!isProfileId(id)) continue;
    const staged = removalDirectory(id);
    if (store.get().extensions.some(item => item.id === id)) {
      try {
        if (await packageDirectoryExists(staged) && !await packageDirectoryExists(installDirectory(id))) {
          await files.rename(staged, installDirectory(id));
        }
      } catch { /* Keep the record and staging directory for a retry. */ }
    } else {
      await purgeRemoval(staged);
    }
  }
  const oldEntries = store.get().extensions.filter(item =>
    !Array.isArray(item.compatibility) || !Object.hasOwn(item, 'extensionId'));
  if (oldEntries.length) {
    const records = new Map(await Promise.all(oldEntries.map(async item => {
      const manifest = await files.readFile(path.join(extensionPath(item), 'manifest.json'), 'utf8').then(JSON.parse).catch(() => null);
      return [item.id, {
        compatibility: manifest ? extensionCompatibility(manifest) : [],
        extensionId: manifest ? keyedExtensionId(manifest) : null,
      }];
    })));
    await store.update(data => {
      for (const item of data.extensions) if (records.has(item.id)) Object.assign(item, records.get(item.id));
    });
  }
  const configurations = new Map();
  const popupWindows = new Map();
  const loadedProfiles = new Map();
  const loadFailures = new Set();
  const workerFaults = new WeakMap();
  let pending = Promise.resolve();
  const serialize = change => {
    const result = pending.then(change);
    pending = result.catch(() => {});
    return result;
  };
  const loaded = (item, profileId) => {
    const location = path.resolve(extensionPath(item));
    if (chromeProvider) {
      const inst = chromeProvider.getInstance(profileId);
      const extId = inst?.loadedExtensions?.get(location);
      if (extId) return { id: extId, url: `chrome-extension://${extId}/`, path: location };
      return undefined;
    }
    return profileSession(profileId).extensions.getAllExtensions()
      .find(extension => extension.path === extensionPath(item));
  };
  const loadKey = (item, profileId) => `${profileId}:${item.id}`;
  function observeWorkerFaults(session) {
    const workers = session.serviceWorkers;
    if (workerFaults.has(session) || !workers?.on) return;
    const faults = new Set();
    const workerIds = new Map();
    workerFaults.set(session, faults);
    function extensionId(versionId) {
      try {
        const scope = workers.getWorkerFromVersionID?.(versionId)?.scope ?? workers.getInfoFromVersionID?.(versionId)?.scope;
        return /^chrome-extension:\/\/([a-p]{32})\/$/.exec(scope || '')?.[1];
      } catch { return undefined; }
    }
    workers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (runningStatus === 'stopped') { workerIds.delete(versionId); return; }
      if (runningStatus !== 'starting' && (runningStatus !== 'running' || workerIds.has(versionId))) return;
      const id = extensionId(versionId);
      if (!id) return;
      workerIds.set(versionId, id);
      faults.delete(id);
    });
    workers.on('console-message', (_event, details) => {
      if (details?.level !== 3 || details.source !== 'javascript' || !/^Uncaught\b/.test(details.message)) return;
      const id = workerIds.get(details.versionId) || extensionId(details.versionId);
      if (!id) return;
      workerIds.set(details.versionId, id);
      faults.add(id);
    });
    session.extensions.on?.('extension-unloaded', (_event, extension) => faults.delete(extension.id));
  }
  async function load(item, profileId) {
    const key = loadKey(item, profileId);
    let extension;
    try {
      extension = loaded(item, profileId);
      const activePackage = item.extensionId && store.get().extensions.find(other =>
        other.extensionId === item.extensionId && other.profiles.includes(profileId));
      if (!extension && activePackage && activePackage.id !== item.id) {
        throw Error('此 Profile 已应用同一个扩展的其他安装包，请先取消应用。');
      }
      if (chromeProvider) {
        const inst = chromeProvider.getInstance(profileId);
        const location = path.resolve(extensionPath(item));
        if (inst) {
          if (!extension) {
            const extId = await inst.conn.loadUnpackedExtension(location);
            inst.loadedExtensions.set(location, extId);
            extension = { id: extId, url: `chrome-extension://${extId}/`, path: location };
          }
        } else {
          // Profile is currently stopped; persisted assignment will be loaded on next Chrome startup (#21).
          extension ||= { id: item.extensionId || item.id, path: location, deferred: true };
        }
      } else {
        const session = profileSession(profileId);
        observeWorkerFaults(session);
        extension ||= await session.extensions.loadExtension(extensionPath(item));
      }
    } catch (error) {
      loadFailures.add(key);
      throw error;
    }
    loadFailures.delete(key);
    const knownProfiles = loadedProfiles.get(item.id) || new Set();
    knownProfiles.add(profileId);
    loadedProfiles.set(item.id, knownProfiles);
    return extension;
  }
  function unload(item, profileId) {
    const extension = loaded(item, profileId);
    let pending;
    if (extension) {
      if (chromeProvider) {
        const inst = chromeProvider.getInstance(profileId);
        if (inst) {
          inst.loadedExtensions.delete(path.resolve(extensionPath(item)));
          pending = inst.conn.uninstallExtension(extension.id).catch(() => {});
        }
      } else {
        const session = profileSession(profileId);
        workerFaults.get(session)?.delete(extension.id);
        session.extensions.removeExtension(extension.id);
      }
    }
    loadFailures.delete(loadKey(item, profileId));
    const knownProfiles = loadedProfiles.get(item.id);
    knownProfiles?.delete(profileId);
    if (knownProfiles?.size === 0) loadedProfiles.delete(item.id);
    return pending;
  }
  function unloadIfIdle(item, profileId) {
    if (!isProfileOpen(profileId) && configurations.get(item.id)?.sourceProfileId !== profileId) unload(item, profileId);
  }
  function closeExtensionWindows(id, profileId) {
    const configuration = configurations.get(id);
    const settings = (!profileId || configuration?.sourceProfileId === profileId) ? configuration : undefined;
    if (settings?.window && !settings.window.isDestroyed()) settings.window.destroy();
    for (const [popup, owner] of popupWindows.get(id) || []) {
      if ((!profileId || owner === profileId) && !popup.isDestroyed()) popup.destroy();
    }
    return settings;
  }
  async function storage(item, profileId, changes) {
    if (chromeProvider) {
      const inst = chromeProvider.getInstance(profileId);
      if (!inst) {
        return changes === undefined
          ? { values: {}, excluded: {}, issues: [{ area: 'chromeLocal', reason: 'profile_stopped' }] }
          : { applied: false, issues: [{ area: 'chromeLocal', reason: 'profile_stopped' }] };
      }
      const extension = await load(item, profileId);
      const areaMap = { chromeLocal: 'local', chromeSync: 'sync' };
      if (changes === undefined) {
        const values = {};
        const issues = [];
        for (const [key, cdpArea] of Object.entries(areaMap)) {
          try { values[key] = await inst.conn.getExtensionStorage(extension.id, cdpArea); }
          catch { issues.push({ area: key, reason: 'unavailable' }); }
        }
        return { ...safeSettings(values), issues };
      }
      const issues = [];
      let applied = false;
      for (const [area, change] of Object.entries(changes)) {
        const cdpArea = areaMap[area];
        if (!cdpArea) continue;
        const setEntries = Object.entries(change.set || {}).filter(([k, v]) => !credentialKey(k) && !containsCredential(v));
        if (!setEntries.length) continue;
        try {
          await inst.conn.setExtensionStorage(extension.id, cdpArea, Object.fromEntries(setEntries));
          applied = true;
        } catch {
          issues.push({ area, reason: 'write_failed' });
        }
      }
      return { applied, issues };
    }
    const extension = await load(item, profileId);
    const window = createSettingsWindow(profileSession(profileId));
    try {
      await window.loadURL(new URL(storagePage(item.id), extension.url).href);
      const bridge = async args => {
        const timeout = new AbortController();
        try {
          return await Promise.race([
            window.webContents.executeJavaScript(
              `(${extensionStorage.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(args))}))`),
            delay(2000, undefined, { signal: timeout.signal, ref: false }).then(() => {
              throw Error('等待扩展保存设置超时。');
            }),
          ]);
        } finally { timeout.abort(); }
      };
      if (changes === undefined) {
        const { values, issues } = await bridge({});
        return { ...safeSettings(values), issues };
      }
      const relevantKeys = patch => Object.fromEntries(Object.entries(patch).map(([area, change]) =>
        [area, [...Object.keys(change.set), ...change.remove]]));
      const target = await bridge({ reads: relevantKeys(changes) });
      const { excluded } = safeSettings(target.values);
      const issues = [...target.issues];
      let writes = Object.fromEntries(Object.entries(changes).flatMap(([area, change]) => {
        if (!Object.hasOwn(target.values, area)) return [];
        if (excluded[area]) issues.push({ area, reason: 'private' });
        const eligible = key => !credentialKey(key) && !excluded[area]?.has(key);
        const set = Object.entries(change.set).filter(([key, value]) => eligible(key) && !containsCredential(value));
        const remove = change.remove.filter(eligible);
        return set.length || remove.length ? [[area, { set: Object.fromEntries(set), remove }]] : [];
      }));
      const applied = new Set();
      for (let attempt = 0; Object.keys(writes).length && attempt < 2; attempt++) {
        const written = await bridge({ writes });
        issues.push(...written.issues);
        if (!written.applied.length) break;
        profileSession(profileId).flushStorageData();
        if (!isProfileOpen(profileId)) await delay(IDLE_STORAGE_GRACE_MS);
        const attempted = Object.fromEntries(written.applied.map(area => [area, writes[area]]));
        const verified = await bridge({ reads: relevantKeys(attempted) });
        issues.push(...verified.issues);
        writes = Object.fromEntries(Object.entries(attempted).filter(([area, change]) => {
          const values = verified.values[area];
          if (!values) return false;
          if (Object.entries(change.set).some(([key, value]) => !Object.hasOwn(values, key) || !isDeepStrictEqual(values[key], value)) ||
              change.remove.some(key => Object.hasOwn(values, key))) return true;
          applied.add(area);
          return false;
        }));
        if (attempt) issues.push(...Object.keys(writes).map(area => ({ area, reason: 'unconfirmed' })));
      }
      return { applied: applied.size > 0, issues };
    } finally {
      if (!window.isDestroyed()) window.destroy();
      unloadIfIdle(item, profileId);
    }
  }
  function state() {
    const { extensions, collections } = store.get();
    return { extensions: extensions.map(publicExtension), collections: collections.map(({ links, ...item }) =>
      ({ ...item, count: links.length })) };
  }
  function publicExtension({ settingsTemplate, ...item }) {
    return { ...structuredClone(item), hasTemplate: Boolean(settingsTemplate && Object.keys(settingsTemplate).length) };
  }
  const activeItems = profileId => store.get().extensions.filter(item => item.profiles.includes(profileId));
  const requireItem = (items, id) => {
    const item = items.find(entry => entry.id === id);
    if (!item) throw Error('找不到这项扩展或书签。');
    return item;
  };
  function settingsUrl(extension, filename) {
    if (!filename) throw Error('此扩展没有独立的设置页面。');
    const url = new URL(filename, extension.url);
    if (url.protocol !== 'chrome-extension:' || url.hostname !== extension.id) throw Error('无效的扩展页面。');
    return url.href;
  }
  function reportAreas(result, profileId, issues) {
    const skipped = issues.filter(({ reason }) => reason === 'unavailable' || reason === 'private');
    const failed = issues.filter(issue => !skipped.includes(issue));
    if (skipped.length) {
      result.skippedAreas ||= [];
      result.skippedAreas.push(...skipped.map(issue => ({ profileId, ...issue })));
    }
    if (failed.length) {
      result.failures.push({ profileId, error: '无法确认部分扩展设置已保存。', areas: failed });
    }
    return failed.length === 0;
  }
  async function syncSettings(configuration) {
    const { extensionId, sourceProfileId, configurationId } = configuration.receipt;
    const result = { configurationId, extensionId, sourceProfileId, updatedKeys: 0, synced: [], failures: [] };
    try {
      const current = requireItem(store.get().extensions, extensionId);
      if (!current.profiles.includes(sourceProfileId)) throw Error('设置来源已移除此扩展。');
      profileSession(sourceProfileId).flushStorageData();
      const source = await storage(current, sourceProfileId);
      reportAreas(result, sourceProfileId, source.issues);
      const changes = settingsChanges(configuration.previous, source.values, source.excluded);
      result.updatedKeys = Object.values(changes).reduce((sum, area) => sum + Object.keys(area.set).length + area.remove.length, 0);
      if (result.updatedKeys) {
        await store.update(draft => {
          const item = requireItem(draft.extensions, extensionId);
          item.settingsTemplate = mergeSettingsChanges(item.settingsTemplate, changes);
        });
      }
      configuration.previous = { ...configuration.previous, ...source.values };
      const targets = current.profiles.filter(profileId => profileId !== sourceProfileId &&
        (result.updatedKeys || configuration.pending.has(profileId)));
      for (let offset = 0; offset < targets.length; offset += 4) {
        await Promise.all(targets.slice(offset, offset + 4).map(async profileId => {
          const patch = mergeSettingsChanges(configuration.pending.get(profileId), changes);
          configuration.pending.set(profileId, patch);
          try {
            const written = await storage(current, profileId, patch);
            if (reportAreas(result, profileId, written.issues)) configuration.pending.delete(profileId);
            if (written.applied) result.synced.push(profileId);
          } catch (error) { result.failures.push({ profileId, error: error.message }); }
        }));
      }
    } catch (error) {
      result.failures.push({ profileId: sourceProfileId, error: error.message });
    }
    return result;
  }
  return {
    state,
    async flush({ syncOpen = false } = {}) {
      if (syncOpen) {
        await serialize(async () => {
          for (const configuration of configurations.values()) {
            if (configuration.window && !configuration.window.isDestroyed()) await syncSettings(configuration);
          }
        });
      }
      await pending;
    },
    import(filename, { catalogId, catalogName, chromeStore } = {}) {
      return serialize(async () => {
        if (catalogId) {
          const installed = store.get().extensions.find(item => item.catalogId === catalogId);
          if (installed) return { id: installed.id, kind: 'extension', reused: true };
        }
        if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw Error('请从本机拖入或选择文件。');
        if (/\.(?:html?|json)$/i.test(filename)) {
          const info = await files.lstat(filename);
          if (!info.isFile() || info.size > 16 * 1024 * 1024) throw Error('请选择 16 MB 以内的书签文件。');
          const links = parseBookmarks(await files.readFile(filename, 'utf8'));
          if (!links.length) throw Error('书签文件中没有可导入的网址。');
          const id = randomUUID();
          await store.update(draft => draft.collections.push({ id, name: path.basename(filename), links, profiles: [] }));
          return { id, kind: 'bookmarks' };
        }
        const id = randomUUID();
        const staging = path.join(root, id, 'staging');
        await files.mkdir(staging, { recursive: true });
        try {
          await unpack(filename, staging);
          const { directory, manifest } = await extensionManifest(staging);
          if (![2, 3].includes(manifest.manifest_version) || typeof manifest.name !== 'string' ||
              typeof manifest.version !== 'string') throw Error('扩展的 manifest.json 无效。');
          if (chromeStore) {
            // Preserve the authenticated CRX identity when Electron loads the archive unpacked.
            manifest.key = chromeStore.developerKey;
            await files.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
          }
          const item = { id, name: (catalogId && catalogName) || await extensionName(directory, manifest), version: manifest.version, profiles: [],
            compatibility: extensionCompatibility(manifest), extensionId: keyedExtensionId(manifest),
            ...(catalogId ? { catalogId } : {}),
            ...(chromeStore ? { chromeStoreId: chromeStore.id } : {}),
            popup: manifest.action?.default_popup || manifest.browser_action?.default_popup ||
              manifest.options_ui?.page || manifest.options_page || '' };
          await files.writeFile(path.join(directory, storagePage(item.id)), '<!doctype html><meta charset="utf-8">', { flag: 'wx' });
          await files.rename(directory, extensionPath(item));
          await files.rm(staging, { recursive: true, force: true });
          await store.update(draft => draft.extensions.push(item));
          return { id, kind: 'extension' };
        } catch (error) {
          await files.rm(path.join(root, id), { recursive: true, force: true });
          throw error;
        }
      });
    },
    removeExtension(id) {
      if (!isProfileId(id)) throw Error('请选择要卸载的扩展。');
      return serialize(async () => {
        const item = store.get().extensions.find(extension => extension.id === id);
        const staged = removalDirectory(id);
        if (!item) return { id, removed: false, ...(!await purgeRemoval(staged) && { cleanupPending: true }) };
        const directory = installDirectory(id);
        const installed = await packageDirectoryExists(directory);
        let stagedExists = await packageDirectoryExists(staged);
        if (installed && stagedExists) throw Error('扩展卸载目录冲突，请重启后重试。');
        const affectedProfiles = new Set([...item.profiles, ...(loadedProfiles.get(id) || [])]);
        const previous = [...affectedProfiles].filter(profileId => loaded(item, profileId));
        try {
          closeExtensionWindows(id);
          for (const profileId of previous) await unload(item, profileId);
          if (installed) {
            await files.rename(directory, staged);
            stagedExists = true;
          }
          await store.update(data => { data.extensions = data.extensions.filter(extension => extension.id !== id); });
        } catch (error) {
          if (stagedExists) await files.rename(staged, directory);
          await Promise.allSettled(previous.filter(isProfileOpen).map(profileId => load(item, profileId)));
          throw error;
        }
        configurations.delete(id);
        popupWindows.delete(id);
        loadedProfiles.delete(id);
        for (const profileId of affectedProfiles) loadFailures.delete(loadKey(item, profileId));
        return { id, removed: true, ...(!await purgeRemoval(staged) && { cleanupPending: true }) };
      });
    },
    detachExtension(id, profileId) {
      if (!isProfileId(id) || !isProfileId(profileId)) throw Error('请选择扩展和 Profile。');
      return serialize(async () => {
        const item = store.get().extensions.find(extension => extension.id === id);
        if (!item?.profiles.includes(profileId)) return { id, profileId, removed: false };
        const previous = loaded(item, profileId);
        const configuration = closeExtensionWindows(id, profileId);
        try {
          await unload(item, profileId);
          await store.update(data => {
            const entry = requireItem(data.extensions, id);
            entry.profiles = entry.profiles.filter(profile => profile !== profileId);
          });
        } catch (error) {
          if (previous && isProfileOpen(profileId)) await load(item, profileId).catch(() => {});
          throw error;
        }
        if (configuration) configurations.delete(id);
        return { id, profileId, removed: true };
      });
    },
    removeFromProfile({ id, profileId }) {
      return this.detachExtension(id, profileId);
    },
    apply({ id, kind, targets, source }) {
      return serialize(async () => {
        if (kind === 'bookmarks') {
          requireItem(store.get().collections, id);
          return { applied: targets, failures: [] };
        }
        const item = requireItem(store.get().extensions, id);
        if (source && !item.profiles.includes(source)) throw Error('请从已应用该扩展的 Profile 复制设置。');
        const result = { applied: [], failures: [] };
        let snapshot;
        if (source) {
          const captured = await storage(item, source);
          reportAreas(result, source, captured.issues);
          snapshot = settingsChanges({}, captured.values);
        }
        for (const target of targets) {
          try {
            await load(item, target);
            const changes = source ? (target !== source ? snapshot : undefined)
              : !item.profiles.includes(target) ? item.settingsTemplate : undefined;
            if (changes && Object.keys(changes).length) {
              const written = await storage(item, target, changes);
              if (!reportAreas(result, target, written.issues)) {
                if (item.profiles.includes(target)) result.applied.push(target);
                else unload(item, target);
                continue;
              }
            }
            result.applied.push(target);
          } catch (error) {
            if (!item.profiles.includes(target)) unload(item, target);
            else result.applied.push(target);
            result.failures.push({ profileId: target, error: error.message });
          } finally { unloadIfIdle(item, target); }
        }
        await store.update(data => { requireItem(data.extensions, id).profiles = result.applied; });
        for (const target of item.profiles) {
          if (targets.includes(target)) continue;
          if (closeExtensionWindows(id, target)) configurations.delete(id);
          await unload(item, target);
        }
        return result;
      });
    },
    inherit(source, target) {
      return serialize(async () => {
        for (const item of store.get().extensions.filter(entry => entry.profiles.includes(source))) {
          const captured = await storage(item, source);
          const outcome = { failures: [] };
          if (!reportAreas(outcome, source, captured.issues)) throw Error(outcome.failures[0].error);
          const snapshot = settingsChanges({}, captured.values);
          try {
            if (Object.keys(snapshot).length) {
              const written = await storage(item, target, snapshot);
              if (!reportAreas(outcome, target, written.issues)) throw Error(outcome.failures[0].error);
            } else await load(item, target);
            await store.update(data => requireItem(data.extensions, item.id).profiles.push(target));
          } catch (error) {
            unload(item, target);
            throw error;
          } finally { unloadIfIdle(item, target); }
        }
      });
    },
    extensionDirsForProfile(profileId) {
      return store.get().extensions
        .filter(item => item.profiles.includes(profileId))
        .map(item => path.resolve(extensionPath(item)));
    },
    batchAssign({ extensionIds = [], profileIds = [], syncFromProfileId = null } = {}) {
      return serialize(async () => {
        const summary = [];
        for (const extId of extensionIds) {
          const item = store.get().extensions.find(entry => entry.id === extId);
          if (!item) continue;
          const mergedTargets = [...new Set([...item.profiles, ...profileIds])];
          let snapshot;
          if (syncFromProfileId && item.profiles.includes(syncFromProfileId)) {
            const captured = await storage(item, syncFromProfileId).catch(() => null);
            if (captured?.values) snapshot = settingsChanges({}, captured.values);
          }
          const applied = [];
          const failures = [];
          for (const pid of mergedTargets) {
            try {
              await load(item, pid);
              if (snapshot && Object.keys(snapshot).length && pid !== syncFromProfileId) {
                await storage(item, pid, snapshot).catch(() => {});
              }
              applied.push(pid);
            } catch (error) {
              failures.push({ profileId: pid, error: error.message });
            }
          }
          await store.update(data => {
            const entry = data.extensions.find(e => e.id === extId);
            if (entry) entry.profiles = applied;
          });
          summary.push({ extensionId: extId, applied, failures });
        }
        return summary;
      });
    },
    active(profileId) {
      return activeItems(profileId).map(publicExtension);
    },
    extensionStatus(profileId) {
      const items = activeItems(profileId);
      if (!items.length) return [];
      if (chromeProvider) {
        const inst = chromeProvider.getInstance(profileId);
        return items.map(item => {
          const extId = inst?.loadedExtensions?.get(path.resolve(extensionPath(item)));
          return {
            id: item.id,
            name: item.name,
            version: item.version,
            loaded: Boolean(extId),
            worker: extId ? 'running' : 'idle',
            ...(loadFailures.has(loadKey(item, profileId)) && !extId && { loadError: true }),
            hasPopup: Boolean(item.popup),
            hasOptions: Boolean(item.popup),
          };
        });
      }
      const session = profileSession(profileId);
      const extensions = new Map(session.extensions.getAllExtensions().map(extension => [extension.path, extension]));
      let runningScopes;
      try {
        runningScopes = new Set(Object.values(session.serviceWorkers.getAllRunning()).map(worker => worker.scope));
      } catch { /* Electron can report loaded packages without background worker telemetry. */ }
      return items.map(item => {
        const extension = extensions.get(extensionPath(item));
        const manifest = extension?.manifest;
        let worker = 'none';
        if (manifest?.background?.service_worker) {
          if (!runningScopes) worker = 'unavailable';
          else worker = runningScopes.has(`chrome-extension://${extension.id}/`) ? 'running' : 'idle';
        }
        return { id: item.id, name: item.name, version: item.version, loaded: Boolean(extension), worker,
          ...(loadFailures.has(loadKey(item, profileId)) && !extension && { loadError: true }),
          ...(extension && workerFaults.get(session)?.has(extension.id) && { workerError: true }),
          hasPopup: Boolean(manifest?.action?.default_popup || manifest?.browser_action?.default_popup),
          hasOptions: Boolean(manifest?.options_ui?.page || manifest?.options_page) };
      });
    },
    activate(profileId) {
      if (activeItems(profileId).some(item => !loaded(item, profileId))) {
        return serialize(() => Promise.allSettled(activeItems(profileId).map(item => load(item, profileId))));
      }
    },
    deactivate(profileId) {
      for (const item of activeItems(profileId)) {
        if (configurations.get(item.id)?.sourceProfileId !== profileId) unload(item, profileId);
      }
    },
    removeProfile(profileId) {
      return serialize(async () => {
        this.deactivate(profileId);
        await store.update(data => {
          for (const item of data.extensions) item.profiles = item.profiles.filter(id => id !== profileId);
        });
      });
    },
    popup(id, profileId, createWindow) {
      return serialize(async () => {
        const item = requireItem(activeItems(profileId), id);
        if (!item.popup) throw Error('此扩展没有独立的设置页面。');
        const extension = await load(item, profileId);
        const url = settingsUrl(extension, item.popup);
        const window = createWindow(profileSession(profileId));
        const popups = popupWindows.get(id) || new Map();
        popups.set(window, profileId);
        popupWindows.set(id, popups);
        window.once('closed', () => {
          popups.delete(window);
          if (!popups.size) popupWindows.delete(id);
        });
        try { await window.loadURL(url); }
        catch (error) { if (!window.isDestroyed()) window.destroy(); throw error; }
      });
    },
    configure({ extensionId, profileId, debug }, onComplete) {
      return serialize(async () => {
        const item = requireItem(store.get().extensions, extensionId);
        const active = configurations.get(extensionId);
        if (active?.window && !active.window.isDestroyed()) {
          active.window.focus();
          if (debug === true) active.window.webContents.openDevTools({ mode: 'detach' });
          return { ...active.receipt, reused: true };
        }
        const sourceProfileId = profileId ?? item.profiles[0];
        if (!item.profiles.includes(sourceProfileId)) throw Error('请先把扩展应用到可用的 Profile。');
        const configurationId = randomUUID();
        const receipt = { configurationId, extensionId, sourceProfileId, configuring: true };
        const configuration = { sourceProfileId, receipt, window: undefined, pending: new Map() };
        configurations.set(extensionId, configuration);
        let window;
        try {
          configuration.previous = (await storage(item, sourceProfileId)).values;
          const extension = await load(item, sourceProfileId);
          const page = extension.manifest.options_ui?.page || extension.manifest.options_page || item.popup;
          const url = settingsUrl(extension, page);
          window = createSettingsWindow(profileSession(sourceProfileId), true);
          configuration.window = window;
          await window.loadURL(url);
        } catch (error) {
          configurations.delete(extensionId);
          if (window && !window.isDestroyed()) window.destroy();
          unloadIfIdle(item, sourceProfileId);
          throw error;
        }
        window.once('closed', () => {
          void serialize(async () => {
            if (configurations.get(extensionId) !== configuration) return;
            try {
              onComplete(await syncSettings(configuration));
            } finally {
              if (configurations.get(extensionId) === configuration) configurations.delete(extensionId);
              unloadIfIdle(item, sourceProfileId);
            }
          }).catch(() => {});
        });
        if (debug === true) window.webContents.openDevTools({ mode: 'detach' });
        return receipt;
      });
    },
    syncNow({ extensionId }) {
      return serialize(() => {
        const configuration = configurations.get(extensionId);
        if (!configuration?.window || configuration.window.isDestroyed()) throw Error('请先打开此扩展的设置窗口。');
        return syncSettings(configuration);
      });
    },
    bookmarks() {
      const { personal, collections } = store.get();
      const result = new Map();
      for (const { id, title, url } of personal) if (!result.has(url)) result.set(url, { id, title, url, personal: true });
      for (const item of collections) {
        for (const link of item.links) if (!result.has(link.url)) result.set(link.url, link);
      }
      return [...result.values()];
    },
    importBookmarks(name, links) {
      if (typeof name !== 'string' || !name.trim() || !Array.isArray(links)) throw Error('书签导入记录无效。');
      return serialize(async () => {
        const { personal, collections } = store.get();
        const seen = new Set(personal.map(item => item.url));
        for (const collection of collections) for (const item of collection.links) seen.add(item.url);
        const imported = [];
        for (const item of links) {
          if (imported.length >= BOOKMARK_LIMIT) break;
          const link = bookmark(item?.title || item?.name, item?.url);
          if (!link || seen.has(link.url)) continue;
          seen.add(link.url);
          imported.push(link);
        }
        if (imported.length) {
          await store.update(data => data.collections.push({ id: randomUUID(), name: name.trim().slice(0, 250), links: imported, profiles: [] }));
        }
        return { count: imported.length };
      });
    },
    addBookmark(title, url) {
      const link = bookmark(title, url);
      if (!link) throw Error('此页面无法加入书签。');
      return store.update(data => {
        if (!data.personal.some(item => item.url === link.url)) {
          data.personal.push({ ...link, id: randomUUID() });
        }
      });
    },
    removeBookmark(id) {
      return store.update(data => {
        const url = data.personal.find(item => item.id === id)?.url;
        if (url) data.personal = data.personal.filter(item => item.url !== url);
      });
    },
  };
}

module.exports = { openBrowserLibrary };
