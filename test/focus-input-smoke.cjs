'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const path = require('node:path');
const { app } = require('electron');
const { makeClient } = require('../tools/taskmaster.cjs');

const child = `<!doctype html><meta charset="utf-8"><textarea id="inner" style="margin:12px;width:160px;height:40px">frame-</textarea>
  <output id="echo"></output><script>
    inner.addEventListener('input', () => document.getElementById('echo').textContent = inner.value);
    addEventListener('pointerdown', event => { window.pointerAudit = [event.clientX, event.clientY, event.target.id, event.isTrusted] });
  </script>`;
const shell = port => `<!doctype html><meta charset="utf-8"><title>Focused input fixture</title>
<style>
  body { margin: 20px; height: 1700px; font: 16px sans-serif; }
  canvas { background: #3d71b7; display: block; }
  #scroll { width: 200px; height: 90px; overflow: auto; }
  #scroll > div { height: 700px; }
  #frame { width: 360px; height: 100px; }
</style>
<canvas id="grid" width="200" height="50"></canvas>
<textarea id="edit" aria-label="Cell editor" style="position:absolute;width:1px;height:1px;opacity:0">alphaomega</textarea>
<textarea id="other" aria-label="Different editor">leave intact</textarea>
<div id="scroll"><div>Nested scrolling area</div></div>
<iframe id="frame" src="http://localhost:${port}/child"></iframe>
<output id="result"></output>
<script>
  const edit = document.getElementById('edit');
  document.getElementById('grid').addEventListener('click', () => {
    edit.focus({preventScroll:true});
    edit.setSelectionRange(5,5);
  });
  edit.addEventListener('input', event => { window.wasTrusted = event.isTrusted });
  edit.addEventListener('paste', event => {
    event.preventDefault();
    const image = event.clipboardData.files[0];
    document.getElementById('result').textContent = image.type + ': ' + image.name;
  });
</script>`;

async function checkFocusInput({ gateway, windows }) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(request.url === '/child' ? child : shell(server.address().port));
  });
  await new Promise(resolve => server.listen(0, resolve));
  const identity = { id: 'mcp-' + randomUUID(), name: 'Focused input test' };
  const client = makeClient(gateway.endpointFile, { identity });
  const taskId = 'focused-input';
  try {
    const { id } = await client.send('open', { url: `http://127.0.0.1:${server.address().port}/`, taskId, newProfile: '焦点输入验收' });
    const page = windows.get(id).view.webContents;
    await page.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const act = args => client.send('act', { id, ...args, receiptOnly: true });
    const observe = options => client.send('observe', { id, scope: 'all', ...options });
    const visual = async (selector, xOffset, yOffset) => {
      const snapshot = await observe();
      const image = await client.send('capture', { id, revision: snapshot.revision, maxWidth: 480 });
      const [x, y] = await page.executeJavaScript(`(() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return [r.x + (${xOffset ?? 'null'} ?? r.width / 2), r.y + (${yOffset ?? 'null'} ?? r.height / 2)];
      })()`);
      return { captureId: image.captureId, point: { x: Math.floor((x - image.rect.x) * image.width / image.rect.width),
        y: Math.floor((y - image.rect.y) * image.height / image.rect.height) } };
    };
    const click = await act({ type: 'clickAt', ...await visual('#grid') });
    assert.ok(click.focus?.focusId, JSON.stringify(click));
    const insertion = await act({ type: 'type', focusId: click.focus.focusId, text: '中🙂' });
    assert.equal(insertion.verified, true, JSON.stringify(insertion));
    assert.deepEqual(await page.executeJavaScript('[edit.value, wasTrusted]'), ['alpha中🙂omega', true]);

    const png = path.join(app.getPath('userData'), 'focus-sample.png');
    await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=', 'base64'));
    const pasted = await act({ type: 'pasteImage', focusId: click.focus.focusId, imagePath: png, waitFor: 'image/png: focus-sample.png' });
    assert.equal(pasted.verified, true, JSON.stringify(pasted));
    await page.executeJavaScript('other.focus()');
    const stale = await act({ type: 'type', focusId: click.focus.focusId, text: 'wrong field' });
    assert.deepEqual([stale.code, stale.outcome.dispatched], ['stale_focus', false]);
    assert.equal(await page.executeJavaScript('other.value'), 'leave intact');
    assert.ok((await observe({ focus: true })).focus?.focusId);

    const wheel = await act({ type: 'wheelAt', ...await visual('#scroll'), deltaY: 160 });
    assert.equal(wheel.verified, true, JSON.stringify(wheel));
    assert.deepEqual(await page.executeJavaScript('[document.getElementById("scroll").scrollTop > 0, window.scrollY]'), [true, 0]);

    const focusInFrame = await act({ type: 'clickAt', ...await visual('#frame', 35, 35) });
    assert.ok(focusInFrame.focus?.focusId, JSON.stringify({ reply: focusInFrame,
      topFocused: await page.executeJavaScript('document.activeElement.id'),
      innerFocused: await page.mainFrame.frames[0]?.executeJavaScript('({focus:document.activeElement?.id,point:window.pointerAudit,rect:inner.getBoundingClientRect().toJSON()})'),
      nativeFocus: await windows.get(id).engine.activeEditor().catch(error => error.message) }));
    const frameId = focusInFrame.focus.frameId;
    assert.notEqual(frameId, click.focus.frameId);
    const inFrame = await act({ type: 'type', focusId: focusInFrame.focus.focusId, text: '跨框架' });
    assert.equal(inFrame.verified, true, JSON.stringify(inFrame));
    const echo = await client.send('extract', { id, frameId, selector: '#echo', fields: { value: { type: 'text' } } });
    assert.match(echo.rows[0].value, /跨框架/);
    return { textAtCaret: true, trustedText: true, staleFocusBlocked: true, imagePasteHandled: true,
      nestedScroll: true, frameText: true };
  } finally {
    await client.send('finishTask', { taskId }).catch(() => {});
    client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

module.exports = { checkFocusInput };
