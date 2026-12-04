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
        '<input name="attachments" type="file" multiple aria-label="Cross-site attachments"><button>Send attachments</button></form>' +
        '<button type="button" aria-controls="remote-hidden" onclick="document.getElementById(\'remote-hidden\').click()">Remote chooser</button>' +
        '<input id="remote-hidden" type="file" hidden multiple>');
      return;
    }
    response.end('<form action="/submit" method="post" enctype="multipart/form-data">' +
      '<input name="file" type="file" aria-label="Top file"><button>Send one file</button></form>' +
      '<input type="text" aria-label="Ordinary text"><input type="file" aria-label="Disabled upload" disabled>' +
      '<div><label for="visible-file">Visible labelled file</label><input type="file" id="visible-file"></div>' +
      '<div><label>Visible wrapped file<input type="file" id="wrapped-file"></label></div>' +
      '<div><label for="first-same">Same readable file</label><input type="file" id="first-same"></div>' +
      '<div><label for="second-same">Same readable file</label><input type="file" id="second-same"></div>' +
      '<input type="file" aria-label="Replaceable upload"><input type="file" aria-label="Processing upload" onchange="this.disabled=true">' +
      '<div role="presentation" tabindex="0" onclick="this.querySelector(\'input\').click()">' +
      '<input type="file" id="dropzone" hidden multiple><p>Drop or choose attachments</p></div>' +
      '<label for="linked-hidden">Pick linked file</label><input id="linked-hidden" type="file" hidden>' +
      '<button type="button" aria-controls="linked-hidden" onclick="document.getElementById(\'decoy\').click()">Wrong chooser</button>' +
      '<button type="button" aria-controls="linked-hidden">Missing chooser</button><input id="decoy" type="file" hidden>' +
      `<iframe title="Cross-site" src="http://localhost:${server.address().port}/frame"></iframe>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const view = new BrowserWindow({ show: false, width: 930, height: 690, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  const page = view.webContents;
  const browser = new BrowserEngine({ view: { webContents: page, getVisible: () => browser.presented }, id: 'upload-test' });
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
    const staleRevision = await select('Top file', filenames, undefined, 'previous-visit');
    assert.equal(staleRevision.code, 'stale_ref', JSON.stringify(staleRevision));
    assert.equal((await select('Top file', filenames)).code, 'upload_single_file');
    assert.equal((await select('Ordinary text', filenames.slice(0, 1))).code, 'invalid_upload_target');
    assert.equal((await select('Disabled upload', filenames.slice(0, 1))).code, 'not_actionable');
    const fileScene = await browser.observe({ scope: 'all', limit: 120 });
    for (const name of ['Visible labelled file', 'Visible wrapped file']) {
      const matching = fileScene.elements.filter(item => item.name === name);
      assert.equal(matching.length, 1, JSON.stringify(matching));
      assert.equal(matching[0].fileInput, true);
      assert.equal(matching[0].fileChooser, undefined);
    }
    const sameName = fileScene.elements.filter(item => item.name === 'Same readable file');
    assert.equal(sameName.length, 2, JSON.stringify(sameName));
    assert.notEqual(sameName[0].ref, sameName[1].ref);
    assert.equal((await select('Visible labelled file', filenames.slice(0, 1))).verified, true);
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

    browser.presented = true;
    const choose = async (name, files, frameId) => {
      const snapshot = await browser.observe({ scope: 'all', frameId });
      const control = snapshot.elements.find(item => item.name === name);
      assert.ok(control?.fileChooser, JSON.stringify(snapshot));
      return browser.act({ type: 'uploadChooser', ref: control.ref, revision: snapshot.revision, files, receiptOnly: true });
    };
    const paths = filenames.slice(0, 1);
    const listeners = page.debugger.listenerCount('message');
    const dropzone = await choose('Drop or choose attachments', filenames);
    assert.equal(dropzone.verified, true, JSON.stringify(dropzone));
    assert.deepEqual(dropzone.upload.files, multi.upload.files);
    const wrong = await choose('Wrong chooser', paths);
    assert.equal(wrong.code, 'file_chooser_mismatch', JSON.stringify(wrong));
    assert.equal(await page.executeJavaScript('document.querySelector("#decoy").files.length'), 0);
    assert.equal(await page.executeJavaScript('document.querySelector("#linked-hidden").files.length'), 0);
    const missing = await choose('Missing chooser', paths);
    assert.equal(missing.code, 'file_chooser_missing', JSON.stringify(missing));
    const label = await choose('Pick linked file', paths);
    assert.equal(label.verified, true, JSON.stringify(label));
    const crossChooser = await choose('Remote chooser', filenames, remote.frameId);
    assert.equal(crossChooser.verified, true, JSON.stringify(crossChooser));
    assert.equal(page.debugger.listenerCount('message'), listeners);
    assert.equal(submissions.length, 0);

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
      nativeLabelsDeduplicated: true, distinctSameNameFilesPreserved: true,
      ownedDropzone: true, nativeLabelChooser: true, crossFrameChooser: true, mismatchedChooserRejected: true, chooserTimeout: true,
      separatelySubmittedRealMultipart: true, chromium: process.versions.chrome }));
  } finally {
    view.destroy();
    server.close();
    await Promise.allSettled(filenames.map(filename => fs.unlink(filename)));
    await fs.rmdir(directory).catch(() => {});
  }
}

app.whenReady().then(run).then(() => app.quit(), error => { console.error(error); app.exit(1); });
