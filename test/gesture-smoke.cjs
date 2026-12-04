'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { makeClient } = require('../tools/taskmaster.cjs');

const fixture = `<!doctype html><meta charset="utf-8"><title>Input gestures</title>
<style>
  body { margin: 18px; font: 16px sans-serif; min-height: 1800px }
  .hover { width: 170px; height: 52px; background: #d8e3ff; }
  .hover a { visibility: hidden; }
  .hover:hover a { visibility: visible; }
  .track { display: flex; gap: 32px; height: 64px; margin: 12px 0; }
  .track div { width: 120px; background: #ddd; touch-action: none; }
</style>
<div id="hover" class="hover"><a id="reveal" href="#details">Hidden details</a></div>
<canvas id="canvas" width="160" height="50"></canvas>
<button id="edit">Edit details</button><button id="menu">Open context</button>
<p><label>Notes <input id="notes" value="abcdef"></label><button id="next">Next field</button></p>
<div class="track"><div id="drag">Move this panel</div><div id="drop">Pointer destination</div></div>
<div class="track"><div id="htmlDrag" draggable="true">Drag this item</div><div id="htmlDrop">HTML destination</div></div>
<input id="files" type="file" accept=".txt" style="display:none"><output id="out"></output>
<script>
  const byId = id => document.getElementById(id);
  const out = text => { byId('out').textContent = text };
  const canvas = byId('canvas');
  const ink = canvas.getContext('2d');
  ink.fillStyle = '#486ac1'; ink.fillRect(0, 0, 160, 50);
  canvas.addEventListener('click', e => { if (e.isTrusted) out('Canvas input dispatched') });
  byId('edit').addEventListener('dblclick', e => { if (e.isTrusted) out('Details editing') });
  byId('menu').addEventListener('contextmenu', e => { e.preventDefault(); if (e.isTrusted) out('Context menu opened') });
  byId('notes').addEventListener('keydown', e => { window.keyEvidence = [e.key, e.ctrlKey, e.isTrusted] });
  byId('drag').addEventListener('pointerdown', e => { if (e.isTrusted) e.target.setPointerCapture(e.pointerId) });
  byId('drag').addEventListener('pointerup', e => {
    if (e.isTrusted && document.elementFromPoint(e.clientX, e.clientY) === byId('drop')) out('Pointer drop finished');
  });
  byId('htmlDrag').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'fixture'));
  byId('htmlDrop').addEventListener('dragover', e => e.preventDefault());
  byId('htmlDrop').addEventListener('drop', e => {
    e.preventDefault();
    if (e.isTrusted && e.dataTransfer.getData('text/plain') === 'fixture') out('HTML drop finished');
  });
</script>`;

async function checkGestures({ gateway, windows }) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(fixture);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const identity = { id: 'mcp-' + randomUUID(), name: 'Gesture test' };
  const client = makeClient(gateway.endpointFile, { identity });
  const taskId = 'native-gestures';
  try {
    const { id } = await client.send('open', { url: `http://127.0.0.1:${server.address().port}/`, taskId, newProfile: '手势验收' });
    const page = windows.get(id).view.webContents;
    await page.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const act = args => client.send('act', { id, ...args, receiptOnly: true });
    const capture = async () => {
      const { revision } = await client.send('observe', { id });
      const image = await client.send('capture', { id, revision, maxWidth: 380, maxHeight: 340 });
      assert.ok(image.captureId);
      return image;
    };
    const point = async (element, image) => {
      const [x, y] = await page.executeJavaScript(`(() => {
        const r = document.getElementById(${JSON.stringify(element)}).getBoundingClientRect();
        return [r.x + r.width / 2, r.y + r.height / 2];
      })()`);
      return { x: Math.floor((x - image.rect.x) * image.width / image.rect.width),
        y: Math.floor((y - image.rect.y) * image.height / image.rect.height) };
    };
    const inputAt = async (type, element, condition, destination) => {
      const image = await capture();
      const result = await act({ type, captureId: image.captureId, point: await point(element, image),
        ...(destination && { to: await point(destination, image) }),
        waitFor: { ...condition, timeoutMs: 650 } });
      assert.equal(result.verified, true, JSON.stringify(result));
    };
    await inputAt('hoverAt', 'hover', { selector: '#reveal' });
    await inputAt('clickAt', 'canvas', { text: 'Canvas input dispatched' });
    const refAction = async (type, query, options = {}) => {
      const found = await client.send('find', { id, query, exact: true });
      assert.equal(found.elements.length, 1, JSON.stringify(found));
      return act({ type, ref: found.elements[0].ref, revision: found.revision, ...options });
    };
    assert.equal((await refAction('dblclick', 'Edit details', { waitFor: 'Details editing' })).verified, true);
    assert.equal((await refAction('rightClick', 'Open context', { waitFor: 'Context menu opened' })).verified, true);
    await inputAt('drag', 'drag', { text: 'Pointer drop finished' }, 'drop');
    const html = await capture();
    const dragged = await act({ type: 'drag', captureId: html.captureId, point: await point('htmlDrag', html),
      to: await point('htmlDrop', html), waitFor: 'HTML drop finished' });
    assert.equal(dragged.verified, true, JSON.stringify(dragged));
    for (const key of ['Ctrl+A', 'ArrowRight', 'Backspace', 'Tab']) {
      assert.equal((await refAction('press', 'Notes', { key })).verified, true);
      assert.equal(await page.executeJavaScript('window.keyEvidence[2]'), true);
      if (key === 'Ctrl+A') {
        assert.deepEqual(await page.executeJavaScript('[notes.selectionStart, notes.selectionEnd]'), [0, 6]);
      }
    }
    assert.equal(await page.executeJavaScript('notes.value'), 'abcde');
    assert.equal(await page.executeJavaScript('document.activeElement.id'), 'next');
    const beforeOverlay = await capture();
    const overlayPoint = await point('canvas', beforeOverlay);
    await page.executeJavaScript(`(() => {
      const overlay = document.createElement('div');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.style.cssText = 'position:fixed; inset:0; z-index:9999; background:#123';
      document.body.append(overlay);
    })()`);
    const blocked = await act({ type: 'clickAt', captureId: beforeOverlay.captureId, point: overlayPoint });
    assert.deepEqual([blocked.code, blocked.outcome.dispatched], ['stale_ref', false]);
    const stale = await capture();
    const stalePoint = await point('canvas', stale);
    await page.executeJavaScript('window.scrollTo(0, 400)');
    const rejected = await act({ type: 'clickAt', captureId: stale.captureId, point: stalePoint });
    assert.deepEqual([rejected.code, rejected.outcome.dispatched], ['stale_ref', false]);
    const extracted = await client.send('extract', { id, selector: '#files', fields: {
      type: { type: 'attribute', attribute: 'type' }, accept: { type: 'attribute', attribute: 'accept' },
      value: { type: 'attribute', attribute: 'value' } } });
    assert.deepEqual(extracted.rows, [{ type: 'file', accept: '.txt', value: null }]);
    return { hoverReveal: true, canvasClick: true, doubleClick: true, contextMenu: true, pointerDrag: true,
      htmlDrag: true, keyboard: true, newOverlayRejected: true, staleCaptureRejected: true, rootFileAttributes: true };
  } finally {
    await client.send('finishTask', { taskId }).catch(() => {});
    client.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

module.exports = { checkGestures };
