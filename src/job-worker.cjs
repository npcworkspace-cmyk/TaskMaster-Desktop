'use strict';

const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Worker, parentPort, workerData } = require('node:worker_threads');
const JOB_SCHEME = 'taskmaster-job';
const JOB_PAGE = JOB_SCHEME + '://sandbox/';

if (process.versions.electron && !parentPort) {
  const { protocol } = require('electron');
  protocol.registerSchemesAsPrivileged([{
    scheme: JOB_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  }]);
}

// Values cross the VM boundary as JSON strings. The job never receives a host
// object or function. Browser calls are separately validated by the job manager.
const bridge = `
(() => {
  const parse = JSON.parse.bind(JSON);
  const stringify = JSON.stringify.bind(JSON);
  const create = Object.create.bind(Object);
  const push = Function.call.bind(Array.prototype.push);
  const outgoing = [];
  const pending = create(null);
  let requestId = 0;
  let inFlight = 0;

  function request(method, value) {
    if (inFlight >= 32) throw new Error('后台脚本并发请求过多。');
    const input = stringify(value === undefined ? null : value);
    if (typeof input !== 'string' || input.length > 524288) {
      throw new Error('后台脚本请求超过限制。');
    }
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      pending[id] = { resolve, reject };
      inFlight += 1;
      push(outgoing, { kind: 'request', id, method, input });
    });
  }

  function resolve(id, encoded) {
    const callbacks = pending[id];
    if (!callbacks) return;
    delete pending[id];
    inFlight -= 1;
    const answer = parse(encoded);
    if (Object.hasOwn(answer, 'error')) callbacks.reject(new Error(answer.error));
    else callbacks.resolve(answer.value);
  }

  function failure(reason) {
    const error = typeof reason === 'string' ? reason : reason?.message;
    push(outgoing, { kind: 'failed', error: typeof error === 'string' ? error.slice(0, 2000) : '脚本运行失败。' });
  }

  function begin(run, recoveredJson) {
    const api = Object.freeze({
      setResourceBlocking: (policy) => request('setResourceBlocking', policy),
      goto: (url, options) => request('goto', { url, ...(options && typeof options === 'object' ? options : {}) }),
      scroll: (options) => request('scroll', options && typeof options === 'object' ? options : {}),
      sleep: (ms) => request('sleep', ms),
      observe: (options) => request('observe', options),
      act: (action) => request('act', action),
      extract: (options) => request('extract', options),
      wait: (options) => request('wait', options),
      feed: (options) => request('feed', options),
      emit: (row) => request('emit', row),
      emitBatch: (rows) => request('emitBatch', rows),
      step: (label, detail) => request('step', { label, detail }),
      checkpoint: (value) => request('checkpoint', value),
      progress: (value) => request('progress', value),
      recovered: parse(recoveredJson),
    });
    Promise.resolve().then(() => run(api)).then((result) => {
      try {
        const encoded = stringify(result === undefined ? null : result);
        if (typeof encoded !== 'string' || encoded.length > 524288) {
          throw new Error('批量任务结果超过限制。');
        }
        push(outgoing, { kind: 'done', result: encoded });
      } catch (error) {
        failure(error);
      }
    }, failure);
  }

  Object.defineProperties(globalThis, {
    __taskmasterStart: { value: begin },
    __taskmasterRespond: { value: resolve },
    __taskmasterDrain: { value: () => {
      const result = stringify(outgoing);
      outgoing.length = 0;
      return result;
    } },
    console: { value: undefined },
  });
})()
`;

function runNodeTestWorker() {
  const context = vm.createContext(Object.create(null), {
    name: 'TaskMaster Job Test',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });
  const vmOptions = { timeout: 500 };
  const drainScript = new vm.Script('globalThis.__taskmasterDrain()');
  let interval;

  function fail(error) {
    clearInterval(interval);
    parentPort.postMessage({ kind: 'failed', error: String(error).slice(0, 2000) });
  }

  function drain() {
    const messages = JSON.parse(drainScript.runInContext(context, vmOptions));
    for (const message of messages) parentPort.postMessage(message);
    if (messages.some((message) => message.kind === 'done' || message.kind === 'failed')) {
      clearInterval(interval);
    }
  }

  async function loadTask() {
    new vm.Script(bridge).runInContext(context, vmOptions);
    const task = new vm.SourceTextModule(workerData.source, { context, identifier: 'task.mjs' });
    const entrySource = 'import { run } from "task"; globalThis.__taskmasterStart(run, '
      + JSON.stringify(workerData.recovered) + ');';
    const entry = new vm.SourceTextModule(entrySource, { context, identifier: 'entry.mjs' });
    await entry.link((specifier, module) => {
      if (module === entry && specifier === 'task') return task;
      throw new Error('后台脚本通过 TaskMaster Desktop 传入的 API 运行，不能导入外部模块。');
    });
    parentPort.on('message', ({ id, answer }) => {
      try {
        const expression = 'globalThis.__taskmasterRespond(' + id + ',' + JSON.stringify(answer) + ')';
        new vm.Script(expression).runInContext(context, vmOptions);
        drain();
      } catch (error) {
        fail(error.message);
      }
    });
    interval = setInterval(() => {
      try {
        drain();
      } catch (error) {
        fail(error.message);
      }
    }, 10);
    entry.evaluate(vmOptions).catch(() => fail('脚本启动失败或执行超时。'));
  }

  loadTask().catch((error) => fail(error.message));
}

