'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { PassThrough, Readable } = require('node:stream');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { startGateway, MAX_RESPONSE } = require('../src/gateway.cjs');
const { makeClient, serveMcp } = require('../tools/taskmaster.cjs');
const { version } = require('../package.json');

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
  const health = `http://127.0.0.1:${port}/health`;
  assert.equal((await fetch(health)).status, 403);
  assert.deepEqual(await (await fetch(health, { headers: { Authorization: `Bearer ${token}` } })).json(), { ready: true });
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
  assert.deepEqual(calls.at(-1), ['submitJob', { id: 'w2', filename: path.resolve('report.mjs'), project }]);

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
  assert.equal(messages[1].serverInfo.version, version);
  assert.ok(messages[2].tools.some(tool => tool.name === 'browser_act'));
  assert.deepEqual(JSON.parse(messages[3].content[0].text), { action: 'observe', args: { id: 'w1', since: 'scene-3' } });
  assert.equal(messages[4].isError, true);
  assert.match(messages[4].content[0].text, /BATCH_MODE_REQUIRED/);
});

test('the gateway compacts routine native geometry without changing references or response baselines', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-geometry-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const viewportBounds = { x: 130, y: 140, width: 150, height: 40 };
  const target = { ref: 'r0', role: 'button', name: '批准', context: 'Treasury', contextPath: ['December'], frameId: 'billing',
    matchedOn: ['name', 'context'], inView: true, actionable: true, visual: { viewportBounds, centerHit: 'target' } };
  const { visual: _visual, ...semanticTarget } = target;
  const archive = { ...target, ref: 'archive', context: 'Archive', visual: { viewportBounds, centerHit: 'occluded' } };
  const hidden = { ...target, ref: 'hidden', inView: false, visual: { viewportBounds, centerHit: 'no_hit' } };
  const extra = Array.from({ length: 20 }, (_, index) => ({ ...target, ref: 'routine-' + index }));
  const snapshot = { source: 'chromium-scene', mode: 'full', revision: 'fresh-revision', cacheKey: 'cache-a',
    visualSpace: 'renderer-css-viewport', ambiguous: true, elements: [target, archive, hidden, ...extra], removed: [] };
  const delta = { ...snapshot, mode: 'delta', revision: 'next-revision', cacheKey: 'cache-b', elements: [target], removed: ['old'] };
  const receipt = { ok: true, verified: true, blocker: archive, snapshot: delta };
  const staleReceipt = { ok: false, verified: false, code: 'stale_ref', snapshot };
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push([action, args]);
    assert.equal(Object.hasOwn(args, 'geometry'), false);
    if (action === 'act') {
      assert.equal(args.ref, target.ref);
      if (args.revision !== snapshot.revision) return staleReceipt;
    }
    if (action === 'wait') assert.equal(args.since, snapshot.cacheKey);
    if (action === 'batch') return { results: [receipt, { ...receipt, snapshot }] };
    if (action === 'wait' || action === 'act') return receipt;
    return snapshot;
  } });
  t.after(async () => {
    await gateway.close();
    await fs.rmdir(dir);
  });

  const { port, token } = JSON.parse(await fs.readFile(endpoint, 'utf8'));
  const post = async (action, args) => {
    const response = await fetch(`http://127.0.0.1:${port}/command`, { method: 'POST', headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ action, args }) });
    const raw = await response.text();
    assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(raw));
    return { status: response.status, data: JSON.parse(raw), bytes: Buffer.byteLength(raw) };
  };
  const compact = await post('observe', { id: 'window', since: 'earlier-cache' });
  const full = await post('observe', { id: 'window', since: 'earlier-cache', geometry: true });
  assert.equal(compact.status, 200);
  assert.equal(full.status, 200);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(full.data.result, snapshot);
  assert.deepEqual(compact.data.result.elements.slice(0, 3), [semanticTarget, archive, hidden]);
  assert.deepEqual(compact.data.result, { ...snapshot, elements: [semanticTarget, archive, hidden,
    ...extra.map(({ ref }) => ({ ...semanticTarget, ref }))] });
  assert.ok(full.bytes - compact.bytes > 1500, { full: full.bytes, compact: compact.bytes });
  t.diagnostic(`HTTP UTF-8 response bytes: compact=${compact.bytes}, geometry=${full.bytes}`);

  const stale = await post('act', { id: 'window', ref: compact.data.result.elements[0].ref, revision: 'old-revision' });
  assert.deepEqual(stale.data.result, { ...staleReceipt, snapshot: compact.data.result });

  const waited = await post('wait', { id: 'window', since: compact.data.result.cacheKey });
  const compactDelta = { ...delta, elements: [semanticTarget] };
  delete compactDelta.visualSpace;
  assert.deepEqual(waited.data.result, { ...receipt, snapshot: compactDelta });

  const actions = ['click', 'window', compact.data.result.elements[0].ref, '--revision', compact.data.result.revision];
  const clicked = await runCli(endpoint, actions);
  assert.equal(clicked.code, 0, clicked.stderr);
  assert.deepEqual(JSON.parse(clicked.stdout), { ...receipt, snapshot: compactDelta });
  const clickGeometry = await runCli(endpoint, [...actions, '--geometry']);
  assert.equal(clickGeometry.code, 0, clickGeometry.stderr);
  assert.deepEqual(JSON.parse(clickGeometry.stdout), receipt);

  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'browser_find', arguments: { id: 'window', query: '批准' } } },
    { id: 4, method: 'tools/call', params: { name: 'browser_batch', arguments: { id: 'window', steps: [{ type: 'reload' }] } } },
    { id: 5, method: 'tools/call', params: { name: 'browser_batch', arguments: {
      id: 'window', geometry: true, steps: [{ type: 'reload' }],
    } } },
  ];
  const mcp = await runCli(endpoint, ['mcp', '--toolset', 'interactive'],
    requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n');
  assert.equal(mcp.code, 0, mcp.stderr);
  const replies = new Map(mcp.stdout.trim().split('\n').map(JSON.parse).map(message => [message.id, message.result]));
  for (const tool of replies.get(2).tools) {
    const expected = ['browser_observe', 'browser_find', 'browser_wait', 'browser_act', 'browser_batch'].includes(tool.name);
    assert.equal(tool.inputSchema.properties.geometry?.type, expected ? 'boolean' : undefined);
  }
  const output = id => JSON.parse(replies.get(id).content[0].text);
  assert.deepEqual(output(3), compact.data.result);
  assert.deepEqual(output(4), { results: [{ ...receipt, snapshot: compactDelta }, { ...receipt, snapshot: compact.data.result }] });
  assert.deepEqual(output(5), { results: [receipt, { ...receipt, snapshot }] });

  const called = calls.length;
  assert.equal((await post('observe', { id: 'window', geometry: 'true' })).status, 400);
  assert.equal((await post('capture', { id: 'window', geometry: true })).status, 400);
  assert.equal((await post('find', { id: 'window', query: '批准', exact: 'true' })).status, 400);
  assert.equal((await post('find', { id: 'window', query: '批准', context: 'x'.repeat(201) })).status, 400);
  const invalid = await runCli(endpoint, ['list', '--geometry']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--geometry is only available/);
  assert.equal(calls.length, called);
  assert.equal(snapshot.elements[0].visual.centerHit, 'target');
});

