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
