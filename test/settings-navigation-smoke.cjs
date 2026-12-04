'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { access, mkdir, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

async function eventually(check, description) {
  const deadline = Date.now() + 7500;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(70);
  }
  throw Error('Timed out · ' + description);
}

async function checkSettingsNavigation({ host, windows, createWindow, shellRequest, execute, demoBase }) {
  const click = async selector => assert.equal(await execute(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled || !button.getClientRects().length) return false;
    button.click();
    return true;
  })()`), true, 'usable control ' + selector);
  const shown = id => execute(`(() => {
    const element = document.getElementById(${JSON.stringify(id)});
    return Boolean(element && !element.hidden && element.getClientRects().length);
  })()`);
  const expectPage = id => eventually(() => execute(`(() => {
    const settings = document.getElementById('settings');
    const open = Array.from(settings.querySelectorAll('[data-settings-page]'))
      .filter(page => !page.hidden && page.getClientRects().length);
    return !settings.hidden && open.length === 1 && open[0].id === ${JSON.stringify(id)} &&
      document.getElementById('overview').hidden && document.getElementById('focused').hidden &&
      Array.from(settings.querySelectorAll('#settingsBack, #settingsClose')).filter(button =>
        !button.disabled && button.getClientRects().length).length === 2;
  })()`), 'standalone settings page ' + id);
  const expectOverview = () => eventually(() => execute(`(() => {
    return !document.getElementById('overview').hidden && document.getElementById('settings').hidden &&
      document.getElementById('focused').hidden;
  })()`), 'return to the overview');
  const expectBrowser = tab => eventually(async () => !(await shown('settings')) && await shown('focused') &&
    windows.get(tab.id)?.engine.presented, 'return to the same browser surface');
  const requireControl = selector => eventually(() => execute(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    return Boolean(element && !element.disabled && element.getClientRects().length);
  })()`), 'visible control ' + selector);
  const openPage = async (selector, id) => {
    await requireControl(selector);
    await click(selector);
    await expectPage(id);
  };
  const submit = selector => execute(`document.querySelector(${JSON.stringify(selector)}).requestSubmit()`);
  const fill = fields => execute(`Object.entries(${JSON.stringify(fields)}).forEach(([id, value]) => {
    document.getElementById(id).value = value;
  })`);
  const libraryItem = async id => (await shellRequest('library', {})).extensions.find(item => item.id === id);
  const modeOf = async profile => (await shellRequest('profiles', {})).profiles.find(item => item.id === profile.id)?.mode;
  const displayedLinks = async (...names) => {
    const text = await execute('document.getElementById("libraryLinkedProfiles").textContent');
    return names.every(name => text.includes(name));
  };
  const targetsShown = () => execute('document.getElementById("libraryTargetsDialog").matches(":modal")');
  const openTargets = async () => {
    await click('#manageLibraryTargets');
    await eventually(targetsShown, 'Profile target selection dialog');
  };
  const markTarget = id => click(`#libraryTargetsDialog input[type="checkbox"][value="${id}"]`);
  const token = randomUUID().slice(0, 8);
  const source = await shellRequest('profileCreate', { name: '设置验收甲 ' + token });
  const target = await shellRequest('profileCreate', { name: '设置验收乙 ' + token });
  const fixture = path.join(app.getPath('userData'), 'navigation-extension-' + token);
  const fixtureName = 'Settings navigation fixture ' + token;
  let imported;
  try {
    const first = await createWindow({ url: demoBase, profileId: source.id });
    const second = await createWindow({ url: demoBase, profileId: target.id });
    await click('#overviewLink');
    await expectOverview();
    const supportsDefaultBrowser = ['win32', 'darwin'].includes(process.platform);
    if (supportsDefaultBrowser) {
      await eventually(() => shown('setDefaultBrowser'), 'default browser action on the homepage');
      assert.match(await execute('document.getElementById("setDefaultBrowser").textContent'), /^(设为默认浏览器|已是默认浏览器)$/);
    }

    const pages = [
      ['#libraryLink', 'libraryPanel'],
      ['#cleanupLink', 'cleanupPanel'],
      ['#activityLogLink', 'activityLogPanel'],
      ['#createProfile', 'newProfilePage'],
      ['#passwordLink', 'passwordPage'],
    ];
    for (const [button, id] of pages) {
      await openPage(button, id);
      await click(id === 'activityLogPanel' ? '#settingsClose' : '#settingsBack');
      await expectOverview();
    }

    await openPage('#uaLabLink', 'uaLabPage');
    await fill({ uaLabUrl: 'https://ua-lab-acceptance.example/page', uaLabPreset: 'chromium' });
    assert.equal(await execute('document.getElementById("uaLabPreset").value'), 'chromium');
    await submit('#uaLabForm');
    await eventually(() => execute(`!document.getElementById('uaLabProof').hidden &&
      document.getElementById('uaLabProofUrl').textContent === 'https://ua-lab-acceptance.example/.well-known/taskmaster-ua.txt' &&
      /^[0-9a-f]{48}$/.test(document.getElementById('uaLabProofText').textContent)`), 'UA Lab uses the real desktop ownership route');
    await click('#settingsBack');
    await expectOverview();

    assert.equal(await execute('!document.querySelector("#jobsPage, #collectionRecordsLink, #scriptHistory") && ' +
      '!document.querySelector(".top-actions").textContent.includes("后台任务")'), true);
    const storedJobs = await shellRequest('jobs', {});
    const privateVerificationUrl = 'https://verification.example/challenge?private=fixture';
    const updateJobs = data => host.webContents.send('taskmaster:update', { topic: 'jobs', data });
    try {
      updateJobs([
        { id: 'fixture-watching', windowId: first.id, kind: 'crawl', status: 'running',
          verification: { state: 'watching', url: privateVerificationUrl } },
        { id: 'fixture-expired', windowId: second.id, kind: 'crawl', status: 'interrupted', hasCheckpoint: true,
          verification: { state: 'expired', url: privateVerificationUrl } },
      ]);
      await eventually(() => execute(`(() => {
        const watching = document.querySelector('[data-profile-id="${source.id}"]');
        const expired = document.querySelector('[data-profile-id="${target.id}"]');
        return watching.hasAttribute('data-verification') &&
          watching.textContent.includes('需要人工验证 · 请在已打开的验证窗口完成') &&
          !expired.hasAttribute('data-verification') && expired.textContent.includes('验证观察已结束');
      })()`), 'Profile cards show current verification and expiry states');
      await click(`#grid [data-profile-id="${source.id}"] .open-card`);
      await expectBrowser(first);
      assert.equal(await execute(`document.querySelector('#focused').dataset.activity === 'verification' &&
        document.querySelector('#verificationNotice').textContent.includes('请在已打开的验证窗口完成') &&
        document.querySelector('#manual').hidden`), true);
      assert.equal(await execute(`document.body.innerHTML.includes(${JSON.stringify(privateVerificationUrl)})`), false);
      await click('#overviewLink');
      await expectOverview();
    } finally { updateJobs(storedJobs); }

    await click(`#grid [data-profile-id="${source.id}"] .open-card`);
    await expectBrowser(first);
    await openPage('#activeProfile', 'profileSettingsPage');
    await eventually(() => !windows.get(first.id)?.engine.presented, 'browser surface removed from settings');
    const originalName = source.name;
    const renamed = originalName + ' 已保存';
    const savedProfileName = async () => (await shellRequest('profiles', {})).profiles
      .find(item => item.id === source.id)?.name;
    await openPage('#profileRenameLink', 'profileRenamePage');
    await fill({ profileRenameName: renamed });
    await click('#settingsBack');
    await expectPage('profileSettingsPage');
    assert.equal(await savedProfileName(), originalName, 'returning discards the unsaved name');
    await openPage('#profileRenameLink', 'profileRenamePage');
    await fill({ profileRenameName: renamed });
    await submit('#profileRenameForm');
    await expectPage('profileSettingsPage');
    assert.equal(await savedProfileName(), renamed, 'the saved name comes from persistent Profile state');
    assert.equal(await execute('document.getElementById("profileSettingsName").textContent'), renamed);
    source.name = renamed;
    await click('#settingsBack');
    await expectBrowser(first);

    const collection = '#profileModeForm input[type="radio"][value="collection"]';
    await openPage('#collectionMode', 'profileModePage');
    await click(collection);
    assert.equal(await modeOf(source), 'realtime', 'selecting a mode does not commit it');
    await click('#settingsBack');
    await expectBrowser(first);
    assert.equal(await modeOf(source), 'realtime', 'returning discards an unsaved change');
    await openPage('#collectionMode', 'profileModePage');
    await click(collection);
    await submit('#profileModeForm');
    await eventually(async () => await modeOf(source) === 'collection', 'explicit save commits the selected mode');
    await eventually(() => execute(`(() => {
      const button = document.getElementById('collectionMode');
      const page = document.getElementById('profileModePage');
      return (!button.closest('[hidden]') && button.textContent.includes('批量')) ||
        (!page.closest('[hidden]') && Array.from(page.querySelectorAll('[role="status"], [data-notice]'))
          .some(notice => !notice.hidden && notice.textContent.includes('已保存')));
    })()`), 'new mode is shown after Save');
    if (await shown('profileModePage')) await click('#settingsBack');
    await expectBrowser(first);

    await openPage('#passwordLink', 'passwordPage');
    const passwordRecords = () => shellRequest('passwordList', { profileId: source.id });
    const passwordFixture = { passwordOrigin: 'https://settings-navigation.example',
      passwordUsername: 'navigation-fixture-user', passwordValue: 'test-only-' + token };
    assert.equal(await execute('document.getElementById("passwordProfile").value'), source.id);
    await openPage('#passwordAdd', 'passwordEditPage');
    await fill(passwordFixture);
    await click('#settingsBack');
    await expectPage('passwordPage');
    assert.deepEqual(await passwordRecords(), [], 'returning from password edit saves nothing');
    assert.ok(await execute('document.getElementById("passwordValue").value === ""'), 'closed editor clears synthetic password');
    // Hosted macOS runners may require an interactive Keychain unlock.
    const explicitPasswordSave = process.platform === 'win32';
    if (explicitPasswordSave) {
      await openPage('#passwordAdd', 'passwordEditPage');
      await fill(passwordFixture);
      await submit('#passwordForm');
      await expectPage('passwordPage');
      const records = await passwordRecords();
      assert.equal(records.length, 1);
      assert.equal(records[0].origin, passwordFixture.passwordOrigin);
      assert.equal(records[0].username, passwordFixture.passwordUsername);
      assert.ok(!Object.hasOwn(records[0], 'password'), 'password stays outside listing metadata');
    }
    await click('#settingsBack');
    await expectBrowser(first);

    await mkdir(fixture);
    await writeFile(path.join(fixture, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: fixtureName, version: '1.0.0',
      action: { default_popup: 'popup.html' }, background: { service_worker: 'worker.js' },
    }), 'utf8');
    await writeFile(path.join(fixture, 'popup.html'), '<!doctype html><title>Extension popup test</title><script defer src="popup.js"></script><p id="proof"></p>');
    await writeFile(path.join(fixture, 'popup.js'), `chrome.runtime.sendMessage('proof').then(reply => {
      document.getElementById('proof').textContent = reply;
    });`);
    await writeFile(path.join(fixture, 'worker.js'), `chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (message === 'proof') reply('Verified extension worker');
    });`);
    imported = await shellRequest('libraryImport', { file: fixture });
    const itemSelector = `[data-extension-details="${imported.id}"]`;
    await click('#overviewLink');
    await expectOverview();
    await openPage('#libraryLink', 'libraryPanel');
    await openPage(itemSelector, 'applyLibraryPanel');
    await eventually(targetsShown, 'Profile target picker opens from extension detail');
    await markTarget(source.id);
    assert.deepEqual((await libraryItem(imported.id)).profiles, [], 'checkbox selection does not attach the extension');
    await click('#libraryTargetsDialog footer [data-close]');
    await eventually(async () => !(await targetsShown()), 'cancel dismisses the target picker');
    await expectPage('applyLibraryPanel');
    assert.deepEqual((await libraryItem(imported.id)).profiles, []);
    await openTargets();
    const sourceChecked = `document.querySelector('#libraryTargetsDialog input[value="${source.id}"]').checked`;
    assert.equal(await execute(sourceChecked), false, 'the picker opens with persisted selection');
    await markTarget(source.id);
    await markTarget(target.id);
    await submit('#applyLibraryForm');
    await eventually(async () => !(await targetsShown()) && await displayedLinks(source.name, target.name),
      'saved linked profiles shown on the extension page');
    assert.deepEqual((await libraryItem(imported.id)).profiles.slice().sort(), [source.id, target.id].sort());
    if (process.env.TASKMASTER_SMOKE_SETTINGS_SCREENSHOT) {
      await eventually(async () => !(await shown('toast')), 'previous notification clears before capture');
      const snapshot = await host.webContents.capturePage();
      assert.ok(!snapshot.isEmpty(), 'settings screenshot has visible content');
      await writeFile(process.env.TASKMASTER_SMOKE_SETTINGS_SCREENSHOT, snapshot.toPNG());
    }
    const loaded = tab => windows.get(tab.id).view.webContents.session.extensions
      .getAllExtensions().find(extension => extension.name === fixtureName);
    assert.ok(loaded(first) && loaded(second), 'extension in both browser sessions');
    const installedPackage = loaded(first).path;

    await click('#settingsBack');
    await expectPage('libraryPanel');
    await click('#settingsClose');
    await expectOverview();
    await click(`#grid [data-profile-id="${source.id}"] .open-card`);
    await expectBrowser(first);
    await openPage('#activeProfile', 'profileSettingsPage');
    await openPage('#profileExtensionsLink', 'profileExtensionsPage');
    await openPage(`[data-extension-detach="${imported.id}"]`, 'removeExtensionPage');
    assert.deepEqual((await libraryItem(imported.id)).profiles.slice().sort(), [source.id, target.id].sort(),
      'opening uninstall preview leaves both associations active');
    await submit('#removeExtensionForm');
    await eventually(async () => {
      const item = await libraryItem(imported.id);
      return item?.profiles.length === 1 && item.profiles[0] === target.id;
    }, 'removal from one profile preserves the other profile');
    assert.ok(!loaded(first) && loaded(second), 'only the selected session unloads the extension');
    await access(installedPackage);
    await click('#settingsClose');
    await expectOverview();

    const extensionPickerOpen = () => execute('document.getElementById("extensionPicker").matches(":popover-open")');
    await click(`#grid [data-profile-id="${source.id}"] .open-card`);
    await expectBrowser(first);
    await click('#extensionsLink');
    await eventually(extensionPickerOpen, 'the extension picker opens from the toolbar');
    await eventually(() => execute(`document.getElementById('extensionPickerStatus').textContent.includes('暂无启用的扩展') &&
      document.getElementById('extensionToolbarDot').hidden`), 'the detached Profile shows no extension and no status light');
    await openPage('#extensionPickerManage', 'profileExtensionsPage');
    await click('#settingsBack');
    await expectBrowser(first);
    await click('#overviewLink');
    await expectOverview();

    await click(`#grid [data-profile-id="${target.id}"] .open-card`);
    await expectBrowser(second);
    const targetSession = windows.get(second.id).view.webContents.session;
    const targetOrigin = `chrome-extension://${loaded(second).id}`;
    await click('#extensionsLink');
    await eventually(extensionPickerOpen, 'picker opens for the attached Profile');
    await eventually(() => execute(`Boolean(document.querySelector('[data-extension-id="${imported.id}"]'))`),
      'picker offers the loaded extension popup');
    assert.equal(windows.get(second.id).engine.presented, false, 'native browser surface does not obscure the extension picker');
    await click(`#extensionPickerList [data-extension-id="${imported.id}"]`);
    const popup = await eventually(() => BrowserWindow.getAllWindows().find(window =>
      window.webContents.getURL() === targetOrigin + '/popup.html'), 'the extension opens its declared popup');
    try {
      assert.equal(popup.webContents.session, targetSession, 'the popup uses the selected Profile session');
      await eventually(() => popup.webContents.executeJavaScript(`document.getElementById('proof')?.textContent === 'Verified extension worker'`),
        'the extension popup executes its own script and talks to its own background worker');
    } finally { popup.destroy(); }
    await expectBrowser(second);
    await click('#extensionsLink');
    await eventually(extensionPickerOpen, 'picker reopens after the popup activates its background worker');
    await eventually(() => execute(`!document.getElementById('extensionToolbarDot').hidden &&
      document.getElementById('extensionToolbarDot').dataset.state === 'running' &&
      document.getElementById('extensionPickerList').textContent.includes(${JSON.stringify(fixtureName)}) &&
      document.getElementById('extensionPickerList').textContent.includes('后台运行中')`),
    'green toolbar light and picker show the running extension worker');
    if (process.env.TASKMASTER_SMOKE_EXTENSION_PICKER_SCREENSHOT) {
      await writeFile(process.env.TASKMASTER_SMOKE_EXTENSION_PICKER_SCREENSHOT, (await host.webContents.capturePage()).toPNG());
    }
    await click('#extensionsLink');
    await eventually(async () => !(await extensionPickerOpen()), 'extension picker closes');
    await click('#overviewLink');
    await expectOverview();

    await openPage('#libraryLink', 'libraryPanel');
    await openPage(`[data-extension-remove="${imported.id}"]`, 'removeExtensionPage');
    assert.ok(await libraryItem(imported.id), 'global removal requires confirmation');
    await click('#settingsBack');
    await expectPage('libraryPanel');
    assert.ok(await libraryItem(imported.id), 'returning preserves the extension');
    await openPage(`[data-extension-remove="${imported.id}"]`, 'removeExtensionPage');
    await submit('#removeExtensionForm');
    await eventually(async () => !(await libraryItem(imported.id)) && !loaded(second), 'global removal uninstalls the extension');
    await expectPage('libraryPanel');
    await assert.rejects(access(installedPackage), { code: 'ENOENT' });
    await click('#settingsClose');
    await expectOverview();
    return { dedicatedSettings: true, focusedBrowserRestored: true, explicitModeSave: true,
      explicitProfileRename: true, passwordBackDiscards: true, explicitPasswordSave,
      explicitProfileTargets: true, profileUninstall: true, globalUninstall: true, agentOnlyCollectionControls: true,
      collectionVerificationNotices: true, profileExtensionToolbar: true, uaLabOwnershipPrompt: true,
      ...(supportsDefaultBrowser && { defaultBrowserAction: true }) };
  } finally {
    if (imported && await libraryItem(imported.id)) {
      await shellRequest('libraryRemoveExtension', { id: imported.id }).catch(() => {});
    }
    for (const profile of [source, target]) await shellRequest('profileDelete', { id: profile.id }).catch(() => {});
  }
}

module.exports = { checkSettingsNavigation };
