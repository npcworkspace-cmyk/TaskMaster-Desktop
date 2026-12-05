'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { MacroRecorderManager, isSensitiveAnchor } = require('../src/macro-recorder.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');
const { toolsFor } = require('../tools/taskmaster.cjs');

test('MacroRecorder refuses sensitive anchors and exposes ZERO MCP tools', () => {
  assert.equal(isSensitiveAnchor({ inputType: 'password' }), true);
  assert.equal(isSensitiveAnchor({ autocomplete: 'one-time-code' }), true);
  assert.equal(isSensitiveAnchor({ nameAttr: 'totp_code' }), true);
  assert.equal(isSensitiveAnchor({ ariaLabel: 'Campaign Name' }), false);

  const allMcpTools = toolsFor('full').map(t => t.tool.name);
  assert.equal(allMcpTools.some(n => /macro/i.test(n)), false, 'Desktop macro recorder MUST NEVER pollute MCP tools');
});

test('M9 live Chrome: manual record, password/OTP plaintext refusal, zero-hook teardown & deterministic zero-LLM replay (#23)', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m9-macro-'));
  const macroFile = path.join(scratch, 'macros.json');
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>M9 Macro Lab</title></head><body>
      <input id="campaign" data-testid="campaign-name" type="text" />
      <input id="pwd" type="password" autocomplete="current-password" />
      <input id="otp" type="text" autocomplete="one-time-code" name="2fa_code" />
      <select id="country"><option value="US">US</option><option value="UK">UK</option></select>
      <input id="agree" type="checkbox" />
      <button id="applyBtn" data-testid="apply-btn">Apply Filter</button>
      <div id="status">IDLE</div>
      <script>
        document.getElementById('applyBtn').addEventListener('click', () => {
          const c = document.getElementById('campaign').value;
          const k = document.getElementById('country').value;
          const a = document.getElementById('agree').checked;
          document.getElementById('status').textContent = c + '|' + k + '|' + a;
        });
      </script>
    </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const recorder = await MacroRecorderManager.open(macroFile);
    const { page } = await provider.openTab('m9-prof', { url: baseUrl, launchMode: 'headless' });

    let lockActive = false;
    await recorder.startRecording({
      windowId: 'w-m9',
      page,
      setLock: () => {
        lockActive = true;
        return () => { lockActive = false; };
      },
    });
    assert.equal(lockActive, true, 'humanLock must be active while recording');

    // Simulate manual user interactions including sensitive password & OTP fields!
    await page.sendCommand('Runtime.evaluate', {
      expression: `(() => {
        const c = document.getElementById('campaign');
        c.value = 'Q4-Retargeting';
        c.dispatchEvent(new Event('change', { bubbles: true }));

        const p = document.getElementById('pwd');
        p.value = 'NEVER_RECORD_THIS_PASSWORD';
        p.dispatchEvent(new Event('change', { bubbles: true }));

        const o = document.getElementById('otp');
        o.value = '884920';
        o.dispatchEvent(new Event('change', { bubbles: true }));

        const s = document.getElementById('country');
        s.value = 'UK';
        s.dispatchEvent(new Event('change', { bubbles: true }));

        const cb = document.getElementById('agree');
        cb.click();

        document.getElementById('applyBtn').click();
      })()`,
    });
    await new Promise(r => setTimeout(r, 80));

    const saved = await recorder.stopAndSave({ name: '每日广告筛选' });
    assert.equal(lockActive, false, 'humanLock must release cleanly after stop');
    assert.equal(saved.saved, true);
    assert.equal(saved.skippedSensitiveCount, 2, 'Both password and OTP fields must be skipped');
    assert.equal(saved.macro.steps.length, 4);

    // Verify ZERO plaintext passwords/OTPs written to disk!
    const rawJson = readFileSync(macroFile, 'utf8');
    assert.equal(rawJson.includes('NEVER_RECORD_THIS_PASSWORD'), false);
    assert.equal(rawJson.includes('884920'), false);

    // Verify ZERO hooks remain in page DOM after stopping!
    const hookCheck = await page.sendCommand('Runtime.evaluate', {
      expression: 'Boolean(window.__tmMacroStop || window.__tmMacroEmit)',
      returnByValue: true,
    });
    assert.equal(hookCheck.result?.value, false, 'Zero recorder hooks may remain after stopping');

    // Reload clean page and deterministically replay macro with ZERO LLM calls!
    await page.loadURL(baseUrl);
    const replayed = await recorder.replay({
      id: saved.macro.id,
      page,
      stepDelayMs: 20,
      setLock: () => {
        lockActive = true;
        return () => { lockActive = false; };
      },
    });
    assert.equal(replayed.ok, true);
    assert.equal(replayed.completed, 4);
    assert.equal(lockActive, false);

    const statusEval = await page.sendCommand('Runtime.evaluate', {
      expression: 'document.getElementById("status").textContent',
      returnByValue: true,
    });
    assert.equal(statusEval.result?.value, 'Q4-Retargeting|UK|true');
  } finally {
    await provider.shutdownAll();
    await new Promise(resolve => server.close(resolve));
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
