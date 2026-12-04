'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BrowserEngine } = require('../src/browser.cjs');
const { captureRegion, jpegDimensions } = require('../src/visual.cjs');

function header(width, height) {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, height >> 8, height & 255,
    width >> 8, width & 255, 1, 1, 0x11, 0, 0xff, 0xd9]);
}

test('window preview uses the browser surface when native capture rejects', async () => {
  const data = header(50, 10).toString('base64');
  const calls = [];
  const engine = {
    enqueue: callback => callback(),
    contents: { async capturePage() { throw Error('No copyable surface'); } },
    async command(method, params) {
      calls.push({ method, params });
      return { data };
    }
  };
  assert.equal(await BrowserEngine.prototype.preview.call(engine), `data:image/jpeg;base64,${data}`);
  assert.deepEqual(calls, [{ method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 70, fromSurface: true } }]);
});

test('capture clips and scales within the document viewport and checks staleness around CDP', async () => {
  const calls = [];
  const engine = { async resolveCaptureRegion() {
    return { revision: 'scene-5', rect: { x: -5, y: 80, width: 120, height: 40 },
      viewport: { width: 100, height: 100 }, scroll: { x: 10, y: 50 }, dpr: 2,
      verify: () => { calls.push('verify'); } };
  }, async command(method, params) {
    calls.push({ method, params });
    return { data: header(50, 10).toString('base64') };
  } };
  const result = await captureRegion({ engine, options: { ref: 'r2', revision: 'scene-5', maxWidth: 50 } });
  assert.deepEqual(calls, ['verify', { method: 'Page.captureScreenshot', params: {
    format: 'jpeg', quality: 60, fromSurface: true, captureBeyondViewport: false, optimizeForSpeed: true,
    clip: { x: 10, y: 130, width: 100, height: 20, scale: 0.25 },
  } }, 'verify']);
  assert.deepEqual(result.rect, { x: 0, y: 80, width: 100, height: 20 });
  assert.deepEqual(jpegDimensions(Buffer.from(result.data, 'base64')), { width: 50, height: 10 });
  assert.equal(result.revision, 'scene-5');

  await assert.rejects(captureRegion({ engine, options: { ref: 'r2', revision: 'stale' } }), { code: 'stale_ref' });
  await assert.rejects(captureRegion({ engine, options: { ref: 'r2', rect: {}, revision: 'scene-5' } }), { code: 'capture_invalid' });
  assert.equal(calls.length, 3);
});

test('capture retries oversized images within a bound and returns no image after a revision change', async () => {
  const requests = [];
  const roi = { rect: { x: 5, y: 10, width: 80, height: 50 }, viewport: { width: 120, height: 100 }, revision: 'scene-6' };
  const engine = { resolveCaptureRegion: () => roi, async command(method, params) {
    requests.push({ method, params });
    const raster = requests.length === 1 ? Buffer.concat([header(100, 55), Buffer.alloc(6000)]) : header(38, 20);
    return { data: raster.toString('base64') };
  } };
  const options = { rect: roi.rect, revision: roi.revision, maxWidth: 40, maxBytes: 4096 };
  const result = await captureRegion({ engine, options });
  assert.equal(requests.length, 2);
  assert.ok(requests[1].params.clip.scale < requests[0].params.clip.scale);
  assert.equal(result.width, 38);
  let checks = 0;
  roi.verify = () => { if (++checks === 2) throw Object.assign(Error('new revision'), { code: 'stale_ref' }); };
  await assert.rejects(captureRegion({ engine, options }), { code: 'stale_ref' });
});