test('compact action receipts shorten MCP results while preserving recovery evidence', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-receipt-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const snapshot = { url: 'https://example.com/orders', title: 'Orders', revision: 'after-1', cacheKey: 'order-delta',
    source: 'chromium-scene', mode: 'delta', truncated: true,
    elements: Array.from({ length: 30 }, (_, index) => ({ ref: `r${index}`, name: '打开订单', role: 'link',
      context: `Order ${index}`, frameId: 'orders' })) };
  const success = { ok: true, verified: true, download: { filename: 'orders.csv' }, snapshot };
  const cases = {
    stale: { ok: false, verified: false, code: 'stale_ref', snapshot },
    blocked: { ...success, blocker: { ref: 'blocker', name: 'Choose account', frameId: 'orders' } },
    unverified: { ...success, verified: false },
    ambiguous: { ...success, snapshot: { ...snapshot, ambiguous: true } },
    modal: { ...success, snapshot: { ...snapshot, dialogs: [{ ref: 'dialog', name: 'Confirm', actions: [{ ref: 'cancel' }] }] } },
  };
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    assert.ok(['act', 'wait'].includes(action));
    assert.equal(args.receiptOnly, args.operationId === 'geometry' ? undefined : true,
      'Explicit geometry takes priority over compact engine receipts');
    return cases[args.id] || success;
  } });
  t.after(async () => { await gateway.close(); await fs.rmdir(dir); });

  const { url, title, revision, source, truncated } = snapshot;
  const compact = { ok: true, verified: true, download: success.download, page: { url, title, revision, source, truncated } };
  const cli = await runCli(endpoint, ['click', 'w1', 'r1', '--revision', 'before-1', '--receipt']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), compact);
  const invalid = await runCli(endpoint, ['observe', 'w1', '--receipt']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--receipt is only available/);

  const requests = [];
  const add = (method, params) => requests.push({ jsonrpc: '2.0', id: requests.length + 1, method, params });
  const call = (name, args) => add('tools/call', { name, arguments: args });
  add('initialize', { protocolVersion: '2025-11-25' });
  add('tools/list');
  const args = { id: 'w1', type: 'click', ref: 'r1', revision: 'before-1' };
  call('browser_act', { ...args, operationId: 'geometry' });
  call('browser_act', { ...args, receiptOnly: true });
  call('browser_act', { ...args, operationId: 'geometry', receiptOnly: true, geometry: true });
  call('browser_wait', { id: 'w1', condition: 'Orders saved', receiptOnly: true });
  for (const id of Object.keys(cases)) call('browser_act', { ...args, id, receiptOnly: true });
  call('browser_act', { ...args, receiptOnly: 'yes' });
  const result = await runCli(endpoint, ['mcp', '--toolset', 'interactive'], requests.map(request => JSON.stringify(request)).join('\n') + '\n');
  assert.equal(result.code, 0, result.stderr);
  const lines = new Map(result.stdout.trim().split('\n').map(line => [JSON.parse(line).id, line]));
  const response = id => JSON.parse(lines.get(id)).result;
  const checkText = id => JSON.parse(response(id).content[0].text);
  for (const name of ['browser_act', 'browser_wait']) {
    const tool = response(2).tools.find(entry => entry.name === name);
    assert.equal(tool.inputSchema.properties.receiptOnly.type, 'boolean');
  }
  assert.deepEqual(checkText(3), success);
  assert.deepEqual(checkText(4), compact);
  assert.deepEqual(checkText(5), success);
  assert.deepEqual(checkText(6), compact);
  Object.values(cases).forEach((value, index) => assert.deepEqual(checkText(7 + index), value));
  assert.equal(response(12).isError, true);
  assert.match(response(12).content[0].text, /receiptOnly must be a boolean/);
  const fullBytes = Buffer.byteLength(lines.get(3));
  const compactBytes = Buffer.byteLength(lines.get(4));
  assert.ok(compactBytes < fullBytes / 3);
  t.diagnostic(`MCP stdio line bytes: full=${fullBytes}, receipt=${compactBytes}`);
});

