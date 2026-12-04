'use strict';

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { access, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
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
  let app, exited, server, startupError, defaultProfile, coldUrl, warmUrl, stderr = '';
  try {
    const launchArgs = ['--background'];
    if (process.platform === 'win32') {
      defaultProfile = { id: randomUUID(), name: 'External link default fixture' };
      await writeFile(join(directory, 'profiles.json'), JSON.stringify({
        defaultId: defaultProfile.id,
        profiles: [{ id: randomUUID(), name: 'First Profile fixture' }, defaultProfile],
      }));
      server = createServer((req, res) => {
        const route = new URL(req.url, 'http://localhost').pathname;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<button>${route === '/cold' ? 'Cold link fixture' : 'Warm link fixture'}</button>`);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const origin = `http://127.0.0.1:${server.address().port}`;
      coldUrl = `${origin}/cold?open=initial&target=default#fragment`;
      warmUrl = `${origin}/warm?open=running&target=default#fragment`;
      launchArgs.push('--open-url', coldUrl);
    }
    app = spawn(executable, launchArgs, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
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
        { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 12000 });
      return JSON.parse(stdout);
    };
    const [demo] = await cli('list');
    assert.ok(demo?.id, 'The packaged browser reports its initial window.');
    const view = await cli('observe', demo.id, '--scope', 'all');
    assert.equal(view.source, 'chromium-standard');
    assert.ok(view.elements.some(item => item.role === 'button' && item.name === '下载'), 'The packaged browser can read its demo page.');
    console.log(`Packaged Chromium startup verified on ${process.platform} ${process.arch}.`);
    if (defaultProfile) {
      const expectLink = async (url, button) => {
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
          const tabs = (await cli('list')).filter(tab => tab.url === url);
          if (tabs.length) {
            assert.equal(tabs.length, 1, 'External links open exactly one tab.');
            assert.equal(tabs[0].profileId, defaultProfile.id, 'External links use the configured default Profile.');
            const page = await cli('observe', tabs[0].id, '--scope', 'all');
            if (page.elements.some(item => item.role === 'button' && item.name === button)) return tabs[0].id;
          }
          await delay(150);
        }
        assert.fail(`The packaged app did not open ${button}.`);
      };
      const coldTab = await expectLink(coldUrl, 'Cold link fixture');
      await run(executable, ['--open-url', warmUrl], { env, windowsHide: true, timeout: 12000 });
      const warmTab = await expectLink(warmUrl, 'Warm link fixture');
      assert.notEqual(warmTab, coldTab, 'The second instance adds a tab to the first app instance.');
      assert.ok((await cli('list')).some(tab => tab.id === coldTab && tab.url === coldUrl));
      console.log('Packaged Windows cold and warm external links verified in the designated default Profile.');
    }
  } catch (error) {
    if (stderr) console.error(stderr);
    throw error;
  } finally {
    if (app?.pid && app.exitCode === null && app.signalCode === null) {
      app.kill();
      await Promise.race([exited, delay(4000, undefined, { ref: false })]);
    }
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function verifyReleaseChecks(executable) {
  const directory = await mkdtemp(join(tmpdir(), 'taskmaster-desktop-regressions-'));
  const env = { ...process.env, TASKMASTER_DATA_DIR: directory,
    TASKMASTER_ENDPOINT_FILE: join(directory, 'endpoint.json'), TASKMASTER_SMOKE_RELEASE_CHECKS: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const { stdout } = await run(executable, ['--smoke'], { env, windowsHide: true, timeout: 90000 });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.ok(result.nativeDialogs && result.visibleOffscreenClose?.previewReleased &&
      result.operationLog?.privateDataOmitted && result.operationLog?.persisted &&
      result.closeOutcomes?.healthySiblingClosed && result.drafts?.retainedNewlines &&
      result.gestures?.staleCaptureRejected && result.gestures?.htmlDrag && result.gestures?.responsiveViewport &&
      result.gestures?.offscreenLongImage && result.gestures?.privatePageErrors && result.gestures?.reloadPageErrors &&
      result.focusInput?.frameText && result.actionPopups &&
      result.library?.centralConfiguration && result.library?.missingStorageTolerated &&
      result.onePassword?.sessionReused && result.onePassword?.privateReadsBlocked && result.onePassword?.profileReopened &&
      result.verificationObservation?.blockedInput && result.verificationObservation?.resumedWithoutButton &&
      result.verificationObservation?.expiredWaitEnds && result.verificationObservation?.explicitChatConfirmation &&
      result.settingsNavigation?.dedicatedSettings && result.settingsNavigation?.explicitModeSave &&
      result.settingsNavigation?.defaultBrowserAction && result.settingsNavigation?.profileExtensionToolbar &&
      result.settingsNavigation?.uaLabOwnershipPrompt &&
      result.settingsNavigation?.explicitProfileTargets && result.settingsNavigation?.profileUninstall &&
      result.settingsNavigation?.globalUninstall && result.concurrency?.parallel?.opened === 6 &&
      result.concurrency?.persistentProfileOwnership && result.concurrency?.temporaryScopeIsolated && result.concurrency?.temporarySlotScrubbed &&
      result.concurrency?.releasedOnDisconnect && result.concurrency?.stoppedAdmittedAndQueued && result.formBatch?.threeVerifiedSteps &&
      result.formBatch?.competingAgentBlocked && result.formBatch?.ambiguousStops && result.formBatch?.navigationStops &&
      result.extensionDebugger?.trustedClickAndEvent && result.extensionDebugger?.profileScoped &&
      result.extensionDebugger?.autonomousWorkflow &&
      result.extensionDebugger?.verificationPaused && result.sharedBrowserData?.privateAndTemporaryExcluded &&
      result.browserChrome?.allTitlesListed === 8 && result.browserChrome?.workspaceMinimize && result.browserChrome?.chromeShortcuts &&
      result.browserImport?.folderFlow && result.browserImport?.sharedBookmarks && result.browserImport?.sharedHistory &&
      result.browserImport?.credentialsExcluded && result.profileProxy?.twoTabsOneExtraction &&
      result.profileProxy?.authenticatedProxy && result.profileProxy?.refreshedOnRestart && result.profileProxy?.noDirectFallback &&
      result.profileProxy?.publicExitAndCountry && result.profileProxy?.fixedProxyExit && result.profileProxy?.thumbnailSizePreserved);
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
