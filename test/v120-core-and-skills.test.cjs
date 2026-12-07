'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createDeflateRaw } = require('node:zlib');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');

const { BrowserEngine } = require('../src/browser.cjs');
const { captureRegion } = require('../src/visual.cjs');
const { projectBrowserResponse } = require('../src/browser-response.cjs');
const { createFailureDiagnostics, captureFailureImage } = require('../src/failure-diagnostics.cjs');
const { PageErrorTap } = require('../src/page-errors.cjs');
const { validateFormBatchError } = require('../src/form-batch.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { BitBrowserProvider } = require('../src/bitbrowser-provider.cjs');
const {
  generateTotp,
  validateTotpSecret,
  loadProfileCredentials,
  normalizeOrigin,
  originMatchScore,
  fillLoginFieldsInDocument,
} = require('../src/profile-credentials.cjs');
const {
  openSiteSkills,
  buildSampleSkillTemplate,
  domainMatches,
} = require('../src/site-skills.cjs');
const { startGateway } = require('../src/gateway.cjs');
const { makeClient, toolsFor, serveMcp } = require('../tools/taskmaster.cjs');

// Minimal pure-Node ZIP builder (STORE method, valid CRC32) for testing .zip Site Skill import & Zip-Slip rejection
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, dataBuf);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('v1.2.0 #B7: RFC 6238 TOTP generation & encrypted ProfileCredentialsStore CRUD', async () => {
  // RFC 6238 official test vector: secret "12345678901234567890" (Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ) at T=59s -> 287082 (6 digits)
  const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const rfcTotp = generateTotp(rfcSecret, { timeMs: 59 * 1000, step: 30, digits: 6 });
  assert.equal(rfcTotp.code, '287082');
  assert.equal(rfcTotp.remainingSeconds, 1);

  // Also supports otpauth:// URI format
  const uriTotp = generateTotp(`otpauth://totp/Reddit:alice?secret=${rfcSecret}&issuer=Reddit`, { timeMs: 59 * 1000 });
  assert.equal(uriTotp.code, '287082');

  // Origin matching prefers exact origin > same host > registrable host
  assert.ok(originMatchScore('https://www.reddit.com', 'https://www.reddit.com/login/') > originMatchScore('https://old.reddit.com', 'https://www.reddit.com/login/'));
  assert.ok(originMatchScore('https://old.reddit.com', 'https://www.reddit.com/login/') > 0);
  assert.equal(originMatchScore('https://example.com', 'https://www.reddit.com'), 0);

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v120-creds-'));
  try {
    const storePath = path.join(dir, 'profile-credentials.json');
    const store = await loadProfileCredentials(storePath, null);
    const saved = await store.save('prof-1', {
      origin: 'https://www.reddit.com/login/',
      platform: 'reddit',
      username: 'alice_shreddit',
      password: 'SuperSecretPassword!42',
      totpSecret: rfcSecret,
      email: 'alice@example.com',
    });
    assert.equal(saved.hasPassword, true);
    assert.equal(saved.hasTotp, true);
    assert.equal(saved.password, undefined, 'save() must never echo plaintext password');
    assert.equal(saved.totpSecret, undefined, 'save() must never echo raw totpSecret');

    // Disk file must NOT contain plaintext password
    const rawDisk = await fsp.readFile(storePath, 'utf8');
    assert.doesNotMatch(rawDisk, /SuperSecretPassword!42/);
    assert.doesNotMatch(rawDisk, /GEZDGNBVGY3TQOJQ/);

    // Explicit includeSecrets returns decrypted credentials + live 6-digit TOTP
    const revealed = store.get('prof-1', { origin: 'https://www.reddit.com', includeSecrets: true });
    assert.equal(revealed.password, 'SuperSecretPassword!42');
    assert.equal(revealed.totpSecret, rfcSecret);
    assert.match(revealed.totpCode, /^\d{6}$/);

    const del = await store.remove('prof-1', saved.credentialId);
    assert.equal(del.deleted, true);
    assert.equal(store.list('prof-1').length, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('v1.2.0 #B7: BitBrowserProvider getProfileDetail (/browser/detail) & syncCredentialToProfile (/browser/update/partial)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    calls.push({ url, body });
    if (url.endsWith('/browser/detail')) {
      return {
        status: 200,
        async json() {
          return {
            success: true,
            data: {
              id: 'bit-acc-1',
              seq: 12,
              name: 'Reddit-01',
              groupName: 'Social',
              platform: 'reddit',
              url: 'https://www.reddit.com',
              remark: 'Healthy account',
              userName: 'reddit_user_1',
              password: 'BitPassword999',
              faSecretKey: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
              proxyType: 'socks5',
              host: '198.51.100.7',
              port: 1080,
              credentialsEnableService: true,
              syncCookies: true,
              browserFingerPrint: { coreVersion: '134', os: 'Win32' },
            },
          };
        },
      };
    }
    if (url.endsWith('/browser/update/partial')) {
      return { status: 200, async json() { return { success: true, data: {} }; } };
    }
    return { status: 200, async json() { return { success: true, data: {} }; } };
  };

  const provider = new BitBrowserProvider({ baseUrl: 'http://127.0.0.1:54345', minIntervalMs: 0, fetchImpl });
  const detail = await provider.getProfileDetail('bit-acc-1');
  assert.equal(detail.id, 'bit:bit-acc-1');
  assert.equal(detail.platform, 'reddit');
  assert.equal(detail.url, 'https://www.reddit.com');
  assert.equal(detail.browserFlags.credentialsEnableService, true);
  assert.equal(detail.browserFlags.syncCookies, true);
  assert.equal(detail.proxySummary.proxyType, 'socks5');
  assert.equal(detail.credential.username, 'reddit_user_1');
  assert.equal(detail.credential.password, 'BitPassword999');
  assert.equal(detail.credential.totpSecret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');

  const synced = await provider.syncCredentialToProfile('bit-acc-1', {
    username: 'reddit_user_2',
    password: 'NewPassword!88',
    totpSecret: 'JBSWY3DPEHPK3PXP',
  });
  assert.equal(synced.synced, true);
  const partialCall = calls.find(c => c.url.endsWith('/browser/update/partial'));
  assert.deepEqual(partialCall.body, {
    ids: ['bit-acc-1'],
    userName: 'reddit_user_2',
    password: 'NewPassword!88',
    faSecretKey: 'JBSWY3DPEHPK3PXP',
  });
});

test('v1.2.0 Site Skills: built-in reddit.json, JSON/ZIP import, Zip-Slip defense, export round-trip & MCP dynamic resources', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v120-skills-'));
  try {
    const builtinDir = path.join(__dirname, '..', 'src', 'site-skills');
    const userDir = path.join(dir, 'user-skills');
    const skills = await openSiteSkills({ builtinDir, userDir });

    // Built-in Reddit skill matches www.reddit.com & old.reddit.com automatically
    const redditMatch = skills.matchUrl('https://www.reddit.com/r/programming/submit');
    assert.equal(redditMatch?.id, 'reddit');
    assert.equal(redditMatch?.uri, 'taskmaster://site-skills/reddit');
    assert.ok(skills.renderMarkdown('reddit').includes('https://www.reddit.com/login/'));
    assert.equal(skills.matchUrl('https://unrelated-example.org/'), null);

    // Import standalone JSON file
    const jsonPath = path.join(dir, 'x-skill.json');
    await fsp.writeFile(jsonPath, JSON.stringify({
      schemaVersion: 1,
      id: 'x-twitter',
      name: 'X (Twitter) Playbook',
      version: '1.2.0',
      domains: ['x.com', '*.x.com'],
      summary: 'X 登录与发推防风控指引',
      rules: [{ when: '登录', do: '使用 browser_credentials(action: "fill") 自动填入账密与 2FA' }],
    }), 'utf8');
    const importedJson = await skills.importFromFile(jsonPath);
    assert.equal(importedJson.id, 'x-twitter');
    assert.equal(skills.matchUrl('https://x.com/home')?.id, 'x-twitter');

    // Import ZIP archive with manifest + extra SKILL.md
    const zipPath = path.join(dir, 'amazon-skill.zip');
    await fsp.writeFile(zipPath, buildZipBuffer([
      {
        name: 'site-skill.json',
        content: JSON.stringify({
          schemaVersion: 1,
          id: 'amazon',
          name: 'Amazon Seller Playbook',
          domains: ['sellercentral.amazon.com'],
          summary: 'Amazon 后台自动运营规程',
          rules: [{ when: '2FA', do: '调用 browser_credentials(action: "totp") 算码' }],
        }),
      },
      { name: 'SKILL.md', content: '### Extra Tips\nAlways check marketplace selector first.' },
    ]));
    const importedZip = await skills.importFromFile(zipPath);
    assert.equal(importedZip.id, 'amazon');
    assert.ok(skills.renderMarkdown('amazon').includes('Always check marketplace selector first.'));
    assert.equal(skills.matchUrl('https://sellercentral.amazon.com/home')?.id, 'amazon');

    // Reject malicious Zip-Slip archive
    const evilZip = path.join(dir, 'evil.zip');
    await fsp.writeFile(evilZip, buildZipBuffer([
      { name: '../escaped.json', content: '{}' },
    ]));
    await assert.rejects(() => skills.importFromFile(evilZip), err => err.code === 'unsafe_zip_path');

    // Export shareable JSON round-trip & toggle disable/enable
    const exported = JSON.parse(skills.exportJson('amazon'));
    assert.equal(exported.id, 'amazon');
    assert.equal(exported.builtin, undefined);
    await skills.setEnabled('amazon', false);
    assert.equal(skills.matchUrl('https://sellercentral.amazon.com/home'), null);
    await skills.setEnabled('amazon', true);
    assert.equal(skills.matchUrl('https://sellercentral.amazon.com/home')?.id, 'amazon');

    // Dynamic MCP resources/list & resources/read via gateway
    const endpointFile = path.join(dir, 'endpoint.json');
    const gw = await startGateway({
      endpointFile,
      dispatch: async (action, args) => {
        if (action === 'siteSkills') {
          if (args.mode === 'list') return skills.list();
          return { id: args.id, text: skills.renderMarkdown(args.id) };
        }
        return { ok: true };
      },
    });
    const client = makeClient(endpointFile, { identity: { id: 'mcp-site-test', name: 'SiteSkillTest' } });
    try {
      const chunks = [];
      const outStream = { destroyed: false, writableEnded: false, write: s => chunks.push(s), on() {}, off() {} };
      const reqs = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'taskmaster://site-skills/amazon' } }),
      ].join('\n') + '\n';
      await serveMcp(client, Readable.from([reqs]), outStream, { toolset: 'interactive' });
      const msgs = chunks.map(c => JSON.parse(c.trim()));
      const resList = msgs.find(m => m.id === 2).result.resources;
      assert.ok(resList.some(r => r.uri === 'taskmaster://site-skills/reddit'));
      assert.ok(resList.some(r => r.uri === 'taskmaster://site-skills/amazon'));
      const resRead = msgs.find(m => m.id === 3).result.contents[0];
      assert.ok(resRead.text.includes('Amazon Seller Playbook'));
    } finally {
      client.close();
      await gw.close();
    }
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('v1.2.0 MCP toolset budget & schema: interactive strictly 25 tools with browser_credentials, switch & role-only find', () => {
  const interactive = toolsFor('interactive');
  assert.equal(interactive.length, 25, `interactive must remain strictly 25 tools, got ${interactive.length}`);
  assert.ok(interactive.some(t => t.tool.name === 'browser_credentials'));
  assert.equal(interactive.some(t => t.tool.name === 'browser_fanout'), false);

  const full = toolsFor('full');
  assert.ok(full.some(t => t.tool.name === 'browser_set_viewport'));
  assert.ok(full.some(t => t.tool.name === 'browser_credentials'));

  const findTool = interactive.find(t => t.tool.name === 'browser_find').tool;
  assert.deepEqual(findTool.inputSchema.required, ['id'], 'browser_find query must be optional for pure role filtering');

  const actTool = interactive.find(t => t.tool.name === 'browser_act').tool;
  assert.ok(actTool.inputSchema.properties.match.properties.role.enum.includes('switch'));
});

test('v1.2.0 Real Chrome E2E: #B1 #B2 #B3 #B4 #B6 #B7-fill #B8 #B9 #B10 #B11 #B12 #B13 #B14 #B15 #B18 #B19', async t => {
  const testHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Shreddit Complex Test</title>
<style>
  body { margin: 0; font-family: sans-serif; height: 2200px; }
  .menu-item { display: inline-block; padding: 8px 14px; cursor: pointer; background: #eee; margin: 6px; }
  .scroll-wrap { width: 280px; height: 120px; overflow-y: auto; border: 1px solid #999; margin: 8px; }
  .inner-list { padding: 4px; }
  .inner-row { height: 40px; }
  .partial-wrap { position: relative; display: inline-block; margin: 10px; }
  #partialBtn { width: 180px; height: 40px; }
  #miniBadge { position: absolute; left: 76px; top: 8px; width: 28px; height: 24px; background: rgba(255,0,0,0.4); z-index: 50; }
  #extOverlay { position: fixed; inset: 0; background: rgba(0,0,0,0.5); z-index: 99999; display: none; }
  #extClose { position: fixed; right: 24px; top: 24px; width: 64px; height: 32px; z-index: 100000; }
  #modalBackdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.55); z-index: 5000; display: none; }
  #bgBehindModal { position: fixed; left: 30px; top: 30px; z-index: 1; }
</style>
</head>
<body>
  <button id="bgBehindModal">Background Nav</button>
  <ul role="menu">
    <li role="presentation"><div id="logoutDiv" tabindex="0" class="menu-item" onclick="window.__logoutClicked = true; document.getElementById('statusOut').textContent = 'Logged Out'">Log Out</div></li>
  </ul>

  <div class="partial-wrap">
    <button id="partialBtn" onclick="window.__partialClicked = true; document.getElementById('statusOut').textContent = 'Partial Hit OK'">Chat messages</button>
    <div id="miniBadge" role="none"></div>
  </div>

  <button id="asyncPostBtn" onclick="fetch('/api/save-edit', { method: 'POST', body: '{}' })">Save Edit</button>
  <button id="nonDropBtn">No Drop Target</button>
  <button id="realDropBtn">Real Drop Zone</button>
  <span id="dropStatus"></span>

  <div id="ariaSwitch" role="switch" tabindex="0" aria-checked="false" aria-label="Dark mode switch"
       onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true')">Dark mode</div>

  <div id="ariaListbox" role="listbox" aria-label="Sort comments">
    <div role="option" data-value="top" aria-selected="true" onclick="selectOpt(this)">Top</div>
    <div role="option" data-value="new" aria-selected="false" onclick="selectOpt(this)">New</div>
  </div>

  <div class="scroll-wrap" id="scrollParent">
    <div class="inner-list" role="listbox" id="innerNonScrollList" aria-label="Inner list">
      <div class="inner-row">Row 1</div><div class="inner-row">Row 2</div><div class="inner-row">Row 3</div>
      <div class="inner-row">Row 4</div><div class="inner-row">Row 5</div><div class="inner-row">Row 6</div>
    </div>
  </div>

  <div id="shadowHost"></div>
  <input id="radioA" type="radio" name="rgrp" aria-label="Option Alpha">
  <input id="radioB" type="radio" name="rgrp" aria-label="Option Beta">
  <div id="statusOut" role="status"></div>

  <div id="extOverlay"><button id="extClose" onclick="document.getElementById('extOverlay').style.display='none'; window.__extClosed = true;">Dismiss Ext</button></div>
  <div id="modalBackdrop"></div>

  <script>
    function selectOpt(el) {
      for (const o of el.parentElement.querySelectorAll('[role="option"]')) o.setAttribute('aria-selected', 'false');
      el.setAttribute('aria-selected', 'true');
    }
    const realDrop = document.getElementById('realDropBtn');
    realDrop.addEventListener('dragover', e => e.preventDefault());
    realDrop.addEventListener('drop', e => { e.preventDefault(); document.getElementById('dropStatus').textContent = 'Dropped OK'; });

    // Open Shadow DOM containing login form + password input + JS-triggered file chooser
    const host = document.getElementById('shadowHost');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = \`
      <style>
        .sh-btn { padding: 6px 12px; cursor: pointer; }
      </style>
      <input id="shUser" name="username" type="text" placeholder="Username">
      <input id="shPass" name="password" type="password" placeholder="Password">
      <input id="shTotp" name="otp" type="text" placeholder="6-digit 2FA code">
      <button id="shUploadTrigger" class="sh-btn">Select Shadow Image</button>
    \`;
    sr.getElementById('shUploadTrigger').addEventListener('click', () => {
      const dynInput = document.createElement('input');
      dynInput.type = 'file';
      dynInput.addEventListener('change', () => {
        window.__shadowUploaded = dynInput.files?.[0]?.name || '';
        document.getElementById('statusOut').textContent = 'Uploaded:' + window.__shadowUploaded;
      });
      dynInput.click();
    });
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/api/save-edit' && req.method === 'POST') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      }, 120);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(testHtml);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v120-chrome-'));
  const chrome = new NativeChromeProvider({ userDataRoot: tmpRoot });
  const uploadSample = path.join(tmpRoot, 'avatar.png');
  await fsp.writeFile(uploadSample, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]));

  try {
    const { page } = await chrome.openTab('v120-e2e', { url: baseUrl, launchMode: 'headless' });
    const engine = new BrowserEngine({ view: { webContents: page }, id: 'v120-tab' });

    // #B1 & #B13: Heuristic clickable Log Out div detected + geometry:true returns rect
    const obsGeom = await engine.observe({ scope: 'all', geometry: true });
    const logoutEl = obsGeom.elements.find(e => e.name === 'Log Out');
    assert.ok(logoutEl, '#B1: div[tabindex=0][cursor:pointer] Log Out must be captured');
    assert.ok(['menuitem', 'button'].includes(logoutEl.role));
    assert.ok(logoutEl.rect && logoutEl.rect.width > 0 && logoutEl.rect.height > 0, '#B13: geometry:true must attach rect');

    // Default projection strips routine rect
    const projected = projectBrowserResponse('observe', obsGeom, false, false);
    assert.equal(projected.elements.find(e => e.name === 'Log Out')?.rect, undefined);

    // #B19: Pure role find (no query) finds radio buttons
    const radios = await engine.find({ role: 'radio' });
    assert.equal(radios.elements.length, 2, '#B19: find({ role: "radio" }) without query must return both radios');

    // #B12: Partial occlusion multi-point CDP hit-test clicks around #miniBadge covering exact center!
    const partialBtn = obsGeom.elements.find(e => e.name === 'Chat messages');
    assert.ok(partialBtn);
    const partialClick = await engine.act({ type: 'click', ref: partialBtn.ref, revision: obsGeom.revision });
    assert.equal(partialClick.ok, true, `#B12: partially covered button must succeed via offset sampling: ${JSON.stringify(partialClick)}`);
    const wasPartialHit = (await page.sendCommand('Runtime.evaluate', { expression: 'Boolean(window.__partialClicked)', returnByValue: true }))?.result?.value;
    assert.equal(wasPartialHit, true);

    // #B11: ARIA role="switch" via setChecked & ARIA role="listbox" via selectOption
    const swRes = await engine.act({ type: 'setChecked', match: { name: 'Dark mode switch', role: 'switch' }, checked: true });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.verified, true, `#B11: setChecked on role=switch must verify: ${JSON.stringify(swRes)}`);

    const fresh1 = await engine.observe({ scope: 'all' });
    const listboxEl = fresh1.elements.find(e => e.role === 'listbox' && e.name === 'Sort comments');
    assert.ok(listboxEl);
    const selRes = await engine.act({ type: 'selectOption', ref: listboxEl.ref, revision: fresh1.revision, option: { label: 'New' } });
    assert.equal(selRes.ok, true);
    assert.equal(selRes.verified, true, `#B11: selectOption on ARIA listbox must succeed: ${JSON.stringify(selRes)}`);
    assert.equal(selRes.selection.ariaListbox, true);

    // #B8: Async POST 200 without DOM change verifies via 2xx write mutation!
    const fresh2 = await engine.observe({ scope: 'all' });
    const asyncBtn = fresh2.elements.find(e => e.name === 'Save Edit');
    const asyncRes = await engine.act({ type: 'click', ref: asyncBtn.ref, revision: fresh2.revision });
    assert.equal(asyncRes.verified, true, `#B8: 2xx POST mutation must verify action: ${JSON.stringify(asyncRes)}`);
    assert.ok(asyncRes.diff?.mutations?.some(m => m.method === 'POST' && m.status === 200));

    // #B3: Shadow DOM JS-created file chooser succeeds via uploadChooser!
    const fresh3 = await engine.observe({ scope: 'all' });
    const shUploadBtn = fresh3.elements.find(e => e.name === 'Select Shadow Image');
    assert.ok(shUploadBtn, 'Shadow DOM upload button should be observable');
    const upRes = await engine.act({ type: 'uploadChooser', ref: shUploadBtn.ref, revision: fresh3.revision, files: [uploadSample] });
    assert.equal(upRes.ok, true);
    assert.equal(upRes.verified, true, `#B3: Shadow DOM JS uploadChooser must succeed: ${JSON.stringify(upRes)}`);

    // #B4: dropFiles returns verified:false on non-drop button and verified:true on real drop zone!
    const fresh4 = await engine.observe({ scope: 'all' });
    const nonDrop = fresh4.elements.find(e => e.name === 'No Drop Target');
    const badDrop = await engine.act({ type: 'dropFiles', ref: nonDrop.ref, revision: fresh4.revision, files: [uploadSample] });
    assert.equal(badDrop.verified, false, `#B4: non-drop target must NOT return verified:true: ${JSON.stringify(badDrop)}`);
    assert.equal(badDrop.outcome.state, 'unhandled');

    const fresh4b = await engine.observe({ scope: 'all' });
    const realDrop = fresh4b.elements.find(e => e.name === 'Real Drop Zone');
    const okDrop = await engine.act({ type: 'dropFiles', ref: realDrop.ref, revision: fresh4b.revision, files: [uploadSample] });
    assert.equal(okDrop.verified, true, `#B4: real drop target must return verified:true: ${JSON.stringify(okDrop)}`);

    // #B6: observe(focus:true) issues focusId on Shadow DOM input[type=password] and type succeeds without leaking plaintext!
    const fresh5 = await engine.observe({ scope: 'all' });
    const passEl = fresh5.elements.find(e => e.name === 'Password');
    assert.ok(passEl, 'Shadow DOM password field should be observable');
    await engine.act({ type: 'click', ref: passEl.ref, revision: fresh5.revision });
    const focusedPass = await engine.observe({ focus: true });
    assert.ok(focusedPass.focus?.focusId, '#B6: password input MUST receive focusId');
    const typedPass = await engine.act({ type: 'type', focusId: focusedPass.focus.focusId, text: 'MyPass!123' });
    assert.equal(typedPass.ok, true);
    assert.equal(typedPass.verified, true);
    assert.doesNotMatch(JSON.stringify(typedPass), /MyPass!123/, 'Password plaintext MUST remain redacted in receipt/snapshot');

    // #B7 Shadow DOM remember-password autofill helper
    const filledShadow = await page.executeJavaScriptInIsolatedWorld(1026, [{
      code: `(${fillLoginFieldsInDocument.toString()})(${JSON.stringify({ username: 'bob_shadow', password: 'FilledSecret!99', totpCode: '654321' })})`,
    }]);
    assert.equal(filledShadow.ok, true);
    assert.deepEqual(filledShadow.filled, ['username', 'password', 'totp']);
    assert.doesNotMatch(JSON.stringify(filledShadow), /FilledSecret!99/);

    // #B9: Focus shift alone does NOT change revision; scrollIntoView returns fresh revision!
    const revBeforeFocus = await engine.observe({ scope: 'visible' });
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("logoutDiv").focus()' });
    const revAfterFocus = await engine.observe({ scope: 'visible' });
    assert.equal(revAfterFocus.revision, revBeforeFocus.revision, '#B9: pure focus shift must NOT invalidate revision');

    const svRes = await engine.act({ type: 'scrollIntoView', ref: logoutEl.ref, revision: revAfterFocus.revision });
    assert.equal(svRes.ok, true);
    assert.ok(svRes.revision && svRes.snapshot?.revision, '#B9: scrollIntoView must return fresh revision');

    // #B15: scrollContainer on non-scrollable inner listbox walks up to scrollable parent & reports accurate direction feedback
    const fresh6 = await engine.observe({ scope: 'all' });
    const innerList = fresh6.elements.find(e => e.name === 'Inner list');
    assert.ok(innerList);
    const scUp = await engine.act({ type: 'scrollContainer', ref: innerList.ref, revision: fresh6.revision, direction: 'up' });
    assert.equal(scUp.scroll.usedAncestor, true, '#B15: must climb to scrollable ancestor');
    assert.match(scUp.feedback, /top/i, '#B15: scrolling up at top must report top, NOT bottom');
    const scDown = await engine.act({ type: 'scrollContainer', ref: innerList.ref, revision: scUp.revision, direction: 'down', amount: 80 });
    assert.equal(scDown.scroll.moved, true);
    assert.ok(scDown.revision, '#B9: scrollContainer must return fresh revision');

    // #B10: capture(annotate:true) pierces Shadow DOM AND filters occluded elements behind modal backdrop!
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("modalBackdrop").style.display="block"' });
    const fresh7 = await engine.observe({ scope: 'visible' });
    const capBlocked = await captureRegion({ engine, options: { revision: fresh7.revision, annotate: true, maxWidth: 640 } });
    assert.equal(capBlocked.marks.some(m => m.name === 'Background Nav'), false, '#B10: occluded Background Nav must NOT be annotated');
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("modalBackdrop").style.display="none"' });
    const fresh7b = await engine.observe({ scope: 'visible' });
    const capShadow = await captureRegion({ engine, options: { revision: fresh7b.revision, annotate: true, maxWidth: 640 } });
    assert.ok(capShadow.marks.some(m => m.name === 'Select Shadow Image' || m.name === 'Log Out'), '#B10: Shadow DOM & heuristic clickable elements must be annotated');

    // #B2: High z-index overlay detected in observe.blockers AND clickAt/wheelAt work cleanly without browser_error!
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("extOverlay").style.display="block"' });
    const obsExt = await engine.observe({ scope: 'visible' });
    assert.ok(Array.isArray(obsExt.blockers) && obsExt.blockers.some(b => b.id === 'extOverlay'), '#B2: high z-index overlay surfaced in blockers');
    const capExt = await captureRegion({ engine, options: { revision: obsExt.revision, maxWidth: 640 } });
    const whRes = await engine.act({ type: 'wheelAt', captureId: capExt.captureId, point: { x: 100, y: 100 }, deltaY: 120 });
    assert.equal(whRes.ok, true, `#B2: wheelAt on overlay must NOT throw browser_error: ${JSON.stringify(whRes)}`);

    // #B19: Truncation prioritizes focused and newly added elements over older elements!
    const preExpand = await engine.observe({ scope: 'all', limit: 3 });
    assert.equal(preExpand.truncated, true);
    await page.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const box = document.createElement('div');
        box.innerHTML = '<input id="dynReplyInput" aria-label="Dynamic Reply Box"><button id="dynReplySubmit">Submit Dynamic Reply</button>';
        document.body.appendChild(box);
        document.getElementById('dynReplyInput').focus();
      })()`,
    });
    const postExpand = await engine.observe({ scope: 'all', limit: 3 });
    assert.equal(postExpand.truncated, true);
    assert.ok(postExpand.elements.some(e => e.name === 'Dynamic Reply Box'), '#B19: newly added & focused element MUST survive truncation');
    assert.ok(postExpand.elements.some(e => e.name === 'Submit Dynamic Reply'), '#B19: newly added button MUST survive truncation');

    // #B18: setViewport(reset: true) restores full native viewport height cleanly!
    const initMetrics = await page.sendCommand('Page.getLayoutMetrics');
    const nativeH = initMetrics.cssVisualViewport?.clientHeight || initMetrics.cssLayoutViewport?.clientHeight;
    const narrow = await engine.setViewport({ width: 390, height: 844 });
    assert.ok(narrow.viewport.width <= 390 && narrow.viewport.width >= 360, `Expected ~390px viewport (accounting for scrollbar), got ${narrow.viewport.width}`);
    const restored = await engine.setViewport({ reset: true });
    assert.equal(restored.viewport.overridden, false);
    assert.ok(Math.abs(restored.viewport.height - nativeH) <= 4, `#B18: reset height ${restored.viewport.height} should match native ${nativeH}`);

    // #B14: reload waits for DOM load and returns non-empty elements!
    const rel = await engine.act({ type: 'reload' });
    assert.equal(rel.ok, true);
    assert.ok(rel.snapshot.elements.length > 0, '#B14: reload must return rendered elements, not []');
  } finally {
    await chrome.shutdownAll().catch(() => {});
    server.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('v1.2.1 double-blind hardening: otpauth params, empty-secret preservation, UTF-8 BOM & ZIP flood, Shadow host autofill, 6-box OTP, Shadow overlay & closed combobox', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v121-blind-'));
  try {
    // 1. otpauth:// honors custom digits=8, period=60, algorithm=SHA256
    const customUri = 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256';
    const t8 = generateTotp(customUri, { timeMs: 1_700_000_000_000 });
    assert.equal(t8.digits, 8);
    assert.equal(t8.period, 60);
    assert.equal(t8.algorithm, 'sha256');
    assert.match(t8.code, /^\d{8}$/);

    // 2. save() with empty password/totpSecret does NOT wipe existing encrypted secrets
    const vault = await loadProfileCredentials(path.join(tmpDir, 'creds.json'), null);
    const created = await vault.save('p1', {
      origin: 'https://www.reddit.com',
      username: 'alice',
      password: 'KeepMyPassword!9',
      totpSecret: customUri,
    });
    await vault.save('p1', {
      credentialId: created.credentialId,
      username: 'alice_updated',
      password: '',
      totpSecret: '',
    });
    const afterEmptyUpdate = vault.get('p1', { credentialId: created.credentialId, includeSecrets: true });
    assert.equal(afterEmptyUpdate.username, 'alice_updated');
    assert.equal(afterEmptyUpdate.password, 'KeepMyPassword!9', 'Empty string password must NOT wipe existing password');
    assert.equal(afterEmptyUpdate.totpSecret, customUri, 'Empty string totpSecret must preserve full otpauth:// URI');

    // 3. BitBrowser syncCredentialToProfile skips empty password/totpSecret instead of wiping BitBrowser archive
    const sentBodies = [];
    const bitServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', d => { body += d; });
      req.on('end', () => {
        sentBodies.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: {} }));
      });
    });
    await new Promise(r => bitServer.listen(0, '127.0.0.1', r));
    try {
      const bit = new BitBrowserProvider({ baseUrl: `http://127.0.0.1:${bitServer.address().port}` });
      await bit.syncCredentialToProfile('bit-1', { username: 'alice_updated', password: '', totpSecret: '' });
      assert.equal(sentBodies[0].userName, 'alice_updated');
      assert.equal(Object.hasOwn(sentBodies[0], 'password'), false, 'Must NOT send empty password to BitBrowser');
      assert.equal(Object.hasOwn(sentBodies[0], 'faSecretKey'), false, 'Must NOT send empty 2FA to BitBrowser');
    } finally {
      bitServer.close();
    }

    // 4. Site Skills: Windows UTF-8 BOM JSON imports cleanly & ZIP entry-flood (>512 dirs) rejected
    const skills = await openSiteSkills({ builtinDir: path.join(__dirname, '..', 'src', 'site-skills'), userDir: path.join(tmpDir, 'skills') });
    const bomFile = path.join(tmpDir, 'bom-skill.json');
    const bomContent = '\uFEFF' + JSON.stringify({
      id: 'bom-site',
      name: 'BOM Site',
      domains: ['bom.example.com'],
      summary: 'Imported from Windows Notepad UTF-8 BOM',
      rules: [{ when: 'open', do: 'verify cleanly' }],
    });
    await fsp.writeFile(bomFile, bomContent, 'utf8');
    const importedBom = await skills.importFromFile(bomFile);
    assert.equal(importedBom.id, 'bom-site');

    const floodEntries = Array.from({ length: 520 }, (_, i) => ({ name: `dir_${i}/`, content: '' }));
    floodEntries.push({ name: 'site-skill.json', content: JSON.stringify({ id: 'flood', name: 'Flood', domains: ['flood.test'], summary: 'x' }) });
    const floodZip = path.join(tmpDir, 'flood.zip');
    await fsp.writeFile(floodZip, buildZipBuffer(floodEntries));
    await assert.rejects(() => skills.importFromFile(floodZip), err => err.code === 'site_skill_too_large');

    // 5. Real Chrome E2E: Shadow host label autofill + 6-box segmented OTP + Shadow extension overlay + closed ARIA combobox + telemetry POST /events non-verification
    const server = http.createServer((req, res) => {
      if (req.url === '/events' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"tracked":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<body style="margin:0;padding:16px;font-family:sans-serif">
  <faceplate-text-input id="wcUser" name="username" label="Email or username"></faceplate-text-input>
  <faceplate-text-input id="wcPass" name="password" label="Password"></faceplate-text-input>
  <div id="otpRow" style="display:flex;gap:4px;margin-top:8px">
    <input maxlength="1" style="width:28px"><input maxlength="1" style="width:28px"><input maxlength="1" style="width:28px">
    <input maxlength="1" style="width:28px"><input maxlength="1" style="width:28px"><input maxlength="1" style="width:28px">
  </div>
  <div style="margin-top:10px">
    <button id="comboBtn" role="combobox" aria-expanded="false" aria-controls="comboList" aria-label="Choose Country">Select...</button>
    <div id="comboList" role="listbox" hidden>
      <div role="option" data-value="us" aria-selected="false">United States</div>
      <div role="option" data-value="jp" aria-selected="false">Japan</div>
    </div>
  </div>
  <button id="noopTelemetryBtn" onclick="fetch('/events',{method:'POST',body:'1'})">Dead Button With Telemetry</button>
  <div id="extShadowHost"></div>
  <script>
    for (const [id, type] of [['wcUser','text'], ['wcPass','password']]) {
      const host = document.getElementById(id);
      const sr = host.attachShadow({ mode: 'open' });
      // Inner input intentionally has NO name/id/placeholder — hints live only on Shadow host (just like Reddit Shreddit!)
      sr.innerHTML = '<input type="' + type + '" style="width:180px;height:26px">';
    }
    const comboBtn = document.getElementById('comboBtn');
    const comboList = document.getElementById('comboList');
    comboBtn.addEventListener('click', () => {
      comboList.hidden = false;
      comboBtn.setAttribute('aria-expanded', 'true');
    });
    for (const opt of comboList.querySelectorAll('[role="option"]')) {
      opt.addEventListener('click', () => {
        for (const o of comboList.querySelectorAll('[role="option"]')) o.setAttribute('aria-selected', 'false');
        opt.setAttribute('aria-selected', 'true');
        comboBtn.textContent = opt.textContent;
        comboBtn.setAttribute('aria-expanded', 'false');
        comboList.hidden = true;
      });
    }
    const extHost = document.getElementById('extShadowHost');
    const extSr = extHost.attachShadow({ mode: 'open' });
    extSr.innerHTML = '<div id="extInnerBackdrop" style="display:none;position:fixed;inset:0;z-index:2147483640;background:rgba(0,0,0,0.4)">Ext Shadow Modal</div>';
    window.__showShadowExt = () => { extSr.getElementById('extInnerBackdrop').style.display = 'block'; };
  </script>
</body>
</html>`);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const chrome = new NativeChromeProvider({ userDataRoot: path.join(tmpDir, 'chrome') });
    try {
      const { page } = await chrome.openTab('v121-e2e', { url: `http://127.0.0.1:${server.address().port}/`, launchMode: 'headless' });
      const engine = new BrowserEngine({ view: { webContents: page }, id: 'v121-tab' });

      // Shadow host label inference + 6-box segmented OTP autofill
      const filled = await page.executeJavaScriptInIsolatedWorld(1027, [{
        code: `(${fillLoginFieldsInDocument.toString()})(${JSON.stringify({ username: 'shreddit_user', password: 'ShredditPass!1', totpCode: '918273' })})`,
      }]);
      assert.equal(filled.ok, true);
      assert.deepEqual(filled.filled, ['username', 'password', 'totp']);
      const otpJoined = (await page.sendCommand('Runtime.evaluate', {
        expression: `Array.from(document.querySelectorAll('#otpRow input')).map(i => i.value).join('')`,
        returnByValue: true,
      }))?.result?.value;
      assert.equal(otpJoined, '918273', '6-box segmented OTP must fill each digit cleanly');

      // Closed ARIA combobox auto-expands and selects option!
      const obs1 = await engine.observe({ scope: 'all' });
      const combo = obs1.elements.find(e => e.role === 'combobox' && e.name === 'Choose Country');
      assert.ok(combo);
      const comboRes = await engine.act({ type: 'selectOption', ref: combo.ref, revision: obs1.revision, option: { label: 'Japan' } });
      assert.equal(comboRes.ok, true);
      assert.equal(comboRes.verified, true, `Closed ARIA combobox must auto-expand & select: ${JSON.stringify(comboRes)}`);
      assert.equal(comboRes.selection.value, 'jp');

      // Telemetry POST /events must NOT falsely verify a no-op button click!
      const obs2 = await engine.observe({ scope: 'all' });
      const deadBtn = obs2.elements.find(e => e.name === 'Dead Button With Telemetry');
      const deadRes = await engine.act({ type: 'click', ref: deadBtn.ref, revision: obs2.revision });
      assert.equal(deadRes.verified, false, 'Background telemetry POST /events MUST NOT falsely verify a dead click');

      // Extension overlay inside open Shadow DOM must be surfaced in observe.blockers!
      await page.sendCommand('Runtime.evaluate', { expression: 'window.__showShadowExt()' });
      const obsOverlay = await engine.observe({ scope: 'visible' });
      assert.ok(Array.isArray(obsOverlay.blockers) && obsOverlay.blockers.some(b => b.id === 'extInnerBackdrop'),
        `Shadow DOM extension overlay must appear in observe.blockers: ${JSON.stringify(obsOverlay.blockers)}`);
    } finally {
      await chrome.shutdownAll().catch(() => {});
      server.close();
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v1.2.2 #R1-#R8 regression suite: high-DPI viewport reset, RTE consume-and-clear uploadChooser, nested Shadow listbox, 1200ms delayed POST, 700ms SPA pushState, delta+truncated priority, BitBrowser encoded origin & fixed-ball auto-dodge + clickAt verify', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v122-r1r8-'));
  const sampleImg = path.join(tmpDir, 'post_image.jpg');
  await fsp.writeFile(sampleImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]));

  try {
    // #R7: BitBrowser percent-encoded login redirect URL cleans to standard origin
    const encodedUrl = 'https%3A%2F%2Fold.reddit.com%2Flogin%2F%3Freason%3Dlor2%26dest%3Dhttps%253A%252F%252Fold.reddit.com%252F';
    let bitMode = 'urlOnly';
    const bitServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        data: {
          id: 'bit-r7',
          name: 'Reddit-Encoded',
          platform: bitMode === 'withPlatform' ? 'https://www.reddit.com' : '',
          url: encodedUrl,
          userName: 'r7_user',
          password: 'R7Password!1',
          faSecretKey: 'JBSWY3DPEHPK3PXP',
          proxyType: 'noproxy',
          browserFingerPrint: { coreVersion: '158' },
        },
      }));
    });
    await new Promise(r => bitServer.listen(0, '127.0.0.1', r));
    try {
      const bit = new BitBrowserProvider({ baseUrl: `http://127.0.0.1:${bitServer.address().port}` });
      const d1 = await bit.getProfileDetail('bit-r7');
      assert.equal(d1.credential.origin, 'https://old.reddit.com', '#R7: must decode percent-encoded URL to clean origin');
      assert.doesNotMatch(d1.credential.origin, /%3A|%2F|\?/i);
      assert.equal(d1.url, 'https://old.reddit.com');

      bitMode = 'withPlatform';
      const d2 = await bit.getProfileDetail('bit-r7');
      assert.equal(d2.credential.origin, 'https://www.reddit.com', '#R7: clean platform domain takes precedence as primary origin');
      assert.equal(normalizeOrigin('http://[::1]:8080/login'), 'http://[::1]:8080', 'IPv6 loopback origin preserved');
      assert.equal(normalizeOrigin('https://www.reddit.com/login?dest=https%3A%2F%2Fold.reddit.com%2F'), 'https://www.reddit.com', 'valid URL with encoded query param stays clean');
      assert.equal(normalizeOrigin('old.reddit.com%2Flogin'), 'https://old.reddit.com', 'bare percent-encoded domain+path decoded cleanly');
      assert.equal(normalizeOrigin('notadomain'), '', 'bare invalid hostname rejected');
    } finally {
      bitServer.close();
    }

    // #R1, #R2, #R3, #R4, #R5, #R6, #R8 on Real Chrome 158
    const server = http.createServer((req, res) => {
      if (req.url === '/api/comment' && req.method === 'POST') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true,"commentId":"c1"}');
        }, 1200);
        return;
      }
      if (req.url === '/api/slow-hang' && req.method === 'POST') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }, 4200);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>R-Suite Home</title>