test('named clicks use the existing single-action route and require exact target and outcome', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-match-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push({ action, args });
    return { action, args };
  } });
  t.after(async () => { await gateway.close(); await fs.rmdir(dir); });
  const match = { name: '查询', role: 'button', context: '12 月报表', frameId: 'result-frame' };
  const waitFor = { selector: '#result', state: 'visible', frameId: match.frameId };
  const args = { id: 'w1', type: 'click', match, operationId: 'order-12', waitFor };
  const cli = await runCli(endpoint, ['click-match', 'w1', match.name, '--role', match.role,
    '--context', match.context, '--frame', match.frameId, '--op', args.operationId, '--wait-for', JSON.stringify(waitFor)]);
  assert.equal(cli.code, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { action: 'act', args });
  const disclosure = { id: args.id, type: 'click', match: { name: 'When to apply', role: 'disclosuretriangle' },
    waitFor: 'Apply before you travel' };
  const expanded = await runCli(endpoint, ['click-match', disclosure.id, disclosure.match.name,
    '--role', disclosure.match.role, '--wait-for', disclosure.waitFor]);
  assert.equal(expanded.code, 0, expanded.stderr);
  assert.deepEqual(JSON.parse(expanded.stdout), { action: 'act', args: disclosure });
  for (const command of [
    ['click-match', 'w1', match.name, '--role', 'button'],
    ['click-match', 'w1', match.name, '--wait-for', '查询完成'],
  ]) {
    const invalid = await runCli(endpoint, command);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /click-match needs/);
  }

  const rejected = [
    { ...args, ref: 'r1' }, { ...args, type: 'fill' }, { ...args, waitFor: undefined },
    { ...args, waitFor: { timeoutMs: 1000 } }, { ...args, match: { ...match, context: ' ' } },
    { ...args, match: { ...match, role: 'heading' } }, { ...args, match: { role: 'button' } },
  ];
  const requests = [
    { method: 'initialize', params: { protocolVersion: '2025-11-25' } }, { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'browser_act', arguments: args } },
    ...rejected.map(args => ({ method: 'tools/call', params: { name: 'browser_act', arguments: args } })),
    { method: 'tools/call', params: { name: 'browser_batch', arguments: { id: 'w1', steps: [args] } } },
  ];
  const mcp = await runCli(endpoint, ['mcp', '--toolset', 'interactive'],
    requests.map((request, index) => JSON.stringify({ jsonrpc: '2.0', id: index + 1, ...request })).join('\n') + '\n');
  assert.equal(mcp.code, 0, mcp.stderr);
  const messages = new Map(mcp.stdout.trim().split('\n').map(line => {
    const { id, result } = JSON.parse(line);
    return [id, result];
  }));
  const catalog = messages.get(2).tools;
  const act = catalog.find(tool => tool.name === 'browser_act');
  const batch = catalog.find(tool => tool.name === 'browser_batch');
  assert.deepEqual(act.inputSchema.properties.match.required, ['name', 'role']);
  assert.ok(act.inputSchema.properties.match.properties.role.enum.includes('disclosuretriangle'));
  assert.equal(act.annotations?.readOnlyHint, undefined);
  assert.equal(batch.inputSchema.properties.steps.then.items.properties.match, undefined);
  assert.deepEqual(JSON.parse(messages.get(3).content[0].text), { action: 'act', args });
  for (let id = 4; id <= requests.length; id++) {
    const { isError, content } = messages.get(id);
    assert.equal(isError, true);
    assert.match(content[0].text, /Use match with/);
  }
  assert.deepEqual(calls, [{ action: 'act', args }, { action: 'act', args: disclosure }, { action: 'act', args },
    { action: 'disconnectTaskSession', args: {} }]);
});

