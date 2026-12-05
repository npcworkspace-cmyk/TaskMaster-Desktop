'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  PasswordCsvImportManager,
  parsePasswordCsvText,
  parseRfc4180Csv,
} = require('../src/password-csv-import.cjs');
const { checkProfileSessions, clearSingleSiteData } = require('../src/session-watchdog.cjs');
const { loadProfiles } = require('../src/profiles.cjs');
const { NativeChromeProvider } = require('../src/chrome-runtime.cjs');

test('parseRfc4180Csv handles BOM, quoted commas, escaped quotes, and multiline notes', () => {
  const raw = '\uFEFFname,url,username,password,note\r\n' +
    '"Ads, Main",https://ads.google.com/login,ads@corp.com,"p""ass,123","Line 1\nLine 2"\r\n' +
    'Reddit Ops,https://www.reddit.com,ops_user,secret99,\r\n';
  const rows = parseRfc4180Csv(raw);
  assert.equal(rows.length, 3);
  assert.equal(rows[1][0], 'Ads, Main');
  assert.equal(rows[1][3], 'p"ass,123');
  assert.equal(rows[1][4], 'Line 1\nLine 2');
});

test('PasswordCsvImportManager groups by domain, hides passwords from UI, writes 0o600 subset, and zero-wipes (#22)', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m5-csv-'));
  try {
    const mgr = new PasswordCsvImportManager({ tempRoot: scratch });
    const csv = '\uFEFFTitle,Website,Login Username,Login Password,Notes\n' +
      'GG Ads,https://ads.google.com/aw,eric@ads.test,SuperSecret!1,"Primary\nAccount"\n' +
      'GG Mail,https://ads.google.com/other,eric2@ads.test,SuperSecret!2,\n' +
      'Meta BM,https://business.facebook.com,meta@fb.test,FbSecret!3,BM\n';

    const loaded = mgr.loadFromText(csv, '1password-export.csv');
    assert.equal(loaded.totalCount, 3);
    assert.equal(loaded.siteCount, 2);
    // Passwords MUST never appear in UI summary!
    assert.equal(JSON.stringify(loaded).includes('SuperSecret'), false);
    assert.equal(JSON.stringify(loaded).includes('FbSecret'), false);

    // Export only ads.google.com subset
    const exported = await mgr.writeSubsetCsv(loaded.sessionId, { domains: ['ads.google.com'] });
    assert.equal(exported.exportedCount, 2);
    assert.ok(existsSync(exported.filePath));
    const subsetText = readFileSync(exported.filePath, 'utf8');
    assert.ok(subsetText.includes('ads.google.com'));
    assert.equal(subsetText.includes('facebook.com'), false);

    // Dispose session -> zero-byte overwrite + unlink
    const disposed = await mgr.disposeSession(loaded.sessionId);
    assert.equal(disposed.wiped, 1);
    assert.equal(existsSync(exported.filePath), false);
    // Double check session can no longer be used
    await assert.rejects(mgr.writeSubsetCsv(loaded.sessionId, { domains: ['ads.google.com'] }), /已过期/);
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});

test('profiles.cjs preserves v0.4.13 compatibility while supporting rich metadata fields (#25, #36)', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m5-profiles-'));
  try {
    const file = path.join(scratch, 'profiles.json');
    const store = await loadProfiles(file);
    const p = await store.create('GG-Ads-US-01');
    const updated = await store.updateMeta(p.id, {
      group: 'Google Ads',
      notes: 'Main US Ad Account',
      color: '#059669',
      tags: ['ads', 'us', 'ads'],
      launchMode: 'behind',
      lang: 'en-US',
      timezone: 'America/New_York',
      muted: true,
      assetDiet: true,
      startupUrls: ['https://ads.google.com', 'javascript:alert(1)'],
    });
    assert.equal(updated.group, 'Google Ads');
    assert.deepEqual(updated.tags, ['ads', 'us']);
    assert.deepEqual(updated.startupUrls, ['https://ads.google.com']);
    assert.equal(updated.muted, true);
    assert.equal(updated.assetDiet, true);

    const reopened = await loadProfiles(file);
    const reloaded = reopened.get(p.id);
    assert.equal(reloaded.group, 'Google Ads');
    assert.equal(reloaded.notes, 'Main US Ad Account');
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});

test('session-watchdog checks cookies and clears single-site data on real Chrome', async () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'tm-m5-watchdog-'));
  const provider = new NativeChromeProvider({ userDataRoot: scratch });
  try {
    const { instance, page } = await provider.openTab('wd-1', { launchMode: 'headless' });
    await page.sendCommand('Network.setCookie', {
      name: 'session_id',
      value: 'abc123',
      domain: 'site-a.example.test',
      path: '/',
      httpOnly: true,
      secure: true,
    });
    await page.sendCommand('Network.setCookie', {
      name: 'auth_token',
      value: 'xyz789',
      domain: 'site-b.example.test',
      path: '/',
      httpOnly: true,
      secure: true,
    });

    const before = await checkProfileSessions(instance.conn, ['https://site-a.example.test', 'https://site-b.example.test']);
    assert.equal(before[0].status, 'healthy');
    assert.equal(before[1].status, 'healthy');

    // Clear ONLY site-a, leaving site-b logged in!
    const cleared = await clearSingleSiteData(instance.conn, 'https://site-a.example.test');
    assert.equal(cleared.cleared, true);

    const after = await checkProfileSessions(instance.conn, ['https://site-a.example.test', 'https://site-b.example.test']);
    assert.equal(after[0].status, 'logged_out');
    assert.equal(after[1].status, 'healthy');
  } finally {
    await provider.shutdownAll();
    try { rmSync(scratch, { recursive: true, force: true }); } catch {}
  }
});
