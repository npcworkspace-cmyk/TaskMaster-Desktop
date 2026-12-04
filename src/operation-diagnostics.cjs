'use strict';

const { randomUUID } = require('node:crypto');

const actionTypes = new Set(['click', 'fill', 'press', 'hover', 'selectOption', 'navigate', 'back', 'reload',
  'scroll', 'setChecked', 'upload', 'uploadChooser', 'clickAt', 'hoverAt', 'drag', 'dblclick', 'rightClick', 'type', 'wheelAt', 'pasteImage']);
const inputTypes = new Set(['mouseReleased', 'keyDown', 'mouseWheel', 'text']);

function identifier(value) {
  return typeof value === 'string' && /^[a-z\d_.:-]{1,128}$/i.test(value) ? value : undefined;
}

function pageOrigin(value) {
  const url = typeof value === 'string' && URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) ? url.origin : undefined;
}

function errorLocation(error) {
  return typeof error?.stack === 'string' ?
    error.stack.match(/[/\\](?:src|tools)[/\\]([a-z\d-]+\.cjs:\d+:\d+)\)?\s*$/im)?.[1] : undefined;
}

function actionName(action, args) {
  const name = identifier(action) || 'unknown';
  const subtype = name === 'act' && actionTypes.has(args.type) ? args.type :
    name === 'surfaceInput' && inputTypes.has(args.event?.type) ? args.event.type : undefined;
  return subtype ? name + '.' + subtype : name;
}

function operationDetail(args, result) {
  const parts = [];
  const { ref, frameId, taskId, jobId } = args;
  if (identifier(ref)) parts.push('ref=' + ref);
  if (identifier(frameId)) parts.push('frame=' + frameId);
  if (identifier(taskId)) parts.push('task=' + taskId);
  if (identifier(jobId)) parts.push('job=' + jobId);
  if (identifier(args.match?.role)) parts.push('role=' + args.match.role);
  if (typeof args.checked === 'boolean') parts.push('checked=' + args.checked);
  if (Array.isArray(args.files)) parts.push('files=' + args.files.length);
  if (Array.isArray(result?.elements)) parts.push('elements=' + result.elements.length);
  if (Array.isArray(result?.rows)) parts.push('rows=' + result.rows.length);
  if (Number.isSafeInteger(result?.closed)) parts.push('closed=' + result.closed);
  if (Array.isArray(result?.skipped)) parts.push('kept=' + result.skipped.length);
  if (Number.isSafeInteger(result?.download?.bytes)) parts.push('downloadBytes=' + result.download.bytes);
  if (Array.isArray(result?.upload?.files)) {
    parts.push('uploadBytes=' + result.upload.files.reduce((sum, file) => sum + (Number.isSafeInteger(file?.bytes) ? file.bytes : 0), 0));
  }
  if (identifier(result?.blocker?.type)) parts.push('dialog=' + result.blocker.type);
  return parts.length ? parts.join(' · ') : undefined;
}

function outcome(result) {
  if (result?.blocker) return 'blocked';
  if (result?.ok === false || result === false) return 'failed';
  if (result?.verified === false) return 'unverified';
  if (result?.ready === false) return 'waiting';
  if (result?.skipped?.length || result?.failures?.length) return 'partial';
  return 'completed';
}

async function trackOperation(log, { source, action, args, client, windowDetails }, run) {
  const started = performance.now();
  const fields = { source, action: actionName(action, args), requestId: randomUUID(), agent: client?.name,
    agentId: client?.id, taskId: identifier(args.taskId), origin: pageOrigin(args.url) };
  const before = windowDetails();
  log.record({ ...before, ...fields, origin: fields.origin || before.origin, phase: 'started', status: 'started',
    detail: operationDetail(args) });
  try {
    const result = await run();
    const after = { ...before, ...windowDetails(result) };
    log.record({ ...after, ...fields, origin: fields.origin || after.origin, phase: 'finished', status: outcome(result),
      elapsedMs: Math.round(performance.now() - started), code: identifier(result?.code), detail: operationDetail(args, result) });
    return result;
  } catch (error) {
    log.record({ ...before, ...fields, origin: fields.origin || before.origin, phase: 'finished', status: 'failed',
      elapsedMs: Math.round(performance.now() - started), code: identifier(error?.code) || 'operation_failed',
      detail: [operationDetail(args), errorLocation(error)].filter(Boolean).join(' · ') });
    throw error;
  }
}

module.exports = { actionName, errorLocation, identifier, operationDetail, pageOrigin, trackOperation };