test('CLI forwards field-bound clicks and the new single-control actions', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-field-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push({ action, args });
    return { ok: true, verified: true };
  } });
  t.after(async () => { await gateway.close(); await fs.rmdir(dir); });
  const waitFor = { targetText: '已暂停', targetField: '活动状态', recordId: 'A-821' };
  for (const argv of [
    ['click-match', 'w1', '暂停', '--role', 'button', '--context', '活动 A-821', '--wait-for', JSON.stringify(waitFor)],
    ['press', 'w1', 'Enter', '--ref', 'e1', '--revision', 'r1'],
    ['select-option', 'w1', 'e2', '投放中', '--label', '--revision', 'r1'],
    ['hover', 'w1', 'e3', '--revision', 'r1'],
    ['find', 'w1', '暂停活动 A-821', '--task'],
  ]) {
    const result = await runCli(endpoint, argv);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.deepEqual(calls[0].args.waitFor, waitFor);
  assert.deepEqual(calls[1].args, { id: 'w1', type: 'press', key: 'Enter', ref: 'e1', revision: 'r1' });
  assert.deepEqual(calls[2].args.option, { label: '投放中' });
  assert.deepEqual(calls[3].args, { id: 'w1', type: 'hover', ref: 'e3', revision: 'r1' });
  assert.equal(calls[4].args.task, true);
});

test('single named checkbox actions forward the desired boolean through CLI and MCP', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-checked-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push([action, args]);
    return { ok: true, verified: true, checked: args.checked };
  } });
  t.after(async () => { await gateway.close(); await fs.rmdir(dir); });
  const args = { id: 'w1', type: 'setChecked', checked: false, receiptOnly: true,
    match: { name: '只显示有库存', role: 'checkbox', context: '库存筛选', frameId: 'catalogue' } };
  const cli = await runCli(endpoint, ['set-checked', args.id, '--name', args.match.name, '--checked', 'false',
    '--context', args.match.context, '--frame', args.match.frameId, '--receipt']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { ok: true, verified: true, checked: false });
  const invalid = await runCli(endpoint, ['set-checked', args.id, '--name', args.match.name, '--checked', 'no']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--checked true or false/);

  const requests = [{ method: 'initialize', params: { protocolVersion: '2025-11-25' } }, { method: 'tools/list' }];
  const call = (name, args) => requests.push({ method: 'tools/call', params: { name, arguments: args } });
  const set = { ...args, checked: true };
  call('browser_act', set);
  for (const invalid of [{ checked: 'false' }, { checked: undefined }, { match: { ...args.match, role: 'button' } },
    { match: undefined }, { ref: 'r1' }, { waitFor: 'ready' }]) call('browser_act', { ...args, ...invalid });
  call('browser_batch', { id: args.id, steps: [{ type: args.type, match: args.match, checked: true }] });
  const mcp = await runCli(endpoint, ['mcp', '--toolset', 'interactive'], requests.map((request, index) =>
    JSON.stringify({ jsonrpc: '2.0', id: index + 1, ...request })).join('\n') + '\n');
  assert.equal(mcp.code, 0, mcp.stderr);
  const replies = new Map(mcp.stdout.trim().split('\n').map(line => {
    const { id, result } = JSON.parse(line);
    return [id, result];
  }));
  const catalog = replies.get(2).tools;
  const act = catalog.find(tool => tool.name === 'browser_act');
  const batch = catalog.find(tool => tool.name === 'browser_batch');
  assert.ok(act.inputSchema.properties.type.enum.includes('setChecked'));
  assert.match(act.description, /setChecked requires match with role checkbox and checked/);
  assert.match(act.description, /omit ref and waitFor/i);
  assert.equal(act.inputSchema.properties.checked.type, 'boolean');
  assert.ok(act.inputSchema.properties.match.properties.role.enum.includes('checkbox'));
  assert.equal(act.annotations?.readOnlyHint, undefined);
  assert.ok(!batch.inputSchema.properties.steps.then.items.properties.type.enum.includes('setChecked'));
  assert.ok(batch.inputSchema.properties.steps.else.items.oneOf.some(step => step.properties.type.const === 'setChecked'));
  assert.deepEqual(JSON.parse(replies.get(3).content[0].text), { ok: true, verified: true, checked: true });
  for (let id = 4; id <= requests.length; id++) assert.equal(replies.get(id).isError, true);
  assert.deepEqual(calls, [['act', args], ['act', set], ['disconnectTaskSession', {}]]);
});

