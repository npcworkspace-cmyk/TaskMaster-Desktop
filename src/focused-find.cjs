'use strict';

const { createHash } = require('node:crypto');

function hasViewport(viewport) {
  return Number.isFinite(viewport?.clientWidth) && viewport.clientWidth > 0 &&
    Number.isFinite(viewport.clientHeight) && viewport.clientHeight > 0;
}

function canFocus(current) {
  const { elements, frameId, framesById, truncated, viewport } = current;
  const frame = framesById.get(frameId);
  return !truncated && framesById.size === 1 && Boolean(frame && !frame.parentId && !frame.sessionId) &&
    hasViewport(viewport) && viewport.scale === 1 && viewport.offsetX === 0 && viewport.offsetY === 0 &&
    !elements.some(({ data }) => (data.role === 'dialog' || data.role === 'alertdialog') && data.inView !== false);
}

function quadInView(quad, viewport) {
  if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) return null;
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  const twiceArea = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0) +
    (x2 - x0) * (y3 - y0) - (x3 - x0) * (y2 - y0);
  if (!Number.isFinite(twiceArea) || twiceArea === 0) return null;

  // The existing snapshot ranks by bounds intersection, independently of hit-testing.
  return Math.max(x0, x1, x2, x3) > 0 && Math.min(x0, x1, x2, x3) < viewport.clientWidth &&
    Math.max(y0, y1, y2, y3) > 0 && Math.min(y0, y1, y2, y3) < viewport.clientHeight;
}

async function measureFocusedCandidates(candidates, viewport, command) {
  if (!candidates.length || candidates.length > 8 || !hasViewport(viewport) || candidates.some(({ entry }) =>
    (entry.data.role !== 'button' && entry.data.role !== 'link') || entry.sessionId ||
    !Number.isInteger(entry.backendId) || entry.backendId < 1)) return false;

  const measured = await Promise.allSettled(candidates.map(async ({ entry }) => {
    const result = await command('DOM.getContentQuads', { backendNodeId: entry.backendId });
    if (!Array.isArray(result?.quads) || !result.quads.length) return null;
    const fragments = result.quads.map(quad => quadInView(quad, viewport));
    return fragments.includes(null) ? null : fragments.includes(true);
  }));
  if (measured.some(result => result.status === 'rejected' || result.value === null)) return false;

  for (const [index, { entry }] of candidates.entries()) entry.data.inView = measured[index].value;
  return true;
}

function focusSignature(current, candidates) {
  const entries = candidates.map(({ entry }) => [entry.data.ref, entry.backendId, entry.document, entry.data]);
  const serialized = JSON.stringify([current.key, current.url, entries], (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(serialized).digest('hex');
}

module.exports = { canFocus, measureFocusedCandidates, focusSignature };
