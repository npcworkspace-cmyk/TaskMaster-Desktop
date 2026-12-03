'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { app } = require('electron');
const { CrawlBrowserPool } = require('../src/crawl-browser.cjs');
const { withinScope } = require('../src/crawl-url.cjs');

async function main() {
  let slowResponses = 0;
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const send = (status, content) => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      response.end(content);
    };
    if (pathname.endsWith('/slow')) {
      const timer = setTimeout(() => {
        slowResponses += 1;
        send(200, 'Nonessential frame');
      }, 1800);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    if (pathname.endsWith('/unavailable')) {
      send(503, '<iframe src="/catalog/slow"></iframe>Unavailable');
      return;
    }
    if (pathname.endsWith('/never-ready')) {
      send(200, '<title>Waiting for data</title>');
      return;
    }
    const outside = Array.from({ length: 260 }, (_, index) => `<a href="/outside/${index}">Outside</a>`).join('');
    const repeats = Array.from({ length: 260 }, (_, index) => `<a href="/catalog/repeated#${index}">Repeat</a>`).join('');
    send(200, `<title>Catalogue</title><link rel="next" href="/catalog/page-2">
      <iframe src="/catalog/slow"></iframe>${outside}${repeats}
      <a href="/catalog/target">A distinct product</a><a href="/catalog/private?access_token=sample">Private URL</a>
      <script>document.addEventListener('DOMContentLoaded', () => setTimeout(() => {
        const data = document.createElement('p'); data.className = 'ready';
        data.textContent = 'Inventory 37'; document.body.append(data);
      }, 50));</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pool = new CrawlBrowserPool(1);
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const scope = [{ origin, pathname: '/catalog' }];
    const read = (pathname, options = {}) => pool.page({ jobId: 'ready-smoke', url: origin + pathname,
      inScope: url => withinScope(url, scope), scope, maxBytes: 64000, requestTimeoutMs: 7000, ...options });
    const took = async (pathname, options) => {
      const started = performance.now();
      const result = await read(pathname, options);
      return { result, elapsedMs: Math.round(performance.now() - started) };
    };
    const ready = await took('/catalog/early', { readySelector: '.ready' });
    assert.equal(ready.result.status, 200);
    assert.match(ready.result.text, /Inventory 37/);
    assert.equal(slowResponses, 0, 'Ready-mode capture must finish before the unrelated frame responds');
    assert.deepEqual(ready.result.links, ['/catalog/page-2', '/catalog/repeated', '/catalog/target'].map(path => origin + path));

    const full = await took('/catalog/full');
    assert.equal(full.result.text, ready.result.text);
    assert.deepEqual(full.result.links, ready.result.links);
    assert.equal(slowResponses, 1, 'Capture without a readiness selector keeps full-load semantics');

    const unavailable = await took('/catalog/unavailable', { readySelector: '.ready' });
    assert.equal(unavailable.result.status, 503);
    assert.equal(unavailable.result.text, undefined);
    assert.equal(slowResponses, 1, 'HTTP failures cannot enter readiness waiting');

    await assert.rejects(read('/catalog/never-ready', { readySelector: '.ready', signal: AbortSignal.timeout(250) }));
    const recovered = await read('/catalog/recover', { readySelector: '.ready' });
    assert.match(recovered.text, /Inventory 37/);
    console.log(JSON.stringify({ readyMs: ready.elapsedMs, fullMs: full.elapsedMs, failureMs: unavailable.elapsedMs,
      scopedUniqueLinks: ready.result.links.length, slowResponses, recovered: true }));
  } finally {
    pool.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

app.on('window-all-closed', () => {});
app.whenReady().then(main).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
