'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { app } = require('electron');

async function checkProfileProxy({ windows, createWindow, shellRequest, execute, until }) {
  const username = 'fixture-user';
  const password = 'fixture-secret';
  const authValue = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  let authChallenges = 0;
  let proxied = 0;
  let extractions = 0;
  let exitChecks = 0;
  const proxy = createServer((request, response) => {
    if (request.headers['proxy-authorization'] !== authValue) {
      authChallenges++;
      response.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="TaskMaster fixture"' });
      return response.end();
    }
    if (new URL(request.url, 'http://taskmaster-profile-proxy.test').pathname === '/exit-trace') {
      exitChecks++;
      assert.equal(request.headers.cookie, undefined, 'exit check sends no browser cookies');
      assert.equal(request.headers.authorization, undefined, 'exit check sends no origin authorization');
      response.setHeader('content-type', 'text/plain');
      return response.end(extractions === 1 ? 'ip=203.0.113.32\nloc=US\n' : 'ip=198.51.100.8\nloc=JP\n');
    }
    proxied++;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    return response.end('<title>代理验收</title><h1>会话代理已生效</h1>');
  });
  const extraction = createServer((request, response) => {
    extractions++;
    if (request.url.startsWith('/error')) return response.writeHead(503).end('private fixture failure');
    return response.end(`127.0.0.1:${proxy.address().port}\n`);
  });
  const start = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  await Promise.all([start(proxy), start(extraction)]);
  let workspace, fixed, failed;
  try {
    workspace = await shellRequest('profileCreate', { name: '动态代理验收' });
    const origin = `http://127.0.0.1:${extraction.address().port}`;
    const source = origin + '/proxy?secret=fixture-link';
    const click = selector => execute(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const settings = `.card[data-profile-id="${workspace.id}"] .card-settings-toggle`;
    await until(() => execute(`Boolean(document.querySelector(${JSON.stringify(settings)}))`), 'proxy Profile appears in UI');
    await click(settings);
    await click('#profileProxyLink');
    await until(() => execute('!document.querySelector("#profileProxyPage").hidden'), 'opens the standalone proxy settings page');
    await execute(`(() => {
      const mode = document.querySelector('#profileProxyMode');
      mode.value = 'extract';
      mode.dispatchEvent(new Event('change'));
      document.querySelector('#profileProxySource').value = ${JSON.stringify(source)};
      document.querySelector('#profileProxyUsername').value = ${JSON.stringify(username)};
      document.querySelector('#profileProxyPassword').value = ${JSON.stringify(password)};
      document.querySelector('#profileProxyForm').requestSubmit();
    })()`);
    await until(() => execute('document.querySelector("#profileProxyPage").hidden'), 'saves proxy settings');
    assert.equal(extractions, 0, 'saving a setting does not consume a route');
    const secrets = await readFile(path.join(app.getPath('userData'), 'profile-proxies.json'), 'utf8');
    assert.doesNotMatch(secrets, /fixture-link|fixture-user|fixture-secret/);
    await click('#profileProxyLink');
    await until(() => execute('!document.querySelector("#profileProxyPage").hidden'), 'reopens stored proxy settings');
    assert.equal(await execute(`['profileProxySource','profileProxyUsername','profileProxyPassword']
      .every(id => { const input = document.getElementById(id); return input.type === 'password' && !input.value; })`), true);

    const target = 'http://taskmaster-profile-proxy.test/page';
    const tabs = await Promise.all([1, 2].map(index => createWindow({ profileId: workspace.id, url: target + index })));
    assert.equal(extractions, 1);
    assert.ok(authChallenges >= 1 && proxied >= 2);
    for (const tab of tabs) {
      assert.equal(await windows.get(tab.id).view.webContents.executeJavaScript('document.querySelector("h1").textContent'), '会话代理已生效');
    }
    assert.equal((await shellRequest('profileProxy', { id: workspace.id })).inUse, true);
    const waitForExit = async (profile, ip, country) => {
      let exit;
      try {
        await until(async () => {
          const all = await shellRequest('profiles', {});
          exit = all.profiles.find(item => item.id === profile.id)?.proxyExit;
          return exit?.state === 'verified' && exit.ip === ip && exit.countryCode === country;
        }, 'the Profile reports the public IP and country from its actual proxied request');
      } catch (error) {
        throw Error(`${error.message} · ${JSON.stringify({ exit, authChallenges, exitChecks, proxied })}`);
      }
    };
    await waitForExit(workspace, '203.0.113.32', 'US');
    assert.equal(exitChecks, 1, 'concurrent tabs share one authenticated exit check');
    const cardExit = `.card[data-profile-id="${workspace.id}"] .card-proxy-exit`;
    await until(() => execute(`document.querySelector(${JSON.stringify(cardExit)})?.textContent.includes('203.0.113.32 · 美国')`),
      'the Profile thumbnail displays the confirmed exit and localized country');
    await until(() => execute('document.getElementById("profileProxyExit").textContent.includes("203.0.113.32 · 美国")'),
      'the network settings update when the exit check completes');
    await click('#settingsClose');
    await until(() => execute('!document.getElementById("overview").hidden'), 'shows Profile cards again');
    assert.equal(await execute(`(() => {
      const badge = document.querySelector(${JSON.stringify(cardExit)});
      const preview = badge.closest('.preview');
      const card = badge.closest('.card');
      const size = () => [card.offsetWidth, card.offsetHeight, preview.offsetWidth, preview.offsetHeight].join('x');
      const shown = size();
      badge.hidden = true;
      const hidden = size();
      badge.hidden = false;
      return shown === hidden;
    })()`), true, 'the exit badge does not resize the card or thumbnail');
    await shellRequest('profileRestart', { id: workspace.id });
    assert.equal(extractions, 2);
    await until(async () => {
      const page = windows.get(tabs[0].id)?.view.webContents;
      return Boolean(page && !page.isLoadingMainFrame() && await page.executeJavaScript('document.title === "代理验收"'));
    }, 'restored tabs use the freshly selected proxy');
    await waitForExit(workspace, '198.51.100.8', 'JP');
    assert.equal(exitChecks, 2, 'restart verifies the new exit instead of showing the old one');

    fixed = await shellRequest('profileCreate', { name: '固定住宅代理验收' });
    await shellRequest('profileProxySave', { id: fixed.id, mode: 'fixed', protocol: 'http',
      source: `127.0.0.1:${proxy.address().port}`, username, password });
    await createWindow({ profileId: fixed.id, url: target + '-fixed' });
    await waitForExit(fixed, '198.51.100.8', 'JP');
    assert.equal(extractions, 2, 'fixed proxy uses its saved address without an extraction request');
    assert.equal(exitChecks, 3, 'fixed proxy runs its own exit check');

    failed = await shellRequest('profileCreate', { name: '失败代理验收' });
    await shellRequest('profileProxySave', { id: failed.id, mode: 'extract', protocol: 'http', source: origin + '/error' });
    const before = windows.size;
    await assert.rejects(createWindow({ profileId: failed.id, url: target }), { code: 'profile_proxy_unavailable' });
    assert.equal(windows.size, before, 'a failed extraction does not fall back to an unproxied tab');
    return { profileSettings: true, encrypted: true, twoTabsOneExtraction: true, authenticatedProxy: true,
      refreshedOnRestart: true, noDirectFallback: true, publicExitAndCountry: true, fixedProxyExit: true, thumbnailSizePreserved: true };
  } finally {
    for (const profile of [workspace, fixed, failed]) if (profile) await shellRequest('profileClose', { id: profile.id }).catch(() => {});
    await Promise.all([stop(proxy), stop(extraction)]);
  }
}

module.exports = { checkProfileProxy };
