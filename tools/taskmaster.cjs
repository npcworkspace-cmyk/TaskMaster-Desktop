#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { parseArgs } = require('node:util');
const { HOST, ROUTE, MAX_REQUEST, MAX_RESPONSE, defaultEndpointFile } = require('../src/gateway.cjs');
const { MAX_IMAGE_BYTES, MAX_IMAGE_SIDE } = require('../src/visual.cjs');

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BATCH_STEPS = 8;
const string = { type: 'string' };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const id = { type: 'string', description: 'Window ID from browser_list' };
const frameId = { type: 'string', minLength: 1, description: 'Frame ID from observe or find' };
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const download = { anyOf: [string, { type: 'boolean', const: true }] };
const waitCondition = { anyOf: [
  string,
  { type: 'object', additionalProperties: false, properties: { text: string, url: string, selector: string, frameId,
    state: { enum: ['visible', 'hidden', 'attached', 'detached'] }, download } },
  { type: 'object', required: ['sceneChanged'], additionalProperties: false, properties: { sceneChanged: { const: true } } },
] };
const crop = { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
  properties: { x: number, y: number, width: number, height: number } };
const fields = { type: 'object', additionalProperties: { type: 'object', required: ['type'], additionalProperties: false,
  properties: { selector: string, type: { enum: ['text', 'number', 'link', 'attribute', 'boolean'] }, attribute: string } } };