test('file selection is a single MCP and CLI action with an explicit absolute path and recent ref', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-upload-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const file = path.join(dir, 'report draft.csv');
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push([action, args]);
    return { ok: true, verified: true, upload: { files: [{ name: 'report draft.csv', bytes: 23 }] } };
  } });
  t.after(async () => { await gateway.close(); await fs.rmdir(dir); });

  const params = { id: 'w1', type: 'upload', ref: 'r2', revision: 'scene-3', files: [file] };
  const cli = await runCli(endpoint, ['upload', params.id, params.ref, file, '--revision', params.revision, '--receipt']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).upload.files[0].name, 'report draft.csv');
  const requests = [
    { method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'tools/list' },
    ...[
      params, { ...params, files: ['relative.csv'] }, { ...params, revision: undefined },
      { ...params, files: [] }, { ...params, waitFor: 'some text' }, { ...params, type: 'click' },
    ].map(args => ({ method: 'tools/call', params: { name: 'browser_act', arguments: args } })),
    { method: 'tools/call', params: { name: 'browser_batch', arguments: {
      id: params.id, steps: [{ type: 'upload', ref: params.ref, revision: params.revision, files: [file] }],
    } } },
  ];
  const mcp = await runCli(endpoint, ['mcp'], requests.map((request, index) =>
    JSON.stringify({ jsonrpc: '2.0', id: index + 1, ...request })).join('\n') + '\n');
  assert.equal(mcp.code, 0, mcp.stderr);
  const replies = mcp.stdout.trim().split('\n').map(JSON.parse);
  const resultFor = id => replies.find(reply => reply.id === id).result;
  const act = resultFor(2).tools.find(entry => entry.name === 'browser_act');
  assert.ok(act.inputSchema.properties.type.enum.includes('upload'));
  assert.equal(act.inputSchema.properties.files.maxItems, 10);
  assert.equal(JSON.parse(resultFor(3).content[0].text).verified, true);
  for (let id = 4; id <= requests.length; id++) assert.equal(resultFor(id).isError, true);
  assert.deepEqual(calls, [['act', { ...params, receiptOnly: true }], ['act', params], ['disconnectTaskSession', {}]]);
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
    [['jobs', '--recoverable', '--limit', '3'], ['jobs', { recoverableOnly: true, limit: 3 }]],
    [['resume-job', 'c1'], ['resumeJob', { jobId: 'c1' }]],
    [['cancel-job', 'c1', '--confirm'], ['cancelJob', { jobId: 'c1', userConfirmed: true }]],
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
  const exact = await runCli(endpoint, ['find', 'w1', '下载', '--role', 'button', '--exact', '--context', '12 月报表']);
  assert.equal(exact.code, 0, exact.stderr);
  assert.deepEqual(JSON.parse(exact.stdout), { action: 'find', args: { id: 'w1', query: '下载', role: 'button', exact: true, context: '12 月报表' } });
  const invalidContext = await runCli(endpoint, ['find', 'w1', '下载', '--context', '   ']);
  assert.equal(invalidContext.code, 1);
  assert.match(invalidContext.stderr, /nonempty context/);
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
  const service = 'list profiles update_profile open close finish_task service request_collection wait_collection';
  const interactiveService = 'list profiles credentials site_skill update_profile open close finish_task service request_collection';
  const fullService = 'list profiles credentials site_skill update_profile open close finish_task service request_collection wait_collection';
  const handoff = ' status request_verification wait_handoff resume_verification';
  assert.deepEqual(interactive.names, prefix(interactiveService + ' observe find wait capture diagnostic page_errors extract feed act batch' + handoff + ' jobs'));
  assert.deepEqual(crawl.names, prefix(service + ' diagnostic feed' + handoff + ' crawl fanout crawl_rows jobs wait_job resume_job stop_job cancel_job'));
  assert.deepEqual(full.names, prefix(fullService + ' observe find wait capture set_viewport diagnostic page_errors extract feed act batch' + handoff +
    ' crawl fanout crawl_rows jobs wait_job job_result submit_job resume_job script_versions rerun_script stop_job cancel_job'));
  const byName = new Map(JSON.parse(interactive.line).result.tools.map(entry => [entry.name, entry.inputSchema.properties]));
  assert.equal(byName.get('browser_open').taskId.maxLength, 80);
  assert.equal(byName.get('browser_open').ephemeral.type, 'boolean');
  assert.deepEqual(byName.get('browser_finish_task'), { taskId: byName.get('browser_open').taskId });
  assert.equal(byName.get('browser_batch').steps.maxItems, 8);
  for (const name of ['browser_observe', 'browser_find', 'browser_wait', 'browser_capture', 'browser_extract']) {
    assert.equal(byName.get(name).frameId.type, 'string');
  }
  assert.equal(byName.get('browser_wait').condition.anyOf[1].properties.frameId.type, 'string');
  assert.equal(byName.get('browser_extract').offset.minimum, 0);
  assert.equal(byName.get('browser_act').frameId.type, 'string');
  for (const key of ['Enter', 'Escape', 'ArrowDown', 'Tab', 'Backspace', 'Ctrl+A', 'Ctrl+C', 'Ctrl+V', 'Ctrl+Z']) {
    assert.ok(byName.get('browser_act').key.enum.includes(key), key);
  }
  assert.ok(byName.get('browser_act').type.enum.includes('selectOption'));
  assert.equal(byName.get('browser_act').waitFor.anyOf[1].properties.targetField.type, 'string');
  assert.equal(byName.get('browser_find').exact.type, 'boolean');
  assert.equal(byName.get('browser_find').context.maxLength, 200);
  const tools = JSON.parse(interactive.line).result.tools;
  assert.equal(tools.find(entry => entry.name === 'browser_profiles').annotations.readOnlyHint, true);
  assert.equal(tools.find(entry => entry.name === 'browser_jobs').annotations.readOnlyHint, true);
  const cancel = JSON.parse(full.line).result.tools.find(entry => entry.name === 'browser_cancel_job');
  assert.equal(cancel.annotations.destructiveHint, true);
  assert.equal(cancel.inputSchema.properties.userConfirmed.const, true);
  assert.equal(tools.find(entry => entry.name === 'browser_finish_task').annotations.destructiveHint, true);
  for (const name of ['browser_open', 'browser_request_collection', 'browser_request_verification', 'browser_resume_verification']) {
    assert.equal(tools.find(entry => entry.name === name).annotations?.readOnlyHint, undefined);
  }
  assert.equal(defaultSet.line, full.line);
  assert.ok(interactive.bytes < full.bytes);
  assert.ok(crawl.bytes < full.bytes);
  t.diagnostic(`tools/list UTF-8 bytes, excluding line terminator: ${JSON.stringify({ interactive: interactive.bytes,
    crawl: crawl.bytes, full: full.bytes })}`);

  const invalid = await runCli(endpoint, ['mcp', '--toolset', 'typo'], input(requests));
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--toolset must be interactive, crawl or full/);
});

