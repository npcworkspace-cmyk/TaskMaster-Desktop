'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const files = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { Parser } = require('htmlparser2');
const { fromBufferPromise, validateFileName } = require('yauzl');
const { isProfileId, openProfileData } = require('./profile-data.cjs');

const PACKAGE_LIMIT = 128 * 1024 * 1024;
const FILE_LIMIT = 5000;
const BOOKMARK_LIMIT = 10000;
const storagePage = id => 'taskmaster-settings-' + id + '.html';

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

async function openBrowserLibrary({ filename, root, profileSession, isProfileOpen, createSettingsWindow }) {
  await files.mkdir(root, { recursive: true });
  const store = await openProfileData(filename, () => ({ extensions: [], collections: [], personal: [] }), state =>
    ['extensions', 'collections', 'personal'].every(key => Array.isArray(state?.[key])) &&
    state.extensions.every(item => isProfileId(item.id) && Array.isArray(item.profiles)) &&
    state.collections.every(item => isProfileId(item.id) && Array.isArray(item.profiles) && Array.isArray(item.links)));
  const extensionPath = item => path.join(root, item.id, 'package');
  let pending = Promise.resolve();
  const serialize = change => {
    const result = pending.then(change);
    pending = result.catch(() => {});
    return result;
  };
  const loaded = (item, profileId) => profileSession(profileId).extensions.getAllExtensions()
    .find(extension => extension.path === extensionPath(item));
  async function load(item, profileId) {
    return loaded(item, profileId) || profileSession(profileId).extensions.loadExtension(extensionPath(item));
  }
  function unload(item, profileId) {
    const extension = loaded(item, profileId);
    if (extension) profileSession(profileId).extensions.removeExtension(extension.id);
  }
  async function storage(item, profileId, snapshot) {
    const extension = await load(item, profileId);
    const window = createSettingsWindow(profileSession(profileId));
    try {
      await window.loadURL(new URL(storagePage(item.id), extension.url).href);
      if (snapshot === undefined) {
        return await window.webContents.executeJavaScript(`(async () => ({
          chromeLocal: await globalThis.chrome?.storage?.local?.get(null) ?? {},
          chromeSync: await globalThis.chrome?.storage?.sync?.get(null) ?? {},
          local: Object.fromEntries(Object.entries(localStorage))
        }))()`);
      }
      await window.webContents.executeJavaScript(`(async (settings) => {
        if (Object.keys(settings.chromeLocal).length) await chrome.storage.local.set(settings.chromeLocal);
        if (Object.keys(settings.chromeSync).length) await chrome.storage.sync.set(settings.chromeSync);
        for (const [key, value] of Object.entries(settings.local)) localStorage.setItem(key, value);
      })(${JSON.stringify(snapshot)})`);
    } finally {
      window.destroy();
      if (!isProfileOpen(profileId)) unload(item, profileId);
    }
  }
  function state() {
    const { extensions, collections } = store.get();
    return { extensions: structuredClone(extensions), collections: collections.map(({ links, ...item }) =>
      ({ ...item, count: links.length })) };
  }
  const requireItem = (items, id) => {
    const item = items.find(entry => entry.id === id);
    if (!item) throw Error('找不到这项扩展或书签。');
    return item;
  };
  return {
    state,
    import(filename) {
      return serialize(async () => {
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
          const item = { id, name: manifest.name, version: manifest.version, profiles: [],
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
    apply({ id, kind, targets, source }) {
      return serialize(async () => {
        if (kind === 'bookmarks') {
          await store.update(data => { requireItem(data.collections, id).profiles = targets; });
          return { applied: targets, failures: [] };
        }
        const item = requireItem(store.get().extensions, id);
        if (source && !item.profiles.includes(source)) throw Error('请从已应用该扩展的 Profile 复制设置。');
        const snapshot = source ? await storage(item, source) : undefined;
        const applied = [], failures = [];
        for (const target of targets) {
          try {
            await load(item, target);
            if (snapshot && target !== source) await storage(item, target, snapshot);
            applied.push(target);
          } catch (error) {
            if (!item.profiles.includes(target)) unload(item, target);
            else applied.push(target);
            failures.push({ profileId: target, error: error.message });
          } finally { if (!isProfileOpen(target)) unload(item, target); }
        }
        await store.update(data => { requireItem(data.extensions, id).profiles = applied; });
        for (const target of item.profiles) if (!targets.includes(target)) unload(item, target);
        return { applied, failures };
      });
    },
    inherit(source, target) {
      return serialize(async () => {
        for (const item of store.get().extensions.filter(entry => entry.profiles.includes(source))) {
          const snapshot = await storage(item, source);
          try {
            await storage(item, target, snapshot);
            await store.update(data => requireItem(data.extensions, item.id).profiles.push(target));
          } catch (error) {
            unload(item, target);
            throw error;
          }
        }
        await store.update(data => {
          data.personal.push(...data.personal.filter(item => item.profileId === source)
            .map(item => ({ ...item, id: randomUUID(), profileId: target })));
          for (const item of data.collections) if (item.profiles.includes(source)) item.profiles.push(target);
        });
      });
    },
    active(profileId) {
      return store.get().extensions.filter(item => item.profiles.includes(profileId));
    },
    activate(profileId) {
      const missing = this.active(profileId).filter(item => !loaded(item, profileId));
      if (missing.length) return serialize(() => Promise.allSettled(missing.map(item => load(item, profileId))));
    },
    deactivate(profileId) {
      for (const item of this.active(profileId)) unload(item, profileId);
    },
    removeProfile(profileId) {
      return serialize(async () => {
        this.deactivate(profileId);
        await store.update(data => {
          data.personal = data.personal.filter(item => item.profileId !== profileId);
          for (const item of [...data.extensions, ...data.collections]) item.profiles = item.profiles.filter(id => id !== profileId);
        });
      });
    },
    async popup(id, profileId, createWindow) {
      const item = requireItem(this.active(profileId), id);
      if (!item.popup) throw Error('此扩展没有独立的设置页面。');
      const extension = await load(item, profileId);
      const url = new URL(item.popup, extension.url);
      if (url.protocol !== 'chrome-extension:' || url.hostname !== extension.id) throw Error('无效的扩展页面。');
      const window = createWindow(profileSession(profileId));
      try { await window.loadURL(url.href); }
      catch (error) { window.destroy(); throw error; }
    },
    bookmarks(profileId) {
      const { personal, collections } = store.get();
      const result = new Map(personal.filter(item => item.profileId === profileId).map(({ id, title, url }) =>
        [url, { id, title, url, personal: true }]));
      for (const item of collections) if (item.profiles.includes(profileId)) {
        for (const link of item.links) if (!result.has(link.url)) result.set(link.url, link);
      }
      return [...result.values()];
    },
    addBookmark(profileId, title, url) {
      const link = bookmark(title, url);
      if (!link) throw Error('此页面无法加入书签。');
      return store.update(data => {
        if (!data.personal.some(item => item.profileId === profileId && item.url === link.url)) {
          data.personal.push({ ...link, id: randomUUID(), profileId });
        }
      });
    },
    removeBookmark(profileId, id) {
      return store.update(data => {
        data.personal = data.personal.filter(item => item.id !== id || item.profileId !== profileId);
      });
    },
  };
}

module.exports = { openBrowserLibrary };