const crawlProject = { type: 'object', additionalProperties: false, required: ['seeds'], properties: {
  seeds: { type: 'array', minItems: 1, maxItems: 256, items: string }, followLinks: boolean,
  scope: { type: 'array', minItems: 1, maxItems: 32, items: string }, maxPages: integer(1, 5000),
  concurrency: integer(1, 16), perOrigin: integer(1, 8), maxBytes: integer(1024, 8388608), retries: integer(0, 4),
  deadlineMs: integer(1000, 43200000), requestTimeoutMs: integer(500, 120000), render: { enum: ['http', 'browser'] },
  readySelector: { type: 'string', maxLength: 300, description: 'Wait for this CSS selector in browser mode' },
  maxOutputBytes: integer(1024, 536870912),
} };
const actionProperties = {
  type: { enum: ['click', 'fill', 'navigate', 'back', 'reload', 'scroll'] },
  ref: { type: 'string', description: 'Exact element ref from a recent snapshot' },
  text: string,
  url: string,
  revision: string,
  operationId: { type: 'string', description: 'Stable ID to reuse when checking or retrying this action' },
  scope: string,
  direction: { enum: ['up', 'down', 'left', 'right'] },
  amount: { type: 'number' },
  waitFor: { description: 'Expected visible text, download, or combined text, URL and download conditions', anyOf: [
    string, { type: 'object', properties: { text: string, url: string,
      download, timeoutMs: number },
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

function tool(name, action, description, properties, required = [], readOnly = false) {
  return { action, tool: { name, description, inputSchema: {
    type: 'object', properties, required, additionalProperties: false,
  }, ...(readOnly && { annotations: { readOnlyHint: true } }) } };
}

const tools = [
  tool('browser_list', 'list', 'List browser windows and their states.', {}, [], true),
  tool('browser_observe', 'observe', 'Read page semantics and visible dialogs. Supply the last revision to get changes.', {
    id, since: string, scope: string, frameId, limit: integer(1, 200),
  }, ['id'], true),
  tool('browser_find', 'find', 'Find controls or text by name and context.', {
    id, query: string, role: string, scope: string, frameId, limit: integer(1, 120),
    focused: { type: 'boolean', description: 'Read geometry only for matched button/link controls when preparing a click. Use observe for a whole-page revision.' },
  }, ['id', 'query'], true),
  tool('browser_wait', 'wait', 'Wait for visible text, a URL, selector state, a download, or a scene change since an observe cacheKey.', {
    id, condition: waitCondition, frameId, timeoutMs: integer(1, 30000), since: string, scope: string, limit: integer(1, 120),
  }, ['id', 'condition'], true),
  tool('browser_capture', 'capture', 'Capture one visible JPEG region with a ref or top-viewport CSS rect.', {
    id, ref: string, rect: crop, revision: string, quality: integer(35, 85), maxWidth: integer(16, MAX_IMAGE_SIDE),
    maxHeight: integer(16, MAX_IMAGE_SIDE), maxBytes: integer(4096, MAX_IMAGE_BYTES),
    frameId: { ...frameId, description: 'Top frame ID only. Use a top-page rect for cross-process frames.' },
  }, ['id', 'revision'], true),
  tool('browser_extract', 'extract', 'Read typed fields from matching rows using CSS selectors.', {
    id, selector: string, fields, frameId, revision: string, limit: integer(1, 200),
  }, ['id', 'selector', 'fields'], true),
  tool('browser_feed', 'feed', 'Observe bounded JSON from page-initiated requests at a same-origin path.', {
    id, mode: { enum: ['start', 'read', 'stop'] },
    prefix: { type: 'string', description: 'Required on start. Same-origin path such as /api/items.' },
    after: integer(0, Number.MAX_SAFE_INTEGER), limit: integer(1, 20), maxBytes: integer(512, 65536),
  }, ['id', 'mode'], true),
  tool('browser_act', 'act', 'Act on a window. Read the blocker and updated snapshot if a click is obstructed.', {
    id, ...actionProperties,
  }, ['id', 'type']),
  tool('browser_batch', 'batch', 'Run a short, already-known sequence of browser actions.', {
    id,
    steps: { type: 'array', minItems: 1, maxItems: MAX_BATCH_STEPS, items: {
      type: 'object', properties: actionProperties, required: ['type'], additionalProperties: false,
    } },
  }, ['id', 'steps']),
  tool('browser_status', 'status', 'Check a window, including its manual batch-mode status.', { id }, ['id'], true),
  tool('browser_crawl', 'crawl', 'Start a bounded crawl in a window with batch mode enabled.', {
    id, project: crawlProject,
  }, ['id', 'project']),
  tool('browser_crawl_rows', 'crawlRows', 'Read a bounded page of crawl results after a row offset.', {
    id, jobId: string, after: integer(0, 5000), limit: integer(1, 100),
  }, ['id', 'jobId'], true),
  tool('browser_jobs', 'jobs', 'Check background jobs, optionally for a single window.', { id }, [], true),
  tool('browser_submit_job', 'submitJob', 'Submit a scoped MJS job only after the user enables batch mode in that window.', {
    id, filename: string, project,
  }, ['id', 'filename', 'project']),
  tool('browser_resume_job', 'resumeJob', 'Resume a job from its checkpoint in a window with batch mode enabled.', {
    id, jobId: string,
  }, ['id', 'jobId']),
  tool('browser_stop_job', 'stopJob', 'Stop a background browser job.', { jobId: string }, ['jobId']),
];

const toolsets = {
  interactive: new Set(['list', 'observe', 'find', 'wait', 'capture', 'extract', 'feed', 'act', 'batch', 'status']),
  crawl: new Set(['list', 'feed', 'status', 'crawl', 'crawlRows', 'jobs', 'resumeJob', 'stopJob']),
  full: null,
};

function toolsFor(toolset) {
  if (!Object.hasOwn(toolsets, toolset)) throw Error('--toolset must be interactive, crawl or full');
  const actions = toolsets[toolset];
  return actions ? tools.filter(({ action }) => actions.has(action)) : tools;
}

function imageParts(data) {
  if (data?.type !== 'image' || data.mimeType !== 'image/jpeg' || typeof data.data !== 'string' ||
      !Number.isInteger(data.bytes) || data.bytes <= 0 || data.bytes > MAX_IMAGE_BYTES ||
      Buffer.byteLength(data.data, 'base64') !== data.bytes) {
    throw Error('Browser did not return a bounded JPEG image');
  }
  const { type, mimeType, data: pixels, ...metadata } = data;
  return { metadata, image: { type, mimeType, data: pixels } };
}

function mcpContent(action, data) {
  if (action === 'capture') {
    const { metadata, image } = imageParts(data);
    return [{ type: 'text', text: JSON.stringify(metadata) }, image];
  }
  return [{ type: 'text', text: JSON.stringify(data) }];
}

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
        const chunks = [];
        let bytes = 0;
        response.on('data', part => {
          bytes += part.length;
          if (bytes > MAX_RESPONSE) response.destroy(Error('Browser result exceeds the response limit'));
          else chunks.push(part);
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode === 403) cachedEndpoint = null;
          try {
            const data = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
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

async function serveMcp(client, input = process.stdin, output = process.stdout, { toolset = 'full' } = {}) {
  const available = new Map(toolsFor(toolset).map(entry => [entry.tool.name, entry]));
  const catalog = [...available.values()].map(entry => entry.tool);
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
    if (method === 'tools/list') return result({ tools: catalog });
    if (method !== 'tools/call') return error(-32601, 'Method not found');

    const entry = available.get(params?.name);
    if (!entry) return error(-32602, 'Unknown browser tool');
    try {
      const data = await client.send(entry.action, params.arguments ?? {});
      return result({ content: mcpContent(entry.action, data) });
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
  observe <id> [--since <revision>] [--scope <text>] [--frame <frame-id>] [--limit <count>]
  find <id> <query> [--role <role>] [--scope <text>] [--frame <frame-id>] [--limit <count>] [--focused]
  wait <id> <text-or-json> [--frame <frame-id>] [--timeout <milliseconds>] [--since <revision>] [--scope <text>] [--limit <count>]
  capture <id> [<ref> | --rect '<json>'] --revision <revision> [--frame <top-frame-id>] [--output <file>]
    [--quality <number>] [--max-width <pixels>] [--max-height <pixels>] [--max-bytes <bytes>]
  extract <id> <selector> --fields '<json>' [--frame <frame-id>] [--limit <rows>] [--revision <revision>]
  feed <id> <start|read|stop> [--prefix <path>] [--after <cursor>] [--limit <rows>] [--max-bytes <bytes>]
  click <id> <ref> [--revision <revision>] [--wait-for <text-or-json>] [--scope <text>]
  fill <id> <ref> <text> [--revision <revision>]
  navigate <id> <url>
  back|reload <id>
  scroll <id> [--direction <direction>] [--amount <pixels>]
  batch <id> '<json-array>'
  status <id>
  crawl <id> '<project-json>'
  crawl-rows <id> <job-id> [--after <rows>] [--limit <rows>]
  jobs [id]
  submit-job <id> <filename> --project '<json-object>'
  resume-job <id> <job-id>
  stop-job <job-id>
  mcp [--toolset interactive|crawl|full]

Supply --op <id> for replay safety on a direct action.
Use --endpoint <file> or TASKMASTER_ENDPOINT_FILE to select a local desktop endpoint.
`;

function jsonValue(value, label) {
  try { return JSON.parse(value); } catch { throw Error(`${label} must be valid JSON`); }
}

function objectValue(value, label) {
  const object = jsonValue(value, label);
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw Error(`${label} must be a JSON object`);
  return object;
}

function optionInteger(value, label, min, max) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!value.trim() || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw Error(`${label} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function conditionValue(condition, label) {
  return condition?.trimStart().startsWith('{') ? objectValue(condition, label) : condition;
}

function getCommand(command, positionals, values) {
  const [window, arg, text] = positionals;
  const withWindow = {
    observe: 1, find: 2, wait: 2, extract: 2, feed: 2, crawl: 2, 'crawl-rows': 2,
    click: 2, fill: 3, navigate: 2, back: 1,
    reload: 1, scroll: 1, batch: 2, status: 1, 'submit-job': 2, 'resume-job': 2, 'stop-job': 1,
  };
  if (command === 'list' && !positionals.length) return ['list', {}];
  if (command === 'jobs' && positionals.length < 2) return ['jobs', window ? { id: window } : {}];
  if (command === 'capture') {
    if (positionals.length < 1 || positionals.length > 2 || arg === '' ||
        (arg === undefined) === (values.rect === undefined) || !values.revision) {
      throw Error('capture needs a window ID, --revision and exactly one ref or --rect');
    }
    return [command, { id: window, ...(arg ? { ref: arg } : { rect: objectValue(values.rect, '--rect') }),
      revision: values.revision, frameId: values.frame, quality: optionInteger(values.quality, '--quality', 35, 85),
      maxWidth: optionInteger(values['max-width'], '--max-width', 16, MAX_IMAGE_SIDE),
      maxHeight: optionInteger(values['max-height'], '--max-height', 16, MAX_IMAGE_SIDE),
      maxBytes: optionInteger(values['max-bytes'], '--max-bytes', 4096, MAX_IMAGE_BYTES) }];
  }
  if (!Object.hasOwn(withWindow, command) || positionals.length !== withWindow[command]) {
    throw Error(`Invalid command or arguments: ${command}`);
  }

  const args = { id: window };
  if (command === 'observe') {
    const { since, scope } = values;
    return [command, { ...args, since, scope, frameId: values.frame, limit: optionInteger(values.limit, '--limit', 1, 200) }];
  }
  if (command === 'find') return [command, { ...args, query: arg, scope: values.scope, role: values.role,
    frameId: values.frame, limit: optionInteger(values.limit, '--limit', 1, 120), ...(values.focused ? { focused: true } : {}) }];
  if (command === 'wait') return [command, { ...args, condition: conditionValue(arg, 'wait condition'), frameId: values.frame,
    timeoutMs: optionInteger(values.timeout, '--timeout', 1, 30000), since: values.since, scope: values.scope,
    limit: optionInteger(values.limit, '--limit', 1, 120) }];
  if (command === 'extract') return [command, { ...args, selector: arg, fields: objectValue(values.fields, '--fields'),
    frameId: values.frame, revision: values.revision, limit: optionInteger(values.limit, '--limit', 1, 200) }];
  if (command === 'feed') {
    if (!['start', 'read', 'stop'].includes(arg)) throw Error('feed mode must be start, read or stop');
    if (arg === 'start' && !values.prefix) throw Error('feed start requires --prefix');
    return [command, { ...args, mode: arg, prefix: values.prefix,
      after: optionInteger(values.after, '--after', 0, Number.MAX_SAFE_INTEGER),
      limit: optionInteger(values.limit, '--limit', 1, 20),
      maxBytes: optionInteger(values['max-bytes'], '--max-bytes', 512, 65536) }];
  }
  if (command === 'crawl') return [command, { ...args, project: objectValue(arg, 'crawl project') }];
  if (command === 'crawl-rows') return ['crawlRows', { ...args, jobId: arg,
    after: optionInteger(values.after, '--after', 0, 5000), limit: optionInteger(values.limit, '--limit', 1, 100) }];
  if (command === 'status') return [command, args];
  if (command === 'batch') {
    const steps = jsonValue(arg, 'actions');
    if (!Array.isArray(steps) || !steps.length || steps.length > MAX_BATCH_STEPS) throw Error(`Supply 1 to ${MAX_BATCH_STEPS} actions`);
    return [command, { ...args, steps }];
  }
  if (command === 'submit-job') {
    return ['submitJob', { ...args, filename: arg, project: objectValue(values.project, '--project') }];
  }
  if (command === 'resume-job') return ['resumeJob', { ...args, jobId: arg }];
  if (command === 'stop-job') return ['stopJob', { jobId: window }];

  const waitFor = conditionValue(values['wait-for'], '--wait-for');
  const amount = values.amount === undefined ? undefined : Number(values.amount);
  if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) throw Error('--amount must be positive');
  if (values.direction && !['up', 'down', 'left', 'right'].includes(values.direction)) {
    throw Error('--direction must be up, down, left or right');
  }
  return ['act', { ...args, type: command, revision: values.revision, operationId: values.op, scope: values.scope, waitFor,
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
      direction: { type: 'string' }, amount: { type: 'string' }, op: { type: 'string' },
      role: { type: 'string' }, timeout: { type: 'string' }, rect: { type: 'string' }, quality: { type: 'string' },
      'max-width': { type: 'string' }, 'max-height': { type: 'string' }, 'max-bytes': { type: 'string' },
      fields: { type: 'string' }, after: { type: 'string' }, prefix: { type: 'string' }, output: { type: 'string' }, toolset: { type: 'string' },
      frame: { type: 'string' }, focused: { type: 'boolean' },
    } });
    const [command, ...args] = positionals;
    if (values.help || !command || command === 'help') {
      process.stdout.write(usage);
      return 0;
    }
    if (values.output && command !== 'capture') throw Error('--output is only available for capture');
    if (values.focused !== undefined && command !== 'find') throw Error('--focused is only available for find');
    if (values.toolset !== undefined && command !== 'mcp') throw Error('--toolset is only available for mcp');
    if (values.frame !== undefined) {
      if (!['capture', 'extract', 'find', 'observe', 'wait'].includes(command)) throw Error('--frame is only available for capture, extract, find, observe and wait');
      if (!values.frame.trim()) throw Error('--frame requires a frame ID');
    }
    client = makeClient(values.endpoint || defaultEndpointFile());
    if (command === 'mcp') {
      if (args.length) throw Error('mcp does not accept positional arguments');
      await serveMcp(client, process.stdin, process.stdout, { toolset: values.toolset });
    } else {
      let data = await client.send(...getCommand(command, args, values));
      if (values.output) {
        const { image, metadata } = imageParts(data);
        const file = path.resolve(values.output);
        await fs.writeFile(file, Buffer.from(image.data, 'base64'), { flag: 'wx', mode: 0o600 });
        data = { ...metadata, file, mimeType: image.mimeType };
      }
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
