'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { access, readFile } = require('node:fs/promises');
const { test } = require('node:test');
const { createExtensionCatalog } = require('../src/extension-catalog.cjs');

const bytes = Buffer.from('curated extension fixture');
const entry = {
  id: 'fixture',
  name: 'Fixture',
  version: '1.0.0',
  description: 'Test package',
  sourceUrl: 'https://github.com/example/project/releases/tag/v1.0.0',
  packageUrl: 'https://github.com/example/project/releases/download/v1.0.0/extension.zip',
  bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
};

test('installs only verified pinned bytes via an official redirect and deduplicates requests', async () => {
  const extensions = [];
  const urls = [];
  const final = 'https://release-assets.githubusercontent.com/verified';
  let imported;
  const library = {
    state: () => ({ extensions }),
    async import(filename, metadata) {
      assert.deepEqual(metadata, { catalogId: 'fixture', catalogName: 'Fixture' });
      assert.deepEqual(await readFile(filename), bytes);
      imported = filename;
      extensions.push({ id: 'installed-id', ...metadata });
      return { id: 'installed-id', kind: 'extension' };
    },
  };
  const catalog = createExtensionCatalog(library, {
    catalog: [entry],
    fetchAsset: async (url, options) => {
      assert.equal(options.redirect, 'manual');
      urls.push(url);
      return url === entry.packageUrl ? Response.redirect(final) : new Response(bytes);
    },
  });
  assert.deepEqual(catalog.list(), { extensions: [{
    id: entry.id, name: entry.name, version: entry.version, description: entry.description, sourceUrl: entry.sourceUrl,
  }] });
  await assert.rejects(catalog.install('unlisted'), /目录/);
  const [first, concurrent] = await Promise.all([catalog.install(entry.id), catalog.install(entry.id)]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(urls, [entry.packageUrl, final]);
  await assert.rejects(access(imported), { code: 'ENOENT' });
  assert.deepEqual(await catalog.install(entry.id), { ...first, reused: true });
  assert.equal(urls.length, 2);
});

test('rejects unofficial redirects and changed, truncated, or oversized packages before import', async () => {
  const library = {
    state: () => ({ extensions: [] }),
    import() { assert.fail('Only packages matching the pinned checksum may be imported.'); },
  };
  for (const [response, pattern] of [
    [Response.redirect('https://github.com.untrusted.example/extension.zip'), /官方发布源/],
    [new Response(Buffer.alloc(bytes.length)), /校验失败/],
    [new Response(bytes.subarray(0, -1)), /校验失败/],
    [new Response(Buffer.alloc(bytes.length + 1)), /大小不符/],
  ]) {
    const catalog = createExtensionCatalog(library, { catalog: [entry], fetchAsset: async () => response });
    await assert.rejects(catalog.install(entry.id), pattern);
  }
});

const repository = 'https://github.com/example/project';
const asset = {
  id: 42, state: 'uploaded', name: 'extension.zip', size: bytes.length,
  digest: 'sha256:' + entry.sha256, browser_download_url: entry.packageUrl,
};

function releaseFixture(assets) {
  return Response.json({ tag_name: 'v1.0.0', draft: false, prerelease: false, assets });
}

test('resolves public GitHub release packages without downloading and pins the selected asset', async () => {
  const releases = [];
  const downloads = [];
  const extensions = [];
  const library = {
    state: () => ({ extensions }),
    async import(filename, metadata) {
      assert.deepEqual(await readFile(filename), bytes);
      assert.deepEqual(metadata, { catalogId: 'github:' + entry.sha256 });
      extensions.push({ id: 'installed-id', ...metadata, profiles: [] });
      return { id: 'installed-id', kind: 'extension' };
    },
  };
  const catalog = createExtensionCatalog(library, {
    catalog: [],
    fetchMetadata: async (url, options) => {
      releases.push(url);
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Accept, 'application/vnd.github+json');
      return releaseFixture([
        asset,
        { ...asset, id: 43, name: 'signed.crx', browser_download_url: entry.packageUrl.replace('extension.zip', 'signed.crx') },
        { ...asset, id: 48, digest: null },
        { ...asset, id: 49, size: 32 * 1024 * 1024 },
        { ...asset, id: 50, state: 'new' },
        { ...asset, id: 51, browser_download_url: 'https://git.example/extension.zip' },
        { ...asset, id: 52, browser_download_url: entry.packageUrl.replace('/v1.0.0/', '/v0.8.0/') },
        { ...asset, id: 53, name: 'file.tar.gz', browser_download_url: entry.packageUrl.replace('extension.zip', 'file.tar.gz') },
      ]);
    },
    fetchAsset: async url => { downloads.push(url); return new Response(bytes); },
  });
  for (const invalid of ['http://github.com/example/project', 'https://github.com.example/example/project',
    'https://github.com/example/project/actions/runs/1', 'https://who@github.com/example/project', 'file:///local.zip']) {
    await assert.rejects(catalog.resolveGitHub(invalid), /GitHub/);
  }
  const result = await catalog.resolveGitHub(repository);
  assert.deepEqual(result, { repository: 'example/project', tag: 'v1.0.0', sourceUrl: entry.sourceUrl, prerelease: false,
    assets: [{ id: 42, name: 'extension.zip', bytes: bytes.length }, { id: 43, name: 'signed.crx', bytes: bytes.length }] });
  assert.deepEqual(releases, ['https://api.github.com/repos/example/project/releases/latest']);
  assert.deepEqual(downloads, []);
  assert.deepEqual((await catalog.resolveGitHub(repository + '/releases/latest/download/extension.zip')).assets, [result.assets[0]]);
  assert.deepEqual((await catalog.resolveGitHub(entry.packageUrl)).assets, [result.assets[0]]);
  await assert.rejects(catalog.installGitHub(repository, 42), /具体 Release/);
  await assert.rejects(catalog.installGitHub(entry.packageUrl, 43), /不可用/);
  const imported = await catalog.installGitHub(result.sourceUrl, 42);
  assert.deepEqual(imported, { id: 'installed-id', kind: 'extension' });
  assert.deepEqual(await catalog.installGitHub(result.sourceUrl, 42), { ...imported, reused: true });
  assert.deepEqual((await catalog.resolveGitHub(entry.packageUrl)).assets[0], { ...result.assets[0], installedId: imported.id });
  assert.deepEqual(downloads, [entry.packageUrl]);
  assert.deepEqual(extensions[0].profiles, []);
});

