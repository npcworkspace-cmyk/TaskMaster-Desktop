'use strict';

(() => {
  const hud = window.taskMasterHud;
  const $ = id => document.getElementById(id);
  let expanded = false;
  let flashTimer = null;
  let state = { profileName: '', recording: false, steps: 0, humanLock: false, macros: [] };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function render() {
    $('pillView').hidden = expanded;
    $('panelView').hidden = !expanded;
    $('pillView').className = 'pill' + (state.recording ? ' is-recording' : state.humanLock ? ' is-locked' : '');
    $('pillLabel').textContent = state.recording
      ? `录制中 · ${state.steps}步`
      : state.humanLock ? '已人工锁定' : '宏助手';
    $('pillStopBtn').hidden = !state.recording;

    $('panelTitle').textContent = state.profileName || '窗口宏助手';
    $('recBtn').hidden = state.recording;
    $('stopBtn').hidden = !state.recording;
    $('saveNameWrap').hidden = !state.recording;
    $('lockBtn').textContent = state.humanLock ? '🔓 解除锁定' : '🔒 人工锁';
    $('lockBtn').className = 'btn' + (state.humanLock ? ' btn-lock-on' : '');

    const list = $('macroList');
    if (!state.macros?.length) {
      list.innerHTML = '<div class="muted">当前站点暂无已录宏</div>';
    } else {
      list.innerHTML = state.macros.map(m => {
        const safeName = escapeHtml(m.name);
        const safeId = escapeHtml(m.id);
        const count = Number.isFinite(Number(m.stepsCount)) ? Number(m.stepsCount) : 0;
        return `<div class="macro-item"><span class="macro-name" title="${safeName}">${safeName} (${count}步)</span><button class="play-btn" data-play="${safeId}" type="button">回放</button></div>`;
      }).join('');
    }
  }

  function flash(msg) {
    const el = $('statusMsg');
    el.textContent = String(msg || '');
    el.hidden = !msg;
    clearTimeout(flashTimer);
    if (msg) {
      flashTimer = setTimeout(() => { el.hidden = true; }, 2600);
    }
  }

  function toggleExpand(next) {
    expanded = Boolean(next);
    hud.setExpanded(expanded);
    render();
  }

  $('pillView').addEventListener('click', e => {
    if (e.target === $('pillStopBtn')) return;
    toggleExpand(true);
  });
  $('pillStopBtn').addEventListener('click', e => {
    e.stopPropagation();
    toggleExpand(true);
    $('macroNameInput').focus();
  });
  $('collapseBtn').addEventListener('click', () => toggleExpand(false));
  $('closeHudBtn').addEventListener('click', () => hud.action('closeHud'));

  $('recBtn').addEventListener('click', async () => {
    const r = await hud.action('startRecording');
    if (r?.error) flash(r.error);
    else toggleExpand(false);
  });
  async function doStop() {
    const name = $('macroNameInput').value.trim();
    const r = await hud.action('stopRecording', { name: name || undefined });
    $('macroNameInput').value = '';
    if (r?.error) flash(r.error);
    else flash(r?.saved ? '已保存宏' : (r?.message || '已停止'));
  }
  $('stopBtn').addEventListener('click', () => void doStop());
  $('macroNameInput').addEventListener('keydown', e => { if (e.key === 'Enter') void doStop(); });
  $('lockBtn').addEventListener('click', async () => {
    const r = await hud.action('toggleLock');
    if (r?.error) flash(r.error);
  });
  $('macroList').addEventListener('click', async e => {
    const btn = e.target.closest('[data-play]');
    if (!btn) return;
    const r = await hud.action('replayMacro', { id: btn.dataset.play });
    if (r?.error) flash(r.error);
    else flash(`回放完成 ${r?.completed ?? 0}/${r?.total ?? 0}`);
  });

  hud.onState(next => { state = next || state; render(); });
  hud.action('getState').then(next => { if (next) { state = next; render(); } });
})();
