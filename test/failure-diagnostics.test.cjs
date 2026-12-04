'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { PassThrough, Readable } = require('node:stream');
const { createFailureDiagnostics } = require('../src/failure-diagnostics.cjs');
const { serveMcp } = require('../tools/taskmaster.cjs');

test('failed action diagnostics keep a bounded, sanitized history and expire by ID', async () => {
  const store = createFailureDiagnostics({ ttlMs: 35 });
  for (let i = 0; i < 7; i++) {
    store.note('task', { type: 'click', ref: 'e' + i, text: 'private fixture', elapsedMs: i, failed: i === 6 });
  }
  store.note('different task', { type: 'fill', ref: 'e70', failed: true });
  const diagnostic = store.failure('task', { jobId: 'fixture' });
  const result = await store.read(diagnostic.id);
  assert.deepEqual(result.steps.map(step => step.ref), ['e2', 'e3', 'e4', 'e5', 'e6']);
  assert.equal(result.steps.at(-1).status, 'failed');
  assert.doesNotMatch(JSON.stringify(result), /private fixture|e70/);
  assert.equal(store.job('fixture').id, diagnostic.id);
  await delay(50);
  await assert.rejects(store.read(diagnostic.id), { code: 'diagnostic_missing' });
  assert.equal(store.job('fixture'), undefined);
});

test('image capture never blocks a failure receipt or returns pixels before an explicit request', async () => {
  const store = createFailureDiagnostics();
  const deferred = Promise.withResolvers();
  const diagnostic = store.failure('task', { capture: () => deferred.promise });
  assert.equal(diagnostic.screenshot, 'pending');
  assert.equal((await store.read(diagnostic.id)).image, undefined);
  const data = Buffer.from('fixture').toString('base64');
  const jpeg = { type: 'image', mimeType: 'image/jpeg', data, bytes: 7 };
  const pending = store.read(diagnostic.id, true);
  deferred.resolve(jpeg);
  assert.deepEqual((await pending).image, jpeg);
  assert.equal((await store.read(diagnostic.id)).image, undefined);
  store.clear();
  await assert.rejects(store.read(diagnostic.id), { code: 'diagnostic_missing' });
});

test('MCP returns diagnostic metadata and explicit JPEG as separate content blocks', async () => {
  const store = createFailureDiagnostics();
  const pixels = Buffer.from('fixture').toString('base64');
  const diagnostic = store.failure('task', {
    capture: () => ({ type: 'image', mimeType: 'image/jpeg', data: pixels, bytes: 7 }),
  });
  const wire = new PassThrough();
  let output = '';
  wire.setEncoding('utf8').on('data', data => { output += data; });
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'browser_diagnostic', arguments: { id: diagnostic.id } } },
    { id: 3, method: 'tools/call', params: { name: 'browser_diagnostic', arguments: { id: diagnostic.id, image: true } } },
  ].map(request => JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
  await serveMcp({ send: (_action, { id, image }) => store.read(id, image) }, Readable.from(requests), wire);
  const replies = new Map(output.trim().split('\n').map(line => {
    const { id, result } = JSON.parse(line);
    return [id, result];
  }));
  assert.equal(replies.get(2).content.length, 1);
  const [metadata, image] = replies.get(3).content;
  assert.equal(JSON.parse(metadata.text).id, diagnostic.id);
  assert.doesNotMatch(metadata.text, new RegExp(pixels));
  assert.deepEqual(image, { type: 'image', mimeType: 'image/jpeg', data: pixels });
  store.clear();
});
