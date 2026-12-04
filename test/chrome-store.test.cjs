'use strict';

const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { test } = require('node:test');
const { chromeStoreId, createChromeStore, verifyCrx3 } = require('../src/chrome-store.cjs');

const storeId = 'ddkjiahejlhfcafbddmgiahcphecmpfh';
const chromeVersion = '156.0.8078.109';
const emptyLibrary = () => ({
  state: () => ({ extensions: [] }),
  import: () => assert.fail('unverified bytes should never reach the extension library'),
});

function fixture() {
  const developer = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publisher = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = key => key.publicKey.export({ format: 'der', type: 'spki' });
  const hash = key => createHash('sha256').update(spki(key)).digest();
  const integer = value => {
    const bytes = [];
    for (; value >= 128; value >>>= 7) bytes.push((value & 127) + 128);
    return Buffer.from([...bytes, value]);
  };
  const field = (number, bytes) => Buffer.concat([integer(8 * number + 2), integer(bytes.length), bytes]);
  const id = hash(developer).subarray(0, 16);
  const expectedId = id.toString('hex').replace(/[0-9a-f]/g, letter => String.fromCharCode(97 + parseInt(letter, 16)));
  const signed = field(1, id);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(signed.length);
  const archive = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('signature verification fixture')]);
  const payload = Buffer.concat([Buffer.from('CRX3 SignedData\0'), size, signed, archive]);
  const proof = (key, type) => field(type, Buffer.concat([field(1, spki(key)), field(2, sign('sha256', payload, key.privateKey))]));
  const wrap = proofs => {
    const header = Buffer.concat([...proofs, field(10000, signed)]);
    const publicPrefix = Buffer.alloc(12);
    publicPrefix.write('Cr24', 0);
    publicPrefix.writeUInt32LE(3, 4);
    publicPrefix.writeUInt32LE(header.length, 8);
    return Buffer.concat([publicPrefix, header, archive]);
  };
  return { expectedId, developer: spki(developer).toString('base64'), publisherHash: hash(publisher).toString('hex'),
    archive, package: wrap([proof(developer, 2), proof(publisher, 3)]), noPublisher: wrap([proof(developer, 2)]),
    noDeveloper: wrap([proof(publisher, 3)]) };
}

test('accepts exact Chrome listing hosts and 32-character Chrome extension IDs', () => {
  for (const entry of [storeId, `https://chromewebstore.google.com/detail/uBlock-Origin-Lite/${storeId}?hl=zh-CN`,
    `https://chrome.google.com/webstore/detail/${storeId}`]) assert.equal(chromeStoreId(entry), storeId);
  for (const entry of [`https://chromewebstore.google.com.evil.test/detail/${storeId}`, `https://evil.test/detail/${storeId}`,
    `https://store@chromewebstore.google.com/detail/${storeId}`, `https://chromewebstore.google.com:18080/detail/${storeId}`,
    `http://chromewebstore.google.com/detail/${storeId}`, `https://chromewebstore.google.com/search/${storeId}`,
    `https://chromewebstore.google.com/detail/${storeId}/other`, '0'.repeat(32)]) assert.throws(() => chromeStoreId(entry));
});

test('requires the exact ID, developer proof and pinned publisher proof before accepting archive bytes', () => {
  const sample = fixture();
  assert.deepEqual(verifyCrx3(sample.package, sample.expectedId, sample.publisherHash), { archive: sample.archive, developerKey: sample.developer });
  assert.throws(() => verifyCrx3(sample.package, sample.expectedId), /Chrome 网上应用店签名/);
  assert.throws(() => verifyCrx3(sample.package, storeId, sample.publisherHash), /扩展 ID 与请求不符/);
  assert.throws(() => verifyCrx3(sample.noPublisher, sample.expectedId, sample.publisherHash), /Chrome 网上应用店签名/);
  assert.throws(() => verifyCrx3(sample.noDeveloper, sample.expectedId, sample.publisherHash), /开发者/);
  const damaged = Buffer.from(sample.package);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => verifyCrx3(damaged, sample.expectedId, sample.publisherHash), /签名验证失败/);
  const oversizedHeader = Buffer.from(sample.package);
  oversizedHeader.writeUInt32LE(0xffffffff, 8);
  assert.throws(() => verifyCrx3(oversizedHeader, sample.expectedId, sample.publisherHash), /结构无效/);
});

test('uses the official update route, blocks unsafe redirects and omits cookies', async () => {
  for (const target of ['http://clients2.googleusercontent.com/crx/fake', 'https://clients2.googleusercontent.com.evil.test/crx/fake',
    'https://clients2.googleusercontent.com/other', 'https://user@clients2.googleusercontent.com/crx/fake']) {
    let calls = 0;
    const store = createChromeStore(emptyLibrary(), { chromeVersion, fetchAsset: async (request, options) => {
      calls++;
      const first = new URL(request);
      assert.equal(first.origin + first.pathname, 'https://clients2.google.com/service/update2/crx');
      assert.equal(first.searchParams.get('x'), `id=${storeId}&uc`);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: target } });
    } });
    await assert.rejects(store.install({ source: 'chrome', value: storeId }), /重定向/);
    assert.equal(calls, 1);
  }
});

test('does not install oversized downloads, unsupported sources, or unsigned ZIPs', async () => {
  const tooLarge = createChromeStore(emptyLibrary(), { chromeVersion, fetchAsset: async () => new Response('large', {
    headers: { 'content-length': String(64 * 1024 * 1024 + 1) },
  }) });
  await assert.rejects(tooLarge.install({ source: 'chrome', value: storeId }), /64 MB/);
  await assert.rejects(tooLarge.install({ source: 'edge', value: storeId }), /请选择 Chrome/);
  const unsigned = createChromeStore(emptyLibrary(), { chromeVersion, fetchAsset: async () => new Response('unsigned') });
  await assert.rejects(unsigned.install({ source: 'chrome', value: storeId }), /CRX3/);
});

test('reuses an imported store record without requesting or activating it', async () => {
  const extension = { id: 'local-record', catalogId: 'chrome:' + storeId, profiles: [] };
  const store = createChromeStore({ ...emptyLibrary(), state: () => ({ extensions: [extension] }) },
    { chromeVersion, fetchAsset: async () => assert.fail('known extension should not download') });
  assert.deepEqual(await store.install({ source: 'chrome', value: storeId }), { id: 'local-record', kind: 'extension', reused: true });
});
