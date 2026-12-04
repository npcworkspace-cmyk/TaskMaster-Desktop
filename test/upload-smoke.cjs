'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { BrowserEngine } = require('../src/browser.cjs');

if (!process.env.TASKMASTER_DATA_DIR) {
  console.error('Set TASKMASTER_DATA_DIR to an isolated test directory before running the upload smoke test.');
  process.exit(2);
}
app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('no-proxy-server');

async function run() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tm-upload-smoke-'));
  const filenames = ['input-one.txt', 'input-two.txt'].map(name => path.join(directory, name));
  await Promise.all(filenames.map((filename, i) => fs.writeFile(filename, `controlled fixture ${i + 1}`)));
  const submissions = [];
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST') {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        submissions.push({ type: request.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
        response.end('<p>Received files</p>');
      });
      return;
    }
    if (request.url === '/frame') {
      response.end('<form action="/submit-frame" method="post" enctype="multipart/form-data">' +
        '<input name="attachments" type="file" multiple aria-label="Cross-site attachments"><button>Send attachments</button></form>');
      return;
    }
    response.end('<form action="/submit" method="post" enctype="multipart/form-data">' +
      '<input name="file" type="file" aria-label="Top file"><button>Send one file</button></form>' +
      '<input type="text" aria-label="Ordinary text"><input type="file" aria-label="Disabled upload" disabled>' +
      '<input type="file" aria-label="Replaceable upload"><input type="file" aria-label="Processing upload" onchange="this.disabled=true">' +
      `<iframe title="Cross-site" src="http://localhost:${server.address().port}/frame"></iframe>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const view = new BrowserWindow({ show: false, width: 930, height: 690, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  const page = view.webContents;
  const browser = new BrowserEngine({ view: { webContents: page, getVisible: () => false }, id: 'upload-test' });
  browser.presented = false;
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    await page.loadURL(url);
    const select = async (name, files, frameId, revision) => {
      const snapshot = await browser.observe({ scope: 'all', frameId });
      const field = snapshot.elements.find(item => item.name === name);
      assert.ok(field, JSON.stringify(snapshot));
      return browser.act({ type: 'upload', ref: field.ref, revision: revision ?? snapshot.revision, files, receiptOnly: true });
    };
    assert.equal((await select('Top file', ['relative.txt'])).code, 'invalid_upload');
    assert.equal((await select('Top file', filenames, undefined, 'previous-visit')).code, 'stale_ref');
    assert.equal((await select('Top file', filenames)).code, 'upload_single_file');
    assert.equal((await select('Ordinary text', filenames.slice(0, 1))).code, 'invalid_upload_target');
    assert.equal((await select('Disabled upload', filenames.slice(0, 1))).code, 'not_actionable');
    const beforeReplacement = await browser.observe({ scope: 'all' });
    const replaced = beforeReplacement.elements.find(item => item.name === 'Replaceable upload');
    await page.executeJavaScript(`(() => {
      const input = document.querySelector('[aria-label="Replaceable upload"]');
      input.replaceWith(input.cloneNode());
    })()`);
    const stale = await browser.act({ type: 'upload', ref: replaced.ref, revision: beforeReplacement.revision, files: filenames.slice(0, 1) });
    assert.equal(stale.code, 'stale_ref', JSON.stringify(stale));
    assert.equal(await page.executeJavaScript(`document.querySelector('[aria-label="Replaceable upload"]').files.length`), 0);
    const processing = await select('Processing upload', filenames.slice(0, 1));
    assert.equal(processing.verified, true, JSON.stringify(processing));
    assert.equal(await page.executeJavaScript(`document.querySelector('[aria-label="Processing upload"]').disabled`), true);
    const selected = await select('Top file', filenames.slice(0, 1));
    assert.equal(selected.verified, true, JSON.stringify(selected));
    assert.deepEqual(selected.upload.files, [{ name: 'input-one.txt', bytes: 20 }]);
    const scene = await browser.observe({ scope: 'all' });
    const remote = scene.frames.find(frame => frame.crossProcess);
    assert.ok(remote, JSON.stringify(scene));
    const multi = await select('Cross-site attachments', filenames, remote.frameId);
    assert.equal(multi.verified, true, JSON.stringify(multi));
    assert.deepEqual(multi.upload.files, [{ name: 'input-one.txt', bytes: 20 }, { name: 'input-two.txt', bytes: 20 }]);
    assert.equal(submissions.length, 0, 'selection must not submit the form');

    const remoteFrame = page.mainFrame.frames.find(frame => frame.url.endsWith('/frame'));
    for (const frame of [remoteFrame, page.mainFrame]) {
      const delivered = await frame.executeJavaScript(`(async () => {
        const form = document.querySelector('form');
        return (await fetch(form.action, { method: 'POST', body: new FormData(form) })).ok;
      })()`);
      assert.equal(delivered, true);
    }
    assert.equal(submissions.length, 2);
    assert.ok(submissions.every(item => /^multipart\/form-data; boundary=/.test(item.type)));
    assert.match(submissions[0].body, /filename="input-one.txt"[\s\S]*controlled fixture 1[\s\S]*filename="input-two.txt"[\s\S]*controlled fixture 2/);
    assert.match(submissions[1].body, /filename="input-one.txt"[\s\S]*controlled fixture 1/);
    console.log(JSON.stringify({ topPage: true, oopif: true, multiFile: true, staleRef: true, rejectedOtherInputs: true,
      separatelySubmittedRealMultipart: true, chromium: process.versions.chrome }));
  } finally {
    view.destroy();
    server.close();
    await Promise.allSettled(filenames.map(filename => fs.unlink(filename)));
    await fs.rmdir(directory).catch(() => {});
  }
}

app.whenReady().then(run).then(() => app.quit(), error => { console.error(error); app.exit(1); });
