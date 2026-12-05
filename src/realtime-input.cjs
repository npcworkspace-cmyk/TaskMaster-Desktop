'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const coordinateTypes = ['clickAt', 'hoverAt', 'drag', 'wheelAt'];
const alternatePointerTypes = ['dblclick', 'rightClick'];
const keys = {
  Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Delete: 46, Home: 36, End: 35,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  PageUp: 33, PageDown: 34,
};
const editingCommands = { A: 'SelectAll', C: 'Copy', V: 'Paste', Z: 'Undo' };
const shortcuts = ['Ctrl', 'Meta'].flatMap(modifier => Object.keys(editingCommands).map(letter => modifier + '+' + letter));
const pressKeys = [...Object.keys(keys), 'Shift+Tab', ...shortcuts];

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
  if (Object.hasOwn(keys, key)) return { key, code: key, windowsVirtualKeyCode: keys[key] };
  if (key === 'Shift+Tab') return { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 };
  const [modifier, letter] = key.split('+');
  if (!shortcuts.includes(key)) return undefined;
  return { key: letter.toLowerCase(), code: 'Key' + letter, windowsVirtualKeyCode: letter.charCodeAt(0),
    modifiers: modifier === 'Meta' ? 4 : 2, commands: [editingCommands[letter]] };
}

async function sendPointer(command, type, start, { to, onDispatch, beforeRepeat } = {}) {
  const button = type === 'rightClick' ? 'right' : 'left';
  const buttons = button === 'right' ? 2 : 1;
  const mouse = (event, point, properties) => command('Input.dispatchMouseEvent', { type: event, ...point, ...properties });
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

module.exports = { alternatePointerTypes, coordinateTypes, keyInput, pressKeys, scrollChain, sendPointer, usesCoordinates, validGesture };
