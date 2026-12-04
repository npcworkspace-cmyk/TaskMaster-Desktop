'use strict';

const { randomUUID } = require('node:crypto');
const { isProfileId, openProfileData } = require('./profile-data.cjs');

function passwordOrigin(value) {
  if (typeof value !== 'string' || value.length > 4096) throw Error('请输入有效的网站地址。');
  let url;
  try { url = new URL(value); }
  catch { throw Error('请输入完整的 HTTP 或 HTTPS 网站地址。'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw Error('请输入有效的 HTTP 或 HTTPS 网站地址。');
  }
  return url.origin;
}

function metadata({ id, profileId, origin, username, updatedAt }) {
  return { id, profileId, origin, username, updatedAt };
}

function validRecords(records) {
  return Array.isArray(records) && records.every(record => isProfileId(record?.id) && isProfileId(record.profileId) &&
    typeof record.origin === 'string' && typeof record.username === 'string' &&
    typeof record.updatedAt === 'string' && typeof record.secret === 'string' && record.secret.length > 0 &&
    !Object.hasOwn(record, 'password')) && new Set(records.map(record => record.id)).size === records.length;
}

async function loadPasswordVault(filename, safeStorage) {
  const store = await openProfileData(filename, () => [], validRecords);
  const find = (records, profileId, id) => records.find(record => record.profileId === profileId && record.id === id);
  async function requireEncryption() {
    if (!await safeStorage.isAsyncEncryptionAvailable?.() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      throw Error('系统密码加密不可用。');
    }
  }
  return {
    list(profileId, origin) {
      const site = origin === undefined ? undefined : passwordOrigin(origin);
      return store.get().filter(record => record.profileId === profileId && (!site || record.origin === site)).map(metadata);
    },
    save({ profileId, id, origin, username = '', password }) {
      return store.update(async records => {
        if (!isProfileId(profileId)) throw Error('请选择一份浏览资料。');
        const site = passwordOrigin(origin);
        if (typeof username !== 'string' || username.length > 512 ||
            typeof password !== 'string' || !password || password.length > 4096) {
          throw Error('请输入有效的账号和密码。');
        }
        const duplicate = records.find(record => record.profileId === profileId &&
          record.origin === site && record.username === username);
        const existing = id === undefined ? duplicate : find(records, profileId, id);
        if (id !== undefined && !existing) throw Error('找不到这条密码。');
        if (duplicate && duplicate !== existing) throw Error('此网站和账号已有一条记录。');
        const record = { id: existing?.id || randomUUID(), profileId, origin: site, username, updatedAt: new Date().toISOString() };
        await requireEncryption();
        try {
          const protectedValue = await safeStorage.encryptStringAsync(JSON.stringify({ ...record, password }));
          record.secret = protectedValue.toString('base64');
        } catch {
          throw Error('无法加密这条密码。');
        }
        if (existing) records[records.indexOf(existing)] = record;
        else records.push(record);
        return metadata(record);
      });
    },
    async read(profileId, id, origin) {
      const site = origin === undefined ? undefined : passwordOrigin(origin);
      const record = find(store.get(), profileId, id);
      if (!record || (site && record.origin !== site)) return null;
      await requireEncryption();
      let decrypted;
      try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(record.secret, 'base64'));
        decrypted = JSON.parse(result);
      } catch {
        throw Error('无法解密这条密码。');
      }
      if (decrypted?.id !== record.id || decrypted.profileId !== record.profileId || decrypted.origin !== record.origin ||
          decrypted.username !== record.username || typeof decrypted.password !== 'string') {
        throw Error('密码记录与其网站或资料不匹配。');
      }
      // An edit or removal can commit while the operating system decrypts the original record.
      if (find(store.get(), profileId, id)?.secret !== record.secret) return null;
      return { ...metadata(record), password: decrypted.password };
    },
    remove(profileId, id) {
      return store.update(records => {
        const record = find(records, profileId, id);
        if (!record) return false;
        records.splice(records.indexOf(record), 1);
        return true;
      });
    },
    removeProfile(profileId) {
      return store.update(records => {
        for (let index = records.length - 1; index >= 0; index--) {
          if (records[index].profileId === profileId) records.splice(index, 1);
        }
      });
    }
  };
}

module.exports = { loadPasswordVault, passwordOrigin };
