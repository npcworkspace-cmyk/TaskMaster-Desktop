'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { BrowserEngine } = require('../src/browser.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { NativeDialogs } = require('../src/native-dialogs.cjs');
const { fillLoginFieldsInDocument } = require('../src/profile-credentials.cjs');
const { openSiteSkills } = require('../src/site-skills.cjs');
const { captureRegion } = require('../src/visual.cjs');
const { startGateway } = require('../src/gateway.cjs');
const { toolsFor } = require('../tools/taskmaster.cjs');

test('v1.3.2 #3, #6: gateway & MCP schema allow pasteContent/press focusId and siteSkills mode:delete; site-skills blocks loopback, prunes empty rollback shells & cleans stale 127-0-0-1', async () => {
  // #3 & #6: real HTTP gateway allows focusId on pasteContent/press and mode:delete on siteSkills
  const gwTmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v132-gw-'));
  const dispatched = [];
  const gateway = await startGateway({
    endpointFile: path.join(gwTmp, 'endpoint.json'),
    dispatch: async (action, args) => {
      dispatched.push({ action, args });
      return { ok: true };
    },
  });
  try {
    const endpoint = JSON.parse(await fsp.readFile(gateway.endpointFile, 'utf8'));
    const postCmd = async (action, args) => {
      const res = await fetch(`http://127.0.0.1:${endpoint.port}/command`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${endpoint.token}`,
        },
        body: JSON.stringify({ action, args }),
      });
      return { status: res.status, body: await res.json() };
    };
    const fakeFocus = '11111111-2222-3333-4444-555555555555';
    assert.equal((await postCmd('act', { id: 'w1', type: 'pasteContent', focusId: fakeFocus, format: 'text', content: 'hello' })).status, 200);
    assert.equal((await postCmd('act', { id: 'w1', type: 'press', focusId: fakeFocus, key: 'Ctrl+A' })).status, 200);
    assert.equal((await postCmd('siteSkills', { mode: 'delete', id: 'custom-site' })).status, 200);
    assert.equal(dispatched.length, 3);
  } finally {
    await gateway.close();
    await fsp.rm(gwTmp, { recursive: true, force: true });
  }

  const interactiveTools = toolsFor('interactive').map(t => t.tool);
  assert.equal(interactiveTools.length, 25, 'interactive tool budget must stay strictly 25');
  const siteSkillTool = interactiveTools.find(t => t.name === 'browser_site_skill');
  assert.ok(siteSkillTool.inputSchema.properties.mode.enum.includes('delete'));

  // #6: Site Skills blocks loopback/local hosts, prunes empty custom shell on rollback, supports delete, and cleans stale 127-0-0-1 on load
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v132-skills-'));
  const builtinDir = path.join(__dirname, '..', 'src', 'site-skills');
  try {
    // Seed a stale 127-0-0-1 shell on disk before opening
    await fsp.writeFile(path.join(tmpDir, 'index.json'), JSON.stringify({
      schemaVersion: 1,
      disabledIds: [],
      skills: [{
        schemaVersion: 1,
        id: '127-0-0-1',
        name: '127.0.0.1',
        version: '1.0.0',
        domains: ['127.0.0.1'],
        summary: '127.0.0.1 站点 AI 沉淀技能',
        priority: 95,
        rules: [],
        builtin: false,
        source: 'ai_learned',
      }],
      learnedOverlays: {},
    }));

    const store = await openSiteSkills({ builtinDir, userDir: tmpDir });
    assert.equal(store.get('127-0-0-1'), null, '#6: stale 127-0-0-1 shell must be auto-pruned on startup');

    for (const badHost of ['localhost', '127.0.0.1', '[::1]', 'dev.local', 'http://127.0.0.1:8080/']) {
      await assert.rejects(
        () => store.learn({ domain: badHost, when: 'Local test', doText: 'Should be blocked on local loopback host.', visitedHosts: new Set(['localhost', '127.0.0.1', '::1', 'dev.local']) }),
        err => err.code === 'site_skill_local_domain_blocked',
        `#6: must block local/loopback domain ${badHost}`,
      );
    }

    // Learn on new public domain -> rollback to 0 rules auto-prunes the empty custom shell
    const learned = await store.learn({
      domain: 'demo-panel.example.com',
      when: 'Save DNS table',
      doText: 'Click the green checkmark icon and wait for toast.',
      visitedHosts: new Set(['demo-panel.example.com']),
    });
    assert.equal(learned.applied, true);
    assert.ok(store.get(learned.skillId));

    const rolled = await store.rollback(learned.skillId, undefined, { visitedHosts: new Set(['demo-panel.example.com']) });
    assert.equal(rolled.rolledBack, true);
    assert.equal(rolled.learnedCount, 0);
    assert.equal(rolled.prunedEmptySkill, true);
    assert.equal(store.get(learned.skillId), null, '#6: empty custom shell must be pruned after rollback to 0');

    // Explicit delete removes custom skill cleanly and rejects built-in
    const learned2 = await store.learn({
      domain: 'delete-me.example.com',
      when: 'Custom rule',
      doText: 'Wait for async toolbar to mount before clicking.',
      visitedHosts: new Set(['delete-me.example.com']),
    });
    const delRes = await store.remove(learned2.skillId, { visitedHosts: new Set(['delete-me.example.com']) });
    assert.equal(delRes.deleted, true);
    assert.equal(store.get(learned2.skillId), null);
    await assert.rejects(() => store.remove('github'), err => err.code === 'builtin_site_skill');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
});

test('v1.3.2 Real Chrome 158 Full 9-Item Acceptance Suite: #1 table col-1 button/link no stale_ref, #2 row click global toast waitFor.text, #3 pasteContent+press focusId, #4 dual-OOPIF geometry/SoM/readSelection, #5 email vs username autofill, #7 unmarked div+ul dropdown, #8 SoM icon auto-naming, #9 explicit dialogAction:dismiss', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v132-chrome-'));

  // Child cross-origin server (served on localhost while parent runs on 127.0.0.1 -> guaranteed separate OOPIF!)
  const childServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const tag = req.url.includes('bottom') ? 'Bottom' : 'Top';
    res.end(`<!doctype html><title>${tag} OOPIF</title>
      <style>body { margin: 0; padding: 20px; font-family: sans-serif; }</style>
      <button id="btn-${tag.toLowerCase()}" type="button" onclick="document.getElementById('out').textContent='${tag}Clicked'">${tag} OOPIF Action</button>
      <div id="selBox" contenteditable="true" style="margin-top:10px;border:1px solid #999;padding:6px;">${tag} Secret Selection 42</div>
      <div id="out">idle</div>`);
  });
  await new Promise(r => childServer.listen(0, '127.0.0.1', r));
  const childPort = childServer.address().port;

  const mainServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/table-and-widgets') {
      res.end(`<!doctype html><title>Wide Table, Widgets & Dialogs</title>
        <style>
          body { margin: 0; padding: 12px; font-family: sans-serif; }
          .tbl-wrap { width: 420px; overflow-x: auto; border: 1px solid #333; }
          table { width: 1120px; border-collapse: collapse; table-layout: fixed; }
          th, td { border: 1px solid #ddd; padding: 6px 8px; white-space: nowrap; }
          .sticky { position: sticky; left: 0; width: 170px; background: #eef; z-index: 5; }
          .toast { margin: 8px 0; font-weight: bold; color: green; }
          .cm-editor { border: 1px solid #444; min-height: 44px; padding: 6px; margin: 8px 0; }
          .nc-trigger { display: inline-block; padding: 6px 12px; border: 1px solid #666; cursor: pointer; }
          .icon-btn { width: 28px; height: 28px; margin-right: 6px; }
        </style>
        <main>
          <div id="globalToast" class="toast">ready</div>
          <div id="tblWrap" class="tbl-wrap">
            <table>
              <thead><tr>
                <th class="sticky">Campaign</th><th style="width:140px">Budget</th><th style="width:120px">CPC</th>
                <th style="width:110px">Clicks</th><th style="width:110px">Impr</th><th style="width:110px">CTR</th>
                <th style="width:110px">Conv</th><th style="width:110px">CPA</th><th style="width:110px">ROAS</th><th style="width:130px">Actions</th>
              </tr></thead>
              <tbody>
                <tr>
                  <td class="sticky"><button id="c1NameBtn" type="button" onclick="toast('Opened Campaign 1')">Campaign_1_Frozen</button></td>
                  <td><button id="c1BudgetBtn" type="button" onclick="toast('Changes saved')">Edit Budget 1</button></td>
                  <td>$1.10</td><td>1200</td><td>45000</td><td>2.6%</td><td>42</td><td>$28.00</td><td>3.4x</td>
                  <td><button id="c1PauseBtn" type="button" onclick="toast('Paused Row 1')">Pause Row 1</button></td>
                </tr>
                <tr>
                  <td class="sticky"><a id="c2Link" href="#c2" onclick="event.preventDefault(); toast('Opened Link 2')">Campaign_2_Link</a></td>
                  <td><button id="c2BudgetBtn" type="button" onclick="toast('Saved Row 2')">Edit Budget 2</button></td>
                  <td>$0.90</td><td>800</td><td>21000</td><td>3.8%</td><td>30</td><td>$19.00</td><td>4.1x</td>
                  <td><button id="c2PauseBtn" type="button" onclick="toast('Paused Row 2')">Pause Row 2</button></td>
                </tr>
              </tbody>
            </table>
          </div>

          <div id="cmBox" class="cm-editor" contenteditable="true" aria-label="Rule Expression">initial</div>

          <!-- #7 Unmarked div+ul/li fake dropdown (NO role, NO tabindex) -->
          <div class="nc-dd-wrap" style="margin-top:8px">
            <div class="nc-trigger" onclick="document.getElementById('ncList').hidden = !document.getElementById('ncList').hidden">Namecheap BasicDNS</div>
            <ul id="ncList" hidden>
              <li style="cursor:pointer" onclick="document.querySelector('.nc-trigger').textContent='Custom DNS'; document.getElementById('ncList').hidden=true;">Custom DNS</li>
            </ul>
          </div>

          <!-- #8 Nameless icon buttons -->
          <div style="margin-top:8px">
            <button id="ncSave" type="button" class="icon-btn nc-save-btn"><svg width="14" height="14"><path d="M1 7l4 4 8-8"/></svg></button>
            <button id="ncTitleBtn" type="button" class="icon-btn" title="Save Changes"><svg width="14" height="14"><rect width="12" height="12"/></svg></button>
            <button id="ncDel" type="button" class="icon-btn btn-trash"><i class="fa fa-trash"></i></button>
          </div>

          <!-- #9 Confirm dialog for implicit vs explicit dismiss vs accept -->
          <div style="margin-top:8px">
            <button id="dlgBtn" type="button" onclick="window.__dlgN=(window.__dlgN||0)+1; document.getElementById('dlgOut').textContent = (confirm('Delete zone?') ? 'confirmed-' : 'dismissed-') + window.__dlgN">Trigger Confirm</button>
            <button id="dlgNoopBtn" type="button" onclick="confirm('No-op cancel check?')">No-op Confirm</button>
            <span id="dlgOut">idle</span>
          </div>

          <!-- #5 Email login form vs Username login form -->
          <div style="margin-top:8px">
            <form id="emailForm">
              <label for="loginEmail">Email Address</label>
              <input id="loginEmail" type="email" autocomplete="email" name="email">
              <input id="loginPw" type="password" name="password">
            </form>
          </div>
        </main>
        <script>
          window.toast = msg => { document.getElementById('globalToast').textContent = msg; };
          const cm = document.getElementById('cmBox');
          cm.addEventListener('paste', e => {
            e.preventDefault();
            cm.textContent = e.clipboardData.getData('text/plain');
          });
        </script>`);
      return;
    }
    if (req.url === '/dual-oopif') {
      res.end(`<!doctype html><title>Dual OOPIF Host</title>
        <style>body { margin: 0; padding: 24px; font-family: sans-serif; } iframe { display: block; border: 2px solid #333; width: 420px; height: 140px; }</style>
        <iframe id="fTop" src="http://localhost:${childPort}/top"></iframe>
        <div style="height: 260px;">Spacer between stacked OOPIFs</div>
        <iframe id="fBottom" src="http://localhost:${childPort}/bottom"></iframe>`);
      return;
    }
    res.end('<!doctype html><title>OK</title>');
  });
  await new Promise(r => mainServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mainServer.address().port}`;
  const chrome = new NativeChromeProvider({ userDataRoot: tmpDir });
  try {
    const opened = await chrome.openTab('v132-prof', { url: `${baseUrl}/table-and-widgets`, launchMode: 'headless' });
    const page = opened.page;
    const engine = new BrowserEngine({ view: { webContents: page, getVisible: () => true }, id: 'v132-tab' });
    engine.nativeDialogs = new NativeDialogs(page, { offscreen: true, canKeepOpen: () => false, onChange: () => {} });

    // #1 + #2: Click col-1 button, budget button (with global toast outside table!), and link col-1 row -> ZERO stale_ref & <200ms toast verify!
    const obs1 = await engine.observe({ scope: 'all' });
    const c1Name = obs1.elements.find(e => e.name === 'Campaign_1_Frozen');
    const c1Budget = obs1.elements.find(e => e.name === 'Edit Budget 1');
    const c2Link = obs1.elements.find(e => e.name === 'Campaign_2_Link');
    assert.ok(c1Name && c1Budget && c2Link);

    const rCol1 = await engine.act({ type: 'click', ref: c1Name.ref, revision: obs1.revision, waitFor: { text: 'Opened Campaign 1', timeoutMs: 1500 } });
    assert.equal(rCol1.ok, true, `#1: col-1 button click must NOT fail with stale_ref: ${JSON.stringify(rCol1)}`);
    assert.equal(rCol1.verified, true);

    const obs2 = await engine.observe({ scope: 'all' });
    const tToastStart = performance.now();
    const rToast = await engine.act({
      type: 'click',
      ref: obs2.elements.find(e => e.name === 'Edit Budget 1').ref,
      revision: obs2.revision,
      waitFor: { text: 'Changes saved', timeoutMs: 2000 },
    });
    const toastMs = performance.now() - tToastStart;
    assert.equal(rToast.ok, true, `#2: row click with global toast waitFor.text must succeed: ${JSON.stringify(rToast)}`);
    assert.equal(rToast.verified, true, `#2: global toast outside <tr> must verify: ${JSON.stringify(rToast)}`);
    assert.ok(toastMs < 1500, `#2: global toast should verify quickly, took ${Math.round(toastMs)}ms`);

    // Scroll table halfway so Edit Budget 2 sits under sticky left column and click it (tests #1 + #DB3 together!)
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("tblWrap").scrollLeft = 180;', returnByValue: true });
    const obs3 = await engine.observe({ scope: 'all' });
    const rMid = await engine.act({
      type: 'click',
      ref: obs3.elements.find(e => e.name === 'Edit Budget 2').ref,
      revision: obs3.revision,
      waitFor: { text: 'Saved Row 2', timeoutMs: 2000 },
    });
    assert.equal(rMid.ok, true, `#1+#DB3: sticky-dodged row click with <a> col-1 must NOT stale_ref: ${JSON.stringify(rMid)}`);
    assert.equal(rMid.verified, true);

    // Scroll to far right column and click Pause Row 1
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("tblWrap").scrollLeft = 800;', returnByValue: true });
    const obsRight = await engine.observe({ scope: 'all' });
    const rRight = await engine.act({
      type: 'click',
      ref: obsRight.elements.find(e => e.name === 'Pause Row 1').ref,
      revision: obsRight.revision,
      waitFor: { text: 'Paused Row 1', timeoutMs: 2000 },
    });
    assert.equal(rRight.ok, true, `#1: rightmost column click must NOT stale_ref: ${JSON.stringify(rRight)}`);
    assert.equal(rRight.verified, true);

    // #3: observe(focus: true) -> pasteContent(focusId) & press(focusId) on CodeMirror-style editor
    const obsCm = await engine.observe({ scope: 'all' });
    const cmRef = obsCm.elements.find(e => e.name === 'Rule Expression').ref;
    await engine.act({ type: 'click', ref: cmRef, revision: obsCm.revision });
    const obsFocus = await engine.observe({ scope: 'visible', focus: true });
    assert.ok(obsFocus.focus?.focusId, '#3: focusId must be returned');
    const pressFocus = await engine.act({ type: 'press', focusId: obsFocus.focus.focusId, key: 'Ctrl+A' });
    assert.equal(pressFocus.ok, true, `#3: press with focusId must succeed: ${JSON.stringify(pressFocus)}`);
    const pasteFocus = await engine.act({
      type: 'pasteContent',
      focusId: obsFocus.focus.focusId,
      format: 'text',
      content: '(ip.src eq 1.2.3.4)\nand http.host eq "example.com"',
    });
    assert.equal(pasteFocus.ok, true, `#3: pasteContent with focusId must succeed: ${JSON.stringify(pasteFocus)}`);
    assert.equal(pasteFocus.verified, true);
    assert.equal(pasteFocus.paste?.handledByPage, true);
    const cmVal = (await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("cmBox").textContent', returnByValue: true })).result.value;
    assert.match(cmVal, /ip\.src eq 1\.2\.3\.4/);

    // #7 + #8: Unmarked div+ul/li fake dropdown appears in BOTH observe AND capture(annotate: true); icon buttons auto-named in SoM marks!
    const obsWidgets = await engine.observe({ scope: 'visible' });
    assert.ok(obsWidgets.elements.some(e => e.name === 'Namecheap BasicDNS'), `#7: unmarked cursor:pointer div+ul trigger must appear in observe: ${JSON.stringify(obsWidgets.elements.map(e => e.name))}`);
    const capRes = await captureRegion({ engine, options: { revision: obsWidgets.revision, annotate: true } });
    assert.equal(capRes.annotated, true);
    assert.ok(capRes.marks.some(m => m.name === 'Namecheap BasicDNS'), `#7: unmarked div trigger must appear in SoM marks: ${JSON.stringify(capRes.marks)}`);
    assert.ok(capRes.marks.some(m => m.name === 'Save'), `#8: nc-save-btn must be named "Save" in SoM marks: ${JSON.stringify(capRes.marks)}`);
    assert.ok(capRes.marks.some(m => m.name === 'Save Changes'), `#8: title="Save Changes" icon must be named "Save Changes" in SoM marks: ${JSON.stringify(capRes.marks)}`);
    assert.ok(capRes.marks.some(m => m.name === 'Delete'), `#8: btn-trash icon must be named "Delete" in SoM marks: ${JSON.stringify(capRes.marks)}`);

    // #9: Explicit dialogAction:'dismiss' returns ok:true + dialogHandled:{state:'dismissed'}, while implicit returns ok:false + code:'native_dialog'
    const obsDlg = await engine.observe({ scope: 'visible' });
    const dlgBtnRef = obsDlg.elements.find(e => e.name === 'Trigger Confirm').ref;
    const implicitDlg = await engine.act({ type: 'click', ref: dlgBtnRef, revision: obsDlg.revision });
    assert.equal(implicitDlg.ok, false);
    assert.equal(implicitDlg.code, 'native_dialog');

    const obsDlg2 = await engine.observe({ scope: 'visible' });
    const explicitDismiss = await engine.act({
      type: 'click',
      ref: obsDlg2.elements.find(e => e.name === 'Trigger Confirm').ref,
      revision: obsDlg2.revision,
      dialogAction: 'dismiss',
      waitFor: { text: 'dismissed-2' },
    });
    assert.equal(explicitDismiss.ok, true, `#9: explicit dialogAction:'dismiss' must return ok:true: ${JSON.stringify(explicitDismiss)}`);
    assert.equal(explicitDismiss.verified, true);
    assert.equal(explicitDismiss.dialogHandled?.state, 'dismissed');

    // #9B: explicit dialogAction:'dismiss' WITHOUT waitFor when cancel leaves DOM unchanged -> still ok:true, verified:true!
    const obsDlg3 = await engine.observe({ scope: 'visible' });
    const explicitDismissNoop = await engine.act({
      type: 'click',
      ref: obsDlg3.elements.find(e => e.name === 'No-op Confirm').ref,
      revision: obsDlg3.revision,
      dialogAction: 'dismiss',
    });
    assert.equal(explicitDismissNoop.ok, true);
    assert.equal(explicitDismissNoop.verified, true);
    assert.equal(explicitDismissNoop.dialogHandled?.state, 'dismissed');

    // #5B: <input type="email"> prefers credential.email over non-email username!
    const emailFill = await page.executeJavaScriptInIsolatedWorld(1024, [{
      code: `(${fillLoginFieldsInDocument.toString()})(${JSON.stringify({ username: 'my_handle', email: 'user@example.com', password: 'SecretPassword!9' })})`,
    }]);
    assert.equal(emailFill.ok, true);
    assert.equal(emailFill.usedEmail, true);
    const liveEmailVal = (await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("loginEmail").value', returnByValue: true })).result.value;
    assert.equal(liveEmailVal, 'user@example.com', '#5B: <input type="email"> must prefer credential.email over username');

    // #4: Dual stacked cross-origin OOPIFs -> top-viewport geometry offsets, SoM marks for BOTH OOPIFs, and readSelection(frameId)!
    await page.loadURL(`${baseUrl}/dual-oopif`);
    await new Promise(r => setTimeout(r, 350));
    const obsOopif = await engine.observe({ scope: 'all', geometry: true });
    const topBtn = obsOopif.elements.find(e => e.name === 'Top OOPIF Action');
    const bottomBtn = obsOopif.elements.find(e => e.name === 'Bottom OOPIF Action');
    assert.ok(topBtn?.rect && bottomBtn?.rect, `#4A: both OOPIF buttons must have geometry rect: ${JSON.stringify(obsOopif.elements)}`);
    assert.ok(topBtn.frameId && bottomBtn.frameId && topBtn.frameId !== bottomBtn.frameId);
    assert.ok(bottomBtn.rect.y - topBtn.rect.y >= 350, `#4A: bottom OOPIF rect.y (${bottomBtn.rect.y}) must include parent iframe offset vs top (${topBtn.rect.y})`);

    // #4A scoped observe(frameId, geometry: true) must ALSO include parent iframe top-viewport offset!
    const obsScoped = await engine.observe({ frameId: bottomBtn.frameId, geometry: true });
    const scopedBtn = obsScoped.elements.find(e => e.name === 'Bottom OOPIF Action');
    assert.ok(scopedBtn?.rect, '#4A: scoped observe(frameId, geometry: true) must return rect');
    assert.ok(Math.abs(scopedBtn.rect.y - bottomBtn.rect.y) <= 2, `#4A: scoped observe rect.y (${scopedBtn.rect.y}) must match top-viewport offset (${bottomBtn.rect.y})`);

    // #4B: capture(annotate: true) marks BOTH OOPIFs with distinct top-viewport rects and frameIds!
    const capOopif = await captureRegion({ engine, options: { revision: obsOopif.revision, annotate: true } });
    assert.equal(capOopif.annotated, true);
    const topMark = capOopif.marks.find(m => m.name === 'Top OOPIF Action');
    const bottomMark = capOopif.marks.find(m => m.name === 'Bottom OOPIF Action');
    assert.ok(topMark && bottomMark, `#4B: capture(annotate:true) must include marks from both OOPIFs: ${JSON.stringify(capOopif.marks)}`);
    assert.ok(bottomMark.rect.y - topMark.rect.y >= 350, `#4B: bottom OOPIF SoM mark y (${bottomMark.rect.y}) must be offset below top (${topMark.rect.y})`);
    assert.equal(bottomMark.frameId, bottomBtn.frameId);

    // #4C: readSelection(frameId) reads selection directly inside target OOPIF!
    const bottomBox = obsOopif.elements.find(e => e.frameId === bottomBtn.frameId && e.role === 'textbox');
    assert.ok(bottomBox, 'Bottom OOPIF contenteditable box must exist');
    await engine.act({ type: 'click', ref: bottomBox.ref, revision: obsOopif.revision });
    const obsAfterClick = await engine.observe({ scope: 'all', focus: true });
    assert.ok(obsAfterClick.focus?.focusId);
    await engine.act({ type: 'press', focusId: obsAfterClick.focus.focusId, key: 'Ctrl+A' });
    const selRes = await engine.act({ type: 'readSelection', frameId: bottomBtn.frameId });
    assert.equal(selRes.ok, true);
    assert.match(selRes.selectionText || '', /Bottom Secret Selection 42/, `#4C: readSelection(frameId) must return OOPIF selection, got: ${JSON.stringify(selRes)}`);
  } finally {
    await chrome.shutdownAll().catch(() => {});
    mainServer.close();
    childServer.close();
    await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
});
