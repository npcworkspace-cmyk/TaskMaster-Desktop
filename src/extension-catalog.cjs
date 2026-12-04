'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdtemp, rmdir, unlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { Parser } = require('htmlparser2');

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
const RELEASE_HOSTS = new Set([
  'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com',
]);
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_RELEASE_METADATA_BYTES = 1024 * 1024;
const RELEASE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_RELEASE_CACHE_ENTRIES = 32;
const MAX_HTML_ASSETS = 12;
const CATALOG_URL = 'https://raw.githubusercontent.com/npcworkspace-cmyk/TaskMaster-Desktop/main/catalog/extensions.json';
const CATALOG_REFRESH_MS = 15 * 60 * 1000;
const MAX_CATALOG_ENTRIES = 10;

function validTag(tag) {
  return typeof tag === 'string' && tag.length > 0 && tag.length <= 180 &&
    !/[\u0000-\u0020\u007f\\?#]/u.test(tag) && tag.split('/').every(part => part && part !== '.' && part !== '..');
}

function encode(value) { return encodeURIComponent(value); }

function validAssetName(name) {
  return typeof name === 'string' && name.length <= 256 &&
    /\.(?:zip|crx)$/iu.test(name) && !/[/\\\u0000-\u001f\u007f]/u.test(name);
}

function gitHubReleaseReference(input) {
  const invalid = () => Error('请输入 GitHub 公开仓库、Release 标签页或其中的 ZIP/CRX 下载链接。');
  if (typeof input !== 'string' || input.length > 2048 || /[\\\u0000-\u001f\u007f]/u.test(input)) throw invalid();
  const url = URL.parse(input.trim());
  if (url?.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) throw invalid();
  let segments;
  try { segments = url.pathname.replace(/\/$/u, '').slice(1).split('/').map(decodeURIComponent); }
  catch { throw invalid(); }
  const [owner, repo, releases, route, ...rest] = segments;
  if (!/^[a-z\d][a-z\d-]{0,38}$/iu.test(owner) || !/^[a-z\d_.-]{1,100}$/iu.test(repo) ||
      repo === '.' || repo === '..') throw invalid();
  const repository = owner + '/' + repo;
  if (segments.length === 2 || (releases === 'releases' && (!route || (route === 'latest' && !rest.length)))) {
    return { repository };
  }
  if (releases !== 'releases') throw invalid();
  if (route === 'tag' && validTag(rest.join('/'))) return { repository, tag: rest.join('/') };
  if (route === 'latest' && rest.length === 2 && rest[0] === 'download' && validAssetName(rest[1])) {
    return { repository, name: rest[1] };
  }
  if (route === 'download' && rest.length >= 2) {
    const name = rest.at(-1);
    const tag = rest.slice(0, -1).join('/');
    if (validTag(tag) && validAssetName(name)) {
      return { repository, tag, name };
    }
  }
  throw invalid();
}

async function boundedBody(response, limit = MAX_RELEASE_METADATA_BYTES) {
  const parts = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > limit) throw Error('GitHub 发布信息超过大小上限。');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

function publishedAsset(reference, url, sha256) {
  let parsed;
  try { parsed = gitHubReleaseReference(url); }
  catch { return undefined; }
  const { repository, tag } = reference;
  if (parsed.repository.toLowerCase() !== repository.toLowerCase() || parsed.tag !== tag || !parsed.name) return undefined;
  return { name: parsed.name, sha256, packageUrl: 'https://github.com/' + repository + '/releases/download/' +
    encode(tag) + '/' + encode(parsed.name) };
}

function htmlAssetId(asset) {
  const key = asset.packageUrl.toLowerCase().slice(0, asset.packageUrl.indexOf('/releases/download/')) + '/' + asset.name + '/' + asset.sha256;
  return 2 ** 52 + createHash('sha256').update(key).digest().readUIntBE(0, 6);
}

function publishedAssetsFromHtml(reference, html) {
  const list = [];
  const items = [];
  const parser = new Parser({
    onopentag(tag, attrs) {
      if (tag === 'li') items.push({ links: [], hashes: [] });
      const current = items.at(-1);
      if (!current) return;
      if (tag === 'a' && typeof attrs.href === 'string' && attrs.href.startsWith('/')) {
        current.links.push('https://github.com' + attrs.href);
      }
      if (tag === 'clipboard-copy' && attrs.id === 'clipboard-button-' + attrs.value) {
        const hash = /^sha256:([a-f\d]{64})$/iu.exec(attrs.value)?.[1]?.toLowerCase();
        if (hash) current.hashes.push(hash);
      }
    },
    onclosetag(tag) {
      if (tag !== 'li') return;
      const current = items.pop();
      if (current?.links.length !== 1 || current.hashes.length !== 1) return;
      const asset = publishedAsset(reference, current.links[0], current.hashes[0]);
      if (asset) list.push(asset);
    },
  });
  parser.end(html);
  return list;
}

async function readPublishedRelease(reference, fetchMetadata, fetchAsset) {
  const { repository, name } = reference;
  const signal = AbortSignal.timeout(12_000);
  const root = 'https://github.com/' + repository + '/releases/';
  let { tag } = reference;
  if (!tag) {
    const response = await fetchMetadata(root + 'latest', { method: 'HEAD', redirect: 'manual', signal });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || !location) throw Error('找不到此仓库最新的公开 Release。');
    const linked = gitHubReleaseReference(new URL(location, root).href);
    if (linked.repository.toLowerCase() !== repository.toLowerCase() || !linked.tag || linked.name) {
      throw Error('GitHub 最新发布的链接与此仓库不符。');
    }
    tag = linked.tag;
  }
  const response = await fetchMetadata(root + 'expanded_assets/' + encode(tag), { redirect: 'error', signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw Error('GitHub 公开查询额度暂时用完，请稍后重试或下载后导入。');
  }
  const candidates = publishedAssetsFromHtml({ repository, tag }, await boundedBody(response));
  const preferred = name && candidates.find(asset => asset.name === name);
  const selected = preferred ? [preferred, ...candidates.filter(asset => asset !== preferred)] : candidates;
  const sizes = await Promise.allSettled(selected.slice(0, MAX_HTML_ASSETS).map(async asset => {
    const headers = (await releaseResponse(asset.packageUrl, fetchAsset, signal, 'HEAD')).headers;
    const length = headers.get('content-length');
    const bytes = /^\d+$/u.test(length || '') ? Number(length) : 0;
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES) return undefined;
    return { ...asset, id: htmlAssetId(asset), bytes };
  }));
  return { repository, tag, sourceUrl: root + 'tag/' + encode(tag), prerelease: reference.tag ? null : false,
    assets: sizes.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []) };
}

