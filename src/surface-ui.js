'use strict';

(() => {
  const panel = document.getElementById('browserPanel');
  const frame = document.createElement('img');
  frame.alt = '当前网页';
  frame.className = 'surface-frame';
  frame.draggable = false;
  frame.hidden = true;
  panel.append(frame);
  let current = null;
  let pendingMove;
  let moveScheduled = false;
  const names = ['left', 'middle', 'right', 'back', 'forward'];
  const modifiers = e => Number(e.altKey) + 2 * Number(e.ctrlKey) + 4 * Number(e.metaKey) + 8 * Number(e.shiftKey);
  const send = (entry, event) => {
    if (current === null || entry?.id !== current.id) return;
    window.taskMaster.request('surfaceInput', { id: entry.id, event }).catch(() => {});
  };
  function pointer(event, type) {
    if (!event.isTrusted || !current) return;
    const rect = panel.getBoundingClientRect();
    const message = { type, x: event.clientX - rect.x, y: event.clientY - rect.y,
      modifiers: modifiers(event), button: names[event.button] || 'none', buttons: event.buttons, clickCount: event.detail };
    if (type === 'mouseMoved') {
      pendingMove = { entry: current, event: message };
      if (!moveScheduled) {
        moveScheduled = true;
        requestAnimationFrame(() => {
          moveScheduled = false;
          if (pendingMove) send(pendingMove.entry, pendingMove.event);
          pendingMove = undefined;
        });
      }
      return;
    }
    if (type === 'mousePressed') panel.focus({ preventScroll: true });
    if (type === 'mouseWheel') {
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      message.deltaX = event.deltaX * scale;
      message.deltaY = event.deltaY * scale;
    }
    event.preventDefault();
    send(current, message);
  }
  panel.addEventListener('mousemove', event => pointer(event, 'mouseMoved'));
  panel.addEventListener('mousedown', event => pointer(event, 'mousePressed'));
  panel.addEventListener('mouseup', event => pointer(event, 'mouseReleased'));
  panel.addEventListener('wheel', event => pointer(event, 'mouseWheel'), { passive: false });
  panel.addEventListener('contextmenu', event => { if (current) event.preventDefault(); });
  for (const [name, type] of [['keydown', 'keyDown'], ['keyup', 'keyUp']]) {
    panel.addEventListener(name, event => {
      if (!event.isTrusted || !current || event.key === 'F6') return;
      event.preventDefault();
      send(current, { type, key: event.key, code: event.code, keyCode: event.keyCode,
        modifiers: modifiers(event), repeat: event.repeat });
    });
  }
  panel.addEventListener('paste', event => {
    if (!event.isTrusted || !current) return;
    event.preventDefault();
    send(current, { type: 'text', text: event.clipboardData?.getData('text/plain') });
  });
  window.taskMaster.subscribe(({ topic, data }) => {
    if (topic !== 'surfaceFrame' || data?.id !== current?.id || !/^data:image\/jpeg;base64,/.test(data.image)) return;
    frame.src = data.image;
    frame.hidden = false;
  });
  window.surfaceUI = {
    select(entry) {
      if (entry?.id !== current?.id) {
        frame.removeAttribute('src');
        frame.hidden = true;
        pendingMove = undefined;
      }
      current = entry?.offscreen ? entry : null;
      if (current) panel.dataset.surface = 'offscreen';
      else delete panel.dataset.surface;
      panel.tabIndex = current ? 0 : -1;
    }
  };
})();
