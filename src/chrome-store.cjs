'use strict';

const { createHash, createPublicKey, createVerify } = require('node:crypto');
const { mkdtemp, rmdir, unlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

const UPDATE_URL = 'https://clients2.google.com/service/update2/crx';
const EXTENSION_ID = /^[a-p]{32}$/;
const MAX_PACKAGE = 64 * 1024 * 1024;
const MAX_HEADER = 1024 * 1024;
const SIGNATURE_CONTEXT = Buffer.from('CRX3 SignedData\0', 'ascii');
// Chromium's production Chrome Web Store publisher SPKI digest. Never accept its test key.
// https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/crx_file/crx_verifier.cc
const PUBLISHER_HASH = '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';

function chromeStoreId(value) {
  if (typeof value !== 'string' || value.length > 2048) throw Error('请输入 Chrome 网上应用店的扩展链接或 ID。');
  const text = value.trim();
  if (EXTENSION_ID.test(text)) return text;
  const url = URL.parse(text);
  if (url?.protocol === 'https:' && !url.username && !url.password && !url.port) {
    const pathname = url.hostname === 'chromewebstore.google.com' ? url.pathname :
      url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore/') ? url.pathname.slice('/webstore'.length) : '';
    const id = pathname.match(/^\/detail\/(?:[^/]+\/)?([a-p]{32})\/?$/)?.[1];
    if (id) return id;
  }
  throw Error('请输入 Chrome 网上应用店的扩展链接或 ID。');
}

function protobufFields(bytes) {
  let offset = 0;
  const integer = () => {
    let value = 0;
    for (let place = 0; place < 5 && offset < bytes.length; place += 1) {
      const next = bytes[offset++];
      value += (next & 127) * 2 ** (place * 7);
      if (next < 128 && value <= 0xffffffff) return value;
    }
    throw Error('扩展包的 CRX3 签名头无效。');
  };
  const fields = new Map();
  for (let count = 0; offset < bytes.length; count += 1) {
    const tag = integer();
    const field = Math.floor(tag / 8);
    const length = integer();
    if (count >= 64 || !field || tag % 8 !== 2 || length > bytes.length - offset) {
      throw Error('扩展包的 CRX3 签名头无效。');
    }
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return fields;
}

function oneField(fields, number) {
  const values = fields.get(number);
  if (values?.length !== 1 || !values[0].length) throw Error('扩展包缺少唯一的 CRX3 签名字段。');
  return values[0];
}

function encodedId(value) {
  return value.toString('hex').replace(/[0-9a-f]/g, letter => String.fromCharCode(97 + parseInt(letter, 16)));
}

// CRX3 signs the exact protobuf bytes followed by the original ZIP archive.
// https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/crx3.proto
function verifyCrx3(packageBytes, expectedId, publisherHash = PUBLISHER_HASH) {
  if (!Buffer.isBuffer(packageBytes) || packageBytes.length < 16 || packageBytes.length > MAX_PACKAGE ||
      packageBytes.toString('ascii', 0, 4) !== 'Cr24' || packageBytes.readUInt32LE(4) !== 3) {
    throw Error('Chrome 网上应用店未返回可验证的 CRX3 安装包。');
  }
  const length = packageBytes.readUInt32LE(8);
  const start = 12 + length;
  if (!length || length > MAX_HEADER || start + 4 > packageBytes.length || packageBytes.readUInt32LE(start) !== 0x04034b50) {
    throw Error('扩展包的 CRX3 结构无效。');
  }
  const header = protobufFields(packageBytes.subarray(12, start));
  const signed = oneField(header, 10000);
  const id = oneField(protobufFields(signed), 1);
  if (id.length !== 16 || encodedId(id) !== expectedId) throw Error('Chrome 网上应用店返回的扩展 ID 与请求不符。');
  const archive = packageBytes.subarray(start);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(signed.length);
  const proofs = [[2, 'rsa'], [3, 'ec']].flatMap(([field, algorithm]) =>
    (header.get(field) || []).map(proof => ({ proof, algorithm })));
  if (!proofs.length || proofs.length > 8) throw Error('扩展包的 CRX3 签名数量无效。');
  let developerKey, published = false;
  for (const { proof, algorithm } of proofs) {
    const fields = protobufFields(proof);
    const spki = oneField(fields, 1);
    const signature = oneField(fields, 2);
    if (spki.length > 8192 || signature.length > 8192) throw Error('扩展包的 CRX3 签名超过大小上限。');
    const digest = createHash('sha256').update(spki).digest();
    try {
      const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== algorithm ||
          (algorithm === 'ec' && key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') ||
          !createVerify('sha256').update(SIGNATURE_CONTEXT).update(size).update(signed).update(archive).verify(key, signature)) {
        throw Error('Invalid proof');
      }
    } catch { throw Error('扩展包的 CRX3 签名验证失败。'); }
    if (digest.subarray(0, 16).equals(id)) developerKey = spki.toString('base64');
    if (digest.toString('hex') === publisherHash) published = true;
  }
  if (!developerKey || !published) throw Error('扩展包缺少有效的开发者或 Chrome 网上应用店签名。');
  return { archive, developerKey };
}

function allowedUrl(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    (url.origin + url.pathname === UPDATE_URL ||
      (url.hostname === 'clients2.googleusercontent.com' && url.pathname.startsWith('/crx/')));
}

async function downloadChromeExtension(id, chromeVersion, fetchAsset) {
  const url = new URL(UPDATE_URL);
  url.search = new URLSearchParams({ response: 'redirect', prodversion: chromeVersion, acceptformat: 'crx3', x: `id=${id}&uc` });
  const signal = AbortSignal.timeout(25_000);
  let current = url;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (!allowedUrl(current)) throw Error('扩展包的重定向不属于允许的 Chrome 官方下载地址。');
    let response;
    try { response = await fetchAsset(current.href, { redirect: 'manual', credentials: 'omit', signal }); }
    catch { throw Error('暂时无法连接 Chrome 网上应用店。'); }
    if (response.status === 200 && response.body) {
      if (Number(response.headers.get('content-length')) > MAX_PACKAGE) {
        await response.body.cancel().catch(() => {});
        throw Error('扩展包超过 64 MB 上限。');
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > MAX_PACKAGE) throw Error('扩展包超过 64 MB 上限。');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, bytes);
    }
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (response.status < 300 || response.status > 399 || !location) break;
    current = new URL(location, current);
  }
  throw Error('Chrome 网上应用店未提供此扩展的安装包。');
}

