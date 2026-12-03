'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { canFocus, measureFocusedCandidates, focusSignature } = require('../src/focused-find.cjs');

const viewport = { clientWidth: 100, clientHeight: 100, offsetX: 0, offsetY: 0, scale: 1, pageY: 400 };
const rect = (x, y, width = 10, height = 10) => [x, y, x + width, y, x + width, y + height, x, y + height];

function candidate(backendId, role = 'button') {
  return { entry: { backendId, document: 'root:top:loader', data: { ref: `e${backendId}`, role, name: 'Open' } } };
}

test('the primary viewport can use focused geometry while unrelated frames exist', () => {
  const current = { frameId: 'top', framesById: new Map([['top', { id: 'top' }]]), elements: [], viewport };
  assert.equal(canFocus(current), true);
  assert.equal(canFocus({ ...current, truncated: true }), false);
  assert.equal(canFocus({ ...current, framesById: new Map([...current.framesById, ['child', { id: 'child', parentId: 'top' }]]) }), true);
  assert.equal(canFocus({ ...current, viewport: { ...viewport, scale: 2 } }), false);
  assert.equal(canFocus({ ...current, viewport: { ...viewport, offsetX: 25 } }), false);
  const dialog = candidate(1, 'alertdialog').entry;
  assert.equal(canFocus({ ...current, elements: [dialog] }), false);
  dialog.data.inView = false;
  assert.equal(canFocus({ ...current, elements: [dialog] }), true);
});

test('focused candidates use every quad and viewport-relative geometry', async () => {
  const calls = [];
  const candidates = [candidate(1), candidate(2, 'link')];
  const measured = await measureFocusedCandidates(candidates, viewport, async (method, params) => {
    calls.push([method, params]);
    return { quads: params.backendNodeId === 1 ? [rect(0, 110), rect(12, 80)] : [rect(10, 100)] };
  });
  assert.equal(measured, true);
  assert.deepEqual(candidates.map(({ entry }) => entry.data.inView), [true, false]);
  assert.deepEqual(calls, [
    ['DOM.getContentQuads', { backendNodeId: 1 }], ['DOM.getContentQuads', { backendNodeId: 2 }],
  ]);
});

test('empty, degenerate or failed probes leave all candidates untouched', async () => {
  for (const quads of [[], [rect(0, 0, 10, 0)], [rect(2, 2), rect(Infinity, 0)], null]) {
    const candidates = [candidate(1), candidate(2)];
    const measured = await measureFocusedCandidates(candidates, viewport, async (_method, { backendNodeId }) => {
      if (backendNodeId === 1) return { quads: [rect(0, 0)] };
      if (quads === null) throw new Error('node detached');
      return { quads };
    });
    assert.equal(measured, false);
    assert.ok(candidates.every(({ entry }) => !Object.hasOwn(entry.data, 'inView')));
  }
  const unexpected = () => assert.fail('Unsupported candidates must fall back before a geometry request.');
  assert.equal(await measureFocusedCandidates([candidate(1, 'textbox')], viewport, unexpected), false);
  assert.equal(await measureFocusedCandidates(Array.from({ length: 9 }, (_, index) => candidate(index + 1)),
    viewport, unexpected), false);
});

test('focused signatures preserve document, target order and action state', () => {
  const current = { key: 'root:top:loader', url: 'https://example.test/' };
  const first = candidate(1), second = candidate(2);
  first.entry.data.state = { pressed: false, disabled: false };
  first.entry.data.inView = true;
  const original = focusSignature(current, [first, second]);
  first.entry.data.state = { disabled: false, pressed: false };
  assert.equal(focusSignature(current, [first, second]), original);
  assert.notEqual(focusSignature(current, [second, first]), original);
  assert.notEqual(focusSignature({ ...current, url: 'https://example.test/#next' }, [first, second]), original);
  first.entry.data.state.pressed = true;
  assert.notEqual(focusSignature(current, [first, second]), original);
});
