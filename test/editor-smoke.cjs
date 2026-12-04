'use strict';

const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');
const { BrowserEngine } = require('../src/browser.cjs');

if (!process.env.TASKMASTER_DATA_DIR) {
  console.error('Set TASKMASTER_DATA_DIR to an isolated test directory before running the editor smoke test.');
  process.exit(2);
}
app.setPath('userData', process.env.TASKMASTER_DATA_DIR);

const fixture = `<!doctype html><meta charset="utf-8"><title>Rich editor targets</title>
  <style>section { border: 1px solid #ccc; padding: 10px; } [contenteditable] { min-height: 30px; white-space: pre-wrap; }
    .monaco-editor { position: relative; min-height: 60px; } .inputarea { position: absolute; width: 0; height: 0; padding: 0; border: 0; opacity: 0; }</style>
  <main><section aria-label="Discussion reply">
    <div id="reply" class="ProseMirror" contenteditable="true" aria-label="Your reply"><p>Existing reply</p><p>Replace this too</p>
      <span tabindex="0">Nested editable by inheritance</span></div>
    <div id="off" contenteditable="false" tabindex="0" aria-label="Read-only decoy">Leave unchanged</div>
    <div id="hidden" contenteditable="true" aria-label="Hidden draft" hidden>Do not expose</div>
  </section><section aria-label="Notes"><p id="plain" contenteditable="plaintext-only">Original note</p></section>
  <section aria-label="Code workspace"><div class="monaco-editor"><textarea class="inputarea" aria-label="Code prototype"></textarea>
    <pre id="code"></pre></div><input id="outside" aria-label="Ordinary decoy" value="leave me"></section>
  </main>
  <script>
  const surface = document.querySelector('.monaco-editor');
  const proxy = surface.querySelector('textarea');
  const display = document.querySelector('#code');
  window.codeState = { text: 'prior code', selected: false, trusted: true, outside: false, refuse: false };
  display.textContent = codeState.text;
  const model = {
    getValue: () => codeState.text,
    getFullModelRange: () => ({ equalsRange: range => range === 'selected' }),
  };
  const editor = { getDomNode: () => surface, getModel: () => model,
    getSelections: () => [codeState.selected ? 'selected' : 'caret'] };
  window.monaco = { editor: { getEditors: () => [editor] } };
  proxy.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey) || event.code !== 'KeyA') return;
    event.preventDefault();
    codeState.trusted &&= event.isTrusted;
    if (codeState.outside) document.querySelector('#outside').focus();
    else codeState.selected = true;
  });
  proxy.addEventListener('beforeinput', event => {
    event.preventDefault();
    codeState.trusted &&= event.isTrusted;
    if (codeState.refuse) return;
    codeState.text = codeState.selected ? event.data : codeState.text + event.data;
    codeState.selected = false;
    display.textContent = codeState.text;
  });
  </script>`;

async function run() {
  const window = new BrowserWindow({ show: false, width: 900, height: 660, webPreferences: { offscreen: true } });
  const page = window.webContents;
  try {
    await page.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(fixture));
    const browser = new BrowserEngine({ id: 'rich-editor-test', view: { webContents: page, getVisible: () => true } });
    const snapshot = await browser.observe({ scope: 'all' });
    const fields = snapshot.elements.filter(node => node.role === 'textbox');
    assert.deepEqual(fields.map(node => node.name).sort(), ['Code prototype', 'Editable text', 'Ordinary decoy', 'Your reply']);
    assert.equal(fields.find(node => node.name === 'Your reply').context, 'Discussion reply');
    assert.equal(fields.find(node => node.name === 'Code prototype').inView, true);
    const fill = async (query, text) => {
      const found = await browser.find({ query, exact: true, role: 'textbox' });
      assert.equal(found.elements.length, 1, JSON.stringify(found));
      return browser.act({ type: 'fill', ref: found.elements[0].ref, revision: found.revision, text, receiptOnly: true });
    };
    const reply = await fill('Your reply', 'A reply without Enter');
    assert.equal(reply.verified, true, JSON.stringify(reply));
    assert.equal(await page.executeJavaScript(`document.querySelector('#reply').innerText`), 'A reply without Enter');
    const note = await fill('Editable text', 'Changed note');
    assert.equal(note.verified, true, JSON.stringify(note));
    assert.equal(await page.executeJavaScript(`document.querySelector('#plain').innerText`), 'Changed note');

    const script = '// editor draft\nconst example = "🍦";\n';
    const code = await fill('Code prototype', script);
    assert.equal(code.verified, true, JSON.stringify(code));
    assert.equal(await page.executeJavaScript(`codeState.text`), script);
    assert.equal(await page.executeJavaScript(`codeState.trusted && document.querySelector('.inputarea').value === ''`), true);
    await page.executeJavaScript('codeState.refuse = true');
    const refused = await fill('Code prototype', 'This should not be saved');
    assert.equal(refused.verified, false, JSON.stringify(refused));
    assert.equal(await page.executeJavaScript('codeState.text'), script);
    await page.executeJavaScript('codeState.outside = true');
    const redirected = await fill('Code prototype', 'Do not type into the decoy');
    assert.equal(redirected.code, 'not_actionable', JSON.stringify(redirected));
    assert.equal(await page.executeJavaScript(`document.querySelector('#outside').value`), 'leave me');
    console.log(JSON.stringify({ outerContentEditable: true, plaintext: true, hiddenAndNestedExcluded: true,
      nativeProxySelected: true, proxyValueIgnored: true, unverifiedRejectedEdit: true, focusRedirectionBlocked: true }));
  } finally { window.destroy(); }
}

app.whenReady().then(run).then(() => app.exit(0), error => {
  console.error(error.stack || error);
  app.exit(1);
});
