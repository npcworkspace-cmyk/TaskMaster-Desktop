'use strict';

const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { randomBytes, timingSafeEqual } = require('node:crypto');

const HOST = '127.0.0.1';
const ROUTE = '/command';
const MAX_REQUEST = 128 * 1024;
const MAX_RESPONSE = 768 * 1024;
const ACTIONS = new Set(['list', 'observe', 'find', 'wait', 'capture', 'extract', 'feed', 'act', 'batch', 'status',
  'crawl', 'crawlRows', 'jobs', 'submitJob', 'resumeJob', 'stopJob']);

function defaultEndpointFile(env = process.env) {
  if (env.TASKMASTER_ENDPOINT_FILE) return path.resolve(env.TASKMASTER_ENDPOINT_FILE);
  const base = env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'TaskMaster Desktop', 'endpoint.json');
}

function reply(response, status, data) {
  let body = JSON.stringify(data);
  let bytes = Buffer.byteLength(body);
  if (bytes > MAX_RESPONSE) {
    status = 413;
    body = JSON.stringify({ code: 'response_limit', error: 'Result exceeds the response limit; narrow the scope or reduce the limit' });
    bytes = Buffer.byteLength(body);
  }
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function authorized(header, expected) {
  const actual = Buffer.from(header || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function startGateway({ dispatch, endpointFile = defaultEndpointFile() }) {
  if (typeof dispatch !== 'function') throw new TypeError('dispatch must be a function');
  await fs.mkdir(path.dirname(endpointFile), { recursive: true, mode: 0o700 });

  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from(`Bearer ${token}`);
  let port;
  const server = http.createServer({ requestTimeout: 15_000 }, (request, response) => {
    if (request.headers.host !== `${HOST}:${port}` || request.headers.origin ||
        !authorized(request.headers.authorization, authorization)) {
      reply(response, 403, { error: 'Local gateway authorization failed' });
      return;
    }
    if (request.method !== 'POST' || request.url !== ROUTE) {
      reply(response, 404, { error: 'Unknown route' });
      return;
    }

    const chunks = [];
    let bytes = 0;
    request.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST) {
        if (!response.writableEnded) reply(response, 413, { error: 'Command exceeds the input limit' });
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', () => {
      if (!response.writableEnded && !response.destroyed) reply(response, 400, { error: 'Incomplete command' });
    });
    request.on('end', async () => {
      if (response.writableEnded || response.destroyed) return;
      let command;
      try {
        command = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reply(response, 400, { error: 'Expected a JSON command' });
        return;
      }
      const { action, args = {} } = command || {};
      if (!ACTIONS.has(action) || !args || typeof args !== 'object' || Array.isArray(args)) {
        reply(response, 400, { error: 'Unknown or invalid browser command' });
        return;
      }
      try {
        const result = await dispatch(action, args);
        reply(response, 200, { result: result ?? null });
      } catch (error) {
        reply(response, 409, { error: error.message, ...(typeof error.code === 'string' && { code: error.code }) });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => {
      server.off('error', reject);
      port = server.address().port;
      resolve();
    });
  });

  const endpoint = { port, token };
  const temporary = `${endpointFile}.${process.pid}.${token.slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(endpoint), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, endpointFile);
  } catch (error) {
    server.close();
    await fs.rm(temporary, { force: true });
    throw error;
  }

  let closing;
  function close() {
    if (!closing) closing = (async () => {
      await new Promise(resolve => server.close(resolve));
      const current = await fs.readFile(endpointFile, 'utf8').catch(() => null);
      if (current === JSON.stringify(endpoint)) await fs.rm(endpointFile, { force: true });
    })();
    return closing;
  }

  return { close, endpointFile };
}

module.exports = { HOST, ROUTE, MAX_REQUEST, MAX_RESPONSE, defaultEndpointFile, startGateway };