function mountChromiumWorker() {
  let worker;
  let queue = [];
  globalThis.__taskmasterSpawn = (source, recovered, workerBridge) => {
    const taskUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const code = 'import { run } from ' + JSON.stringify(taskUrl) + ';\n'
      + workerBridge + ';\n'
      + 'self.onmessage = ({data}) => self.__taskmasterRespond(data.id, data.answer);\n'
      + 'setInterval(() => { for (const data of JSON.parse(self.__taskmasterDrain())) self.postMessage(data); }, 10);\n'
      + 'self.__taskmasterStart(run,' + JSON.stringify(recovered) + ');';
    const bridgeUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    worker = new Worker(bridgeUrl, { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (!data || typeof data !== 'object') return;
      if (queue.length >= 36) {
        queue = [{ kind: 'failed', error: '后台脚本并发请求过多。' }];
        worker.terminate();
        return;
      }
      if (data.kind === 'request' && Number.isSafeInteger(data.id)
          && typeof data.method === 'string' && typeof data.input === 'string'
          && data.input.length <= 524288) {
        queue.push({ kind: 'request', id: data.id, method: data.method, input: data.input });
      }
      if (data.kind === 'done' && typeof data.result === 'string' && data.result.length <= 524288) {
        queue.push({ kind: 'done', result: data.result });
      }
      if (data.kind === 'failed') {
        queue.push({ kind: 'failed', error: typeof data.error === 'string' ? data.error.slice(0, 2000) : '脚本运行失败。' });
      }
    };
    worker.onerror = (event) => {
      queue.push({ kind: 'failed', error: event.message || 'MJS 启动失败，请检查脚本语法和导入。' });
    };
  };
  globalThis.__taskmasterPoll = () => {
    const messages = queue;
    queue = [];
    return messages;
  };
  globalThis.__taskmasterReply = (reply) => worker.postMessage(reply);
}

class ChromiumWorker extends EventEmitter {
  constructor({ source, recovered }) {
    super();
    const { BrowserWindow, session } = require('electron');
    const jobSession = session.fromPartition('background-job-sandbox', { cache: false });
    jobSession.setPermissionCheckHandler(() => false);
    jobSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false); });
    jobSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: details.url !== JOB_PAGE && !details.url.startsWith('blob:') });
    });
    if (!jobSession.protocol.isProtocolHandled(JOB_SCHEME)) {
      const policy = "default-src 'none'; script-src 'nonce-taskmaster-worker' blob:; worker-src blob:; connect-src 'none'";
      const page = '<!doctype html><meta charset="utf-8"><script nonce="taskmaster-worker">(' + mountChromiumWorker.toString() + ')()</script>';
      jobSession.protocol.handle(JOB_SCHEME, (request) => {
        if (request.url !== JOB_PAGE) return new Response('', { status: 404 });
        return new Response(page, { headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': policy,
        } });
      });
    }

    this.window = new BrowserWindow({
      show: false,
      webPreferences: {
        session: jobSession,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        contextIsolation: true,
        webSecurity: true,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    this.contents = this.window.webContents;
    this.contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.contents.on('will-navigate', (event) => event.preventDefault());
    this.contents.once('render-process-gone', () => this.emitFailure(new Error('后台脚本运行进程已退出。')));
    this.window.once('closed', () => this.emit('exit'));
    void this.start(source, recovered).catch((error) => this.emitFailure(error));
  }

  async start(source, recovered) {
    await this.window.loadURL(JOB_PAGE);
    if (this.stopped) return;
    const args = [source, recovered, bridge].map((value) => JSON.stringify(value)).join(',');
    await this.contents.executeJavaScript('globalThis.__taskmasterSpawn(' + args + ')');
    this.poll();
  }

  poll() {
    this.timer = setTimeout(async () => {
      if (this.stopped) return;
      try {
        const messages = await this.contents.executeJavaScript('globalThis.__taskmasterPoll()');
        for (const message of messages) this.emit('message', message);
        if (!this.stopped) this.poll();
      } catch (error) {
        this.emitFailure(error);
      }
    }, 20);
    this.timer.unref();
  }

  postMessage(reply) {
    if (this.stopped) return;
    void this.contents.executeJavaScript('globalThis.__taskmasterReply(' + JSON.stringify(reply) + ')')
      .catch((error) => this.emitFailure(error));
  }

  emitFailure(error) {
    if (!this.stopped) this.emit('error', error);
  }

  async terminate() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (!this.window.isDestroyed()) this.window.destroy();
  }
}

function createJobWorker(data) {
  if (process.versions.electron) return new ChromiumWorker(data);
  return new Worker(__filename, {
    workerData: data,
    execArgv: ['--experimental-vm-modules'],
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
  });
}

if (parentPort) runNodeTestWorker();
else module.exports = { createJobWorker };
