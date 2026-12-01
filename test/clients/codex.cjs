'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const readline = require('node:readline');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { defaultEndpointFile } = require('../../src/gateway.cjs');

const folder = path.resolve(__dirname, '..', '..');

function configuration(endpointFile, fixtureApproval = false) {
  const launcher = path.join(folder, 'tools', 'taskmaster.cjs');
  const policy = fixtureApproval ? ',enabled_tools=["browser_observe","browser_act","browser_status"],tools={browser_observe={approval_mode="approve"},browser_act={approval_mode="approve"},browser_status={approval_mode="approve"}}' : '';
  return ['-c', `mcp_servers={taskmaster_probe={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(launcher)},"mcp"],env={TASKMASTER_ENDPOINT_FILE=${JSON.stringify(endpointFile)}},required=true${policy}}}`,
    '-c', 'analytics.enabled=false'];
}

async function probeCodex({ executable, endpointFile = defaultEndpointFile(), method = 'browser_list', arguments: args = {}, perform }) {
  const child = spawn(executable, ['app-server', ...configuration(endpointFile)], {
    cwd: folder, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = new Map();
  let requestId = 0;
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.resume();
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const pending = responses.get(message.id);
    if (!pending) return;
    responses.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(Error(message.error.message));
    else pending.resolve(message.result);
  });
  function request(name, params) {
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        responses.delete(id);
        reject(Error(`${name} timed out`));
      }, 12_000);
      responses.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, method: name, params })}\n`);
    });
  }
  function failRequests(error) {
    for (const { reject, timer } of responses.values()) {
      clearTimeout(timer);
      reject(error);
    }
    responses.clear();
  }
  child.on('error', failRequests);
  child.on('exit', code => failRequests(Error(`Codex app-server exited (${code})`)));
  child.stdin.on('error', failRequests);
  try {
    await request('initialize', { clientInfo: { name: 'taskmaster-client-probe', version: '0.1.0' },
      capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized"}\n');
    const session = await request('thread/start', { cwd: folder, ephemeral: true,
      sandbox: 'read-only', approvalPolicy: 'never' });
    const call = (tool, arguments_) => request('mcpServer/tool/call', { threadId: session.thread.id,
      server: 'taskmaster_probe', tool, arguments: arguments_ });
    return await (perform ? perform(call) : call(method, args));
  } finally {
    child.stdin.end();
    lines.close();
  }
}

async function probeCodexModel({ executable, endpointFile = defaultEndpointFile(), windowId, month }) {
  const inspected = await probeCodex({ executable, endpointFile, method: 'browser_status', arguments: { id: windowId } });
  const window = JSON.parse(inspected.content?.find(part => part.type === 'text')?.text || '{}');
  if (window.title !== '销售报表演示' || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.url)) {
    throw Error('Model probe approval is restricted to the local sales-report fixture');
  }
  const target = `${month} 月销售报表`;
  const prompt = `Use only server taskmaster_probe through its MCP tools. For window ${windowId}, observe the page, locate the unique ${target} row, then click its download button with the returned ref and revision. Wait for exact text 已请求 ${target}. Check browser_status and report the downloaded file name. Do not run shell commands or retry any click.`;
  const command = ['exec', '--ephemeral', '--ignore-user-config', '--json', '--sandbox', 'read-only', ...configuration(endpointFile, true),
    '-c', 'approval_policy="never"', '--color', 'never', prompt];
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(executable, command, { cwd: folder, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stream = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const timeline = [];
    const errors = [];
    let final = '';
    let usage;
    child.stderr.resume();
    const elapsed = () => Math.round(performance.now() - started);
    stream.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.item?.type === 'mcp_tool_call' && event.item.server === 'taskmaster_probe') {
        const detail = typeof event.item.error === 'string' ? event.item.error : event.item.error?.message;
        timeline.push({ event: event.type, tool: event.item.tool, ms: elapsed(), error: Boolean(event.item.error),
          matchedWindow: event.item.arguments?.id === windowId, detail: detail?.replace(/\b(?:sk-[A-Za-z0-9_-]+|Bearer [A-Za-z0-9_-]+)\b/g, '[REDACTED]').slice(0, 250) });
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message') final = event.item.text || '';
      if (event.type === 'turn.completed') usage = event.usage;
      if (['turn.failed', 'error'].includes(event.type)) {
        const detail = [event.message, event.error?.message].filter(Boolean).join(': ');
        errors.push(detail.replace(/\b(?:sk-[A-Za-z0-9_-]+|Bearer [A-Za-z0-9_-]+)\b/g, '[REDACTED]').slice(0, 300));
      }
    });
    const timer = setTimeout(() => child.kill(), 55_000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, ms: elapsed(), timeline, reportNamed: final.includes(`sales-${month}.csv`), usage, errors });
    });
  });
}

async function runReport(call, id, month) {
  const target = `${month} 月销售报表`;
  const filename = `sales-${month}.csv`;
  async function read(tool, args) {
    const result = await call(tool, { id, ...args });
    const text = result.content?.find(part => part.type === 'text')?.text;
    if (result.isError || !text) throw Error(text || `${tool} failed`);
    return { data: JSON.parse(text), bytes: Buffer.byteLength(text) };
  }
  const previousDownload = (await read('browser_status')).data.download?.path;
  const started = performance.now();
  const observation = await read('browser_observe');
  const observed = performance.now();
  const refs = observation.data.elements.filter(element => element.role === 'button' && element.name === '下载'
    && element.context?.includes(target));
  if (refs.length !== 1) throw Error(`Expected one actionable report row for ${target}`);
  const result = await read('browser_act', { type: 'click', ref: refs[0].ref, revision: observation.data.revision,
    waitFor: `已请求 ${target}` });
  const clicked = performance.now();
  if (!result.data.ok || !result.data.verified) throw Error(`Click was not verified: ${JSON.stringify(result.data)}`);
  for (let attempt = 0; attempt < 12; attempt++) {
    const download = (await read('browser_status')).data.download;
    if (download?.name === filename && download.path && download.path !== previousDownload) {
      const size = (await fs.stat(download.path)).size;
      if (size <= 0) throw Error(`Downloaded file is empty: ${filename}`);
      return { report: target, file: filename, fileBytes: size, observedBytes: observation.bytes, responseBytes: result.bytes,
        observeMs: Math.round(observed - started), actionMs: Math.round(clicked - observed) };
    }
    await delay(150);
  }
  throw Error(`Did not find a new ${filename} in the live window status`);
}

if (require.main === module) {
  const [executable, method, rawArgs = '{}', month = '11'] = process.argv.slice(2);
  if (!executable) {
    console.error('Usage: node test/clients/codex.cjs <codex.exe> [mcpTool] [jsonArguments] or <codex.exe> <report|model> <windowId> [month]');
    process.exitCode = 1;
  } else {
    const run = method === 'model' ? probeCodexModel({ executable, windowId: rawArgs, month })
      : probeCodex(method === 'report' ? { executable, perform: call => runReport(call, rawArgs, month) }
        : { executable, method, arguments: JSON.parse(rawArgs) });
    run.then(result => {
      console.log(JSON.stringify(result));
      if (result.isError || (method === 'model' && (!result.reportNamed || !result.timeline.some(event =>
        event.event === 'item.completed' && event.tool === 'browser_act' && !event.error)))) process.exitCode = 1;
    }, error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { probeCodex, probeCodexModel, runReport };
