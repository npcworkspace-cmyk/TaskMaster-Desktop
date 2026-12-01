'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { startGateway } = require('../src/gateway.cjs');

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

  const result = await runCli(endpoint, ['click', 'w1', 'r2', '--revision', 'scene-3', '--wait-for', '下载完成']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { action: 'act', args: {
    id: 'w1', type: 'click', ref: 'r2', revision: 'scene-3', waitFor: '下载完成',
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