test('full-page capture uses bounded document coordinates without returning a pointer ID', async () => {
  const rect = { x: 0, y: 0, width: 400, height: 1760 };
  const calls = [];
  const engine = { presented: false,
    contents: { capturePage() { assert.fail('Full-page capture is not a parked viewport copy.'); } },
    resolveCaptureRegion: () => ({ rect, revision: 'scene', scroll: { x: 0, y: 250 } }),
    command(method, params) {
      calls.push({ method, params });
      return { data: header(400, 1760).toString('base64') };
    },
    rememberVisualCapture() { assert.fail('Document pixels cannot be used as viewport coordinates.'); },
  };
  const result = await captureRegion({ engine, options: { revision: 'scene', fullPage: true } });
  assert.deepEqual(calls, [{ method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 60,
    captureBeyondViewport: true, fromSurface: true, optimizeForSpeed: true, clip: { ...rect, scale: 1 } } }]);
  assert.equal(result.fullPage, true);
  assert.equal(result.height, 1760);
  assert.equal(result.captureId, undefined);
  await assert.rejects(captureRegion({ engine, options: { revision: 'scene', fullPage: true, rect } }), { code: 'capture_invalid' });
  rect.height = 20_000;
  await assert.rejects(captureRegion({ engine, options: { revision: 'scene', fullPage: true } }), { code: 'capture_limit' });
});

test('parked capture copies only the viewport crop and scales the actual bitmap', async () => {
  const calls = [];
  const mockImage = (width, height) => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    crop(bounds) {
      calls.push({ crop: bounds });
      return mockImage(bounds.width, bounds.height);
    },
    resize(size) {
      calls.push({ resize: size });
      return mockImage(size.width, size.height);
    },
    toJPEG(quality) {
      calls.push({ quality });
      return header(width, height);
    },
  });
  const rect = { x: 5.25, y: 9.5, width: 24, height: 15.5 };
  const engine = {
    presented: false,
    contents: {
      getZoomFactor: () => 1.25,
      capturePage(rect, options) {
        calls.push({ rect, options });
        return mockImage(62, 42);
      },
    },
    resolveCaptureRegion: () => ({ revision: 'parked-1', rect, viewport: { width: 100, height: 100, scale: 1 },
      scroll: { x: 180, y: 360 }, verify: () => { calls.push('verify'); } }),
    command() { assert.fail('Parked native capture should complete without CDP pixel capture'); },
  };
  const result = await captureRegion({ engine, options: { rect, revision: 'parked-1', maxWidth: 30 } });
  assert.deepEqual(calls, [
    'verify',
    { rect: { x: 6, y: 11, width: 31, height: 21 }, options: { stayHidden: true } },
    { crop: { x: 1, y: 2, width: 60, height: 39 } },
    { resize: { width: 30, height: 19 } },
    { quality: 60 },
    'verify',
  ]);
  assert.deepEqual(result.rect, rect);
  assert.deepEqual(jpegDimensions(Buffer.from(result.data, 'base64')), { width: 30, height: 19 });

  const resolve = engine.resolveCaptureRegion;
  let checks = 0;
  engine.resolveCaptureRegion = () => ({
    ...resolve(),
    verify: () => {
      if (++checks === 2) throw Object.assign(Error('The target moved'), { code: 'stale_ref' });
    },
  });
  await assert.rejects(captureRegion({ engine, options: { rect, revision: 'parked-1', maxWidth: 30 } }),
    { code: 'stale_ref' });
});

test('parked copy failure falls back to CDP only after rechecking capture geometry', async () => {
  const calls = [];
  const rect = { x: 6, y: 11, width: 20, height: 16 };
  const resolved = { revision: 'parked-2', rect, viewport: { width: 100, height: 100 },
    scroll: { x: 0, y: 23 }, verify: () => { calls.push('verify'); } };
  const engine = {
    presented: false,
    contents: { capturePage() { calls.push('native'); throw Error('Surface unavailable'); } },
    resolveCaptureRegion: () => resolved,
    command(method, { clip }) {
      calls.push({ method, clip });
      return { data: header(20, 16).toString('base64') };
    },
  };
  const options = { rect, revision: resolved.revision };
  assert.equal((await captureRegion({ engine, options })).width, 20);
  assert.deepEqual(calls.splice(0), ['verify', 'native', 'verify',
    { method: 'Page.captureScreenshot', clip: { x: 6, y: 34, width: 20, height: 16, scale: 1 } }, 'verify']);

  let checks = 0;
  resolved.verify = () => {
    calls.push('verify');
    if (++checks === 2) throw Object.assign(Error('The viewport changed'), { code: 'stale_ref' });
  };
  await assert.rejects(captureRegion({ engine, options }), { code: 'stale_ref' });
  assert.deepEqual(calls, ['verify', 'native', 'verify']);
});
