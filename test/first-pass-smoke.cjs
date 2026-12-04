'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');

const fixture = `<!doctype html><meta charset="UTF-8"><title>任务首次决策验收</title>
<style>th,td{padding:8px}button{min-height:28px}iframe[hidden]{display:none}</style>
<main><h1>活动管理</h1><form id="lookup"><label>搜索活动 <input id="query" type="search"></label></form>
<p id="lookup-result" role="status"></p>
<label for="scope">活动范围</label><select id="scope"><option value="all">全部</option><option value="live">投放中</option></select>
<button id="more">更多操作</button><div id="menu" hidden><button>查看历史</button></div>
<table aria-label="活动列表"><thead><tr><th>活动名称</th><th>活动 ID</th><th>活动状态</th><th>素材状态</th><th>操作</th></tr></thead><tbody>
<tr aria-label="秋季大促活动 A-829"><th scope="row">秋季大促活动 A-829</th><td>A-829</td><td>投放中</td><td>已暂停</td><td><button id="wrong">暂停</button></td></tr>
<tr aria-label="春季活动 A-821"><th scope="row">春季活动 A-821</th><td>A-821</td><td id="state">投放中</td><td>已暂停</td>
<td><button id="pause">暂停</button><button id="details" aria-controls="panel">查看详情</button><a id="tab" target="_blank" href="/receipt">打开凭证</a></td></tr>
</tbody></table><section id="panel" hidden aria-label="春季活动 A-821 详情"><h2>活动详情</h2></section>
<button id="show-dialog">打开说明</button><dialog id="info" aria-label="操作说明"><p>按 Escape 关闭</p></dialog>
<iframe hidden srcdoc="background widget" title="无关组件"></iframe></main>
<script>
window.mutations = [];
document.querySelector('#pause').onclick = event => {
  if (!event.isTrusted) return;
  window.mutations.push('A-821');
  setTimeout(() => { document.querySelector('#state').textContent = '已暂停'; }, 90);
};
document.querySelector('#wrong').onclick = () => { window.mutations.push('A-829'); };
document.querySelector('#details').onclick = () => { document.querySelector('#panel').hidden = false; };
document.querySelector('#more').onmouseenter = () => { document.querySelector('#menu').hidden = false; };
document.querySelector('#show-dialog').onclick = () => document.querySelector('#info').showModal();
document.querySelector('#lookup').onsubmit = event => {
  event.preventDefault();
  setTimeout(() => { document.querySelector('#lookup-result').textContent = '搜索完成 ' + document.querySelector('#query').value; }, 80);
};
</script>`;

const draftFixture = `<!doctype html><meta charset="UTF-8"><title>草稿验收</title>
<style>[contenteditable]{min-height:40px;white-space:pre-wrap}</style>
<div id="managed" contenteditable="true" role="textbox" aria-multiline="true" aria-label="富文本草稿"></div>
<div id="plain" contenteditable="true" role="textbox" aria-multiline="true" aria-label="原生草稿">Existing text</div>
<script>
const managed = document.querySelector('#managed');
window.editorDraft = 'Existing draft';
window.editorTrusted = true;
window.enterCount = 0;
document.addEventListener('keydown', event => { if (event.key === 'Enter') ++window.enterCount; });
function paintDraft() {
  const paragraph = document.createElement('p');
  if (window.editorDraft) paragraph.textContent = window.editorDraft;
  else paragraph.append(document.createElement('br'));
  managed.replaceChildren(paragraph);
}
paintDraft();
managed.addEventListener('beforeinput', event => {
  if (event.inputType !== 'insertText') return;
  event.preventDefault();
  window.editorTrusted &&= event.isTrusted;
  if (event.data === 'Blocked input') return;
  window.editorDraft = event.data;
  paintDraft();
});
managed.addEventListener('keydown', event => {
  if (event.key !== 'Delete') return;
  event.preventDefault();
  window.editorTrusted &&= event.isTrusted;
  window.editorDraft = '';
  paintDraft();
});
</script>`;

