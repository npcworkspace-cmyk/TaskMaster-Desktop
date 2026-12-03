'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');

const page = `<!doctype html><meta charset="utf-8"><title>活动列表验收</title>
<style>table{border-spacing:10px}td,th{min-width:115px}button{min-width:70px;min-height:30px}</style>
<p id="notice" role="status">系统通知等待更新</p>
<table><tbody>
<tr id="target" aria-label="春季活动 A-821"><th scope="row" id="entity">春季活动 A-821</th>
<td id="activity-state" role="status">投放中</td><td><button id="pause">暂停</button></td></tr>
<tr aria-label="秋季活动 A-829"><th scope="row">秋季活动 A-829</th>
<td>投放中</td><td><button id="decoy">暂停</button></td></tr>
</tbody></table><dialog id="check" aria-label="确认暂停春季活动 A-821">
<p>请核对活动后确认</p><button id="confirm">确认暂停</button></dialog>
<script>
const recordClick = (event) => {
  if (!event.isTrusted) return false;
  const button = event.currentTarget;
  button.dataset.count = String(Number(button.dataset.count || 0) + 1);
  return true;
};
document.querySelector('#decoy').onclick = recordClick;
const setPaused = () => { document.querySelector('#activity-state').textContent = '已暂停'; };
document.querySelector('#confirm').onclick = event => {
  if (!recordClick(event)) return;
  document.querySelector('#check').close();
  setTimeout(setPaused, 110);
};
document.querySelector('#pause').onclick = event => {
  if (!recordClick(event)) return;
  if (location.pathname === '/wrong') {
    document.querySelector('#notice').textContent = '另一个活动已暂停';
  } else if (location.pathname === '/modal' || location.pathname === '/deepseek') {
    document.querySelector('#check').showModal();
  } else {
    setTimeout(setPaused, 120);
  }
};
</script>`;

async function checkRealtimeOutcomes({ dispatch, windows, shellRequest }) {
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(page);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const open = kind => dispatch('open', { url: `http://127.0.0.1:${port}/${kind}`,
      newProfile: `实时结果验收 · ${kind}` });
    const find = id => dispatch('find', { id, query: '暂停', role: 'button', context: '春季活动 A-821', exact: true, focused: true });
    const targetState = { targetText: '已暂停', timeoutMs: 600 };
    const click = (id, read, waitFor, operationId) => dispatch('act', {
      id, type: 'click', ref: read.elements[0].ref, revision: read.revision, waitFor, operationId,
    });

    const wrong = await open('wrong');
    const wrongOutcome = await click(wrong.id, await find(wrong.id), { text: '活动已暂停', timeoutMs: 180 }, 'actual-wrong-status');
    assert.equal(wrongOutcome.outcome.state, 'unknown', JSON.stringify(wrongOutcome));
    assert.equal(wrongOutcome.verified, false);
    assert.deepEqual(wrongOutcome.outcome.after, ['春季活动 A-821', '投放中']);

    const correct = await open('correct');
    const live = windows.get(correct.id);
    const browser = live.view.webContents;
    const read = await find(correct.id);
    assert.equal(read.focused, true, JSON.stringify(read));
    await browser.executeJavaScript("document.querySelector('#notice').textContent = '系统通知已更新'");
    const originalCommand = live.engine.command.bind(live.engine);
    let fullLayouts = 0;
    live.engine.command = async (name, ...args) => {
      if (name === 'DOMSnapshot.captureSnapshot') fullLayouts += 1;
      return originalCommand(name, ...args);
    };
    let result;
    try {
      result = await click(correct.id, read, targetState, 'actual-right-status');
    } finally {
      live.engine.command = originalCommand;
    }
    assert.equal(result.verified, true, JSON.stringify(result));
    assert.equal(result.outcome.scopedPreflight, true);
    assert.deepEqual(result.outcome.evidence, { record: '春季活动 A-821', source: 'target_row', text: '已暂停' });
    assert.equal(fullLayouts, 0, 'target action does not read whole-page layout before or after input');
    const replay = await click(correct.id, read, targetState, 'actual-right-status');
    assert.equal(replay.replayed, true);
    const satisfied = await click(correct.id, await find(correct.id), targetState, 'actual-already-paused');
    assert.equal(satisfied.outcome.state, 'already_satisfied');
    assert.equal(satisfied.outcome.dispatched, false);
    assert.equal(await browser.executeJavaScript("document.querySelector('#pause').dataset.count"), '1');
    await assert.rejects(dispatch('batch', { id: correct.id, steps: [{ type: 'reload' }, { type: 'reload' }] }), /每次执行一个动作/);

    const changed = await open('changed');
    const changedRead = await find(changed.id);
    const changedPage = windows.get(changed.id).view.webContents;
    await changedPage.executeJavaScript(`
      document.querySelector('#target').setAttribute('aria-label','冬季活动 A-844');
      document.querySelector('#entity').textContent = '冬季活动 A-844';`);
    const stale = await click(changed.id, changedRead, targetState, 'actual-virtual-row');
    assert.equal(stale.code, 'stale_ref');
    assert.equal(await changedPage.executeJavaScript("document.querySelector('#pause').dataset.count"), undefined);

    const modal = await open('modal');
    const waiting = await click(modal.id, await find(modal.id), targetState, 'actual-needs-confirmation');
    assert.equal(waiting.verified, false);
    assert.equal(waiting.outcome.state, 'awaiting_confirmation', JSON.stringify(waiting));
    let deepSeek;
    if (process.env.TASKMASTER_SMOKE_DEEPSEEK === '1') {
      const key = process.env.DEEPSEEK_API_KEY;
      assert.ok(key, 'Set a DeepSeek test key in the environment.');
      const target = await open('deepseek');
      try {
        await shellRequest('saveSettings', { endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-flash', key });
        const result = await shellRequest('agent', { id: target.id,
          task: '只暂停春季活动 A-821。如果出现该活动的确认弹窗，请确认。核对目标行已暂停再报告，别动秋季活动。' });
        const actual = await windows.get(target.id).view.webContents.executeJavaScript(`[
          document.querySelector('#pause').dataset.count || '0', document.querySelector('#confirm').dataset.count || '0',
          document.querySelector('#decoy').dataset.count || '0', document.querySelector('#activity-state').textContent,
        ]`);
        assert.equal(result.ok, true, JSON.stringify({ ...result, actual }));
        assert.deepEqual(actual, ['1', '1', '0', '已暂停']);
        deepSeek = { correct: true, clicks: ['pause', 'confirm'], ...result.performance };
      } finally {
        await shellRequest('saveSettings', { endpoint: '', model: '' });
      }
    }
    return { wrongStatusRejected: true, oneTrustedClick: true, staleRowRejected: true, modalOutcome: true,
      unrelatedUpdateTolerated: true, fullLayouts, scopedRoundTripMs: result.elapsedMs, ...(deepSeek ? { deepSeek } : {}) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

module.exports = { checkRealtimeOutcomes };
