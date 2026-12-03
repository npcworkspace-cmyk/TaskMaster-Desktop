'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { HOST, HEALTH } = require('./gateway.cjs');

function desktopLauncher({ explicitEndpoint = false } = {}) {
  const executable = process.env.TASKMASTER_APP_EXE || (!explicitEndpoint &&
    process.env.ELECTRON_RUN_AS_NODE === '1' && process.versions.electron ? process.execPath : undefined);
  if (!executable) return undefined;

  return async endpointFile => {
    const env = { ...process.env, TASKMASTER_ENDPOINT_FILE: path.resolve(endpointFile) };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(path.resolve(executable), ['--background'], { detached: true, windowsHide: true, stdio: 'ignore', env });
    await once(child, 'spawn');
    child.unref();
  };
}

async function readEndpoint(endpointFile) {
  try {
    const endpoint = JSON.parse(await fs.readFile(endpointFile, 'utf8'));
    if (!Number.isInteger(endpoint?.port) || endpoint.port < 1 || endpoint.port > 65535 ||
        typeof endpoint.token !== 'string' || !/^[a-f0-9]{64}$/.test(endpoint.token)) return null;
    return endpoint;
  } catch {
    return null;
  }
}

function probe(endpoint, agent) {
  return new Promise(resolve => {
    const request = http.get({ host: HOST, port: endpoint.port, path: HEALTH, agent,
      signal: AbortSignal.timeout(750), headers: { Authorization: 'Bearer ' + endpoint.token } }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 64) response.destroy();
      });
      response.on('error', () => resolve(false));
      response.on('close', () => resolve(false));
      response.on('end', () => resolve((response.statusCode === 200 && body === '{"ready":true}') ||
        (response.statusCode === 404 && body === '{"error":"Unknown route"}')));
    });
    request.on('error', () => resolve(false));
  });
}

function createEndpointResolver({ endpointFile, agent, launch }) {
  let pending;
  const readAvailable = async () => {
    const endpoint = await readEndpoint(endpointFile);
    return endpoint && await probe(endpoint, agent) ? endpoint : null;
  };
  const acquire = async () => {
    const existing = await readAvailable();
    if (existing) return existing;
    if (!launch) throw Error('Start TaskMaster Desktop first or check the selected endpoint');
    await launch(endpointFile);
    const deadline = Date.now() + 12_000;
    do {
      const endpoint = await readAvailable();
      if (endpoint) return endpoint;
      await delay(125);
    } while (Date.now() < deadline);
    throw Error('TaskMaster Desktop started but the local service did not become ready');
  };
  return () => pending ??= acquire().finally(() => { pending = undefined; });
}

module.exports = { createEndpointResolver, desktopLauncher };
