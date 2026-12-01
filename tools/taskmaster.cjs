#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const readline = require('node:readline');
const { parseArgs } = require('node:util');
const { HOST, ROUTE, MAX_REQUEST, defaultEndpointFile } = require('../src/gateway.cjs');

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const string = { type: 'string' };
const id = { type: 'string', description: 'Window ID from browser_list' };
const actionProperties = {
  type: { enum: ['click', 'fill', 'navigate', 'back', 'reload', 'scroll'] },
  ref: { type: 'string', description: 'Exact element ref from a recent snapshot' },
  text: string,
  url: string,
  revision: string,
  scope: string,
  direction: { enum: ['up', 'down', 'left', 'right'] },
  amount: { type: 'number' },
  waitFor: { description: 'Expected visible text, download, or combined text, URL and download conditions', anyOf: [
    string, { type: 'object', properties: { text: string, url: string,
      download: { anyOf: [string, { type: 'boolean', const: true }] }, timeoutMs: { type: 'number' } },
      additionalProperties: false },
  ] },
};

const project = {
  type: 'object', additionalProperties: false,
  required: ['background', 'customLogic', 'purpose', 'range', 'stop', 'output', 'recovery'],
  properties: {
    background: { type: 'boolean', const: true }, customLogic: { type: 'boolean', const: true },
    purpose: string, range: string, stop: string, output: string, recovery: string,
  },
};

function tool(name, action, description, properties, required = []) {
  return { action, tool: { name, description, inputSchema: {
    type: 'object', properties, required, additionalProperties: false,
  } } };
}

const tools = [
  tool('browser_list', 'list', 'List browser windows and their states.', {}),
  tool('browser_observe', 'observe', 'Read actionable page semantics. Supply the last revision to get changes.', {
    id, since: string, scope: string, limit: { type: 'integer', minimum: 1, maximum: 200 },
  }, ['id']),
  tool('browser_act', 'act', 'Act on a window and return the result and relevant changes.', {
    id, ...actionProperties,
  }, ['id', 'type']),
  tool('browser_batch', 'batch', 'Run a short, already-known sequence of browser actions.', {
    id,
    steps: { type: 'array', minItems: 1, maxItems: 12, items: {
      type: 'object', properties: actionProperties, required: ['type'], additionalProperties: false,
    } },
  }, ['id', 'steps']),
  tool('browser_status', 'status', 'Check a window, including its manual batch-mode status.', { id }, ['id']),
  tool('browser_jobs', 'jobs', 'Check background jobs, optionally for a single window.', { id }),
  tool('browser_submit_job', 'submitJob', 'Submit a scoped MJS job only after the user enables batch mode in that window.', {
    id, filename: string, project,
  }, ['id', 'filename', 'project']),
  tool('browser_resume_job', 'resumeJob', 'Resume a job from its checkpoint in a window with batch mode enabled.', {
    id, jobId: string,
  }, ['id', 'jobId']),
  tool('browser_stop_job', 'stopJob', 'Stop a background browser job.', { jobId: string }, ['jobId']),
];

function makeClient(endpointFile) {
  const connection = new http.Agent({ keepAlive: true });
  let cachedEndpoint;

  async function send(action, args) {
    let endpoint;
    try {
      endpoint = await (cachedEndpoint ??= fs.readFile(endpointFile, 'utf8').then(JSON.parse));
      if (!endpoint || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 ||
          !/^[a-f0-9]{64}$/.test(endpoint.token)) throw Error('invalid endpoint');
    } catch {
      cachedEndpoint = null;
      throw Error('Start TaskMaster Desktop first or check TASKMASTER_ENDPOINT_FILE');
    }

    const body = JSON.stringify({ action, args });
    if (Buffer.byteLength(body) > MAX_REQUEST) throw Error('Command exceeds the input limit');
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: HOST,
        port: endpoint.port,
        path: ROUTE,
        method: 'POST',
        agent: connection,
        headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body) },
      }, response => {
        let source = '';
        response.setEncoding('utf8');
        response.on('data', part => { source += part; });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode === 403) cachedEndpoint = null;
          try {
            const data = JSON.parse(source);
            if (response.statusCode !== 200) {
              reject(Object.assign(Error(data.error || 'Browser command failed'), { code: data.code }));
            } else {
              resolve(data.result);
            }
          } catch (error) {
            reject(error);
          }
        });
      });
      request.setTimeout(60_000, () => request.destroy(Error('Timed out waiting for TaskMaster Desktop')));
      request.on('error', error => {
        cachedEndpoint = null;
        reject(error.code === 'ECONNREFUSED' ? Error('TaskMaster Desktop is not reachable') : error);
      });
      request.end(body);
    });
  }

  return { send, close: () => connection.destroy() };
}