test('MCP sends workflow directions and exposes the runnable job contract without launching the app', async () => {
  const endpoint = path.join(os.tmpdir(), 'taskmaster-unused-workflow-test-endpoint.json');
  const uri = 'taskmaster://docs/job-contract';
  const messages = [
    { method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'resources/list' },
    { method: 'resources/read', params: { uri } },
    { method: 'resources/read', params: { uri: 'file:///README.md' } },
  ].map((request, id) => JSON.stringify({ jsonrpc: '2.0', id, ...request })).join('\n') + '\n';
  const run = await runCli(endpoint, ['mcp'], messages);
  assert.equal(run.code, 0, run.stderr);
  const [initialize, list, read, missing] = run.stdout.trim().split('\n').map(JSON.parse);
  assert.ok(initialize.result.capabilities.resources);
  for (const name of ['browser_extract', 'browser_feed', 'browser_crawl', 'browser_submit_job']) {
    assert.ok(initialize.result.instructions.includes(name));
  }
  assert.match(initialize.result.instructions, /Before giving your final answer, call browser_finish_task with this task’s taskId/);
  assert.match(initialize.result.instructions, /durable local task ledger/);
  assert.match(initialize.result.instructions, /purpose, Profile name and progress/);
  assert.ok(list.result.resources.some(resource => resource.uri === uri));
  const document = read.result.contents[0];
  assert.equal(document.uri, uri);
  assert.match(document.text, /export async function run/);
  assert.match(document.text, /browser_job_result/);
  assert.ok(missing.error);
});

test('short CLI provisions windows and sends only a collection advisory', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-profile-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const calls = [];
  const gateway = await startGateway({ endpointFile: endpoint, dispatch(action, args) {
    calls.push([action, args]);
    return { action, args };
  } });
  t.after(async () => {
    await gateway.close();
    await fs.rmdir(dir);
  });
  for (const [input, expected] of [
    [['profiles'], ['profiles', {}]],
    [['service'], ['service', {}]],
    [['wake'], ['service', {}]],
    [['open', 'https://example.org/', '--profile', '已授权'], ['open', { url: 'https://example.org/', profile: '已授权' }]],
    [['open', '--new-profile', '测试'], ['open', { newProfile: '测试' }]],
    [['request-collection', 'w1', '收集当前网站上的公开目录'], ['requestCollection', { id: 'w1', reason: '收集当前网站上的公开目录' }]],
  ]) {
    const result = await runCli(endpoint, input);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(calls.at(-1), expected);
  }
  const count = calls.length;
  const denied = await runCli(endpoint, ['open', '--profile', 'A', '--new-profile', 'B']);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /Choose --profile or --new-profile/);
  for (const [name, args] of [
    ['browser_open', { profile: 'A', newProfile: 'B' }],
    ['browser_request_collection', { id: 'w1', reason: 'An advisory', enableBatchMode: true }],
  ]) {
    const input = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
    ];
    const result = await runCli(endpoint, ['mcp'], input.map(message => JSON.stringify(message)).join('\n') + '\n');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim().split('\n').map(JSON.parse).find(message => message.id === 2).result.isError, true);
  }
  assert.deepEqual(calls.slice(count), [['disconnectTaskSession', {}]]);
});

test('MCP discovery stays passive and concurrent commands share one background startup', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-wake-gateway-'));
  const endpoint = path.join(dir, 'endpoint.json');
  await fs.writeFile(endpoint, JSON.stringify({ port: 1, token: 'a'.repeat(64) }));
  const actions = [];
  let launches = 0;
  let gateway;
  const client = makeClient(endpoint, { async launch(file) {
    assert.equal(file, endpoint);
    launches += 1;
    gateway = await startGateway({ endpointFile: endpoint, dispatch(action) {
      actions.push(action);
      return { ready: true, action };
    } });
  } });
  t.after(async () => {
    client.close();
    await gateway?.close();
    await fs.rm(endpoint, { force: true });
    await fs.rmdir(dir);
  });
  const initialization = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ];
  const output = new PassThrough();
  output.resume();
  await serveMcp(client, Readable.from(initialization.map(message => JSON.stringify(message) + '\n')), output);
  assert.equal(launches, 0);
  assert.deepEqual(await Promise.all([client.send('profiles', {}), client.send('service', {})]), [
    { ready: true, action: 'profiles' }, { ready: true, action: 'service' },
  ]);
  assert.equal(launches, 1);
  assert.deepEqual(actions.sort(), ['profiles', 'service']);
});