async function readGitHubRelease(reference, fetchMetadata, fetchAsset) {
  const { repository, tag } = reference;
  const api = 'https://api.github.com/repos/' + repository + '/releases/' + (tag ? 'tags/' + encode(tag) : 'latest');
  const signal = AbortSignal.timeout(12_000);
  let response;
  try {
    response = await fetchMetadata(api, { redirect: 'error', signal, headers: {
      Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
    } });
  } catch { throw Error('暂时无法查询 GitHub 官方发布，请重试。'); }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) throw Error('找不到此公开 GitHub Release。');
    if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
      try { return await readPublishedRelease(reference, fetchMetadata, fetchAsset); }
      catch { throw Error('GitHub 公开查询额度暂时用完。可稍后重试，或从 Release 下载插件包后导入。'); }
    }
    throw Error('GitHub 暂时无法返回此 Release。');
  }
  const body = await boundedBody(response);
  let release;
  try { release = JSON.parse(body); }
  catch { throw Error('无法读取此 GitHub Release 的官方元数据。'); }
  const releaseTag = release?.tag_name;
  if (!validTag(releaseTag) || (tag && releaseTag !== tag) || release.draft !== false || !Array.isArray(release.assets)) {
    throw Error('未能核对公开 GitHub Release 的标签。');
  }
  const sourceUrl = 'https://github.com/' + repository + '/releases/tag/' + encode(releaseTag);
  const assets = [];
  for (const asset of release.assets) {
    if (!asset || asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
        !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_BYTES || typeof asset.name !== 'string') continue;
    const sha256 = typeof asset.digest === 'string' && /^sha256:([a-f\d]{64})$/iu.exec(asset.digest)?.[1]?.toLowerCase();
    if (!sha256) continue;
    const published = publishedAsset({ repository, tag: releaseTag }, asset.browser_download_url, sha256);
    if (published?.name === asset.name) assets.push({ id: asset.id, bytes: asset.size, ...published });
  }
  return { repository, tag: releaseTag, sourceUrl, prerelease: release.prerelease === true, assets };
}