async function serveMcp(client, input = process.stdin, output = process.stdout) {
  const lines = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });
  const pending = new Set();
  let initialized = false;
  const send = (id, value) => output.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...value })}\n`);

  async function processLine(line) {
    let request;
    try {
      if (Buffer.byteLength(line) > MAX_REQUEST) throw Error('Input limit exceeded');
      request = JSON.parse(line);
    } catch {
      send(null, { error: { code: -32700, message: 'Invalid JSON line' } });
      return;
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      send(null, { error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    if (!Object.hasOwn(request, 'id')) return;

    const { id: requestId, method, params } = request;
    if (typeof requestId !== 'string' && !Number.isInteger(requestId)) {
      return send(null, { error: { code: -32600, message: 'Invalid request ID' } });
    }
    const result = value => send(requestId, { result: value });
    const error = (code, message) => send(requestId, { error: { code, message } });
    if (method === 'initialize') {
      const version = params?.protocolVersion;
      if (typeof version !== 'string') return error(-32602, 'Expected protocolVersion');
      initialized = true;
      return result({
        protocolVersion: PROTOCOLS.includes(version) ? version : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'taskmaster-desktop', version: '0.1.0' },
      });
    }
    if (method === 'ping') return result({});
    if (!initialized) return error(-32002, 'Initialize the server first');
    if (method === 'tools/list') return result({ tools: tools.map(entry => entry.tool) });
    if (method !== 'tools/call') return error(-32601, 'Method not found');

    const entry = tools.find(candidate => candidate.tool.name === params?.name);
    if (!entry) return error(-32602, 'Unknown browser tool');
    try {
      const data = await client.send(entry.action, params.arguments ?? {});
      return result({ content: [{ type: 'text', text: JSON.stringify(data) }] });
    } catch (cause) {
      const text = cause.code ? `${cause.code}: ${cause.message}` : cause.message;
      return result({ isError: true, content: [{ type: 'text', text }] });
    }
  }

  for await (const line of lines) {
    if (!line.trim()) continue;
    const work = processLine(line);
    pending.add(work);
    work.then(() => pending.delete(work), () => pending.delete(work));
  }
  await Promise.allSettled(pending);
}

const usage = `TaskMaster Desktop browser commands

  list
  observe <id> [--since <revision>] [--scope <text>] [--limit <count>]
  click <id> <ref> [--revision <revision>] [--wait-for <text-or-json>] [--scope <text>]
  fill <id> <ref> <text> [--revision <revision>]
  navigate <id> <url>
  back|reload <id>
  scroll <id> [--direction <direction>] [--amount <pixels>]
  batch <id> '<json-array>'
  status <id>
  jobs [id]
  submit-job <id> <filename> --project '<json-object>'
  resume-job <id> <job-id>
  stop-job <job-id>
  mcp

Use --endpoint <file> or TASKMASTER_ENDPOINT_FILE to select a local desktop endpoint.
`;

function getCommand(command, positionals, values) {
  const [window, arg, text] = positionals;
  const withWindow = {
    observe: 1, click: 2, fill: 3, navigate: 2, back: 1,
    reload: 1, scroll: 1, batch: 2, status: 1, 'submit-job': 2, 'resume-job': 2, 'stop-job': 1,
  };
  if (command === 'list' && !positionals.length) return ['list', {}];
  if (command === 'jobs' && positionals.length < 2) return ['jobs', window ? { id: window } : {}];
  if (!Object.hasOwn(withWindow, command) || positionals.length !== withWindow[command]) {
    throw Error(`Invalid command or arguments: ${command}`);
  }

  const args = { id: window };
  if (command === 'observe') {
    const { since, scope } = values;
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw Error('--limit must be an integer from 1 to 200');
    }
    return [command, { ...args, since, scope, limit }];
  }
  if (command === 'status') return [command, args];
  if (command === 'batch') {
    let steps;
    try { steps = JSON.parse(arg); } catch { throw Error('Expected a JSON array of actions'); }
    if (!Array.isArray(steps) || !steps.length || steps.length > 12) throw Error('Supply 1 to 12 actions');
    return [command, { ...args, steps }];
  }
  if (command === 'submit-job') {
    let details;
    try { details = JSON.parse(values.project); } catch { throw Error('--project must be a JSON object'); }
    if (!details || typeof details !== 'object' || Array.isArray(details)) throw Error('--project must be a JSON object');
    return ['submitJob', { ...args, filename: arg, project: details }];
  }
  if (command === 'resume-job') return ['resumeJob', { ...args, jobId: arg }];
  if (command === 'stop-job') return ['stopJob', { jobId: window }];

  let waitFor = values['wait-for'];
  if (waitFor?.trimStart().startsWith('{')) {
    try { waitFor = JSON.parse(waitFor); } catch { throw Error('--wait-for expected text or valid JSON'); }
  }
  const amount = values.amount === undefined ? undefined : Number(values.amount);
  if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) throw Error('--amount must be positive');
  if (values.direction && !['up', 'down', 'left', 'right'].includes(values.direction)) {
    throw Error('--direction must be up, down, left or right');
  }
  return ['act', { ...args, type: command, revision: values.revision, scope: values.scope, waitFor,
    ...(command === 'navigate' && { url: arg }),
    ...(['click', 'fill'].includes(command) && { ref: arg }),
    ...(command === 'fill' && { text }),
    ...(command === 'scroll' && { amount, direction: values.direction }),
  }];
}

async function runCli(argv = process.argv.slice(2)) {
  let client;
  try {
    const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
      help: { type: 'boolean', short: 'h' }, endpoint: { type: 'string' },
      since: { type: 'string' }, scope: { type: 'string' }, limit: { type: 'string' },
      revision: { type: 'string' }, 'wait-for': { type: 'string' }, project: { type: 'string' },
      direction: { type: 'string' }, amount: { type: 'string' },
    } });
    const [command, ...args] = positionals;
    if (values.help || !command || command === 'help') {
      process.stdout.write(usage);
      return 0;
    }
    client = makeClient(values.endpoint || defaultEndpointFile());
    if (command === 'mcp') {
      if (args.length) throw Error('mcp does not accept positional arguments');
      await serveMcp(client);
    } else {
      const data = await client.send(...getCommand(command, args, values));
      process.stdout.write(`${JSON.stringify(data)}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error.code ? `${error.code}: ` : ''}${error.message}\n`);
    return 1;
  } finally {
    client?.close();
  }
}

if (require.main === module) runCli().then(code => { process.exitCode = code; });

module.exports = { runCli, serveMcp };
