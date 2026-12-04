'use strict';

const assert = require('node:assert/strict');
const { writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');

async function checkBrowserChrome({ host, windows, createWindow, shellRequest, execute, until }) {
  const title = index => `${index} 项浏览器调试用例 · 可从列表查看完整的长标签页标题`;
  const fixture = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>${title(Number(request.url.slice(1)))}</title><main><h1>浏览器实际页面</h1></main>`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const opened = [];
  const originalSize = host.getSize();
  const originallyVisible = host.isVisible();
  try {
    const profile = await shellRequest('profileCreate', { name: '标签页折叠验收' });
    const address = `http://127.0.0.1:${fixture.address().port}`;
    host.setSize(960, originalSize[1]);
    host.show();
    for (let index = 1; index <= 8; index++) {
      const openedTab = await createWindow({ url: `${address}/${index}`, profileId: profile.id });
      opened.push(openedTab);
    }
    const click = selector => execute(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await click(`.card[data-profile-id="${profile.id}"] .open-card`);
    await until(() => execute('!document.querySelector("#tabMore").hidden && !document.querySelector("#focused").hidden'),
      'the tab strip offers its overflow button');
    const strip = await execute(`(() => {
      const element = document.querySelector('#tabList');
      const hidden = element.querySelectorAll('.tab[data-overflowed]:not([hidden])').length;
      const shown = [...element.querySelectorAll('.tab:not([data-overflowed]):not([hidden])')];
      const bounds = element.getBoundingClientRect();
      const metrics = [element.scrollWidth, element.clientWidth, document.querySelector('#tabStrip').clientWidth];
      const horizontalOverflow = shown.some(tab => tab.getBoundingClientRect().right > bounds.right + 1);
      const overview = document.querySelector('#minimize');
      const normalBack = document.querySelector('#back');
      return { hidden, visible: shown.length, horizontalOverflow, metrics, noGmail: !document.querySelector('#gmailShortcut'),
        bookmark: !document.querySelector('#bookmarkCurrent').disabled,
        overviewButton: overview.textContent.includes('返回总览') && !overview.closest('.browser-nav') &&
          overview.getBoundingClientRect().height > normalBack.getBoundingClientRect().height };
    })()`);
    assert.equal(strip.hidden + strip.visible, opened.length);
    assert.ok(strip.hidden > 0 && strip.visible > 0 && !strip.horizontalOverflow && strip.noGmail &&
      strip.bookmark && strip.overviewButton, JSON.stringify(strip));
    const displayed = await execute(`document.querySelector('#tabList [aria-current="page"]').getAttribute('title')`);
    const selected = opened.find((_, index) => displayed.startsWith(title(index + 1)));
    assert.ok(selected);
    await until(() => windows.get(selected.id)?.engine.presented, 'the native tab is presented');
    await click('#bookmarkCurrent');
    await until(async () => (await shellRequest('bookmarks', { id: selected.id })).some(bookmark => bookmark.url === selected.url),
      'the address bar star saves this page to this Profile');
    await click('#tabMore');
    await until(() => execute('document.querySelector("#tabPicker").matches(":popover-open")'), 'the vertical tab list opens');
    assert.equal(windows.get(selected.id).engine.presented, false, 'the native page does not cover the popover');
    const menu = await execute(`(() => {
      const popup = document.querySelector('#tabPicker');
      const bounds = popup.getBoundingClientRect();
      return { titles: Array.from(popup.querySelectorAll('button'), button => button.textContent),
        current: popup.querySelector('[aria-current="page"]')?.dataset.windowId,
        focused: document.activeElement?.dataset.windowId,
        inViewport: bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight };
    })()`);
    assert.deepEqual(menu.titles, opened.map((_, index) => title(index + 1)));
    assert.equal(menu.current, selected.id);
    assert.equal(menu.focused, selected.id);
    assert.equal(menu.inViewport, true);
    if (process.env.TASKMASTER_SMOKE_CHROME_SCREENSHOT) {
      await writeFile(process.env.TASKMASTER_SMOKE_CHROME_SCREENSHOT, (await host.webContents.capturePage()).toPNG());
    }
    const other = selected.id === opened.at(-1).id ? opened[0] : opened.at(-1);
    await click(`#tabPicker [data-window-id="${other.id}"]`);
    await until(() => windows.get(other.id)?.engine.presented, 'the selected native tab is presented after the dropdown closes');
    assert.equal(await execute(`document.querySelector('#tabPicker').matches(':popover-open')`), false);
    const inline = await execute(`document.querySelector('#tabList [aria-current="page"]').closest('.tab').hasAttribute('data-overflowed')`);
    assert.equal(inline, false, 'the newly selected tab also appears inline');
    host.setSize(1370, originalSize[1]);
    await until(() => execute(`document.querySelectorAll('#tabList .tab:not([hidden], [data-overflowed])').length > ${strip.visible}`),
      'widening the browser shows additional full-width tabs');
    for (const tab of opened.filter(tab => tab.id !== other.id)) await shellRequest('closeWindow', { id: tab.id });
    await until(() => execute('document.querySelector("#tabMore").hidden'), 'overflow closes when tabs fit');
    await click('#minimize');
    await until(() => execute('!document.querySelector("#overview").hidden && document.querySelector("#focused").hidden && ' +
      'document.activeElement.id === "overviewLink"'), 'return to the Profile overview with focus restored');
    assert.ok(windows.has(other.id), 'returning to the overview keeps the browser tab open');
    assert.equal(windows.get(other.id).engine.presented, false);
    await click(`.card[data-profile-id="${profile.id}"] .open-card`);
    await until(() => windows.get(other.id)?.engine.presented, 'the Profile returns to the same browser tab');
    const shortcut = (keyCode, modifiers) => {
      host.webContents.focus();
      host.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      host.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    };
    const mac = process.platform === 'darwin';
    shortcut(mac ? 'Y' : 'H', [mac ? 'meta' : 'control']);
    await until(() => execute('!document.querySelector("#settings").hidden && !document.querySelector("#historyPage").hidden'),
      'Chrome shortcut opens shared history');
    shortcut(mac ? 'B' : 'O', mac ? ['meta', 'alt'] : ['control', 'shift']);
    await until(() => execute('!document.querySelector("#bookmarksPage").hidden'), 'Chrome shortcut opens shared bookmarks');
    return { horizontal: strip.visible, folded: strip.hidden, allTitlesListed: menu.titles.length,
      nativeSurfaceRestored: true, resizedInlineTabs: true, addBookmark: true, workspaceMinimize: true, chromeShortcuts: true };
  } finally {
    for (const tab of opened) if (windows.has(tab.id)) await shellRequest('closeWindow', { id: tab.id }).catch(() => {});
    host.setSize(...originalSize);
    if (!originallyVisible) host.hide();
    await new Promise(resolve => { fixture.close(resolve); fixture.closeAllConnections(); });
  }
}

module.exports = { checkBrowserChrome };
