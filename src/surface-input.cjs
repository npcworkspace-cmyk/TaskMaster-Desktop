'use strict';

const pointerTypes = new Set(['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseWheel']);
const pointerButtons = new Set(['none', 'left', 'middle', 'right', 'back', 'forward']);
const bounded = (value, min, max, fallback = min) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

async function forwardSurfaceInput(engine, bounds, input) {
  if (!input || typeof input !== 'object') return false;
  const { type } = input;
  const modifiers = Math.floor(bounded(input.modifiers, 0, 15));
  if (pointerTypes.has(type)) {
    if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || bounds.width < 1 || bounds.height < 1) return false;
    const x = bounded(input.x, 0, bounds.width - 1);
    const y = bounded(input.y, 0, bounds.height - 1);
    const button = pointerButtons.has(input.button) ? input.button : 'none';
    const buttons = Math.floor(bounded(input.buttons, 0, 31));
    const clickCount = Math.floor(bounded(input.clickCount, 0, 3));
    const deltaX = bounded(input.deltaX, -1200, 1200, 0);
    const deltaY = bounded(input.deltaY, -1200, 1200, 0);
    await engine.command('Input.dispatchMouseEvent', { type, x, y, button, buttons, modifiers, clickCount,
      ...(type === 'mouseWheel' ? { deltaX, deltaY } : {}) });
  } else if (type === 'keyDown' || type === 'keyUp') {
    const key = typeof input.key === 'string' ? input.key.slice(0, 32) : '';
    const code = typeof input.code === 'string' ? input.code.slice(0, 32) : '';
    const windowsVirtualKeyCode = Math.floor(bounded(input.keyCode, 0, 255));
    const text = type === 'keyDown' && [...key].length === 1 && !(modifiers & 7) ? key : undefined;
    await engine.command('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers,
      autoRepeat: input.repeat === true, ...(text ? { text, unmodifiedText: text } : {}) });
  } else if (type === 'text' && typeof input.text === 'string' && input.text) {
    await engine.command('Input.insertText', { text: input.text.slice(0, 16384) });
  } else return false;
  return true;
}

module.exports = { forwardSurfaceInput };
