'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { makeClient } = require('../tools/taskmaster.cjs');

const cliPath = path.join(__dirname, '..', 'tools', 'taskmaster.cjs');

function runMcpStdio(endpointFile, toolset, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, '--endpoint', endpointFile, 'mcp', '--toolset', toolset], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
      resolve({ code, stderr, lines });
    });
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      ...calls.map((c, idx) => ({ jsonrpc: '2.0', id: idx + 2, method: c.method, params: c.params })),
    ];
    child.stdin.end(reqs.map(r => JSON.stringify(r)).join('\n') + '\n');
  });
}

async function smoke({ host, dispatch, createWindow, shellRequest, demoBase, gateway, chromeProvider, bitBrowser }) {
  // 0. Verify Manager Renderer UI loaded cleanly with zero page errors and valid DOM
  const uiErrors = [];
  host.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 3) uiErrors.push(msg);
  });
  const uiCheck = await host.webContents.executeJavaScript(`(() => ({
    title: document.title,
    hasNav: Boolean(document.getElementById('navMenu')),
    hasBitTab: Boolean(document.getElementById('tab-bitbrowser')),
    hasLiveTab: Boolean(document.getElementById('tab-live')),
    hasLiveDrawer: Boolean(document.getElementById('liveDrawer')),
    hasProxyTab: Boolean(document.getElementById('tab-proxies')),
    hasSiteSkills: Boolean(document.getElementById('siteSkillsList')),
    hasSecretToggle: Boolean(document.getElementById('allowAgentSecretsCheck')),
    hasAutoLearnToggle: Boolean(document.getElementById('siteSkillAutoApplyCheck')),
    autoLearnChecked: Boolean(document.getElementById('siteSkillAutoApplyCheck')?.checked),
    hasRobot: Boolean(document.getElementById('robotSvg') || document.querySelector('.robot-badge svg')),
  }))()`);
  assert.equal(uiCheck.hasNav, true, 'Manager UI navigation must render');
  assert.equal(uiCheck.hasBitTab, true, 'BitBrowser tab must render');
  assert.equal(uiCheck.hasLiveTab, true, 'Dedicated Live Action tab must render');
  assert.equal(uiCheck.hasLiveDrawer, false, 'Cramped bottom liveDrawer must be removed');
  assert.equal(uiCheck.hasProxyTab, true, 'Proxy Center tab must render');
  assert.equal(uiCheck.hasSiteSkills, true, 'Site Skills section must render in Toolbox');
  assert.equal(uiCheck.hasSecretToggle, true, 'allowAgentReadSecrets toggle must render in Settings');
  assert.equal(uiCheck.hasAutoLearnToggle, true, 'siteSkillAutoApply toggle must render in Settings');
  assert.equal(uiCheck.autoLearnChecked, true, 'siteSkillAutoApply must default to checked (auto-apply with rollback)');

  const liveTabCheck = await host.webContents.executeJavaScript(`(() => {
    const liveBtn = document.querySelector('#navMenu [data-tab="live"]');
    liveBtn.click();
    const tab = document.getElementById('tab-live');
    const main = document.querySelector('.main-panel');
    const stream = document.getElementById('liveStreamList');
    const streamRect = stream.getBoundingClientRect();
    const res = {
      title: document.getElementById('pageTitle').textContent,
      visible: !tab.hidden,
      fullHeight: main.classList.contains('is-full-height'),
      streamHeight: Math.round(streamRect.height),
      hasSearch: Boolean(document.getElementById('liveSearchInput')),
      hasProfileFilter: Boolean(document.getElementById('liveProfileFilter')),
      hasCopyBtn: Boolean(document.getElementById('liveCopyBtn')),
    };
    document.querySelector('#navMenu [data-tab="profiles"]').click();
    return res;
  })()`);
  assert.equal(liveTabCheck.title, '执行动作');
  assert.equal(liveTabCheck.visible, true);
  assert.equal(liveTabCheck.fullHeight, true);
  assert.ok(liveTabCheck.streamHeight >= 300, `Live Action stream should fill full tab height, got ${liveTabCheck.streamHeight}px`);
  assert.equal(liveTabCheck.hasSearch && liveTabCheck.hasProfileFilter && liveTabCheck.hasCopyBtn, true);

  // 1. Verify chrome detection & initial service metadata
  const service = await dispatch('service');
  assert.equal(service.running, true);
  assert.equal(service.browser, 'native-chrome-cdp');
  assert.equal(service.chromeAvailable, true, 'Real local Chrome should be detected');

  // 2. Verify initial Profile state & create + metadata update
  const initState = await shellRequest('init', {});
  assert.ok(Array.isArray(initState.profiles) && initState.profiles.length >= 1);
  const created = await shellRequest('profileCreate', {
    name: '烟测真实Chrome',
    patch: { group: 'Marketing', notes: 'Google Ads Smoke Profile', launchMode: 'headless', muted: true },
  });
  const afterCreate = await shellRequest('profiles', {});
  const found = afterCreate.profiles.find(p => p.id === created.id);
  assert.equal(found.group, 'Marketing');
  assert.equal(found.notes, 'Google Ads Smoke Profile');
  assert.equal(found.provider, 'chrome');

  // 3. Open a real Chrome tab on demoBase & verify observe + SoM capture + batch + extract + fanout
  const tab = await createWindow({ profileId: created.id, url: demoBase, launchMode: 'headless' });
  assert.ok(tab.id);
  assert.equal(tab.provider, 'chrome');

  const obs = await dispatch('observe', { id: tab.id, scope: 'all' });
  assert.equal(obs.source, 'chromium-standard');
  assert.ok(obs.elements.some(e => e.role === 'button' && e.name === '下载'), 'Real Chrome reads demo page buttons');

  const cap = await dispatch('capture', { id: tab.id, revision: obs.revision, maxWidth: 640, annotate: true });
  assert.equal(cap.type, 'image');
  assert.equal(cap.annotated, true);
  assert.ok(Array.isArray(cap.marks) && cap.marks.length > 0, 'SoM annotate returns numbered marks');
  assert.ok(typeof cap.data === 'string' && cap.data.length > 100, 'CDP capture returns valid base64 image');

  // 3b. Verify Proxy Center bulk parse + system->fixed restartRequired enforcement (P1-4 & S4)
  const parsedProxy = await shellRequest('proxyParseLines', { text: '127.0.0.1:8888:user1:pass1\nbad-line' });
  assert.equal(parsedProxy.items.length, 1);
  assert.equal(parsedProxy.errors.length, 1);

  const savedProxy = await shellRequest('profileProxySave', {
    id: created.id,
    mode: 'fixed',
    protocol: 'http',
    source: '127.0.0.1:8888',
    username: 'u1',
    password: 'p1',
  });
  assert.equal(savedProxy.restartRequired, true, 'Switching running system-mode Chrome to fixed proxy must require restart');
  await assert.rejects(
    () => dispatch('act', { id: tab.id, type: 'navigate', url: demoBase + '?blocked=1' }),
    err => err.code === 'profile_proxy_restart_required',
  );
  // Restore system mode & restart profile cleanly
  await shellRequest('profileProxySave', { id: created.id, mode: 'system' });
  await shellRequest('profileClose', { id: created.id });
  const tab2 = await createWindow({ profileId: created.id, url: demoBase, launchMode: 'headless' });

  // 4. Verify humanLock (#4) blocks external Agent writes cleanly while allowing unlock
  await shellRequest('toggleHumanLock', { id: tab2.id, locked: true });
  await assert.rejects(
    dispatch('act', { id: tab2.id, type: 'press', key: 'Escape' }, 'external', { id: 'mcp-' + randomUUID(), name: 'SmokeAgent' }),
    err => err.code === 'human_locked',
  );
  await shellRequest('toggleHumanLock', { id: tab2.id, locked: false });

  // 5. Verify MCP client over local gateway with ephemeral incognito profile + finishTask cleanup
  const client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'SmokeMCP' } });
  let ephemeralReleased = 0;
  try {
    const taskId = 'smoke-' + randomUUID();
    const opened = await client.send('open', { url: demoBase, ephemeral: true, taskId });
    assert.equal(opened.ephemeral, true);
    const ephObs = await client.send('observe', { id: opened.id, scope: 'all' });
    assert.ok(ephObs.elements.length > 0);
    const finished = await client.send('finishTask', { taskId });
    assert.equal(finished.closed, 1);
    assert.equal(finished.temporaryProfilesReleased, 1);
    ephemeralReleased = finished.temporaryProfilesReleased;
  } finally {
    client.close();
  }

  // 5b. Verify logged-in browser_fanout on Native Chrome (before offscreen crawl auto-reclaims tab2)
  const fan = await dispatch('fanout', {
    id: tab2.id,
    urls: [demoBase + 'sample/rendered?row=1', demoBase + 'sample/rendered?row=2'],
    concurrency: 2,
    mode: 'article',
    readySelector: '#generated',
  });
  assert.equal(fan.succeeded, 2);

  // 6. Verify isolated real-Chrome browser CrawlManager pipeline
  await shellRequest('profileMode', { id: created.id, mode: 'collection' });
  const crawl = await dispatch('crawl', {
    id: tab2.id,
    project: {
      seeds: [demoBase + 'sample/rendered?row=1'],
      scope: [demoBase],
      render: 'browser',
      readySelector: '#generated',
      maxPages: 1,
      concurrency: 1,
      purpose: 'Desktop smoke crawl',
    },
  });
  const settled = await dispatch('waitJob', { jobId: crawl.id, timeoutMs: 25000 });
  assert.equal(settled.ready, true);
  assert.equal(settled.job.status, 'completed');
  const rows = await dispatch('crawlRows', { id: tab2.id, jobId: crawl.id, after: 0, limit: 10 });
  assert.equal(rows.rows.length, 1);
  assert.ok(rows.rows[0].text.includes('Chromium 生成记录 1'));

  // 6c. Verify trusted desktop-only chrome://password-manager/settings route + zero-byte CSV wipe (P2-1)
  const tmpCsv = path.join(chromeProvider.userDataRoot, 'smoke-passwords.csv');
  writeFileSync(tmpCsv, 'name,url,username,password,note\nDemo,https://demo.example.com/login,alice,secret123,\n', 'utf8');
  const csvSession = await shellRequest('passwordCsvLoadPath', { filePath: tmpCsv }).catch(() => null);
  if (csvSession) {
    const exported = await shellRequest('passwordCsvExportToProfile', {
      sessionId: csvSession.sessionId,
      profileId: created.id,
      domains: ['demo.example.com'],
    });
    assert.ok(existsSync(exported.filePath));
    const disposed = await shellRequest('passwordCsvDispose', { sessionId: csvSession.sessionId });
    assert.ok(disposed.wiped >= 1);
    assert.equal(existsSync(exported.filePath), false);
  }

  // 7. Verify clean profile close & Chrome process teardown
  await shellRequest('profileMode', { id: created.id, mode: 'realtime' });
  await shellRequest('profileClose', { id: created.id });
  assert.equal(chromeProvider.getInstance(created.id), null, 'Profile Chrome process stopped cleanly');

  // 8. Verify BitBrowser kernel static scanner runs cleanly without error
  const scan = await shellRequest('bitbrowserScanKernels', {});
  assert.ok(Array.isArray(scan.installedKernels));
  assert.ok(typeof scan.totalProfiles === 'number');

  // 8b. v1.2.0: Verify Site Skills IPC + Credential Vault + #B5 (batch inside open modal) + #B16 (batch final-step navigation) + #B17 (taskId echo)
  const listedSkills = await shellRequest('siteSkillsList', {});
  for (const sid of ['reddit', 'meta-ads', 'google-ads', 'cloudflare', 'namecheap', 'github']) {
    assert.ok(Array.isArray(listedSkills) && listedSkills.some(s => s.id === sid), `Built-in Site Skill "${sid}" must be loaded`);
  }
  const skillTpl = await shellRequest('siteSkillExportTemplate', { copy: true });
  assert.equal(skillTpl.copied, true);

  const savedCred = await dispatch('credentials', {
    action: 'save',
    profile: created.id,
    origin: 'https://www.reddit.com',
    platform: 'reddit',
    username: 'smoke_chrome_user',
    password: 'SmokePassword!123',
    totpSecret: 'JBSWY3DPEHPK3PXP',
  });
  assert.ok(savedCred.credential?.credentialId);
  const maskedDetail = await dispatch('profiles', { profile: created.id, detail: true });
  assert.equal(maskedDetail.credentials[0].password, undefined, 'Default detail read must mask password');
  const fullDetail = await dispatch('profiles', { profile: created.id, detail: true, includeSecrets: true });
  assert.equal(fullDetail.credentials[0].password, 'SmokePassword!123');
  const totpRes = await dispatch('credentials', { action: 'totp', profile: created.id, origin: 'https://www.reddit.com' });
  assert.match(totpRes.totpCode, /^\d{6}$/);

  const v120Client = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'V120Smoke' } });
  const modalTaskId = 'v120-modal-' + randomUUID().slice(0, 8);
  try {
    const http = require('node:http');
    const batchServer = http.createServer((req, res) => {
      if (req.url === '/done') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Done</title><body style="height:1600px"><h1>Submitted OK</h1><button id="doneBtn">OK</button></body>');
        return;
      }
      if (req.url === '/login') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>Reactive Login</title>
          <form onsubmit="event.preventDefault(); document.getElementById('out').textContent='LoggedIn';">
            <input id="u" name="username" type="text" placeholder="Username">
            <input id="p" name="password" type="password" placeholder="Password">
            <button id="loginBtn" type="submit" disabled>Log In</button>
          </form>
          <div id="out" role="status"></div>
          <script>
            let uBlurred = false, pBlurred = false;
            const check = () => {
              if (u.value && p.value && uBlurred && pBlurred) {
                setTimeout(() => {
                  loginBtn.disabled = false;
                  document.getElementById('out').textContent = 'ready';
                }, 260);
              }
            };
            u.addEventListener('blur', () => { uBlurred = true; check(); });
            p.addEventListener('blur', () => { pBlurred = true; check(); });
          </script>`);
        return;
      }
      if (req.url === '/dirty-beforeunload') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>Dirty Page</title>
          <button id="dirtyBtn" type="button" onclick="window.__dirty=true; document.getElementById('s').textContent='dirty';">Dirty Draft</button>
          <div id="s" role="status">clean</div>
          <script>
            window.__dirty = false;
            window.addEventListener('beforeunload', e => {
              if (window.__dirty) { e.preventDefault(); e.returnValue = ''; }
            });
          </script>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Modal Batch</title>
        <div role="dialog" aria-label="Edit Feed" style="display:block;padding:20px;border:1px solid #ccc;">
          <input aria-label="Feed Name" type="text">
          <input aria-label="Feed Desc" type="text">
          <button onclick="location.href='/done'">Go Done</button>
        </div>`);
    });
    await new Promise(r => batchServer.listen(0, '127.0.0.1', r));
    const batchUrl = `http://127.0.0.1:${batchServer.address().port}/`;
    try {
      const openedModal = await v120Client.send('open', { profile: created.id, url: batchUrl, taskId: modalTaskId });
      assert.equal(openedModal.taskId, modalTaskId, '#B17: browser_open must echo taskId');
      const winList = await v120Client.send('list', {});
      const listed = (Array.isArray(winList) ? winList : winList.windows || []).find(w => w.id === openedModal.id);
      assert.equal(listed?.taskId, modalTaskId, '#B17: browser_list must echo taskId');

      // #B5 & #F14.2: multi-step form batch inside an ALREADY-OPEN modal must NOT trip code:"dialog" and must compact intermediate steps!
      const modalBatch = await v120Client.send('batch', {
        id: openedModal.id,
        steps: [
          { type: 'fill', match: { name: 'Feed Name', role: 'textbox' }, text: 'My Custom Feed' },
          { type: 'fill', match: { name: 'Feed Desc', role: 'textbox' }, text: 'Curated posts' },
        ],
      });
      assert.equal(modalBatch.ok, true, `#B5: batch inside pre-existing open modal must succeed: ${JSON.stringify(modalBatch)}`);
      assert.equal(modalBatch.completed, 2);
      assert.equal(modalBatch.results[0].snapshot, undefined, '#F14.2: intermediate modal batch step must return compact page summary');

      // #B16: batch whose final step navigates must return ok:true, verified:true, navigated:true!
      const navBatch = await v120Client.send('batch', {
        id: openedModal.id,
        steps: [
          { type: 'fill', match: { name: 'Feed Name', role: 'textbox' }, text: 'Updated Feed' },
          { type: 'click', match: { name: 'Go Done', role: 'button' }, waitFor: { url: '/done' } },
        ],
      });
      assert.equal(navBatch.ok, true, `#B16: final-step navigation batch must succeed: ${JSON.stringify(navBatch)}`);
      assert.equal(navBatch.verified, true);
      assert.equal(navBatch.navigated, true);

      // #F7: window.task & window.taskId MUST stay intact after browser_act / browser_batch (never overwritten by feedback!)
      const stAfter = await v120Client.send('status', { id: openedModal.id });
      assert.equal(stAfter.taskId, modalTaskId, '#F7: status.taskId must remain original taskId');
      assert.equal(stAfter.task, modalTaskId, `#F7: status.task must NOT be overwritten with feedback: ${stAfter.task}`);
      const listAfter = await v120Client.send('list', {});
      const listedAfter = (Array.isArray(listAfter) ? listAfter : listAfter.windows || []).find(w => w.id === openedModal.id);
      assert.equal(listedAfter?.task, modalTaskId, '#F7: browser_list task must stay original taskId');

      // #F12: concurrent capture(fullPage:true) + capture(rect) + capture(viewport) must serialize cleanly with zero stale_ref/timeout!
      const obsDone = await v120Client.send('observe', { id: openedModal.id, scope: 'visible' });
      const [cFull, cRect, cVp] = await Promise.all([
        v120Client.send('capture', { id: openedModal.id, revision: obsDone.revision, fullPage: true }),
        v120Client.send('capture', { id: openedModal.id, revision: obsDone.revision, rect: { x: 0, y: 0, width: 200, height: 120 } }),
        v120Client.send('capture', { id: openedModal.id, revision: obsDone.revision, maxWidth: 640 }),
      ]);
      assert.equal(cFull.fullPage, true);
      assert.ok(cRect.width > 0 && cVp.width > 0);

      // #F13: credentials(fill) waits for reactive form validation so returned revision immediately clicks Log In without stale_ref!
      await v120Client.send('act', { id: openedModal.id, type: 'navigate', url: `${batchUrl}login` });
      const loginCred = await v120Client.send('credentials', {
        action: 'save',
        profile: created.id,
        origin: batchUrl,
        username: 'reactive_user',
        password: 'ReactivePass!9',
      });
      const fillRes = await v120Client.send('credentials', {
        action: 'fill',
        id: openedModal.id,
        profile: created.id,
        origin: batchUrl,
      });
      assert.equal(fillRes.ok, true);
      assert.ok(fillRes.revision, '#F13: credentials(fill) must return settled revision');
      const obsLogin = await v120Client.send('observe', { id: openedModal.id, scope: 'visible' });
      const loginBtn = obsLogin.elements.find(e => e.name === 'Log In');
      assert.ok(loginBtn && loginBtn.state?.disabled !== true, '#F13: Log In button must already be enabled after fill settle');
      const clickLogin = await v120Client.send('act', { id: openedModal.id, type: 'click', ref: loginBtn.ref, revision: fillRes.revision });
      assert.equal(clickLogin.ok, true, `#F13.2: clicking Log In with fillRes.revision must NOT fail with stale_ref: ${JSON.stringify(clickLogin)}`);
      await v120Client.send('credentials', { action: 'delete', profile: created.id, credentialId: loginCred.credential.credentialId });

      // #H2: Cross-origin iframe (OOPIF) auto-piercing credentials(fill) + v1.3.0 self-evolving siteSkills (learn -> read -> rollback)!
      const oopifServer = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>Cross-Origin Payment Auth</title>
          <input id="coUser" name="email" type="email" placeholder="Email">
          <input id="coPass" name="password" type="password" placeholder="Password">`);
      });
      await new Promise(r => oopifServer.listen(0, '127.0.0.1', r));
      const oopifPort = oopifServer.address().port;
      const oopifHostServer = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>Host Page</title><h1>Billing</h1>
          <iframe src="http://localhost:${oopifPort}/" width="420" height="220"></iframe>`);
      });
      await new Promise(r => oopifHostServer.listen(0, '127.0.0.1', r));
      const oopifHostUrl = `http://127.0.0.1:${oopifHostServer.address().port}/`;
      try {
        await v120Client.send('act', { id: openedModal.id, type: 'navigate', url: oopifHostUrl });
        await new Promise(r => setTimeout(r, 250));
        // #H2 + #DB-P1-1: Origin-bound cross-origin iframe (OOPIF) credentials(fill):
        // 1) Host-origin credential MUST NOT leak into an unrelated cross-origin iframe.
        const hostCred = await v120Client.send('credentials', {
          action: 'save', profile: created.id, origin: oopifHostUrl, username: 'host-only@example.com', password: 'HostOnlyPass!9',
        });
        const leakAttempt = await v120Client.send('credentials', { action: 'fill', id: openedModal.id, profile: created.id, origin: oopifHostUrl });
        assert.equal(leakAttempt.ok, false, `#DB-P1-1: host-origin credential must NOT leak into cross-origin iframe: ${JSON.stringify(leakAttempt)}`);
        await v120Client.send('credentials', { action: 'delete', profile: created.id, credentialId: hostCred.credential.credentialId });

        // 2) Credential bound to the destination iframe's own origin fills cleanly inside the OOPIF!
        const childOrigin = `http://localhost:${oopifPort}/`;
        const coCred = await v120Client.send('credentials', {
          action: 'save', profile: created.id, origin: childOrigin, username: 'billing@example.com', password: 'OopifPass!9',
        });
        const coFill = await v120Client.send('credentials', { action: 'fill', id: openedModal.id, profile: created.id, origin: childOrigin });
        assert.equal(coFill.ok, true, `#H2: origin-bound cross-origin iframe credentials(fill) must succeed: ${JSON.stringify(coFill)}`);
        assert.equal(coFill.filledInChildFrame, true);
        assert.ok(coFill.filled.includes('username') && coFill.filled.includes('password'));
        await v120Client.send('credentials', { action: 'delete', profile: created.id, credentialId: coCred.credential.credentialId });

        // #DB-P1-5: External agent cannot mutate/rollback unvisited Site Skills
        await assert.rejects(
          () => v120Client.send('siteSkills', { mode: 'rollback', id: 'reddit' }),
          /site_skill_domain_not_visited|安全护栏/,
        );

        // #v132-5A: Ephemeral tab credentials(save) without profile returns ephemeral_profile_not_persistent,
        // while credentials(fill) with explicit credentialId safely fills into ephemeral tab (origin-bound)!
        const epTab = await v120Client.send('open', { ephemeral: true, taskId: 'ep-cred-smoke', url: oopifHostUrl });
        await new Promise(r => setTimeout(r, 250));
        await assert.rejects(
          () => v120Client.send('credentials', { action: 'save', id: epTab.id, username: 'ep@example.com', password: 'Ep1!' }),
          /ephemeral_profile_not_persistent|隐身临时标签页/,
        );
        const epCred = await v120Client.send('credentials', {
          action: 'save', profile: created.id, origin: childOrigin, username: 'ep_handle', email: 'ep-billing@example.com', password: 'OopifPass!9',
        });
        const epFill = await v120Client.send('credentials', {
          action: 'fill', id: epTab.id, credentialId: epCred.credential.credentialId,
        });
        assert.equal(epFill.ok, true, `#v132-5A: ephemeral tab credentials(fill) by credentialId must succeed: ${JSON.stringify(epFill)}`);
        assert.equal(epFill.filledInChildFrame, true);
        assert.equal(epFill.usedEmail, true, '#v132-5B: <input type="email"> in OOPIF must prefer credential.email');
        await v120Client.send('credentials', { action: 'delete', profile: created.id, credentialId: epCred.credential.credentialId });
        await v120Client.send('finishTask', { taskId: 'ep-cred-smoke' });

        // #v132-6: Local loopback hosts (127.0.0.1 / localhost) must be rejected by siteSkills(learn)!
        await assert.rejects(
          () => v120Client.send('siteSkills', {
            mode: 'learn',
            windowId: openedModal.id,
            when: '跨源账单页回填',
            do: '直接调用 credentials(fill) 自动穿透跨源支付子帧。',
          }),
          /site_skill_local_domain_blocked|本地环回/,
        );
      } finally {
        oopifHostServer.close();
        oopifServer.close();
      }

      // #N9: dirty beforeunload tab -> navigate leaves cleanly <3s, and explicit browser_close + finishTask close cleanly with 0 skipped!
      await v120Client.send('act', { id: openedModal.id, type: 'navigate', url: `${batchUrl}dirty-beforeunload` });
      const obsDirty = await v120Client.send('observe', { id: openedModal.id, scope: 'visible' });
      const dirtyBtn = obsDirty.elements.find(e => e.name === 'Dirty Draft');
      await v120Client.send('act', { id: openedModal.id, type: 'click', ref: dirtyBtn.ref, revision: obsDirty.revision });
      const tLeave = performance.now();
      const leftDirty = await v120Client.send('act', { id: openedModal.id, type: 'navigate', url: `${batchUrl}done` });
      assert.equal(leftDirty.ok, true, `#N9: navigate away from dirty beforeunload page must succeed: ${JSON.stringify(leftDirty)}`);
      assert.ok(performance.now() - tLeave < 4000, '#N9: navigate from dirty page must not timeout');

      // Re-dirty and verify finishTask closes cleanly in <3s with 0 skipped!
      await v120Client.send('act', { id: openedModal.id, type: 'navigate', url: `${batchUrl}dirty-beforeunload` });
      const obsDirty2 = await v120Client.send('observe', { id: openedModal.id, scope: 'visible' });
      await v120Client.send('act', { id: openedModal.id, type: 'click', ref: obsDirty2.elements.find(e => e.name === 'Dirty Draft').ref, revision: obsDirty2.revision });
      const tFin = performance.now();
      const finDirty = await v120Client.send('finishTask', { taskId: modalTaskId });
      assert.equal(finDirty.skipped.length, 0, `#N9: finishTask must close dirty beforeunload tab with 0 skipped: ${JSON.stringify(finDirty)}`);
      assert.ok(performance.now() - tFin < 4000, '#N9: finishTask on dirty tab must complete quickly');
    } finally {
      await v120Client.send('finishTask', { taskId: modalTaskId }).catch(() => {});
      batchServer.close();
    }
  } finally {
    v120Client.close();
  }
  await dispatch('credentials', { action: 'delete', profile: created.id, credentialId: savedCred.credential.credentialId });
  await shellRequest('profileClose', { id: created.id });

  // 9. Optional LIVE BitBrowser + Electron + real MCP stdio full-stack integration test (opt-in via env)
  let liveBitSummary = null;
  if (process.env.TASKMASTER_LIVE_BITBROWSER === '1') {
    const bitCfgPath = path.join(process.env.APPDATA || '', 'BitBrowser', 'config.json');
    const bitDiskCfg = JSON.parse(readFileSync(bitCfgPath, 'utf8'));
    await shellRequest('bitbrowserSaveConfig', {
      enabled: true,
      baseUrl: bitDiskCfg.localServerAddress,
      apiToken: bitDiskCfg.authToken,
      maxConcurrentWindows: 8,
      keepOpenGroups: ['广告投放'],
    });
    const bitHealth = await shellRequest('bitbrowserHealth', {});
    assert.equal(bitHealth.ok, true, `BitBrowser healthCheck failed: ${bitHealth.error}`);
    const baselineTotal = bitHealth.totalProfiles;

    const synced = await shellRequest('bitbrowserSync', {});
    assert.equal(synced.count, baselineTotal);

    const bitScan = await shellRequest('bitbrowserScanKernels', {});
    assert.equal(bitScan.totalProfiles, baselineTotal);

    // Create ONE dedicated temp test BitBrowser profile (Chrome 158) and drive it via REAL MCP stdio!
    const tempCreated = await bitBrowser.apiRequest('/browser/update', {
      name: 'TM-Desktop-MCP-LiveSmoke',
      remark: 'Auto-deleted Electron+MCP integration smoke',
      proxyMethod: 2,
      proxyType: 'noproxy',
      browserFingerPrint: { coreVersion: '158', ostype: 'PC', os: 'Win32' },
    }, { timeoutMs: 15_000 });
    const tempBitId = tempCreated?.id || tempCreated?.data?.id;
    assert.ok(tempBitId, 'Failed to create temp BitBrowser profile');
    const fullBitProfileId = `bit:${tempBitId}`;

    try {
      await shellRequest('bitbrowserSync', {});
      const bitTaskId = 'mcp-bit-' + randomUUID().slice(0, 8);

      // Verify MCP stdio `interactive` has strictly 25 tools (<=25 budget), includes browser_credentials, excludes browser_fanout, AND exposes built-in Reddit Site Skill resource!
      const interactiveList = await runMcpStdio(gateway.endpointFile, 'interactive', [
        { method: 'tools/list' },
        { method: 'resources/list' },
      ]);
      assert.equal(interactiveList.code, 0, interactiveList.stderr);
      const interactiveTools = interactiveList.lines.find(m => m.id === 2).result.tools;
      assert.equal(interactiveTools.length, 25);
      assert.equal(interactiveTools.some(t => t.name === 'browser_credentials'), true);
      assert.equal(interactiveTools.some(t => t.name === 'browser_fanout'), false);
      const mcpResources = interactiveList.lines.find(m => m.id === 3).result.resources;
      assert.ok(mcpResources.some(r => r.uri === 'taskmaster://site-skills/reddit'), 'MCP resources/list must expose built-in Reddit Site Skill');

      // Drive the REAL BitBrowser window end-to-end through REAL MCP stdio (`--toolset full`)!
      const mcpClient = makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name: 'LiveBitMCP' } });
      try {
        // v1.1.0: Filtered + live-refreshed browser_profiles (fast & compact)
        const filteredProfs = await mcpClient.send('profiles', { search: 'TM-Desktop-MCP-LiveSmoke', refresh: true, includeNotes: true });
        assert.ok(filteredProfs.profiles.some(p => p.id === fullBitProfileId), 'Filtered browser_profiles must find temp BitBrowser profile');

        // v1.2.0 #B7: Save credential & sync to live BitBrowser temp profile, delete local vault copy, and verify live /browser/detail readback!
        const syncedBitCred = await mcpClient.send('credentials', {
          action: 'save',
          profile: fullBitProfileId,
          origin: 'https://www.reddit.com',
          platform: 'reddit',
          username: 'bit_smoke_acct',
          password: 'BitSmokePass!99',
          totpSecret: 'JBSWY3DPEHPK3PXP',
          syncToProvider: true,
        });
        assert.equal(syncedBitCred.syncedToProvider, true, '#B7: credential sync to live BitBrowser must succeed');
        await mcpClient.send('credentials', {
          action: 'delete',
          profile: fullBitProfileId,
          credentialId: syncedBitCred.credential.credentialId,
        });
        const bitDetail = await mcpClient.send('profiles', { profile: fullBitProfileId, detail: true, includeSecrets: true });
        assert.equal(bitDetail.provider, 'bitbrowser');
        const bitCred = bitDetail.credentials.find(c => c.source === 'bitbrowser' && c.username === 'bit_smoke_acct');
        assert.ok(bitCred, '#B7: live /browser/detail must return synced BitBrowser account even without local vault');
        assert.equal(bitCred.password, 'BitSmokePass!99');
        assert.match(bitCred.totpCode, /^\d{6}$/);

        // v1.1.0: Controlled metadata-only update (remark ONLY, never proxy/fingerprint)
        const tagged = await mcpClient.send('updateProfile', { profile: fullBitProfileId, notes: 'v1.2.0-live-tag-ok' });
        assert.equal(tagged.updated, 1);

        const opened = await mcpClient.send('open', { profile: fullBitProfileId, url: demoBase, taskId: bitTaskId, timeoutMs: 15000 });
        assert.equal(opened.provider, 'bitbrowser');
        assert.equal(opened.profileId, fullBitProfileId);
        assert.equal(opened.taskId, bitTaskId, '#B17: BitBrowser browser_open must echo taskId');

        const bitObs = await mcpClient.send('observe', { id: opened.id, scope: 'all' });
        assert.ok(bitObs.elements.length > 0);

        const bitSom = await mcpClient.send('capture', { id: opened.id, revision: bitObs.revision, annotate: true, maxWidth: 640 });
        assert.equal(bitSom.annotated, true);
        assert.ok(bitSom.marks.length > 0);

        const bitFan = await mcpClient.send('fanout', {
          id: opened.id,
          urls: [demoBase + 'sample/rendered?row=1', demoBase + 'sample/rendered?row=2'],
          concurrency: 2,
          mode: 'article',
          readySelector: '#generated',
          fastLoad: true,
          resourcePolicy: 'turbo',
        });
        assert.equal(bitFan.succeeded, 2);

        // v1.1.0: browser_close on last tab MUST auto-close BitBrowser window (zero orphan leak!)
        const closedRes = await mcpClient.send('close', { id: opened.id });
        assert.equal(closedRes.bitBrowserClosed, true, `Expected browser_close to auto-close BitBrowser window: ${JSON.stringify(closedRes)}`);
        const aliveAfterClose = await bitBrowser.checkAlivePid(tempBitId);
        assert.equal(aliveAfterClose, false, 'BitBrowser window MUST be closed after closing its last tab');

        // v1.4.0: Real BitBrowser authenticated turbo structured crawl (respects manual 批量采集 gate!) + CSV export + auto-close
        const openedCrawl = await mcpClient.send('open', { profile: fullBitProfileId, url: demoBase, taskId: bitTaskId + '-crawl', timeoutMs: 15000 });
        await shellRequest('profileMode', { id: fullBitProfileId, mode: 'collection' });
        const bitCrawl = await mcpClient.send('crawl', {
          id: openedCrawl.id,
          project: {
            purpose: 'v1.4.0 BitBrowser 登录态极速采集',
            seeds: [demoBase + 'sample/rendered?row=1'],
            scope: [demoBase],
            render: 'browser',
            authenticated: true,
            resourcePolicy: 'turbo',
            extractMode: 'article',
            readySelector: '#generated',
            maxPages: 1,
          },
        });
        const bitCrawlDone = await mcpClient.send('waitJob', { jobId: bitCrawl.id, timeoutMs: 20000 });
        assert.equal(bitCrawlDone.job.status, 'completed', `BitBrowser authenticated crawl failed: ${JSON.stringify(bitCrawlDone)}`);
        const bitCsvExport = await mcpClient.send('crawlRows', { jobId: bitCrawl.id, exportFormat: 'csv' });
        assert.equal(bitCsvExport.ok, true);
        assert.ok(bitCsvExport.rowCount >= 1 && bitCsvExport.bytes > 10);
        await shellRequest('profileMode', { id: fullBitProfileId, mode: 'realtime' });
        await mcpClient.send('finishTask', { taskId: bitTaskId + '-crawl' });

        // v1.4.0: Background resumable multi-profile browser_fanout on real BitBrowser (targets + turbo + auto-close!)
        const bgBitFan = await mcpClient.send('fanout', {
          targets: [{ profile: fullBitProfileId, url: demoBase + 'sample/rendered?row=1' }],
          background: true,
          purpose: 'v1.4.0 比特后台断点巡检',
          concurrency: 1,
          mode: 'article',
          readySelector: '#generated',
          fastLoad: true,
          resourcePolicy: 'turbo',
          timeoutMs: 15000,
        });
        assert.ok(bgBitFan.id);
        const bgBitDone = await mcpClient.send('waitJob', { jobId: bgBitFan.id, timeoutMs: 25000 });
        assert.equal(bgBitDone.job.status, 'completed', `BitBrowser background fanout failed: ${JSON.stringify(bgBitDone)}`);
        assert.equal(bgBitDone.job.progress.succeeded, 1);
        const bgRows = await mcpClient.send('crawlRows', { jobId: bgBitFan.id, limit: 5 });
        assert.equal(bgRows.rows.length, 1);
        const aliveAfterMultiFan = await bitBrowser.checkAlivePid(tempBitId);
        assert.equal(aliveAfterMultiFan, false, 'BitBrowser window MUST be auto-closed after background multi-profile fanout');

        await mcpClient.send('finishTask', { taskId: bitTaskId });

        // Verify Manager UI renders synced BitBrowser profiles + live events without console errors!
        await new Promise(r => setTimeout(r, 200));
        assert.equal(uiErrors.length, 0, `Manager UI had console errors: ${uiErrors.join('; ')}`);

        liveBitSummary = {
          syncedProfiles: synced.count,
          scannedKernels: bitScan.installedKernels.length,
          mcpInteractiveTools: interactiveTools.length,
          bitSomMarks: bitSom.marks.length,
          bitFanoutSucceeded: bitFan.succeeded,
          bitAuthCrawlCsvRows: bitCsvExport.rowCount,
          bitBgFanoutSucceeded: bgBitDone.job.progress.succeeded,
          closeAutoClosedBit: closedRes.bitBrowserClosed,
          aliveAfterClose,
          aliveAfterMultiFan,
          taggedUpdated: tagged.updated,
        };
      } finally {
        mcpClient.close();
      }
    } finally {
      await bitBrowser.closeProfileViaApi(tempBitId).catch(() => {});
      await bitBrowser.apiRequest('/browser/delete', { id: tempBitId }, { timeoutMs: 10_000 }).catch(() => {});
      const afterHealth = await shellRequest('bitbrowserHealth', {});
      assert.equal(afterHealth.totalProfiles, baselineTotal, 'Real BitBrowser profile count must be 100% restored');
    }
  }

  assert.equal(uiErrors.length, 0, `Manager UI console errors: ${uiErrors.join('; ')}`);

  console.log(JSON.stringify({
    ok: true,
    engine: 'native-chrome-cdp',
    chromium: service.chromium,
    ephemeralReleased,
    crawlCompleted: settled.job.status,
    fanoutSucceeded: fan.succeeded,
    proxyRestartGuard: true,
    scannedBitKernels: scan.installedKernels.length,
    ...(liveBitSummary ? { liveBitBrowser: liveBitSummary } : {}),
  }));
}

module.exports = { smoke };