test('a connection loss after receiving a mutation is never replayed', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-no-retry-'));
  const endpoint = path.join(dir, 'endpoint.json');
  let commands = 0;
  const server = createServer((request, response) => {
    if (request.url === '/health') return response.end('{"ready":true}');
    request.resume();
    request.on('end', () => {
      commands += 1;
      response.destroy();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await fs.writeFile(endpoint, JSON.stringify({ port: server.address().port, token: 'a'.repeat(64) }));
  const client = makeClient(endpoint, { launch() { assert.fail('Do not launch after an in-flight failure'); } });
  t.after(async () => {
    client.close();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(endpoint);
    await fs.rmdir(dir);
  });
  await assert.rejects(client.send('open', { newProfile: 'Open Once' }));
  assert.equal(commands, 1);
});

test('agent activity labels authenticated commands without exposing request data', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-agent-activity-'));
  const endpoint = path.join(dir, 'endpoint.json');
  const activity = [];
  let cleanupCount = 0;
  const gateway = await startGateway({
    endpointFile: endpoint,
    async onClientActivity(event) {
      activity.push({ ...event });
      throw Error('monitor is unavailable');
    },
    dispatch(action) {
      if (action === 'status') return { running: true };
      if (action === 'open') return { id: 'w-opened' };
      if (action === 'disconnectTaskSession') {
        cleanupCount++;
        return { closed: 1, skipped: [] };
      }
      if (action === 'act') return { ok: true, verified: false };
      if (action === 'requestCollection') throw Error('collection unavailable');
      throw Error('Unexpected QA action');
    },
  });
  t.after(async () => {
    await gateway.close();
    await fs.rmdir(dir);
  });
  const encode = messages => messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n') + '\n';
  const initial = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25',
      clientInfo: { name: ' Codex\u202e https://local.invalid/secret sk-privateExample1234 ' } } },
    { id: 2, method: 'tools/list' },
  ];
  const passive = await runCli(endpoint, ['mcp'], encode(initial));
  assert.equal(passive.code, 0);
  assert.deepEqual(activity, []);
  assert.equal(cleanupCount, 0);
  const { port, token } = JSON.parse(await fs.readFile(endpoint, 'utf8'));
  const headers = { 'X-Taskmaster-Agent-Id': 'test-client', 'X-Taskmaster-Agent-Name': 'Untrusted' };
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(base + '/command', { method: 'POST', headers, body: '{"action":"profiles"}' })).status, 403);
  assert.equal((await fetch(base + '/health', { headers: { ...headers, Authorization: `Bearer ${token}` } })).status, 200);
  assert.deepEqual(activity, []);
  const first = await runCli(endpoint, ['mcp'], encode([...initial,
    { id: 3, method: 'tools/call', params: { name: 'browser_status', arguments: { id: 'w-first' } } },
    { id: 4, method: 'tools/call', params: { name: 'browser_act', arguments: {
      id: 'w-second', type: 'fill', text: 'sk-from-private-payload', ref: 'r1',
    } } },
  ]));
  assert.equal(first.code, 0, first.stderr);
  const associated = activity.filter(event => event.name === 'Codex');
  assert.equal(associated.length, 6);
  assert.ok(associated.some(event => event.action === 'disconnectTaskSession' && event.phase === 'completed'));
  assert.equal(new Set(associated.map(event => event.id)).size, 1);
  assert.match(associated[0].id, /^mcp-[a-f\d-]{36}$/);
  assert.ok(associated.some(event => event.action === 'act' && event.windowId === 'w-second' && event.phase === 'failed'));
  assert.ok(!JSON.stringify(activity).includes('private'));
  assert.ok(!JSON.stringify(activity).includes('invalid'));

  const explicit = await runCli(endpoint, ['mcp', '--agent', '甲 Agent'], encode([...initial,
    { id: 3, method: 'tools/call', params: { name: 'browser_open', arguments: { url: 'https://example.org/private' } } },
    { id: 4, method: 'tools/call', params: { name: 'browser_request_collection', arguments: {
      id: 'w-opened', reason: 'https://example.org/do-not-log',
    } } },
  ]));
  assert.equal(explicit.code, 0, explicit.stderr);
  const labelled = activity.filter(event => event.name === '甲 Agent');
  assert.equal(new Set(labelled.map(event => event.id)).size, 1);
  assert.notEqual(labelled[0].id, associated[0].id);
  assert.ok(labelled.some(event => event.action === 'open' && event.phase === 'completed' && event.windowId === 'w-opened'));
  assert.equal(cleanupCount, 2);
  assert.ok(labelled.some(event => event.action === 'requestCollection' && event.phase === 'failed'));
  assert.ok(!JSON.stringify(activity).includes('example.org'));

  for (const window of ['w-cli-a', 'w-cli-b']) {
    const result = await runCli(endpoint, ['status', window, '--agent', 'QA CLI']);
    assert.equal(result.code, 0, result.stderr);
  }
  const cliEvents = activity.filter(event => event.name === 'QA CLI');
  assert.equal(cliEvents.length, 4);
  assert.equal(new Set(cliEvents.map(event => event.id)).size, 1);
  assert.deepEqual(new Set(cliEvents.map(event => event.windowId)), new Set(['w-cli-a', 'w-cli-b']));
});

