'use strict';

const { randomUUID } = require('node:crypto');
const { copyFile, readFile, rename, unlink, writeFile } = require('node:fs/promises');

function isProfileId(value) {
  return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

async function writeJson(filename, data) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const backup = `${filename}.bak`;
  try {
    await writeFile(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    await copyFile(filename, backup).catch(() => {});
    await rename(temporary, filename);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function tryReadValidJson(filename, validate) {
  const parsed = JSON.parse(await readFile(filename, 'utf8'));
  if (!validate(parsed)) throw Error('本地资料格式无效。');
  return parsed;
}

async function openProfileData(filename, initial, validate) {
  let current;
  let pending = Promise.resolve();
  try {
    current = await tryReadValidJson(filename, validate);
  } catch (error) {
    if (error.code === 'ENOENT') {
      // Check if a .bak survives from an interrupted write
      try {
        current = await tryReadValidJson(`${filename}.bak`, validate);
        await writeJson(filename, current);
      } catch {
        current = initial();
        await writeJson(filename, current);
      }
    } else {
      // Main file corrupted (e.g., abrupt power loss): attempt transparent recovery from .bak (#24)
      try {
        current = await tryReadValidJson(`${filename}.bak`, validate);
        await writeJson(filename, current);
      } catch {
        throw error.message === '本地资料格式无效。' ? error : Error('无法读取本地资料。');
      }
    }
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

module.exports = { isProfileId, openProfileData, writeJson };