test('reports ordinary GitHub API limits without downloading or importing an unverified package', async () => {
  const catalog = createExtensionCatalog({ state: () => ({ extensions: [] }), import: assert.fail }, {
    fetchMetadata: async () => new Response('rate limit', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    fetchAsset: assert.fail,
  });
  await assert.rejects(catalog.resolveGitHub(repository), /公开查询额度/);
});

test('falls back to official published digests and verifies exact package length when the API is rate limited', async () => {
  const hits = [];
  const digest = 'sha256:' + entry.sha256;
  const fragment = `<ul>
    <li><a href="/example/project/releases/download/v1.0.0/extension.zip">Extension</a>
      <clipboard-copy id="clipboard-button-${digest}" value="${digest}"></clipboard-copy></li>
    <li><a href="/different/project/releases/download/v1.0.0/decoy.zip">Decoy</a>
      <clipboard-copy id="clipboard-button-${digest}" value="${digest}"></clipboard-copy></li>
    <li><a href="/example/project/releases/download/v1.0.0/no-digest.zip">Missing digest</a></li>
   </ul>`;
  const catalog = createExtensionCatalog({
    state: () => ({ extensions: [] }),
    async import(filename) {
      assert.deepEqual(await readFile(filename), bytes);
      return { id: 'verified', kind: 'extension' };
    },
  }, {
    fetchMetadata: async url => {
      hits.push(url);
      if (url.startsWith('https://api.github.com/')) return new Response('', { status: 429 });
      if (url === repository + '/releases/latest') return Response.redirect(entry.sourceUrl);
      assert.equal(url, repository + '/releases/expanded_assets/v1.0.0');
      return new Response(fragment);
    },
    fetchAsset: async (url, { method }) => {
      hits.push(method + ' ' + url);
      assert.equal(url, entry.packageUrl);
      return method === 'HEAD' ? new Response(null, { headers: { 'content-length': String(bytes.length) } }) : new Response(bytes);
    },
  });
  const result = await catalog.resolveGitHub(repository);
  assert.deepEqual(result.assets.map(({ name, bytes: size }) => ({ name, size })), [{ name: 'extension.zip', size: bytes.length }]);
  assert.equal(result.sourceUrl, entry.sourceUrl);
  assert.equal(hits.at(-1), 'HEAD ' + entry.packageUrl);
  assert.deepEqual(await catalog.installGitHub(result.sourceUrl, result.assets[0].id), { id: 'verified', kind: 'extension' });
  assert.equal(hits.at(-1), 'GET ' + entry.packageUrl);
});

test('refreshes the project catalogue only when each pinned package matches its public GitHub release', async () => {
  const newBytes = Buffer.from('next version of extension');
  const newHash = createHash('sha256').update(newBytes).digest('hex');
  const candidate = {
    ...entry, version: '2.0.0', sourceUrl: entry.sourceUrl.replace('v1.0.0', 'v2.0.0'),
    packageUrl: entry.packageUrl.replace('v1.0.0', 'v2.0.0'), bytes: newBytes.length, sha256: newHash,
  };
  const fetchMetadata = async url => {
    assert.equal(url, 'https://api.github.com/repos/example/project/releases/tags/v2.0.0');
    return Response.json({ tag_name: 'v2.0.0', draft: false, assets: [{
      ...asset, size: newBytes.length, digest: 'sha256:' + newHash, browser_download_url: candidate.packageUrl,
    }] });
  };
  const library = {
    state: () => ({ extensions: [{ id: 'existing-release', catalogId: entry.id, profiles: ['profile-a'] }] }),
    async import(filename, metadata) {
      assert.deepEqual(metadata, { catalogId: entry.id + '@' + newHash, catalogName: entry.name });
      assert.deepEqual(await readFile(filename), newBytes);
      return { id: 'new-release', kind: 'extension' };
    },
  };
  let downloads = 0;
  let fetches = 0;
  const remote = pinned => async (url, options) => {
    assert.equal(url, 'https://raw.githubusercontent.com/npcworkspace-cmyk/TaskMaster-Desktop/main/catalog/extensions.json');
    assert.equal(options.redirect, 'error');
    fetches += 1;
    return Response.json({ version: 1, extensions: [pinned] });
  };
  const catalog = createExtensionCatalog(library, {
    catalog: [entry], fetchMetadata, fetchCatalog: remote(candidate),
    fetchAsset: async () => { downloads += 1; return new Response(newBytes); },
  });
  assert.equal(catalog.list().extensions[0].version, '1.0.0');
  assert.deepEqual(await Promise.all([catalog.refresh(), catalog.refresh()]), [true, true]);
  assert.equal(fetches, 1);
  assert.equal(downloads, 0);
  const [{ id, version }] = catalog.list().extensions;
  assert.equal(version, '2.0.0');
  assert.equal(id, entry.id + '@' + newHash);
  assert.deepEqual(await catalog.install(id), { id: 'new-release', kind: 'extension' });
  assert.equal(downloads, 1);
  assert.equal(await catalog.refresh(), false);
  assert.equal(fetches, 1);

  const mismatched = createExtensionCatalog(library, {
    catalog: [entry], fetchMetadata, fetchCatalog: remote({ ...candidate, sha256: entry.sha256 }), fetchAsset: assert.fail,
  });
  assert.equal(await mismatched.refresh(), false);
  assert.equal(mismatched.list().extensions[0].version, '1.0.0');
});
