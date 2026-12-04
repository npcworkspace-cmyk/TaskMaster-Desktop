'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES, validUploadPaths, uploadFiles } = require('../src/file-upload.cjs');

test('file upload accepts only explicit local paths and a short nonempty list', () => {
  const filename = path.join(os.tmpdir(), 'qa file.txt');
  for (const files of [[], [''], ['relative.txt'], ['file:///tmp/local.txt'], ['\\\\server\\share\\remote.txt'],
    ['\\\\.\\pipe\\name'], [filename + '\\0\u0000'], Array(MAX_UPLOAD_FILES + 1).fill(filename)]) {
    assert.equal(validUploadPaths(files), false, JSON.stringify(files));
  }
  if (process.platform === 'win32') {
    for (const input of ['C:\\NUL.txt', 'C:\\a\\document.txt:stream', 'C:drive-relative.txt']) {
      assert.equal(validUploadPaths([input]), false, input);
    }
  } else {
    assert.equal(validUploadPaths(['/dev/null']), false);
    assert.equal(validUploadPaths(['/proc/self/maps']), false);
  }
  assert.equal(validUploadPaths([filename]), true);
});

test('file upload checks readable regular files without echoing invalid paths', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-upload-unit-'));
  try {
    const filename = path.join(directory, 'qa 文件.txt');
    await fs.writeFile(filename, 'hello');
    assert.deepEqual(await uploadFiles([filename]), [{ path: await fs.realpath(filename), name: 'qa 文件.txt', bytes: 5 }]);
    await assert.rejects(uploadFiles([directory]), { code: 'invalid_upload' });
    await assert.rejects(uploadFiles([path.join(directory, 'missing.txt')]), error =>
      error.code === 'invalid_upload' && !error.message.includes(directory));
    await assert.rejects(uploadFiles([filename, filename]), { code: 'invalid_upload' });
    await fs.truncate(filename, MAX_UPLOAD_BYTES + 1);
    await assert.rejects(uploadFiles([filename]), { code: 'upload_limit' });
  } finally {
    await fs.unlink(path.join(directory, 'qa 文件.txt')).catch(() => {});
    await fs.rmdir(directory);
  }
});
