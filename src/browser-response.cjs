'use strict';

const SNAPSHOT_ACTIONS = new Set(['observe', 'find', 'act', 'wait', 'batch']);
const RECEIPT_ACTIONS = new Set(['act', 'wait']);

function omitRoutineGeometry(element, keepExceptionalBounds = false) {
  let clean = element;
  if (clean.rect !== undefined && !(keepExceptionalBounds && clean.visual?.centerHit && clean.visual.centerHit !== 'target')) {
    const { rect: _rect, ...rest } = clean;
    clean = rest;
  }
  if (!clean.visual || (keepExceptionalBounds && clean.visual.centerHit !== 'target')) return clean;
  const { visual, ...semantics } = clean;
  return visual.centerHit === 'occluded' || visual.centerHit === 'no_hit'
    ? { ...semantics, visual: { centerHit: visual.centerHit } } : semantics;
}

function projectSnapshot(snapshot) {
  if (!Array.isArray(snapshot?.elements)) return snapshot;
  const elements = snapshot.elements.map(element => omitRoutineGeometry(element, true));
  const dialogs = Array.isArray(snapshot.dialogs)
    ? snapshot.dialogs.map(dialog => omitRoutineGeometry(dialog, true)) : snapshot.dialogs;
  const hasBounds = element => Boolean(element.visual?.viewportBounds);
  const visualSpace = elements.some(hasBounds) || (Array.isArray(dialogs) && dialogs.some(hasBounds))
    ? snapshot.visualSpace : undefined;
  return { ...snapshot, elements, dialogs, visualSpace };
}

function projectReceipt(receipt, receiptOnly = false, { allowExistingDialog = false } = {}) {
  if (!receipt?.snapshot) return receipt;
  const { snapshot, ...result } = receipt;
  const hasBlockingDialog = allowExistingDialog
    ? Boolean(result.diff?.addedDialogs?.length)
    : Boolean(snapshot.dialogs?.length);
  if (receiptOnly && result.ok === true && result.verified === true && !result.blocker &&
      !snapshot.ambiguous && !hasBlockingDialog && typeof snapshot.revision === 'string') {
    const { title, url, revision, source, truncated } = snapshot;
    return { ...result, page: { title, url, revision, source, truncated } };
  }
  return { ...result, snapshot: projectSnapshot(snapshot) };
}

function projectBrowserResponse(action, result, geometry, receiptOnly) {
  if (geometry === true) return result;
  if (action === 'observe' || action === 'find') return projectSnapshot(result);
  if (RECEIPT_ACTIONS.has(action)) return projectReceipt(result, receiptOnly);
  if (action === 'batch' && Array.isArray(result?.results)) {
    const lastIdx = result.results.length - 1;
    return {
      ...result,
      results: result.results.map((receipt, idx) =>
        projectReceipt(receipt, result.microBatch === true && idx < lastIdx, { allowExistingDialog: result.microBatch === true }),
      ),
    };
  }
  return result;
}

module.exports = { SNAPSHOT_ACTIONS, RECEIPT_ACTIONS, omitRoutineGeometry, projectBrowserResponse };