test('MCP task finish follows pending opens in its group and disconnect cleans up the same connection', async () => {
  const openFirst = Promise.withResolvers();
  const finishSecond = Promise.withResolvers();
  const calls = [];
  const client = { async send(action, args, identity, options) {
    calls.push({ action, args, identity, options });
    if (action === 'open' && args.taskId === 'first') await openFirst.promise;
    if (action === 'finishTask' && args.taskId === 'second') finishSecond.resolve();
    return action === 'open' ? { id: args.taskId } : { closed: 1, skipped: [] };
  } };
  const output = new PassThrough();
  const replies = [];
  output.on('data', buffer => replies.push(JSON.parse(buffer.toString())));
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    ...[
      ['browser_open', { taskId: 'first' }], ['browser_finish_task', { taskId: 'first' }],
      ['browser_open', { taskId: 'second' }], ['browser_finish_task', { taskId: 'second' }],
      ['browser_finish_task', { taskId: 'invalid group' }], ['browser_finish_task', { all: true }],
    ].map(([name, args], index) => ({ id: index + 2, method: 'tools/call', params: { name, arguments: args } })),
  ];
  const serving = serveMcp(client, Readable.from(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')), output);
  await finishSecond.promise;
  assert.ok(!calls.some(call => call.action === 'finishTask' && call.args.taskId === 'first'));
  openFirst.resolve();
  await serving;
  assert.equal(calls.filter(call => call.action === 'finishTask').length, 2);
  const cleanup = calls.at(-1);
  assert.equal(cleanup.action, 'disconnectTaskSession');
  assert.deepEqual(cleanup.args, {});
  assert.equal(cleanup.options.connectedOnly, true);
  assert.ok(cleanup.options.signal instanceof AbortSignal);
  assert.match(cleanup.identity.id, /^mcp-[a-f\d-]{36}$/);
  assert.ok(calls.every(call => call.identity.id === cleanup.identity.id));
  assert.equal(replies.find(reply => reply.id === 6).error?.code, -32602);
  assert.equal(replies.find(reply => reply.id === 7).error?.code, -32602);
});

test('MCP runs same-task opens and scoped actions concurrently and isolates work after finish', { timeout: 5000 }, async () => {
  const before = Object.fromEntries(['open-a', 'open-b', 'act', 'batch'].map(key => [key, Promise.withResolvers()]));
  const overlap = Promise.withResolvers();
  const finishStarted = Promise.withResolvers();
  const releaseFinish = Promise.withResolvers();
  const otherStarted = Promise.withResolvers();
  const calls = [];
  const client = { async send(action, args) {
    const key = args.url || action;
    calls.push(key);
    if (before[key]) {
      if (Object.keys(before).every(name => calls.includes(name))) overlap.resolve();
      await before[key].promise;
    }
    if (key === 'other') otherStarted.resolve();
    if (action === 'finishTask') {
      finishStarted.resolve();
      await releaseFinish.promise;
    }
    return action === 'open' ? { id: key } : {};
  } };
  const output = new PassThrough();
  output.resume();
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    ...[
      ['browser_open', { taskId: 'group', url: 'open-a' }],
      ['browser_open', { taskId: 'group', url: 'open-b' }],
      ['browser_act', { taskId: 'group', id: 'wa', type: 'click' }],
      ['browser_batch', { taskId: 'group', id: 'wb', steps: [{ type: 'reload' }] }],
      ['browser_finish_task', { taskId: 'group' }],
      ['browser_open', { taskId: 'group', url: 'open-after' }],
      ['browser_open', { taskId: 'other', url: 'other' }],
    ].map(([name, args], index) => ({ id: index + 2, method: 'tools/call', params: { name, arguments: args } })),
  ];
  const serving = serveMcp(client, Readable.from(messages.map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')), output);
  await Promise.all([overlap.promise, otherStarted.promise]);
  assert.ok(!calls.includes('finishTask'));
  assert.ok(!calls.includes('open-after'));
  before['open-a'].resolve();
  before['open-b'].reject(Error('Failed open does not block finish'));
  before.act.resolve();
  before.batch.resolve();
  await finishStarted.promise;
  assert.ok(!calls.includes('open-after'));
  releaseFinish.resolve();
  await serving;
  assert.deepEqual(calls.slice(-3), ['finishTask', 'open-after', 'disconnectTaskSession']);
});

test('MCP abort cleans up an unconfirmed open without dispatching queued task work', { timeout: 5000 }, async () => {
  const openStarted = Promise.withResolvers();
  const releaseOpen = Promise.withResolvers();
  const calls = [];
  const terminate = new AbortController();
  const client = { async send(action, args) {
    calls.push({ action, args });
    if (action === 'open') {
      openStarted.resolve();
      await releaseOpen.promise;
    }
  } };
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const serving = serveMcp(client, input, output, { terminate: terminate.signal });
  input.write([
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    ...[
      ['browser_open', { taskId: 'group' }], ['browser_finish_task', { taskId: 'group' }],
      ['browser_open', { taskId: 'group' }],
    ].map(([name, args], index) => ({ id: index + 2, method: 'tools/call', params: { name, arguments: args } })),
  ].map(message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').join(''));
  await openStarted.promise;
  terminate.abort();
  input.end();
  releaseOpen.reject(Error('Open was received but the result was lost'));
  await serving;
  assert.deepEqual(calls.map(call => call.action), ['open', 'disconnectTaskSession']);
});
