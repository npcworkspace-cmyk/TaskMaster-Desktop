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
