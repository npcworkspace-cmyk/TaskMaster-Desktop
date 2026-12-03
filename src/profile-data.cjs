'use strict';

const { randomUUID } = require('node:crypto');
const { readFile, rename, unlink, writeFile } = require('node:fs/promises');

function isProfileId(value) {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

async function writeJson(filename, data) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function openProfileData(filename, initial, validate) {
  let current;
  let pending = Promise.resolve();
  try {
    current = JSON.parse(await readFile(filename, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw Error('无法读取本地资料。');
    current = initial();
    await writeJson(filename, current);
  }
  if (!validate(current)) throw Error('本地资料格式无效。');
  return {
    get: () => current,
    update(change) {
      const operation = pending.then(async () => {
        const next = structuredClone(current);
        const result = await change(next);
        await writeJson(filename, next);
        current = next;
        return result;
      });
      pending = operation.catch(() => {});
      return operation;
    }
  };
}

module.exports = { isProfileId, openProfileData };