async function checkDrafts(dispatch, windows, url) {
  const opened = await dispatch('open', { url: url + '/draft', newProfile: '草稿输入验收' });
  assert.equal(opened.offscreen, true);
  const { id } = opened;
  try {
    const page = windows.get(id).view.webContents;
    const fill = async (query, text) => {
      const read = await dispatch('find', { id, query, exact: true, role: 'textbox' });
      assert.ok(read.elements[0], JSON.stringify(read));
      return dispatch('act', { id, type: 'fill', ref: read.elements[0].ref, revision: read.revision, text, receiptOnly: true });
    };
    const draft = '第一行\n\n第二行 🍦\n';
    const replaced = await fill('富文本草稿', draft);
    assert.equal(replaced.verified, true, JSON.stringify(replaced));
    assert.equal(await page.executeJavaScript('window.editorDraft'), draft);
    const refused = await fill('富文本草稿', 'Blocked input');
    assert.equal(refused.verified, false, JSON.stringify(refused));
    assert.equal(await page.executeJavaScript('window.editorDraft'), draft);
    const cleared = await fill('富文本草稿', '');
    assert.equal(cleared.verified, true, JSON.stringify(cleared));
    assert.equal(await page.executeJavaScript('window.editorDraft'), '');
    const raw = await fill('原生草稿', draft);
    assert.equal(raw.verified, true, JSON.stringify(raw));
    assert.deepEqual(await page.executeJavaScript(`(() => {
      const selection = window.getSelection();
      selection.selectAllChildren(document.querySelector('#plain'));
      return { text: selection.toString(), trusted: window.editorTrusted, enterCount: window.enterCount };
    })()`), { text: draft, trusted: true, enterCount: 0 });
    return { managedReplacement: true, rejectedEdit: true, cleared: true, retainedNewlines: true };
  } finally {
    await dispatch('close', { id });
  }
}