function createChromeStore(library, { chromeVersion = process.versions.chrome, fetchAsset = globalThis.fetch } = {}) {
  const downloading = new Map();
  return {
    async install({ source, value }) {
      if (source !== 'chrome') throw Error('请选择 Chrome 网上应用店。');
      const id = chromeStoreId(value);
      const catalogId = 'chrome:' + id;
      const installed = library.state().extensions.find(item => item.catalogId === catalogId);
      if (installed) return { id: installed.id, kind: 'extension', reused: true };
      if (downloading.has(id)) return downloading.get(id);
      const work = (async () => {
        const packageBytes = await downloadChromeExtension(id, chromeVersion, fetchAsset);
        const { archive, developerKey } = verifyCrx3(packageBytes, id);
        const directory = await mkdtemp(path.join(tmpdir(), 'taskmaster-chrome-store-'));
        const filename = path.join(directory, 'extension.zip');
        try {
          await writeFile(filename, archive, { flag: 'wx', mode: 0o600 });
          return await library.import(filename, { catalogId, chromeStore: { id, developerKey } });
        } finally {
          await unlink(filename).catch(() => {});
          await rmdir(directory).catch(() => {});
        }
      })().finally(() => downloading.delete(id));
      downloading.set(id, work);
      return work;
    },
  };
}

module.exports = { chromeStoreId, createChromeStore, verifyCrx3 };