<style>
  body { margin: 0; padding: 16px; font-family: sans-serif; min-height: 2600px; }
  #fixedBall { position: fixed; left: 20px; top: 180px; width: 52px; height: 48px; z-index: 9999; background: rgba(255,0,0,0.6); }
  #smallBtn { position: absolute; left: 24px; top: 184px; width: 44px; height: 40px; }
  #extCover { display: none; position: fixed; inset: 0; z-index: 2147483640; background: rgba(0,0,0,0.45); }
  #extCloseBtn { position: fixed; left: 40px; top: 40px; width: 60px; height: 36px; z-index: 2147483641; }
</style>
</head>
<body>
  <div id="topControls">
    <button id="rteImgBtn">Insert RTE Image</button>
    <input id="rteFileInput" type="file" accept="image/*" style="display:none">
    <div id="rteBody"></div>

    <x-display-mode id="displayMode" role="listbox" aria-label="Display Mode"></x-display-mode>

    <button id="commentBtn" onclick="fetch('/api/comment',{method:'POST',body:'hi'})">Submit Delayed Comment</button>
    <button id="hangBtn" onclick="fetch('/api/slow-hang',{method:'POST',body:'hang'})">Submit Hung Write</button>
    <a id="spaPrivacyLink" href="/settings/privacy">Privacy Settings</a>
  </div>

  <main id="mainRegion">
    <h1>Profile Settings</h1>
    <p>Old page content</p>
  </main>

  <button id="smallBtn" onclick="window.__smallBtnClicked = true; document.getElementById('rteBody').dataset.hit='1';">Chat</button>
  <div id="fixedBall">Ball</div>

  <div id="extCover">
    <button id="extCloseBtn" onclick="document.getElementById('extCover').remove();">X</button>
  </div>

  <!-- 35 compact sidebar rules (70 visible headings+links > 45 limit) in a tight grid alongside off-screen Reply button to force mode:"delta", truncated:true (#R6) -->
  <div style="margin-top: 900px; display: flex; gap: 12px; align-items: flex-end;">
    <div id="sidebarRules" style="width: 360px; display: flex; flex-wrap: wrap; gap: 2px; font-size: 9px; line-height: 10px;">
      ${Array.from({ length: 35 }, (_, i) => `<div style="width:110px"><h3 style="margin:0;font-size:9px">Rule ${i + 1}</h3><a href="#rule-${i + 1}">Link ${i + 1}</a></div>`).join('')}
    </div>
    <div id="commentThread">
      <button id="offscreenReplyBtn">Reply to u/elefhino</button>
      <div id="replyMount" style="display:flex;gap:6px;align-items:center;margin-top:6px;"></div>
    </div>
  </div>

  <script>
    // #R2: RTE consume-and-clear file input (sync reads file, inserts preview img, immediately sets input.value = '')
    const rteInput = document.getElementById('rteFileInput');
    document.getElementById('rteImgBtn').addEventListener('click', () => rteInput.click());
    rteInput.addEventListener('change', e => {
      const f = e.target.files?.[0];
      if (!f) return;
      const img = document.createElement('img');
      img.alt = f.name;
      img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
      document.getElementById('rteBody').appendChild(img);
      e.target.value = '';
    });

    // #R3: Custom element with role="listbox" whose role="option" nodes live inside nested shadowRoot + slot!
    const dmHost = document.getElementById('displayMode');
    const dmSr = dmHost.attachShadow({ mode: 'open' });
    dmSr.innerHTML = '<div class="outer"><div id="nestedHost"></div></div>';
    const nested = dmSr.getElementById('nestedHost');
    const nestedSr = nested.attachShadow({ mode: 'open' });
    nestedSr.innerHTML = '<div role="option" data-value="light" aria-selected="false">Light</div><div role="option" data-value="dark" aria-selected="true">Dark</div>';
    for (const opt of nestedSr.querySelectorAll('[role="option"]')) {
      opt.addEventListener('click', () => {
        for (const o of nestedSr.querySelectorAll('[role="option"]')) o.setAttribute('aria-selected', 'false');
        opt.setAttribute('aria-selected', 'true');
        window.__selectedTheme = opt.getAttribute('data-value');
      });
    }

    // #R5: SPA pushState + 700ms async title & main DOM replacement
    document.getElementById('spaPrivacyLink').addEventListener('click', e => {
      e.preventDefault();
      history.pushState({}, '', '/settings/privacy');
      setTimeout(() => {
        document.title = 'Privacy Settings - New Route';
        document.getElementById('mainRegion').innerHTML = '<h1>Privacy Controls</h1><button id="newRouteBtn">Allow people to follow you</button>';
      }, 700);
    });

    // #R6: Clicking offscreen Reply mounts a newly focused textbox + Comment/Cancel buttons
    document.getElementById('offscreenReplyBtn').addEventListener('click', () => {
      document.getElementById('replyMount').innerHTML =
        '<textarea id="replyBox" aria-label="Reply to u/elefhino"></textarea>' +
        '<button id="replySubmitBtn">Comment</button>' +
        '<button id="replyCancelBtn">Cancel</button>';
      document.getElementById('replyBox').focus();
    });
  </script>
</body>
</html>`);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}/`;
    const chrome = new NativeChromeProvider({ userDataRoot: path.join(tmpDir, 'chrome') });

    try {
      const { page } = await chrome.openTab('v122-e2e', { url: baseUrl, launchMode: 'headless' });
      const engine = new BrowserEngine({ view: { webContents: page }, id: 'v122-tab' });

      // #R1: setViewport(390, 844) -> simulate scale drift -> reset:true restores native within <=2px!
      const preM = await page.sendCommand('Page.getLayoutMetrics');
      const nativeW = Math.round((preM.cssVisualViewport || preM.cssLayoutViewport).clientWidth);
      const nativeH = Math.round((preM.cssVisualViewport || preM.cssLayoutViewport).clientHeight);
      await engine.setViewport({ width: 390, height: 844 });
      await page.sendCommand('Emulation.setPageScaleFactor', { pageScaleFactor: 1.66 }).catch(() => {});
      const resetRes = await engine.setViewport({ reset: true });
      assert.equal(resetRes.viewport.overridden, false);
      assert.ok(Math.abs(resetRes.viewport.width - nativeW) <= 2, `#R1: reset width ${resetRes.viewport.width} must match native ${nativeW}`);
      assert.ok(Math.abs(resetRes.viewport.height - nativeH) <= 2, `#R1: reset height ${resetRes.viewport.height} must match native ${nativeH}`);

      // #R2: RTE consume-and-clear uploadChooser succeeds with consumedByPage:true!
      const obs0 = await engine.observe({ scope: 'all', limit: 45 });
      const rteBtn = obs0.elements.find(e => e.name === 'Insert RTE Image');
      assert.ok(rteBtn);
      const upRte = await engine.act({ type: 'uploadChooser', ref: rteBtn.ref, revision: obs0.revision, files: [sampleImg] });
      assert.equal(upRte.ok, true, `#R2: RTE consume-and-clear uploadChooser must NOT throw upload_unconfirmed: ${JSON.stringify(upRte)}`);
      assert.equal(upRte.verified, true);
      assert.equal(upRte.upload.consumedByPage, true);

      // #R3: Nested Shadow DOM ARIA listbox selectOption!
      const obs1 = await engine.observe({ scope: 'all', limit: 45 });
      const dm = obs1.elements.find(e => e.role === 'listbox' && e.name === 'Display Mode');
      assert.ok(dm, 'Display Mode listbox must be observable');
      const selLight = await engine.act({ type: 'selectOption', ref: dm.ref, revision: obs1.revision, option: { label: 'Light' } });
      assert.equal(selLight.ok, true, `#R3: nested Shadow DOM selectOption(Light) must succeed: ${JSON.stringify(selLight)}`);
      assert.equal(selLight.verified, true);
      assert.equal(selLight.selection.value, 'light');
      const themeVal = (await page.sendCommand('Runtime.evaluate', { expression: 'window.__selectedTheme', returnByValue: true }))?.result?.value;
      assert.equal(themeVal, 'light');

      // #R4: 1200ms delayed POST 200 verifies as verified:true; 4200ms hung POST exposes outcome.pendingMutations!
      const obs2 = await engine.observe({ scope: 'all', limit: 45 });
      const delayBtn = obs2.elements.find(e => e.name === 'Submit Delayed Comment');
      const delayRes = await engine.act({ type: 'click', ref: delayBtn.ref, revision: obs2.revision });
      assert.equal(delayRes.verified, true, `#R4: 1200ms delayed POST 200 must verify: ${JSON.stringify(delayRes)}`);

      const obs2b = await engine.observe({ scope: 'all', limit: 45 });
      const hangBtn = obs2b.elements.find(e => e.name === 'Submit Hung Write');
      const hangRes = await engine.act({ type: 'click', ref: hangBtn.ref, revision: obs2b.revision });
      assert.equal(hangRes.verified, false);
      assert.equal(hangRes.outcome.state, 'pending_async');
      assert.ok(Array.isArray(hangRes.outcome.pendingMutations) && hangRes.outcome.pendingMutations.some(m => m.path === '/api/slow-hang'),
        `#R4: in-flight write timeout must expose outcome.pendingMutations: ${JSON.stringify(hangRes.outcome)}`);

      // #R8a: Small 44x40 button 100% covered by small fixed ball auto-dodges via scroll and succeeds!
      const obs3 = await engine.observe({ scope: 'all', limit: 45 });
      const smallBtn = obs3.elements.find(e => e.name === 'Chat');
      assert.ok(smallBtn);
      const dodgeRes = await engine.act({ type: 'click', ref: smallBtn.ref, revision: obs3.revision });
      assert.equal(dodgeRes.ok, true, `#R8a: small fixed floating ball occlusion must auto-dodge: ${JSON.stringify(dodgeRes)}`);
      const wasDodged = (await page.sendCommand('Runtime.evaluate', { expression: 'Boolean(window.__smallBtnClicked)', returnByValue: true }))?.result?.value;
      assert.equal(wasDodged, true);

      // #R8b: clickAt closing non-semantic high z-index overlay returns verified:true!
      await page.sendCommand('Runtime.evaluate', { expression: 'window.scrollTo(0, 0); document.getElementById("extCover").style.display="block";' });
      const obsOv = await engine.observe({ scope: 'visible' });
      assert.ok(obsOv.blockers?.some(b => b.id === 'extCover'));
      const capOv = await captureRegion({ engine, options: { revision: obsOv.revision, maxWidth: 800 } });
      // Close button is at CSS (40..100, 40..76); map CSS (65, 55) into capture image pixels
      const ptX = Math.round(65 * capOv.width / capOv.rect.width);
      const ptY = Math.round(55 * capOv.height / capOv.rect.height);
      const closeOvRes = await engine.act({ type: 'clickAt', captureId: capOv.captureId, point: { x: ptX, y: ptY } });
      assert.equal(closeOvRes.ok, true);
      assert.equal(closeOvRes.verified, true, `#R8b: clickAt dismissing overlay must return verified:true: ${JSON.stringify(closeOvRes)}`);

      // #R6: Long page with 55 pre-existing off-screen sidebar rules + off-screen Reply button:
      // even when mode:"delta" & truncated:true, newly mounted focused textbox + Comment/Cancel MUST survive!
      const obsBeforeReply = await engine.observe({ scope: 'visible', limit: 45 });
      const replyFound = await engine.find({ query: 'Reply to u/elefhino', role: 'button' });
      assert.ok(replyFound.elements[0]);
      const replyClick = await engine.act({
        type: 'click',
        ref: replyFound.elements[0].ref,
        revision: replyFound.revision,
        since: obsBeforeReply.cacheKey,
        limit: 45,
      });
      assert.equal(replyClick.ok, true);
      assert.equal(replyClick.snapshot.mode, 'delta', `#R6: expected delta mode, got ${replyClick.snapshot.mode}`);
      assert.equal(replyClick.snapshot.truncated, true, '#R6: snapshot must actually be truncated (>45 visible elements)');
      assert.ok(replyClick.snapshot.elements.some(e => e.role === 'textbox' && e.name === 'Reply to u/elefhino'),
        `#R6: newly mounted focused textbox MUST survive truncated delta snapshot: ${JSON.stringify(replyClick.snapshot.elements.map(e => `${e.role}:${e.name}`).slice(0, 15))}`);
      assert.ok(replyClick.snapshot.elements.some(e => e.role === 'button' && e.name === 'Comment'),
        '#R6: newly mounted Comment button MUST survive truncated delta snapshot');
      assert.ok(replyClick.snapshot.elements.some(e => e.role === 'button' && e.name === 'Cancel'),
        '#R6: newly mounted Cancel button MUST survive truncated delta snapshot');

      // #R5: SPA pushState + 700ms delayed title & DOM replacement settles before returning snapshot!
      await page.sendCommand('Runtime.evaluate', { expression: 'window.scrollTo(0, 0);' });
      const obsSpa = await engine.observe({ scope: 'all', limit: 45 });
      const spaLink = obsSpa.elements.find(e => e.name === 'Privacy Settings');
      assert.ok(spaLink);
      const spaClick = await engine.act({ type: 'click', ref: spaLink.ref, revision: obsSpa.revision });
      assert.equal(spaClick.ok, true);
      assert.match(spaClick.snapshot.url, /\/settings\/privacy$/);
      assert.equal(spaClick.snapshot.title, 'Privacy Settings - New Route',
        `#R5: SPA click must wait for new route title instead of returning old title: ${JSON.stringify({ url: spaClick.snapshot.url, title: spaClick.snapshot.title })}`);
      assert.ok(spaClick.snapshot.elements.some(e => e.name === 'Allow people to follow you'),
        '#R5: SPA click snapshot must include new route DOM controls');
    } finally {
      await chrome.shutdownAll().catch(() => {});
      server.close();
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v1.2.3 #F1-#F14 deep audit suite: strict Base32 TOTP, Shadow DOM article extract, gallery/video uploadChooser, reload hydration, CDP failure diagnostic image, chrome-error pageErrors, modal batch projection & role error, noopener 302 openedWindow', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v123-f1f14-'));
  const imgA = path.join(tmpDir, 'avatar_1.png');
  const imgB = path.join(tmpDir, 'post_image.jpg');
  const vidMp4 = path.join(tmpDir, 'post_video.mp4');
  await fsp.writeFile(imgA, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]));
  await fsp.writeFile(imgB, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]));
  await fsp.writeFile(vidMp4, Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 1]));

  try {
    // #F4: Strict Base32 validation rejects non-Base32 garbage & never emits fake TOTP codes
    assert.equal(validateTotpSecret('JBSWY3DPEHPK3PXP'), true);
    assert.equal(validateTotpSecret('jbsw y3dp ehpk 3pxp'), true);
    assert.equal(validateTotpSecret('otpauth://totp/Reddit:u?secret=JBSWY3DPEHPK3PXP'), true);
    for (const bad of ['!!!not-base32!!!', '123456', 'JBSWY3DP0189XXXX', 'SHORTBASE32', 'JBSW-Y3DP-EHPK-3PXP', 'otpauth://totp/x?secret=!!!bad!!!']) {
      assert.equal(validateTotpSecret(bad), false, `#F4: must reject invalid TOTP secret "${bad}"`);
      assert.equal(generateTotp(bad), null, `#F4: generateTotp must return null for "${bad}"`);
    }
    const vault = await loadProfileCredentials(path.join(tmpDir, 'creds.json'), null);
    await assert.rejects(
      () => vault.save('p-f4', { origin: 'https://www.reddit.com', username: 'u', totpSecret: '!!!not-base32!!!' }),
      { code: 'invalid_totp_secret' },
    );

    // #F14.2: Precise match.role error message & compact intermediate modal batch projection
    const roleErr = validateFormBatchError([
      { type: 'fill', match: { name: 'Title', role: 'textbox' }, text: 'Hello' },
      { type: 'click', match: { name: 'Toggle Item', role: 'menuitemcheckbox' } },
    ]);
    assert.match(roleErr, /Unsupported match\.role "menuitemcheckbox" for click in batch/i);

    const modalBatchRaw = {
      microBatch: true,
      ok: true,
      verified: true,
      completed: 3,
      requested: 3,
      results: [
        { ok: true, verified: true, snapshot: { title: 'Modal', url: 'https://example.com', revision: 'r1', source: 'chromium-standard', truncated: false, dialogs: [{ ref: 'e1' }], elements: Array.from({ length: 45 }, (_, i) => ({ ref: `e${i}` })) } },
        { ok: true, verified: true, snapshot: { title: 'Modal', url: 'https://example.com', revision: 'r2', source: 'chromium-standard', truncated: false, dialogs: [{ ref: 'e1' }], elements: Array.from({ length: 45 }, (_, i) => ({ ref: `e${i}` })) } },
        { ok: true, verified: true, snapshot: { title: 'Modal', url: 'https://example.com', revision: 'r3', source: 'chromium-standard', truncated: false, dialogs: [{ ref: 'e1' }], elements: Array.from({ length: 45 }, (_, i) => ({ ref: `e${i}` })) } },
      ],
    };
    const projectedBatch = projectBrowserResponse('batch', modalBatchRaw, false, false);
    assert.equal(projectedBatch.results[0].snapshot, undefined, '#F14.2: intermediate modal step 0 must compact to page summary');
    assert.equal(projectedBatch.results[0].page.revision, 'r1');
    assert.equal(projectedBatch.results[1].snapshot, undefined, '#F14.2: intermediate modal step 1 must compact to page summary');
    assert.ok(Array.isArray(projectedBatch.results[2].snapshot?.elements), '#F14.2: final step keeps full snapshot');

    // #F14.1: PageErrorTap preserves chrome-error://chromewebdata/ and records Document Network.loadingFailed
    const { EventEmitter } = require('node:events');
    const mockDebugger = new EventEmitter();
    mockDebugger.isAttached = () => true;
    mockDebugger.sendCommand = async () => ({});
    const mockPage = Object.assign(new EventEmitter(), {
      id: 99,
      url: 'https://reddit.example/settings',
      getURL() { return this.url; },
      debugger: mockDebugger,
    });
    const tap = new PageErrorTap(mockPage);
    try {
      assert.equal(tap.start().active, true);
      mockPage.emit('did-start-navigation', { url: mockPage.url, isMainFrame: true, isSameDocument: false });
      mockDebugger.emit('message', {}, 'Network.requestWillBeSent', {
        requestId: 'req-doc-1', type: 'Document', documentURL: mockPage.url,
        request: { url: mockPage.url, method: 'GET' },
      }, '');
      mockDebugger.emit('message', {}, 'Network.loadingFailed', {
        requestId: 'req-doc-1', type: 'Document', canceled: false, errorText: 'net::ERR_PROXY_CONNECTION_FAILED',
      }, '');
      mockPage.url = 'chrome-error://chromewebdata/';
      mockPage.emit('did-navigate', {}, 'chrome-error://chromewebdata/', 0);
      const errRead = tap.read(0);
      assert.equal(errRead.active, true, '#F14.1: stream must remain active on chrome-error://');
      assert.equal(errRead.rows.length, 1);
      assert.equal(errRead.rows[0].kind, 'network_error');
      assert.equal(errRead.rows[0].error, 'net::ERR_PROXY_CONNECTION_FAILED');
    } finally {
      tap.stop();
    }

    // Real Chrome 158 tests: #F1 (multi-file Gallery + MP4), #F2 (noopener + 302 openedWindow), #F6 (reload hydration), #F8 (Shadow DOM article), #F9 (CDP failure diagnostic image)
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect-ads') {
        res.writeHead(302, { Location: '/ads/register?utm=tmd' });
        res.end();
        return;
      }
      if (req.url === '/ads/register?utm=tmd') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Reddit Ads Register</title></head><body><h1>Advertise on Reddit</h1></body></html>');
        return;
      }
      if (req.url === '/public-docs') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Example Domains Help</title></head><body>
          <form role="search"><input type="search" placeholder="Search docs"></form>
          <h1>Example Domains</h1>
          <p>This domain is for use in illustrative examples in documents.</p>
          <button id="disabledBtn" disabled>Cannot Click</button>
        </body></html>`);
        return;
      }
      if (req.url === '/settings/preferences') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Reddit Settings - Preferences</title></head><body>
          <nav>Top Nav Should Be Stripped</nav>
          <main>
            <h1>Settings</h1>
            <div id="settingsHost"></div>
          </main>
          <script>
            // Simulate delayed Shadow DOM hydration after reload (#F6) + nested Shadow DOM / <slot> article content (#F8)
            setTimeout(() => {
              const host = document.getElementById('settingsHost');
              const sr = host.attachShadow({ mode: 'open' });
              sr.innerHTML = \`
                <section>
                  <h2>Language</h2>
                  <div class="row"><span>Display language</span><span>English</span></div>
                  <h2>Content</h2>
                  <div class="row"><span>Show mature content</span><span>See NSFW posts in your feeds</span></div>
                  <h2>Accessibility</h2>
                  <slot></slot>
                  <button id="hydratedBtn">Save Preferences</button>
                </section>
              \`;
              const slotted = document.createElement('p');
              slotted.textContent = 'Reduce Motion animations in feed';
              host.appendChild(slotted);
            }, 180);
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Submit Media & Popup</title></head><body>
        <main>
          <h1>Create Post</h1>
          <div id="mediaUploader"></div>
          <a id="adsLink" href="/redirect-ads" target="_blank" rel="noopener">Advertise on Reddit</a>
        </main>
        <script>
          const upHost = document.getElementById('mediaUploader');
          const sr = upHost.attachShadow({ mode: 'open' });
          sr.innerHTML = \`
            <button id="addMediaBtn" type="button">Add images or video</button>
            <input id="mediaInput" type="file" multiple accept="image/*,video/*" style="display:none">
            <div id="preview"></div>
          \`;
          const btn = sr.getElementById('addMediaBtn');
          const inp = sr.getElementById('mediaInput');
          const preview = sr.getElementById('preview');
          btn.addEventListener('click', () => inp.click());
          inp.addEventListener('change', e => {
            const names = Array.from(e.target.files || []).map(f => f.name);
            if (!names.length) return;
            window.__lastUploaded = names;
            preview.innerHTML = names.length > 1
              ? '<div>Gallery: Page 1 / Page ' + names.length + ' (' + names.join(', ') + ')</div>'
              : '<div>Media Ready: ' + names[0] + '</div>';
            // Consume-and-clear exactly like Reddit Shreddit RTE & Gallery/Video uploader (#F1)
            e.target.value = '';
          });
        </script>
      </body></html>`);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const chrome = new NativeChromeProvider({ userDataRoot: tmpDir });
    try {
      const { instance, page } = await chrome.openTab('v123-f', { url: `${baseUrl}/`, launchMode: 'headless' });
      const engine = new BrowserEngine({ view: { webContents: page }, id: 'v123-tab' });

      // #F1: Gallery (2 images) + MP4 Video uploadChooser on consume-and-clear Shadow DOM uploader
      const obs0 = await engine.observe({ scope: 'visible' });
      const addMediaBtn = obs0.elements.find(e => e.name === 'Add images or video');
      assert.ok(addMediaBtn);
      const galRes = await engine.act({ type: 'uploadChooser', ref: addMediaBtn.ref, revision: obs0.revision, files: [imgA, imgB] });
      assert.equal(galRes.ok, true, `#F1 gallery uploadChooser must succeed: ${JSON.stringify(galRes)}`);
      assert.equal(galRes.verified, true);
      assert.equal(galRes.upload?.consumedByPage, true);
      assert.equal(galRes.upload?.files?.length, 2);

      const obs1 = await engine.observe({ scope: 'visible' });
      const addMediaBtn2 = obs1.elements.find(e => e.name === 'Add images or video');
      const vidRes = await engine.act({ type: 'uploadChooser', ref: addMediaBtn2.ref, revision: obs1.revision, files: [vidMp4] });
      assert.equal(vidRes.ok, true, `#F1 video uploadChooser must succeed: ${JSON.stringify(vidRes)}`);
      assert.equal(vidRes.verified, true);
      assert.equal(vidRes.upload?.consumedByPage, true);
      assert.equal(vidRes.upload?.files?.[0]?.name, 'post_video.mp4');

      // #F2: rel="noopener" target="_blank" link that 302-redirects to /ads/register
      const onPopupTarget = async info => {
        if (!info?.targetId || info.targetId === page.targetId || instance.conn.creatingTargets) return;
        if (!engine.popupEvidence) return;
        const childPage = await instance.conn.attachTarget(info).catch(() => null);
        if (!childPage) return;
        engine.openedWindow({ id: 'child-ads-tab', url: info.url || 'about:blank' }, {
          read: async () => {
            const end = Date.now() + 1200;
            while (Date.now() < end && (childPage.isLoadingMainFrame() || childPage.getURL() === 'about:blank')) {
              await new Promise(r => setTimeout(r, 40));
            }
            await childPage.refreshTitle?.().catch(() => {});
            return { id: 'child-ads-tab', url: childPage.getURL(), title: childPage.getTitle(), taskId: 't-f2' };
          },
        });
      };
      instance.conn.on('target-created', onPopupTarget);
      try {
        const obsPopup = await engine.observe({ scope: 'visible' });
        const adsLink = obsPopup.elements.find(e => e.name === 'Advertise on Reddit');
        assert.ok(adsLink);
        const popRes = await engine.act({
          type: 'click',
          ref: adsLink.ref,
          revision: obsPopup.revision,
          waitFor: { openedWindow: true, timeoutMs: 3000 },
        });
        assert.equal(popRes.ok, true);
        assert.equal(popRes.verified, true, `#F2: waitFor.openedWindow must match 302-redirected noopener tab: ${JSON.stringify(popRes)}`);
        assert.equal(popRes.openedWindow?.id, 'child-ads-tab');
        assert.match(popRes.openedWindow?.url || '', /\/ads\/register\?utm=tmd$/);
        assert.equal(popRes.openedWindow?.taskId, 't-f2');
      } finally {
        instance.conn.off('target-created', onPopupTarget);
      }

      // #F6 & #F8: Delayed Shadow DOM hydration on reload + browser_extract(mode: "article") piercing Shadow DOM & <slot>
      await page.loadURL(`${baseUrl}/settings/preferences`);
      const relRes = await engine.act({ type: 'reload' });
      assert.equal(relRes.ok, true);
      assert.ok(relRes.snapshot.elements.some(e => e.name === 'Save Preferences'),
        `#F6: reload must wait for hydrated elements instead of empty snapshot: ${JSON.stringify(relRes.snapshot.elements)}`);
      const article = await engine.extract({ mode: 'article' });
      assert.equal(article.mode, 'article');
      assert.match(article.markdown, /Display language/, '#F8: article extract must pierce open Shadow DOM');
      assert.match(article.markdown, /Show mature content/, '#F8: article extract must include Shadow DOM setting items');
      assert.match(article.markdown, /Reduce Motion animations in feed/, '#F8: article extract must traverse <slot> assignedNodes');
      assert.equal(article.markdown.includes('Top Nav Should Be Stripped'), false, '#F8: <nav> must still be stripped');

      // #F9: captureFailureImage on real CdpPageAdapter (no Electron capturePage) captures JPEG on public doc page & omits /settings/
      const diagStore = createFailureDiagnostics();
      const settingsCap = captureFailureImage({ view: { webContents: page }, engine }, 'click');
      assert.equal(settingsCap, undefined, '#F9: /settings/preferences must remain omitted as sensitive URL');

      await page.loadURL(`${baseUrl}/public-docs`);
      const pubObs = await engine.observe({ scope: 'visible' });
      const pubCap = captureFailureImage({ view: { webContents: page }, engine }, 'click');
      assert.equal(typeof pubCap, 'function', '#F9: public docs page must be eligible for diagnostic image');
      const diagRec = diagStore.failure('scope-f9', { capture: pubCap });
      assert.equal(diagRec.screenshot, 'pending');
      const readDiag = await diagStore.read(diagRec.id, true);
      assert.equal(readDiag.screenshot, 'available', `#F9: public docs page must capture JPEG via CDP fallback: ${JSON.stringify(readDiag)}`);
      assert.equal(readDiag.image?.mimeType, 'image/jpeg');
      assert.ok(readDiag.image?.bytes > 500 && readDiag.image?.width > 0);
      diagStore.clear();
      assert.ok(pubObs.elements.length > 0);
    } finally {
      await chrome.shutdownAll().catch(() => {});
      server.close();
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v1.2.4 #N9 #F5 #F13.2 seal-release suite: beforeunload non-deadlock (navigate/reload/close/alert/click), async Lit Shadow DOM selectOption, and blur + disabled->enabled login unlock', async () => {
  const { NativeDialogs } = require('../src/native-dialogs.cjs');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tm-v124-seal-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/after-leave') {
      res.end('<!doctype html><title>Left Cleanly</title><main><h1>Left Cleanly</h1><button id="okBtn">Done</button></main>');
      return;
    }
    if (req.url === '/dirty-submit') {
      res.end(`<!doctype html><title>Dirty Submit</title><main>
        <h1>Submit Draft</h1>
        <button id="markDirty" type="button" onclick="window.__dirty=true; document.getElementById('st').textContent='dirty';">Upload Draft</button>
        <button id="triggerAlert" type="button" onclick="alert('hello-alert')">Show Alert</button>
        <a id="leaveLink" href="/after-leave">Leave Via Link</a>
        <div id="st" role="status">clean</div>
        <script>
          window.__dirty = false;
          window.addEventListener('beforeunload', e => {
            if (window.__dirty) { e.preventDefault(); e.returnValue = ''; }
          });
        </script>
      </main>`);
      return;
    }
    if (req.url === '/display-mode') {
      res.end(`<!doctype html><title>Display Mode</title><main>
        <div role="dialog" aria-label="Display Mode">
          <h2>Display Mode</h2>
          <div id="modeHost" role="listbox" aria-label="Theme Mode"></div>
          <div id="closeListHost" role="listbox" aria-label="Quick Theme"></div>
        </div>
        <script>
          // Simulate Reddit Shreddit / LitElement async microtask/timer aria-selected update (#F5)
          const host = document.getElementById('modeHost');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = \`
            <div role="option" data-value="light" aria-selected="true" tabindex="0">Light</div>
            <div role="option" data-value="dark" aria-selected="false" tabindex="0">Dark</div>
            <div role="option" data-value="auto" aria-selected="false" tabindex="0">Auto</div>
          \`;
          const opts = [...sr.querySelectorAll('[role="option"]')];
          for (const opt of opts) {
            opt.addEventListener('click', () => {
              // Deliberately async (70ms) so synchronous post-click check sees stale aria-selected="false"
              setTimeout(() => {
                for (const o of opts) o.setAttribute('aria-selected', o === opt ? 'true' : 'false');
              }, 70);
            });
          }

          // Simulate a listbox portal that hides asynchronously upon selecting an option
          const closeHost = document.getElementById('closeListHost');
          const csr = closeHost.attachShadow({ mode: 'open' });
          csr.innerHTML = \`
            <div role="option" data-value="compact" aria-selected="false" tabindex="0">Compact</div>
            <div role="option" data-value="card" aria-selected="true" tabindex="0">Card</div>
          \`;
          csr.querySelector('[data-value="compact"]').addEventListener('click', () => {
            setTimeout(() => { closeHost.hidden = true; }, 50);
          });
        </script>
      </main>`);
      return;
    }
    if (req.url === '/reactive-login') {
      res.end(`<!doctype html><title>Reactive Blur Login</title><main>
        <form onsubmit="event.preventDefault(); document.getElementById('loginStatus').textContent='SignedInOK';">
          <input id="u" name="username" type="text" placeholder="Username">
          <input id="p" name="password" type="password" placeholder="Password">
          <button id="loginBtn" type="submit" disabled>Log In</button>
          <button id="disableMe" type="button">Volatile Action</button>
        </form>
        <div id="loginStatus" role="status">idle</div>
        <script>
          let uBlurred = false, pBlurred = false;
          const tryUnlock = () => {
            if (u.value && p.value && uBlurred && pBlurred) {
              setTimeout(() => {
                loginBtn.disabled = false;
                document.getElementById('loginStatus').textContent = 'validated';
              }, 260);
            }
          };
          u.addEventListener('blur', () => { uBlurred = true; tryUnlock(); });
          p.addEventListener('blur', () => { pBlurred = true; tryUnlock(); });
        </script>
      </main>`);
      return;
    }
    res.end('<!doctype html><title>Root</title><main><h1>Root</h1></main>');
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const chrome = new NativeChromeProvider({ userDataRoot: tmpDir });
  try {
    const opened = await chrome.openTab('v124-prof', { url: `${baseUrl}/dirty-submit`, launchMode: 'headless' });
    const page = opened.page;
    const engine = new BrowserEngine({ view: { webContents: page, getVisible: () => true }, id: 'v124-tab' });
    engine.nativeDialogs = new NativeDialogs(page, {
      offscreen: true,
      canKeepOpen: () => false,
      onChange: () => {},
    });

    // #N9A: Dirty page with beforeunload -> navigate must auto-accept and finish < 3s (zero 30s cdp_timeout!)
    const obsDirty = await engine.observe({ scope: 'visible' });
    const dirtyBtn = obsDirty.elements.find(e => e.name === 'Upload Draft');
    assert.ok(dirtyBtn);
    await engine.act({ type: 'click', ref: dirtyBtn.ref, revision: obsDirty.revision });
    const tNav = performance.now();
    const navRes = await engine.act({ type: 'navigate', url: `${baseUrl}/after-leave` });
    assert.equal(navRes.ok, true, `#N9: navigate from dirty beforeunload page must succeed: ${JSON.stringify(navRes)}`);
    assert.ok(performance.now() - tNav < 4000, '#N9: navigate must NOT hang for 30s CDP timeout');
    assert.match(page.getURL(), /\/after-leave$/);

    // #N9B: Go back to dirty page, re-dirty, then reload -> auto-accept beforeunload, no deadlock!
    await page.loadURL(`${baseUrl}/dirty-submit`);
    const obsDirty2 = await engine.observe({ scope: 'visible' });
    await engine.act({ type: 'click', ref: obsDirty2.elements.find(e => e.name === 'Upload Draft').ref, revision: obsDirty2.revision });
    const tRel = performance.now();
    const relRes = await engine.act({ type: 'reload' });
    assert.equal(relRes.ok, true, `#N9: reload on dirty beforeunload page must succeed: ${JSON.stringify(relRes)}`);
    assert.ok(performance.now() - tRel < 5000, '#N9: reload must NOT hang');

    // #N9C: Regular click triggering alert() returns native_dialog immediately with dialogType:'alert' & tab stays usable!
    const obsDirty3 = await engine.observe({ scope: 'visible' });
    const alertRes = await engine.act({ type: 'click', ref: obsDirty3.elements.find(e => e.name === 'Show Alert').ref, revision: obsDirty3.revision });
    assert.equal(alertRes.ok, false);
    assert.equal(alertRes.code, 'native_dialog');
    assert.equal(alertRes.blocker?.dialogType, 'alert');
    assert.equal(alertRes.blocker?.message, 'hello-alert');
    const obsAfterAlert = await engine.observe({ scope: 'visible' });
    assert.ok(obsAfterAlert.elements.length > 0, '#N9: tab must remain responsive after alert dismissal');

    // #N9D: Regular click on a link on a dirty beforeunload page returns native_dialog (never freezes 30s!) & tab stays usable!
    await engine.act({ type: 'click', ref: obsAfterAlert.elements.find(e => e.name === 'Upload Draft').ref, revision: obsAfterAlert.revision });
    const obsDirty4 = await engine.observe({ scope: 'visible' });
    const tLink = performance.now();
    const linkRes = await engine.act({ type: 'click', ref: obsDirty4.elements.find(e => e.name === 'Leave Via Link').ref, revision: obsDirty4.revision });
    assert.ok(performance.now() - tLink < 3000, '#N9: clicking link on dirty page must not freeze CDP');
    assert.equal(linkRes.code, 'native_dialog');
    assert.equal(linkRes.blocker?.dialogType, 'beforeunload');
    const obsStillAlive = await engine.observe({ scope: 'visible' });
    assert.ok(obsStillAlive.elements.length > 0, '#N9: tab must stay responsive after beforeunload link click');

    // #F5: Async Lit/Shadow DOM ARIA listbox selectOption (70ms delayed aria-selected update & portal hide)
    await page.loadURL(`${baseUrl}/display-mode`);
    const obsMode = await engine.observe({ scope: 'visible' });
    const listbox = obsMode.elements.find(e => e.role === 'listbox' && e.name === 'Theme Mode');
    assert.ok(listbox, `#F5: Theme Mode listbox must be observed: ${JSON.stringify(obsMode.elements)}`);

    const selDark = await engine.act({ type: 'selectOption', ref: listbox.ref, revision: obsMode.revision, option: { label: 'Dark' } });
    assert.equal(selDark.ok, true, `#F5: async Lit Shadow DOM selectOption(Dark) must succeed: ${JSON.stringify(selDark)}`);
    assert.equal(selDark.verified, true);
    assert.equal(selDark.selection?.label, 'Dark');

    const obsMode2 = await engine.observe({ scope: 'visible' });
    const selLight = await engine.act({ type: 'selectOption', ref: listbox.ref, revision: obsMode2.revision, option: { label: 'Light' } });
    assert.equal(selLight.ok, true, `#F5: async Lit Shadow DOM selectOption(Light) must succeed: ${JSON.stringify(selLight)}`);
    assert.equal(selLight.verified, true);
    assert.equal(selLight.selection?.label, 'Light');

    const quickList = obsMode2.elements.find(e => e.role === 'listbox' && e.name === 'Quick Theme');
    assert.ok(quickList);
    const obsMode3 = await engine.observe({ scope: 'visible' });
    const selPortal = await engine.act({ type: 'selectOption', ref: quickList.ref, revision: obsMode3.revision, option: { label: 'Compact' } });
    assert.equal(selPortal.ok, true, `#F5: select-and-close async ARIA listbox must succeed: ${JSON.stringify(selPortal)}`);

    // #F13.2: blur event unlocks button after 260ms, and isRevisionStillSafeForTarget allows disabled->enabled while blocking enabled->disabled!
    await page.loadURL(`${baseUrl}/reactive-login`);
    const obsLoginBefore = await engine.observe({ scope: 'visible' });
    const loginBtnBefore = obsLoginBefore.elements.find(e => e.name === 'Log In');
    const volatileBtn = obsLoginBefore.elements.find(e => e.name === 'Volatile Action');
    assert.equal(loginBtnBefore?.state?.disabled, true, '#F13.2: Log In starts disabled');
    const fillOut = await page.executeJavaScriptInIsolatedWorld(1024, [{
      code: `(${fillLoginFieldsInDocument.toString()})(${JSON.stringify({ username: 'alice', password: 'SecretPassword!9' })})`,
    }]);
    assert.deepEqual(fillOut.filled, ['username', 'password']);
    await new Promise(r => setTimeout(r, 340));
    // Click Log In using obsLoginBefore.revision (before button unlocked AND before status mutated) -> must succeed without stale_ref!
    const clickUnlocked = await engine.act({ type: 'click', ref: loginBtnBefore.ref, revision: obsLoginBefore.revision });
    assert.equal(clickUnlocked.ok, true, `#F13.2: disabled->enabled unlock must not trip stale_ref: ${JSON.stringify(clickUnlocked)}`);

    // Reverse safety check: enabled -> disabled MUST STILL fail with stale_ref!
    const obsBeforeDisable = await engine.observe({ scope: 'visible' });
    await page.sendCommand('Runtime.evaluate', { expression: 'document.getElementById("disableMe").disabled = true; true;' });
    const clickNowDisabled = await engine.act({ type: 'click', ref: volatileBtn.ref, revision: obsBeforeDisable.revision });
    assert.equal(clickNowDisabled.ok, false);
    assert.equal(clickNowDisabled.code, 'stale_ref', `#F13.2: enabled->disabled regression must still return stale_ref: ${JSON.stringify(clickNowDisabled)}`);

    // #N9E: Agent close (waitForBeforeUnload: false) on a dirty page closes cleanly < 2s!
    await page.loadURL(`${baseUrl}/dirty-submit`);
    const obsClose = await engine.observe({ scope: 'visible' });
    await engine.act({ type: 'click', ref: obsClose.elements.find(e => e.name === 'Upload Draft').ref, revision: obsClose.revision });
    const tClose = performance.now();
    const closeRes = await page.close({ waitForBeforeUnload: false, timeoutMs: 2500 });
    assert.equal(closeRes.closed, true, `#N9: waitForBeforeUnload:false must close dirty tab cleanly: ${JSON.stringify(closeRes)}`);
    assert.ok(performance.now() - tClose < 2500);
  } finally {
    await chrome.shutdownAll().catch(() => {});
    server.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
