'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const coordinateTypes = ['clickAt', 'hoverAt', 'drag', 'wheelAt'];
const alternatePointerTypes = ['dblclick', 'rightClick'];
const keys = {
  Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Home: 36, End: 35, Space: 32,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  PageUp: 33, PageDown: 34, F2: 113, F5: 116,
};
const editingCommands = { A: 'SelectAll', C: 'Copy', V: 'Paste', X: 'Cut', Z: 'Undo' };
const extraComboKeys = { Enter: 13, K: 75, F: 70 };
const shortcuts = [
  ...['Ctrl', 'Meta'].flatMap(modifier => Object.keys(editingCommands).map(letter => modifier + '+' + letter)),
  'Ctrl+Shift+Z', 'Meta+Shift+Z', 'Ctrl+Enter', 'Meta+Enter', 'Ctrl+K', 'Meta+K', 'Ctrl+F', 'Meta+F',
];
const pressKeys = [...Object.keys(keys), 'Shift+Tab', ...shortcuts];

function modifierMask(modifiers) {
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const m of modifiers) {
    if (m === 'Alt') mask |= 1;
    else if (m === 'Control' || m === 'Ctrl') mask |= 2;
    else if (m === 'Meta') mask |= 4;
    else if (m === 'Shift') mask |= 8;
  }
  return mask;
}

function usesCoordinates({ type, captureId, point, to }) {
  return coordinateTypes.includes(type) || (alternatePointerTypes.includes(type) &&
    (captureId !== undefined || point !== undefined || to !== undefined));
}

function imagePoint(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && ['x', 'y'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0);
}

function validGesture(args) {
  return typeof args.captureId === 'string' && /^[a-f\d-]{36}$/i.test(args.captureId) &&
    args.ref === undefined && args.match === undefined && args.frameId === undefined && imagePoint(args.point) &&
    (args.type === 'drag' ? imagePoint(args.to) : args.to === undefined) &&
    (args.type === 'wheelAt' ? validWheel(args) : args.deltaX === undefined && args.deltaY === undefined);
}

function validWheel({ deltaX = 0, deltaY = 0 }) {
  return [deltaX, deltaY].every(value => Number.isFinite(value) && Math.abs(value) <= 4000) && Boolean(deltaX || deltaY);
}

function scrollChain({ x, y }) {
  let target = document.elementFromPoint(x, y);
  while (target?.shadowRoot) {
    const inside = target.shadowRoot.elementFromPoint(x, y);
    if (!inside || inside === target) break;
    target = inside;
  }
  const positions = [[window.scrollX, window.scrollY]];
  for (let depth = 0; target && depth < 32; depth += 1) {
    if (target.scrollHeight > target.clientHeight || target.scrollWidth > target.clientWidth) {
      positions.push([target.scrollLeft, target.scrollTop]);
    }
    target = target.assignedSlot || target.parentElement || target.getRootNode().host;
  }
  return positions;
}
function keyInput(key) {
  if (Object.hasOwn(keys, key)) {
    return key === 'Space'
      ? { key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 }
      : { key, code: key, windowsVirtualKeyCode: keys[key] };
  }
  if (key === 'Shift+Tab') return { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 };
  if (key === 'Ctrl+Shift+Z' || key === 'Meta+Shift+Z') {
    const primary = key.startsWith('Meta') ? 4 : 2;
    return { key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: primary | 8, commands: ['Redo'] };
  }
  const [modifier, letter] = key.split('+');
  if (!shortcuts.includes(key)) return undefined;
  const modBit = modifier === 'Meta' ? 4 : 2;
  if (Object.hasOwn(editingCommands, letter)) {
    return { key: letter.toLowerCase(), code: 'Key' + letter, windowsVirtualKeyCode: letter.charCodeAt(0),
      modifiers: modBit, commands: [editingCommands[letter]] };
  }
  if (Object.hasOwn(extraComboKeys, letter)) {
    const code = letter === 'Enter' ? 'Enter' : 'Key' + letter;
    return { key: letter === 'Enter' ? 'Enter' : letter.toLowerCase(), code, windowsVirtualKeyCode: extraComboKeys[letter], modifiers: modBit };
  }
  return undefined;
}

async function sendPointer(command, type, start, { to, modifiers = 0, onDispatch, beforeRepeat } = {}) {
  const button = type === 'rightClick' ? 'right' : 'left';
  const buttons = button === 'right' ? 2 : 1;
  const modProp = modifiers ? { modifiers } : {};
  const mouse = (event, point, properties) => command('Input.dispatchMouseEvent', { type: event, ...point, ...modProp, ...properties });
  onDispatch?.();
  if (type === 'hover' || type === 'hoverAt') return mouse('mouseMoved', start);
  if (type === 'drag') {
    await mouse('mouseMoved', start);
    let release = start;
    await mouse('mousePressed', start, { button, buttons, clickCount: 1 });
    await delay(18);
    try {
      const steps = 10;
      for (let i = 1; i <= steps; i++) {
        // Ease-in-out cubic curve for smooth human-like drag that never drops HTML5 DnD / sliders (#12).
        const t = i / steps;
        const ease = t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
        release = { x: start.x + (to.x - start.x) * ease, y: start.y + (to.y - start.y) * ease };
        await mouse('mouseMoved', release, { button, buttons });
        await delay(10);
      }
      await delay(18);
    } finally {
      await mouse('mouseReleased', release, { button, buttons: 0, clickCount: 1 });
    }
    return;
  }
  const clicks = type === 'dblclick' ? 2 : 1;
  for (let clickCount = 1; clickCount <= clicks; clickCount++) {
    if (clickCount === 2) await beforeRepeat?.();
    await mouse('mousePressed', start, { button, buttons, clickCount });
    await mouse('mouseReleased', start, { button, buttons: 0, clickCount });
  }
}

module.exports = { alternatePointerTypes, coordinateTypes, keyInput, modifierMask, pressKeys, scrollChain, sendPointer, usesCoordinates, validGesture };
