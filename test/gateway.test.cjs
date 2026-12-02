'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { startGateway, MAX_RESPONSE } = require('../src/gateway.cjs');

const cli = path.join(__dirname, '..', 'tools', 'taskmaster.cjs');

function runCli(endpoint, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, '--endpoint', endpoint, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('MCP and short CLI share authenticated dispatch, including the job gate', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push([action, args]);
    if (action === 'submitJob') {
      throw Object.assign(Error('Enable batch mode in this window'), { code: 'BATCH_MODE_REQUIRED' });
    }
    return { action, args };
  } });
  t.after(async () => {
    await gateway.close();
    await fs.rmdir(dir);
  });

  const { port, token } = JSON.parse(await fs.readFile(endpoint, 'utf8'));
  const url = `http://127.0.0.1:${port}/command`;
  const canDispatch = { method: 'POST', body: '{"action":"list"}' };
  assert.equal((await fetch(url, canDispatch)).status, 403);
  assert.equal((await fetch(url, { ...canDispatch, headers: { Authorization: `Bearer ${token}`,
    Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` },
    body: '{"action":"enableBatchMode","args":{"id":"w1"}}' })).status, 400);
  assert.equal(calls.length, 0);

  const result = await runCli(endpoint, ['click', 'w1', 'r2', '--revision', 'scene-3', '--op', 'unique-click', '--wait-for', '下载完成']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { action: 'act', args: {
    id: 'w1', type: 'click', ref: 'r2', revision: 'scene-3', operationId: 'unique-click', waitFor: '下载完成',
  } });

  const project = { background: true, customLogic: true, purpose: 'reports', range: 'October', stop: '200 rows',
    output: 'reports.csv', recovery: 'file offset' };
  const denied = await runCli(endpoint, ['submit-job', 'w2', 'report.mjs', '--project', JSON.stringify(project)]);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /BATCH_MODE_REQUIRED/);
  assert.deepEqual(calls.at(-1), ['submitJob', { id: 'w2', filename: 'report.mjs', project }]);

  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'browser_observe', arguments: { id: 'w1', since: 'scene-3' } } },
    { id: 4, method: 'tools/call', params: { name: 'browser_submit_job', arguments: {
      id: 'w2', filename: 'report.mjs', project,
    } } },
  ];
  const mcp = await runCli(endpoint, ['mcp'], requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request }))
    .join('\n') + '\n');
  assert.equal(mcp.code, 0, mcp.stderr);
  const messages = Object.fromEntries(mcp.stdout.trim().split('\n').map(line => {
    const message = JSON.parse(line);
    return [message.id, message.result];
  }));
  assert.equal(messages[1].protocolVersion, '2025-11-25');
  assert.ok(messages[2].tools.some(tool => tool.name === 'browser_act'));
  assert.deepEqual(JSON.parse(messages[3].content[0].text), { action: 'observe', args: { id: 'w1', since: 'scene-3' } });
  assert.equal(messages[4].isError, true);
  assert.match(messages[4].content[0].text, /BATCH_MODE_REQUIRED/);
});

test('new commands share dispatch and MCP crops are images, not JSON-encoded pixels', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-visual-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const file = path.join(dir, 'crop.jpg');
  const calls = [];
  const pixels = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const metadata = { width: 40, height: 20, bytes: pixels.length, revision: 'scene-5' };
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push([action, args]);
    if (action === 'capture') return { type: 'image', mimeType: 'image/jpeg', data: pixels.toString('base64'), ...metadata };
    if (action === 'crawlRows' && args.limit === 100) return { rows: ['x'.repeat(MAX_RESPONSE)] };
    return { action, args };
  } });
  t.after(async () => {
    await gateway.close();
    await fs.rm(file, { force: true });
    await fs.rmdir(dir);
  });

  const checks = [
    [['find', 'w1', '11 月', '--role', 'button', '--limit', '2'], ['find', { id: 'w1', query: '11 月', role: 'button', limit: 2 }]],
    [['wait', 'w1', '{"selector":"#result","state":"visible"}', '--frame', 'child-frame', '--timeout', '300'],
      ['wait', { id: 'w1', condition: { selector: '#result', state: 'visible' }, frameId: 'child-frame', timeoutMs: 300 }]],
    [['extract', 'w1', 'tr', '--fields', '{"title":{"type":"text","selector":"th"}}', '--frame', 'child-frame'],
      ['extract', { id: 'w1', selector: 'tr', fields: { title: { type: 'text', selector: 'th' } }, frameId: 'child-frame' }]],
    [['feed', 'w1', 'start', '--prefix', '/api/reports'], ['feed', { id: 'w1', mode: 'start', prefix: '/api/reports' }]],
    [['feed', 'w1', 'read', '--after', '2', '--limit', '4', '--max-bytes', '512'],
      ['feed', { id: 'w1', mode: 'read', after: 2, limit: 4, maxBytes: 512 }]],
    [['feed', 'w1', 'stop'], ['feed', { id: 'w1', mode: 'stop' }]],
    [['crawl', 'w1', '{"seeds":["https://example.com/"],"maxPages":2,"requestTimeoutMs":1500,"readySelector":"#ready","render":"browser","maxOutputBytes":4096}'],
      ['crawl', { id: 'w1', project: { seeds: ['https://example.com/'], maxPages: 2, requestTimeoutMs: 1500,
        readySelector: '#ready', render: 'browser', maxOutputBytes: 4096 } }]],
    [['crawl-rows', 'w1', 'c1', '--after', '3'], ['crawlRows', { id: 'w1', jobId: 'c1', after: 3 }]],
  ];
  for (const [args, expected] of checks) {
    const result = await runCli(endpoint, args);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(calls.at(-1), expected);
  }
  const bounded = await runCli(endpoint, ['crawl-rows', 'w1', 'c1', '--limit', '100']);
  assert.equal(bounded.code, 1);
  assert.match(bounded.stderr, /response_limit/);

  const cli = await runCli(endpoint, ['capture', 'w1', 'r2', '--revision', 'scene-5', '--frame', 'top-frame', '--output', file]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.deepEqual(calls.at(-1), ['capture', { id: 'w1', ref: 'r2', revision: 'scene-5', frameId: 'top-frame' }]);
  assert.deepEqual(JSON.parse(cli.stdout), { ...metadata, file, mimeType: 'image/jpeg' });
  assert.deepEqual(await fs.readFile(file), pixels);
  const repeat = await runCli(endpoint, ['capture', 'w1', 'r2', '--revision', 'scene-5', '--output', file]);
  assert.equal(repeat.code, 1);
  assert.match(repeat.stderr, /EEXIST/);

  const rect = { x: 4, y: 5, width: 40, height: 20 };
  const capture = { id: 'w1', revision: 'scene-5', rect, frameId: 'top-frame' };
  const feedRead = { id: 'w1', mode: 'read', after: 5, limit: 2, maxBytes: 1024 };
  const wait = { id: 'w1', frameId: 'top-frame', condition: { selector: '#result', frameId: 'child-frame' } };
  const sceneWait = { id: 'w1', condition: { sceneChanged: true }, since: 'observed-cache-key' };
  const callsMcp = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { id: 2, method: 'tools/call', params: { name: 'browser_capture', arguments: capture } },
    { id: 3, method: 'tools/call', params: { name: 'browser_feed', arguments: feedRead } },
    { id: 4, method: 'tools/call', params: { name: 'browser_wait', arguments: wait } },
    { id: 5, method: 'tools/call', params: { name: 'browser_wait', arguments: sceneWait } },
  ];
  const mcp = await runCli(endpoint, ['mcp'], callsMcp.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n');
  assert.equal(mcp.code, 0, mcp.stderr);
  const replies = new Map(mcp.stdout.trim().split('\n').map(JSON.parse).map(message => [message.id, message.result]));
  const result = replies.get(2);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(metadata) },
    { type: 'image', mimeType: 'image/jpeg', data: pixels.toString('base64') }]);
  assert.deepEqual(JSON.parse(replies.get(3).content[0].text), { action: 'feed', args: feedRead });
  assert.deepEqual(JSON.parse(replies.get(4).content[0].text), { action: 'wait', args: wait });
  assert.deepEqual(JSON.parse(replies.get(5).content[0].text), { action: 'wait', args: sceneWait });
  assert.deepEqual(calls.find(call => call[0] === 'capture' && call[1].rect), ['capture', capture]);
  const invalidFeed = await runCli(endpoint, ['feed', 'w1', 'start']);
  assert.equal(invalidFeed.code, 1);
  assert.match(invalidFeed.stderr, /requires --prefix/);
  const strayFrame = await runCli(endpoint, ['click', 'w1', 'r2', '--frame', 'child-frame']);
  assert.equal(strayFrame.code, 1);
  assert.match(strayFrame.stderr, /--frame is only available/);
  const scoped = await runCli(endpoint, ['find', 'w1', 'Download', '--frame', 'child-frame']);
  assert.equal(scoped.code, 0, scoped.stderr);
  assert.deepEqual(JSON.parse(scoped.stdout), { action: 'find', args: { id: 'w1', query: 'Download', frameId: 'child-frame' } });
  const focused = await runCli(endpoint, ['find', 'w1', 'Download', '--role', 'button', '--focused']);
  assert.equal(focused.code, 0, focused.stderr);
  assert.deepEqual(JSON.parse(focused.stdout), { action: 'find', args: { id: 'w1', query: 'Download', role: 'button', focused: true } });
});

test('MCP toolsets advertise and accept only their own tools, with a full default', async t => {
  const endpoint = path.join(os.tmpdir(), 'taskmaster-unused-toolset-test-endpoint.json');
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { id: 2, method: 'tools/list' },
  ];
  const input = messages => messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n';
  async function load(toolset, excluded) {
    const args = toolset ? ['mcp', '--toolset', toolset] : ['mcp'];
    const call = { id: 3, method: 'tools/call', params: { name: excluded, arguments: {} } };
    const run = await runCli(endpoint, args, input(excluded ? [...requests, call] : requests));
    assert.equal(run.code, 0, run.stderr);
    const seen = new Map(run.stdout.trim().split('\n').map(line => [JSON.parse(line).id, line]));
    if (excluded) assert.equal(JSON.parse(seen.get(3)).error?.code, -32602);
    const line = seen.get(2);
    return { line, bytes: Buffer.byteLength(line), names: JSON.parse(line).result.tools.map(tool => tool.name) };
  }

  const [interactive, crawl, full, defaultSet] = await Promise.all([
    load('interactive', 'browser_submit_job'), load('crawl', 'browser_act'), load('full'), load(),
  ]);
  const prefix = names => names.split(' ').map(name => `browser_${name}`);
  assert.deepEqual(interactive.names, prefix('list observe find wait capture extract feed act batch status'));
  assert.deepEqual(crawl.names, prefix('list feed status crawl crawl_rows jobs resume_job stop_job'));
  assert.deepEqual(full.names, prefix('list observe find wait capture extract feed act batch status crawl crawl_rows jobs submit_job resume_job stop_job'));
  const byName = new Map(JSON.parse(interactive.line).result.tools.map(entry => [entry.name, entry.inputSchema.properties]));
  for (const name of ['browser_observe', 'browser_find', 'browser_wait', 'browser_capture', 'browser_extract']) {
    assert.equal(byName.get(name).frameId.type, 'string');
  }
  assert.equal(byName.get('browser_wait').condition.anyOf[1].properties.frameId.type, 'string');
  assert.equal(byName.get('browser_act').frameId, undefined);
  assert.equal(defaultSet.line, full.line);
  assert.ok(interactive.bytes < full.bytes);
  assert.ok(crawl.bytes < full.bytes);
  t.diagnostic(`tools/list UTF-8 bytes, excluding line terminator: ${JSON.stringify({ interactive: interactive.bytes,
    crawl: crawl.bytes, full: full.bytes })}`);

  const invalid = await runCli(endpoint, ['mcp', '--toolset', 'typo'], input(requests));
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--toolset must be interactive, crawl or full/);
});
