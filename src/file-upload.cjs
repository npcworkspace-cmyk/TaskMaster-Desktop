'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB (zero-copy local path via CDP DOM.setFileInputFiles, #12)
const MAX_UPLOAD_PATH = 4096;

function uploadError(code, message) {
  return Object.assign(new Error(message), { code });
}

function localUploadPath(value) {
  if (typeof value !== 'string' || value.length > MAX_UPLOAD_PATH || !path.isAbsolute(value) ||
      /[\x00-\x1f\x7f]/.test(value) || /^[\\/]{2}/.test(value)) return false;
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) return false;
    return !value.slice(2).split(/[\\/]/).some(part =>
      /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\s|\.|$)/i.test(part));
  }
  return !/^\/(?:dev|proc|sys)(?:\/|$)/.test(path.normalize(value));
}

function validUploadPaths(files) {
  return Array.isArray(files) && files.length > 0 && files.length <= MAX_UPLOAD_FILES && files.every(localUploadPath);
}

async function uploadFiles(files) {
  if (!validUploadPaths(files)) {
    throw uploadError('invalid_upload', `Supply 1–${MAX_UPLOAD_FILES} absolute local file paths, up to ${MAX_UPLOAD_PATH} characters each.`);
  }
  const selected = [];
  const seen = new Set();
  let bytes = 0;
  for (const filename of files) {
    let resolved, details;
    try {
      resolved = await fs.realpath(filename);
      if (!localUploadPath(resolved)) throw Error('Not a local path');
      details = await fs.stat(resolved);
      if (!details.isFile()) throw Error('Not a regular file');
      await fs.access(resolved, constants.R_OK);
    } catch {
      throw uploadError('invalid_upload', 'Every path must identify a readable, regular local file.');
    }
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) throw uploadError('invalid_upload', 'Supply each local file only once.');
    seen.add(key);
    bytes += details.size;
    if (bytes > MAX_UPLOAD_BYTES) throw uploadError('upload_limit', 'Selected files must total no more than 1 GiB.');
    selected.push({ path: resolved, name: path.basename(resolved), bytes: details.size });
  }
  return selected;
}

module.exports = { MAX_UPLOAD_FILES, MAX_UPLOAD_BYTES, MAX_UPLOAD_PATH, validUploadPaths, uploadFiles };
