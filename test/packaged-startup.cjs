'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { access, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function verify(executable, archive) {
  assert.ok(executable && archive, 'Provide the packaged application executable and app.asar paths.');
  const directory = await mkdtemp(join(tmpdir(), 'taskmaster-desktop-startup-'));
  const endpoint = join(directory, 'endpoint.json');
  const env = { ...process.env, TASKMASTER_DATA_DIR: directory, TASKMASTER_ENDPOINT_FILE: endpoint };
  delete env.ELECTRON_RUN_AS_NODE;
  let app, exited, startupError, stderr = '';
  try {
    app = spawn(executable, ['--background'], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    app.on('error', error => { startupError = error; });
    app.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
    exited = new Promise(resolve => app.once('exit', resolve));
    const deadline = Date.now() + 25000;
    while (!await access(endpoint).then(() => true, () => false)) {
      if (startupError) throw startupError;
      if (Date.now() >= deadline || app.exitCode !== null || app.signalCode !== null) throw Error('The packaged app did not start.');
      await delay(150);
    }
    const cli = async (...args) => {
      const { stdout } = await run(executable, [join(archive, 'tools', 'taskmaster.cjs'), '--endpoint', endpoint, ...args],
        { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 15000 });
      return JSON.parse(stdout);
    };
    const svc = await cli('service');
    assert.equal(svc.running, true);
    assert.equal(svc.browser, 'native-chrome-cdp');
    const profiles = await cli('profiles');
    assert.ok(Array.isArray(profiles.profiles) && profiles.profiles.length >= 1);
    console.log(`Packaged TaskMaster Desktop Native Chrome Engine verified on ${process.platform} ${process.arch}.`);
  } catch (error) {
    if (stderr) console.error(stderr);
    throw error;
  } finally {
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      app.kill();
      await Promise.race([exited, delay(4000, undefined, { ref: false })]);
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function verifyReleaseChecks(executable) {
  const directory = await mkdtemp(join(tmpdir(), 'taskmaster-desktop-regressions-'));
  const env = { ...process.env, TASKMASTER_DATA_DIR: directory, TASKMASTER_ENDPOINT_FILE: join(directory, 'endpoint.json') };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const { stdout } = await run(executable, ['--smoke'], { env, windowsHide: true, timeout: 90000 });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(result.ok, true);
    assert.equal(result.engine, 'native-chrome-cdp');
    assert.equal(result.crawlCompleted, 'completed');
    console.log(JSON.stringify(result));
  } catch (error) {
    if (error.stderr) console.error(error.stderr);
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main() {
  const [executable, archive] = process.argv.slice(2);
  await verify(executable, archive);
  if (process.argv.includes('--regressions')) await verifyReleaseChecks(executable);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