async function checkFirstPass({ dispatch, windows }) {
  const server = createServer((request, response) => {
     response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (request.url === '/draft') response.end(draftFixture);
    else response.end(request.url === '/receipt' ? '<meta charset="utf-8"><title>活动凭证</title><h1>春季活动 A-821 凭证</h1>' : fixture);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const { id } = await dispatch('open', { url, newProfile: '首轮判断验收' });
    const entry = windows.get(id);
    const withWindow = (action, args) => dispatch(action, { ...args, id });
    const find = (query, options = {}) => withWindow('find', { query, exact: true, ...options });
    const action = (read, type, options = {}) => withWindow('act', {
      type, ref: read.elements[0].ref, revision: read.revision, ...options,
    });
    const page = entry.view.webContents;
    const started = performance.now();
    const read = await withWindow('find', { query: '只暂停春季活动 A-821，别动秋季大促活动 A-829，也不要调整秋季大促活动的预算',
      scope: 'visible', task: true });
    assert.equal(read.elements[0].recordId, 'A-821', JSON.stringify(read));
    assert.equal(read.elements.some(item => item.record?.includes('A-829')), false);
    assert.deepEqual(read.elements[0].fields.filter(field => field.name.endsWith('状态')),
      [{ name: '活动状态', value: '投放中' }, { name: '素材状态', value: '已暂停' }]);
    const readMs = Math.round(performance.now() - started);
    const ambiguous = await action(read, 'click', { waitFor: { targetText: '已暂停' } });
    assert.equal(ambiguous.code, 'ambiguous_field', JSON.stringify(ambiguous));
    const wrongRecord = await action(read, 'click', { waitFor: { targetText: '已暂停', targetField: '活动状态', recordId: 'A-829' } });
    assert.equal(wrongRecord.code, 'invalid_target');
    assert.deepEqual(await page.executeJavaScript('window.mutations'), []);

    const directed = await find('暂停', { role: 'button', context: '春季活动 A-821', focused: true });
    assert.equal(directed.focused, true, JSON.stringify(directed));
    assert.equal(typeof directed.cacheKey, 'string');
    const idle = await withWindow('wait', { condition: { sceneChanged: true }, since: directed.cacheKey, timeoutMs: 75 });
    assert.equal(idle.verified, false, JSON.stringify(idle));
    const method = entry.engine.command.bind(entry.engine);
    const mainFrame = directed.frames.find(frame => frame.top).frameId;
    let axReads = 0;
    entry.engine.command = async (name, ...args) => {
      const result = await method(name, ...args);
      if (name === 'Accessibility.getFullAXTree' && ++axReads === 1) {
        await page.executeJavaScript(`new Promise(resolve => {
          const iframe = document.querySelector('iframe'); iframe.onload = resolve; iframe.srcdoc = 'Updated background widget';
        })`);
      }
      return result;
    };
    try {
      const scoped = await find('暂停', { role: 'button', context: '春季活动 A-821', frameId: mainFrame });
      assert.equal(scoped.matching, 1, JSON.stringify(scoped));
      assert.equal(axReads, 1);
    } finally { entry.engine.command = method; }
    let fullLayouts = 0;
    entry.engine.command = async (name, ...args) => {
      if (name === 'DOMSnapshot.captureSnapshot') fullLayouts += 1;
      return method(name, ...args);
    };
    let paused;
    try {
      paused = await action(directed, 'click', { waitFor: { targetText: '已暂停', targetField: '活动状态', recordId: 'A-821', timeoutMs: 600 } });
    } finally { entry.engine.command = method; }
    assert.equal(paused.verified, true, JSON.stringify(paused));
    assert.equal(paused.outcome.evidence.field, '活动状态');
    assert.equal(fullLayouts, 0);
    assert.deepEqual(await page.executeJavaScript('window.mutations'), ['A-821']);

    const detail = await action(await find('查看详情', { role: 'button' }), 'click');
    assert.equal(detail.outcome.state, 'opened_detail', JSON.stringify(detail));
    assert.equal(detail.openedDetail.record, '春季活动 A-821');
    const tab = await action(await find('打开凭证', { role: 'link' }), 'click');
    assert.equal(tab.outcome.state, 'opened_window', JSON.stringify(tab));
    assert.equal(windows.get(tab.openedWindowId).profileId, entry.profileId);
    assert.equal((await dispatch('wait', { id: tab.openedWindowId, condition: { text: '春季活动 A-821 凭证' }, timeoutMs: 1500 })).verified, true);

    const filled = await action(await find('搜索活动', { role: 'searchbox' }), 'fill', { text: 'A-821' });
    assert.equal(filled.verified, true, JSON.stringify(filled));
    const search = await action(await find('搜索活动', { role: 'searchbox' }), 'press', { key: 'Enter', waitFor: { text: '搜索完成 A-821', timeoutMs: 650 } });
    assert.equal(search.verified, true, JSON.stringify(search));
    const selected = await action(await find('活动范围', { role: 'combobox' }), 'selectOption', { option: { label: '投放中' } });
    assert.equal(selected.verified, true, JSON.stringify(selected));
    assert.equal(selected.selection.value, 'live');
    const hovered = await action(await find('更多操作', { role: 'button' }), 'hover', { waitFor: { selector: '#menu', state: 'visible', timeoutMs: 600 } });
    assert.equal(hovered.verified, true, JSON.stringify(hovered));
    const dialog = await action(await find('打开说明', { role: 'button' }), 'click');
    assert.equal(dialog.blocker?.kind, 'dialog');
    const escaped = await withWindow('act', { type: 'press', key: 'Escape' });
    assert.equal(escaped.dialogClosed?.name, '操作说明', JSON.stringify(escaped));
    const drafts = await checkDrafts(dispatch, windows, url);
    return { rankedCorrect: true, falseSuccessRejected: true, wrongIdRejected: true, actualClicks: ['A-821'],
      hiddenFrameScoped: true, fullLayouts, firstReadMs: readMs, scopedRoundTripMs: paused.elapsedMs,
      scopedAxReads: axReads, openedDetail: true, openedWindow: true, followedWindowTurns: 2,
      enter: true, escape: true, nativeSelect: true, hover: true, drafts };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

module.exports = { checkFirstPass };