async function releaseResponse(uri, fetchAsset, signal, method = 'GET') {
  let url = new URL(uri);
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (url.protocol !== 'https:' || !RELEASE_HOSTS.has(url.hostname) || url.username || url.password || url.port) {
      throw Error('插件下载地址不属于官方发布源。');
    }
    let response;
    try { response = await fetchAsset(url.href, { redirect: 'manual', signal, method }); }
    catch { throw Error('暂时无法连接插件的官方发布源，请重试。'); }
    if (response.ok && (response.body || method === 'HEAD')) return response;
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

function createExtensionCatalog(library, {
  fetchAsset = globalThis.fetch, fetchMetadata = globalThis.fetch, fetchCatalog = globalThis.fetch, catalog = CATALOG,
} = {}) {
  const installing = new Map();
  const releases = new Map();
  const installed = id => library.state().extensions.find(extension => extension.catalogId === id);
  let entries = catalog, refreshing, nextRefresh = 0;

  function installPackage(item, id, catalogName) {
    const previous = installed(id);
    if (previous) return Promise.resolve({ id: previous.id, kind: 'extension', reused: true });
    if (installing.has(id)) return installing.get(id);
    const work = (async () => {
      const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-extension-'));
      const filename = path.join(directory, 'extension.zip');
      try {
        await verifiedDownload(item, filename, fetchAsset);
        return await library.import(filename, { catalogId: id, ...(catalogName && { catalogName }) });
      } finally {
        await unlink(filename).catch(() => {});
        await rmdir(directory).catch(() => {});
      }
    })().finally(() => installing.delete(id));
    installing.set(id, work);
    return work;
  }

  async function matchingRelease(url) {
    const reference = gitHubReleaseReference(url);
    const { repository, tag, name } = reference;
    const key = JSON.stringify([repository.toLowerCase(), tag]);
    let cached = releases.get(key);
    if (!cached || cached.expires <= Date.now()) {
      const work = readGitHubRelease(reference, fetchMetadata, fetchAsset);
      cached = { work, expires: Date.now() + RELEASE_CACHE_TTL_MS };
      releases.set(key, cached);
      if (releases.size > MAX_RELEASE_CACHE_ENTRIES) releases.delete(releases.keys().next().value);
      try {
        const exact = await work;
        const exactKey = JSON.stringify([repository.toLowerCase(), exact.tag]);
        if (releases.size < MAX_RELEASE_CACHE_ENTRIES && !releases.has(exactKey)) releases.set(exactKey, cached);
      } catch (error) {
        if (releases.get(key) === cached) releases.delete(key);
        throw error;
      }
    }
    const release = await cached.work;
    return name ? { ...release, assets: release.assets.filter(asset => asset.name === name) } : release;
  }

  function catalogEntryFor(asset) {
    const matches = entry => entry.sha256 === asset.sha256 && entry.bytes === asset.bytes;
    return entries.find(matches) || catalog.find(matches);
  }

  function refresh() {
    if (refreshing) return refreshing;
    if (nextRefresh > Date.now()) return Promise.resolve(false);
    nextRefresh = Date.now() + CATALOG_REFRESH_MS;
    refreshing = (async () => {
      const response = await fetchCatalog(CATALOG_URL, { redirect: 'error', signal: AbortSignal.timeout(2500) });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        return false;
      }
      const manifest = JSON.parse(await boundedBody(response, 32 * 1024));
      if (manifest?.version !== 1 || !Array.isArray(manifest.extensions) || !manifest.extensions.length ||
          manifest.extensions.length > MAX_CATALOG_ENTRIES) return false;
      const labels = new Set();
      const verified = await Promise.all(manifest.extensions.map(async item => {
        const { id, name, version, description, sourceUrl, packageUrl, bytes, sha256 } = item ?? {};
        const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;
        if (!text(id, 40) || !/^[a-z][a-z\d-]+$/u.test(id) || labels.has(id) || !text(name, 100) ||
            !text(version, 64) || !text(description, 220) || !Number.isSafeInteger(bytes) ||
            bytes < 1 || bytes > MAX_BYTES || typeof sha256 !== 'string' || !/^[a-f\d]{64}$/u.test(sha256)) return undefined;
        labels.add(id);
        const source = gitHubReleaseReference(sourceUrl);
        const selected = gitHubReleaseReference(packageUrl);
        if (!source.tag || source.name || !selected.name || source.tag !== selected.tag ||
            source.repository.toLowerCase() !== selected.repository.toLowerCase()) return undefined;
        const result = await matchingRelease(packageUrl);
        const asset = result.assets.find(candidate => candidate.name === selected.name && candidate.bytes === bytes && candidate.sha256 === sha256);
        if (!asset) return undefined;
        const pinned = catalog.find(entry => entry.id === id && entry.sha256 === sha256 && entry.bytes === bytes);
        return { id: pinned?.id || id + '@' + sha256, name, version, description,
          sourceUrl: result.sourceUrl, packageUrl: asset.packageUrl, bytes, sha256 };
      }));
      if (verified.some(item => !item)) return false;
      const changed = JSON.stringify(entries) !== JSON.stringify(verified);
      entries = verified;
      return changed;
    })().catch(() => false).finally(() => { refreshing = undefined; });
    return refreshing;
  }

  return {
    refresh,
    list() {
      return { extensions: entries.map(({ id, name, version, description, sourceUrl }) => ({
        id, name, version, description, sourceUrl,
      })) };
    },
    install(id) {
      const item = entries.find(extension => extension.id === id) || catalog.find(extension => extension.id === id);
      if (!item) return Promise.reject(Error('插件已从目录移除或不存在。'));
      return installPackage(item, id, item.name);
    },
    async resolveGitHub(url) {
      const { assets, ...release } = await matchingRelease(url);
      return { ...release, assets: assets.map(asset => {
        const { id, name, bytes } = asset;
        const previous = installed(catalogEntryFor(asset)?.id || 'github:' + asset.sha256);
        return { id, name, bytes, ...(previous && { installedId: previous.id }) };
      }) };
    },
    async installGitHub(url, assetId) {
      const pinned = gitHubReleaseReference(url);
      if (!pinned.tag || !Number.isSafeInteger(assetId) || assetId <= 0) throw Error('请先选择一个具体 Release 安装包。');
      const release = await matchingRelease(url);
      const asset = release.assets.find(item => item.id === assetId || htmlAssetId(item) === assetId);
      if (!asset) throw Error('此安装包已不可用或缺少校验信息，请重新查询 Release。');
      const known = catalogEntryFor(asset);
      return installPackage(asset, known?.id || 'github:' + asset.sha256, known?.name);
    },
  };
}

module.exports = { createExtensionCatalog };
