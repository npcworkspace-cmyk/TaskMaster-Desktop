'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdtemp, rmdir, unlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const CATALOG = [{
  id: 'ublacklist',
  name: 'uBlacklist',
  version: '10.1.2',
  description: '按规则在 Google 搜索结果中隐藏指定网站。',
  sourceUrl: 'https://github.com/iorate/ublacklist/releases/tag/v10.1.2',
  packageUrl: 'https://github.com/iorate/ublacklist/releases/download/v10.1.2/chrome.zip',
  bytes: 2452848,
  sha256: '8b74f20d9fbb3662d3db0ded1e778b76d140409416019759ef005a2df8793c3d',
}];
const RELEASE_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const MAX_BYTES = 8 * 1024 * 1024;

async function releaseResponse(uri, fetchAsset, signal) {
  let url = new URL(uri);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (url.protocol !== 'https:' || !RELEASE_HOSTS.has(url.hostname) || url.username || url.password || url.port) {
      throw Error('插件下载地址不属于官方发布源。');
    }
    let response;
    try { response = await fetchAsset(url.href, { redirect: 'manual', signal }); }
    catch { throw Error('暂时无法连接插件的官方发布源，请重试。'); }
    if (response.ok && response.body) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (response.status < 300 || response.status > 399 || !location) break;
    url = new URL(location, url);
  }
  throw Error('插件官方安装包暂时无法下载。');
}

async function verifiedDownload(item, filename, fetchAsset) {
  const signal = AbortSignal.timeout(25_000);
  const response = await releaseResponse(item.packageUrl, fetchAsset, signal);
  const size = response.headers.get('content-length');
  const limit = Math.min(MAX_BYTES, item.bytes);
  if (size !== null && Number(size) > limit) {
    await response.body.cancel().catch(() => {});
    throw Error('插件安装包大小不符。');
  }
  const hash = createHash('sha256');
  let bytes = 0;
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) return callback(Error('插件安装包大小不符。'));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal });
  if (bytes !== item.bytes || hash.digest('hex') !== item.sha256) throw Error('插件安装包校验失败，请稍后重试。');
}

function createExtensionCatalog(library, { fetchAsset = globalThis.fetch, catalog = CATALOG } = {}) {
  const installing = new Map();
  return {
    list() {
      return { extensions: catalog.map(({ id, name, version, description, sourceUrl }) => ({
        id, name, version, description, sourceUrl,
      })) };
    },
    install(id) {
      const item = catalog.find(extension => extension.id === id);
      if (!item) return Promise.reject(Error('插件已从目录移除或不存在。'));
      const existing = library.state().extensions.find(extension => extension.catalogId === id);
      if (existing) return Promise.resolve({ id: existing.id, kind: 'extension', reused: true });
      if (installing.has(id)) return installing.get(id);
      const work = (async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-extension-'));
        const filename = path.join(directory, 'extension.zip');
        try {
          await verifiedDownload(item, filename, fetchAsset);
          return await library.import(filename, { catalogId: id, catalogName: item.name });
        } finally {
          await unlink(filename).catch(() => {});
          await rmdir(directory).catch(() => {});
        }
      })().finally(() => installing.delete(id));
      installing.set(id, work);
      return work;
    },
  };
}

module.exports = { createExtensionCatalog };
