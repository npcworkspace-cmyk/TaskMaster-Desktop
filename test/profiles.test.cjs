'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { loadProfiles } = require('../src/profiles.cjs');
const { loadPasswordVault } = require('../src/password-vault.cjs');
const { fillSavedLogin } = require('../src/login-fill.cjs');

async function dataFile(t, name) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'taskmaster-profiles-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

function pretendSafeStorage() {
  const encrypted = new Map();
  return {
    async isAsyncEncryptionAvailable() { return true; },
    async encryptStringAsync(value) {
      const key = randomUUID();
      encrypted.set(key, value);
      return Buffer.from(key);
    },
    async decryptStringAsync(ciphertext) {
      const result = encrypted.get(ciphertext.toString());
      if (!result) throw Error('Unknown ciphertext');
      return { result };
    }
  };
}

test('profiles keep their partition IDs across migration, rename, defaults and restart', async t => {
  const filename = await dataFile(t, 'profiles.json');
  const profiles = await loadProfiles(filename);
  const originalDefault = profiles.get();
  const legacy = { id: randomUUID(), title: '我的老窗口' };
  await profiles.ensureLegacy([legacy, legacy, { id: 'bad' }]);
  await profiles.ensureLegacy([{ ...legacy, title: 'The current page title' }]);
  assert.equal(profiles.get().id, originalDefault.id);
  assert.deepEqual(profiles.get(legacy.id), { id: legacy.id, name: '我的老窗口' });
  const [work, research] = await Promise.all([profiles.create('Work'), profiles.create('Research')]);
  await profiles.rename(legacy.id, '账号资料');
  await profiles.setDefault(work.id);
  await assert.rejects(profiles.setDefault(randomUUID()), /找不到/);
  const reopened = await loadProfiles(filename);
  assert.deepEqual(reopened.get(), work);
  assert.deepEqual(reopened.resolve('  ＷＯＲＫ  '), work);
  assert.deepEqual(reopened.resolve(research.id), research);
  assert.deepEqual(reopened.get(legacy.id), { id: legacy.id, name: '账号资料' });
  await reopened.create('work');
  assert.throws(() => reopened.resolve('Work'), /多份/);
  assert.deepEqual(reopened.resolve(work.id), work);
});

test('stored passwords survive restart and cannot be read across profiles or origins', async t => {
  const filename = await dataFile(t, 'vault.json');
  const safeStorage = pretendSafeStorage();
  const vault = await loadPasswordVault(filename, safeStorage);
  const profileId = randomUUID(), secondProfile = randomUUID();
  const site = 'https://first.example.test', password = '  fixture-password only  ';
  const stored = await vault.save({ profileId, origin: site.toUpperCase() + '/sign-in', username: 'Example', password });
  assert.equal(stored.origin, site);
  assert.equal(stored.password, undefined);
  assert.doesNotMatch(await readFile(filename, 'utf8'), /fixture-password/);
  const reopened = await loadPasswordVault(filename, safeStorage);
  assert.deepEqual(reopened.list(profileId), [stored]);
  assert.deepEqual(reopened.list(secondProfile), []);
  assert.deepEqual(reopened.list(profileId, site + ':443/other'), [stored]);
  assert.deepEqual(reopened.list(profileId, 'https://another.example.test'), []);
  assert.equal(await reopened.read(secondProfile, stored.id), null);
  assert.equal(await reopened.read(profileId, stored.id, site + ':1234'), null);
  assert.equal(await reopened.read(profileId, stored.id, 'http://first.example.test'), null);
  assert.equal((await reopened.read(profileId, stored.id, site + '/account')).password, password);
  assert.equal(await reopened.remove(secondProfile, stored.id), false);
  const replaced = await reopened.save({ profileId, origin: site, username: 'Example', password: 'replacement' });
  assert.equal(replaced.id, stored.id);
  assert.equal((await reopened.read(profileId, stored.id)).password, 'replacement');
  assert.equal(await reopened.remove(profileId, stored.id), true);
  assert.equal(await reopened.read(profileId, stored.id), null);
});

test('the password vault refuses weak encryption and tampered identity metadata', async t => {
  const filename = await dataFile(t, 'vault.json');
  const safeStorage = pretendSafeStorage();
  const vault = await loadPasswordVault(filename, safeStorage);
  const credential = { profileId: randomUUID(), origin: 'https://first.example.test', username: 'Example', password: 'fixture' };
  safeStorage.getSelectedStorageBackend = () => 'basic_text';
  await assert.rejects(vault.save(credential), /系统密码加密不可用/);
  assert.deepEqual(vault.list(credential.profileId), []);
  delete safeStorage.getSelectedStorageBackend;
  const recorded = await vault.save(credential);
  const [stored] = JSON.parse(await readFile(filename, 'utf8'));
  const rewritten = { ...stored, origin: 'https://second.example.test' };
  await writeFile(filename, JSON.stringify([rewritten]));
  const reopened = await loadPasswordVault(filename, safeStorage);
  await assert.rejects(reopened.read(credential.profileId, recorded.id, rewritten.origin), /不匹配/);
});

test('login fill is scoped to a visible main-frame form and never returns the password', async () => {
  const origin = 'https://example.test';
  class Field {
    #value = '';
    constructor(type, autocomplete, options = {}) {
      Object.assign(this, { type, autocomplete, isConnected: true, visible: true, events: [] }, options);
    }
    get value() { return this.#value; }
    set value(value) { this.#value = value; }
    matches() { return false; }
    closest() { return null; }
    checkVisibility() { return this.visible; }
    getClientRects() { return [{ width: 16, height: 16 }]; }
    dispatchEvent(event) { this.events.push(event.type); }
  }
  class Form {
    constructor(fields) {
      this.fields = fields;
      this.target = origin + '/login';
      for (const field of fields) field.form = this;
    }
    get action() { return this.target; }
    get elements() { return this.fields; }
    submit() { assert.fail('must not submit'); }
  }
  const account = new Field('email', 'section-login username');
  const secret = new Field('password', 'current-password');
  const extra = new Field('text', 'one-time-code');
  const form = new Form([account, secret, extra]);
  const inputs = [secret];
  const location = { origin, href: origin + '/login' };
  const window = {};
  window.top = window;
  const contents = {
    isDestroyed: () => false,
    getURL: () => origin + '/login',
    executeJavaScriptInIsolatedWorld(world, scripts, userGesture) {
      assert.equal(world, 721);
      assert.equal(userGesture, false);
      return runInNewContext(scripts[0].code, { window, location, URL, Event, HTMLInputElement: Field,
        HTMLFormElement: Form, document: { querySelectorAll: () => inputs } });
    }
  };
  const data = { origin, username: 'λ user', password: 'fixture " pass\n test' };
  assert.deepEqual(await fillSavedLogin(contents, data), { ok: true });
  assert.equal(secret.value, data.password);
  assert.equal(account.value, data.username);
  assert.deepEqual(extra.events, []);
  assert.deepEqual(secret.events, ['input']);
  location.origin = 'https://unrelated.test';
  assert.deepEqual(await fillSavedLogin(contents, data), { ok: false, code: 'site_changed' });
  location.origin = origin;
  inputs.push(new Field('password', 'current-password'));
  assert.deepEqual(await fillSavedLogin(contents, data), { ok: false, code: 'form_unavailable' });
  inputs.pop();
  form.target = 'https://unrelated.test';
  assert.deepEqual(await fillSavedLogin(contents, data), { ok: false, code: 'form_unavailable' });
  assert.deepEqual(secret.events, ['input']);
});
