'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

async function removeManagedFile(parent, name) {
  try {
    if (await fs.realpath(parent) !== parent) return false;
    const target = path.join(parent, name);
    if (!(await fs.lstat(target)).isFile()) return false;
    await fs.unlink(target);
    return true;
  } catch (error) {
    if (['ENOENT', 'EBUSY', 'EPERM'].includes(error.code)) return false;
    throw error;
  }
}

module.exports = { removeManagedFile };
