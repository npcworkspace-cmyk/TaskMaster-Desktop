'use strict';

const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { SNAPSHOT_ACTIONS, RECEIPT_ACTIONS, projectBrowserResponse } = require('./browser-response.cjs');
const { MAX_UPLOAD_FILES, validUploadPaths } = require('./file-upload.cjs');
const { coordinateTypes, usesCoordinates, validGesture } = require('./realtime-input.cjs');
const { currentFocusActions, optionalFocusActions, validFocusInput } = require('./focus-input.cjs');
const { MAX_FORM_STEPS, validFormBatch, validateFormBatchError } = require('./form-batch.cjs');
const { MAX_READ: MAX_PAGE_ERRORS_READ } = require('./page-errors.cjs');
const { MAX_IMAGE_SIDE, validViewportOptions } = require('./visual.cjs');
const { validVerificationWatch } = require('./verification-watch.cjs');

const HOST = '127.0.0.1';
const ROUTE = '/command';
const HEALTH = '/health';
const MAX_REQUEST = 128 * 1024;
const MAX_RESPONSE = 768 * 1024;
const CLICK_MATCH_ROLES = ['button', 'link', 'disclosuretriangle'];
const PROFILE_VALUE_LIMIT = 80;
const COLLECTION_REASON_LIMIT = 400;
const AGENT_NAME_LIMIT = 64;
const ACTIONS = new Set(['list', 'profiles', 'updateProfile', 'credentials', 'siteSkills', 'open', 'close', 'finishTask', 'disconnectTaskSession', 'service', 'requestCollection', 'waitCollection',
  'observe', 'find', 'wait', 'capture', 'setViewport', 'extract', 'feed', 'pageErrors', 'act', 'batch', 'status', 'requestVerification', 'waitHandoff', 'resumeVerification',
  'crawl', 'fanout', 'crawlRows', 'jobs', 'waitJob', 'jobResult', 'submitJob', 'resumeJob', 'stopJob', 'cancelJob', 'scriptVersions', 'rerunScript', 'diagnostic']);

function defaultEndpointFile(env = process.env) {
  if (env.TASKMASTER_ENDPOINT_FILE) return path.resolve(env.TASKMASTER_ENDPOINT_FILE);
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support') :
    env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'TaskMaster Desktop', 'endpoint.json');
}

function reply(response, status, data) {
  let body = JSON.stringify(data);
  let bytes = Buffer.byteLength(body);
  if (bytes > MAX_RESPONSE) {
    status = 413;
    body = JSON.stringify({ code: 'response_limit', error: 'Result exceeds the response limit; narrow the scope or reduce the limit' });
    bytes = Buffer.byteLength(body);
  }
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function authorized(header, expected) {
  const actual = Buffer.from(header || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function nonemptyText(value) {
  return typeof value === 'string' && Boolean(value.trim());
}

function agentName(value) {
  if (typeof value !== 'string') return '';
  const clean = value.normalize('NFKC')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)[^\s]+/gi, '')
    .replace(/\b(?:sk[-_]|pk[-_]|ghp_|github_pat_|xox[a-z]-)[\w-]{10,}/gi, '')
    .replace(/[^\p{L}\p{N}\p{M}\s_.():·—–-]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  return Array.from(clean).slice(0, AGENT_NAME_LIMIT).join('');
}

function headerClient(headers) {
  const id = headers['x-taskmaster-agent-id'];
  const label = headers['x-taskmaster-agent-name'];
  if (typeof id !== 'string' || !/^[a-z\d_-]{1,80}$/i.test(id) ||
      typeof label !== 'string' || label.length > AGENT_NAME_LIMIT * 12) return null;
  try {
    const name = agentName(decodeURIComponent(label));
    return name ? { id, name } : null;
  } catch {
    return null;
  }
}

function activityWindow(value) {
  return typeof value === 'string' && /^[a-z\d_-]{1,128}$/i.test(value) ? value : undefined;
}

function failedOutcome(result) {
  return result?.ok === false || result?.verified === false;
}

function optionalText(value, max) {
  return value === undefined || (nonemptyText(value) && value.length <= max);
}

function validTaskId(value) {
  return value === undefined || (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value));
}

function validateServiceAction(action, args) {
  if (action === 'diagnostic' && (Object.keys(args).some(key => !['id', 'image'].includes(key)) ||
      typeof args.id !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(args.id) ||
      (args.image !== undefined && typeof args.image !== 'boolean'))) {
    return 'Provide the diagnostic ID and an optional image boolean';
  }
  if (action === 'pageErrors' && (Object.keys(args).some(key => !['id', 'mode', 'after', 'limit'].includes(key)) ||
      !nonemptyText(args.id) || args.id.length > 128 || !['start', 'read', 'stop'].includes(args.mode) ||
      (args.mode !== 'read' && (args.after !== undefined || args.limit !== undefined)) ||
      (args.after !== undefined && (!Number.isSafeInteger(args.after) || args.after < 0)) ||
      (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > MAX_PAGE_ERRORS_READ)))) {
    return 'Provide a tab ID and start, read or stop. Only read accepts after and limit.';
  }
  if (action === 'setViewport' && (Object.keys(args).some(key => !['id', 'width', 'height', 'reset'].includes(key)) ||
      !nonemptyText(args.id) || args.id.length > 128 || !validViewportOptions(args))) {
    return 'Provide a tab ID and a bounded width and height or reset: true.';
  }
  if (action === 'capture' && ((args.fullPage !== undefined && typeof args.fullPage !== 'boolean') ||
      (args.annotate !== undefined && typeof args.annotate !== 'boolean') ||
      (args.fullPage && (args.ref !== undefined || args.rect !== undefined || args.annotate === true)) ||
      (!args.fullPage && typeof args.maxHeight === 'number' && args.maxHeight > MAX_IMAGE_SIDE))) {
    return 'A full-page capture is exclusive with ref, rect and annotate. Heights over 1280 pixels require fullPage.';
  }
  if (action === 'fanout') {
    const isBg = args.background === true;
    const hasProfiles = Array.isArray(args.profiles);
    const hasTargets = Array.isArray(args.targets);
    const hasGroup = nonemptyText(args.group);
    const hasUrls = Array.isArray(args.urls);
    const modeCount = [hasProfiles, hasTargets, hasGroup, hasUrls].filter(Boolean).length;
    if (modeCount !== 1) {
      return 'fanout requires exactly one of: (id + urls), (profiles + url), (group + url), or (targets:[{profile,url}]).';
    }
    const maxProf = isBg ? 500 : 100;
    const maxUrl = isBg ? 2000 : 50;
    if (hasProfiles) {
      if (!args.profiles.length || args.profiles.length > maxProf ||
          args.profiles.some(p => !nonemptyText(p) || p.length > PROFILE_VALUE_LIMIT) ||
          !nonemptyText(args.url) || args.url.length > 4096) {
        return `Multi-profile fanout requires 1–${maxProf} profile names/IDs and one HTTP(S) url.`;
      }
    } else if (hasTargets) {
      if (!args.targets.length || args.targets.length > maxProf ||
          args.targets.some(t => !t || typeof t !== 'object' || !nonemptyText(t.profile) || t.profile.length > PROFILE_VALUE_LIMIT || !nonemptyText(t.url) || t.url.length > 4096)) {
        return `targets fanout requires 1–${maxProf} { profile, url } pairs.`;
      }
    } else if (hasGroup) {
      if (args.group.length > 100 || !nonemptyText(args.url) || args.url.length > 4096 ||
          (args.provider !== undefined && !['all', 'chrome', 'bitbrowser'].includes(args.provider))) {
        return 'Group fanout requires group (<=100 chars), one HTTP(S) url, and optional provider (all|chrome|bitbrowser).';
      }
    } else if (!nonemptyText(args.id) || args.id.length > 128 || !args.urls.length || args.urls.length > maxUrl) {
      return `URL fanout requires a window id and 1–${maxUrl} urls.`;
    }
    if (args.background !== undefined && typeof args.background !== 'boolean') return 'fanout background must be boolean.';
    if (args.saveToFile !== undefined && typeof args.saveToFile !== 'boolean') return 'fanout saveToFile must be boolean.';
    if (args.fastLoad !== undefined && typeof args.fastLoad !== 'boolean') return 'fanout fastLoad must be boolean.';
    if (args.resourcePolicy !== undefined && !['turbo', 'media', 'none'].includes(args.resourcePolicy)) {
      return 'fanout resourcePolicy must be turbo, media, or none.';
    }
    if (args.retries !== undefined && (!Number.isSafeInteger(args.retries) || args.retries < 0 || args.retries > 3)) {
      return 'fanout retries must be an integer from 0 to 3.';
    }
    if (args.scrollSteps !== undefined && (!Number.isSafeInteger(args.scrollSteps) || args.scrollSteps < 0 || args.scrollSteps > 20)) {
      return 'fanout scrollSteps must be an integer from 0 to 20.';
    }
    if (args.scrollDelayMs !== undefined && (!Number.isSafeInteger(args.scrollDelayMs) || args.scrollDelayMs < 100 || args.scrollDelayMs > 2000)) {
      return 'fanout scrollDelayMs must be an integer from 100 to 2000.';
    }
    if (args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 1000 || args.timeoutMs > 60_000)) {
      return 'fanout timeoutMs must be an integer from 1000 to 60000.';
    }
    if (args.maxChars !== undefined && (!Number.isSafeInteger(args.maxChars) || args.maxChars < 200 || args.maxChars > 65536)) {
      return 'fanout maxChars must be an integer from 200 to 65536.';
    }
  }
  if (action === 'profiles') {
    const allowed = ['profile', 'detail', 'includeSecrets', 'group', 'provider', 'search', 'openOnly', 'refresh', 'includeNotes', 'limit', 'offset'];
    if (Object.keys(args).some(key => !allowed.includes(key)) ||
        (args.profile !== undefined && (!nonemptyText(args.profile) || args.profile.length > PROFILE_VALUE_LIMIT)) ||
        (args.detail !== undefined && typeof args.detail !== 'boolean') ||
        (args.includeSecrets !== undefined && typeof args.includeSecrets !== 'boolean') ||
        (args.group !== undefined && (typeof args.group !== 'string' || args.group.length > 100)) ||
        (args.provider !== undefined && !['all', 'chrome', 'bitbrowser'].includes(args.provider)) ||
        (args.search !== undefined && (typeof args.search !== 'string' || args.search.length > 120)) ||
        (args.openOnly !== undefined && typeof args.openOnly !== 'boolean') ||
        (args.refresh !== undefined && typeof args.refresh !== 'boolean') ||
        (args.includeNotes !== undefined && typeof args.includeNotes !== 'boolean') ||
        (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 500)) ||
        (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0 || args.offset > 10000))) {
      return 'profiles accepts optional profile, detail, includeSecrets, group, provider, search, openOnly, refresh, includeNotes, limit (1–500) and offset.';
    }
  }
  if (action === 'credentials') {
    const allowed = [
      'action', 'profile', 'id', 'frameId', 'credentialId', 'origin', 'platform', 'username', 'password',
      'totpSecret', 'email', 'phone', 'recoveryNotes', 'includeSecrets', 'syncToProvider',
      'usernameRef', 'passwordRef', 'totpRef', 'mode',
    ];
    const op = args.action;
    if (Object.keys(args).some(key => !allowed.includes(key)) ||
        !['list', 'get', 'save', 'delete', 'fill', 'totp'].includes(op) ||
        (args.profile !== undefined && (!nonemptyText(args.profile) || args.profile.length > PROFILE_VALUE_LIMIT)) ||
        (args.id !== undefined && (!nonemptyText(args.id) || args.id.length > 128)) ||
        (args.frameId !== undefined && (!nonemptyText(args.frameId) || args.frameId.length > 128)) ||
        (args.credentialId !== undefined && (!nonemptyText(args.credentialId) || args.credentialId.length > 128)) ||
        (args.origin !== undefined && (typeof args.origin !== 'string' || args.origin.length > 400)) ||
        (args.platform !== undefined && (typeof args.platform !== 'string' || args.platform.length > 120)) ||
        (args.username !== undefined && (typeof args.username !== 'string' || args.username.length > 200)) ||
        (args.password !== undefined && (typeof args.password !== 'string' || args.password.length > 512)) ||
        (args.totpSecret !== undefined && (typeof args.totpSecret !== 'string' || args.totpSecret.length > 512)) ||
        (args.email !== undefined && (typeof args.email !== 'string' || args.email.length > 200)) ||
        (args.phone !== undefined && (typeof args.phone !== 'string' || args.phone.length > 64)) ||
        (args.recoveryNotes !== undefined && (typeof args.recoveryNotes !== 'string' || args.recoveryNotes.length > 500)) ||
        (args.includeSecrets !== undefined && typeof args.includeSecrets !== 'boolean') ||
        (args.syncToProvider !== undefined && typeof args.syncToProvider !== 'boolean') ||
        (args.usernameRef !== undefined && (!nonemptyText(args.usernameRef) || args.usernameRef.length > 64)) ||
        (args.passwordRef !== undefined && (!nonemptyText(args.passwordRef) || args.passwordRef.length > 64)) ||
        (args.totpRef !== undefined && (!nonemptyText(args.totpRef) || args.totpRef.length > 64)) ||
        (args.mode !== undefined && !['fill', 'type'].includes(args.mode))) {
      return 'credentials requires action (list|get|save|delete|fill|totp) and valid profile/window/credential fields.';
    }
    if (op === 'fill' && !args.id) {
      return 'credentials action:"fill" requires the target window id.';
    }
    if (op === 'delete' && !args.credentialId) {
      return 'credentials action:"delete" requires credentialId.';
    }
  }
  if (action === 'siteSkills') {
    const allowed = ['mode', 'id', 'domain', 'url', 'name', 'when', 'do', 'ruleId', 'versionId', 'windowId'];
    if (Object.keys(args).some(key => !allowed.includes(key)) ||
        !['list', 'read', 'learn', 'forget', 'rollback', 'delete'].includes(args.mode) ||
        (args.id !== undefined && (!nonemptyText(args.id) || args.id.length > 80)) ||
        (args.domain !== undefined && (!nonemptyText(args.domain) || args.domain.length > 200)) ||
        (args.url !== undefined && (!nonemptyText(args.url) || args.url.length > 2048)) ||
        (args.name !== undefined && (!nonemptyText(args.name) || args.name.length > 100)) ||
        (args.when !== undefined && (!nonemptyText(args.when) || args.when.length > 160)) ||
        (args.do !== undefined && (!nonemptyText(args.do) || args.do.length > 360)) ||
        (args.ruleId !== undefined && (!nonemptyText(args.ruleId) || args.ruleId.length > 64)) ||
        (args.versionId !== undefined && (!nonemptyText(args.versionId) || args.versionId.length > 32)) ||
        (args.windowId !== undefined && (!nonemptyText(args.windowId) || args.windowId.length > 128))) {
      return 'siteSkills expects mode (list|read|learn|forget|rollback|delete) with valid skill fields.';
    }
    if (args.mode === 'read' && !args.id && !args.domain && !args.url) {
      return 'siteSkills mode:read requires id, domain, or url.';
    }
    if (args.mode === 'learn' && (!args.when || !args.do || (!args.id && !args.domain && !args.url && !args.windowId))) {
      return 'siteSkills mode:learn requires when, do, and a target id, domain, url, or windowId.';
    }
    if (args.mode === 'forget' && (!args.id || (!args.ruleId && !args.when))) {
      return 'siteSkills mode:forget requires id and ruleId or when.';
    }
    if ((args.mode === 'rollback' || args.mode === 'delete') && !args.id) {
      return `siteSkills mode:${args.mode} requires id.`;
    }
  }
  if (action === 'updateProfile') {
    const allowed = ['profile', 'profiles', 'notes', 'group'];
    const hasSingle = nonemptyText(args.profile) && args.profile.length <= PROFILE_VALUE_LIMIT;
    const hasBatch = Array.isArray(args.profiles) && args.profiles.length >= 1 && args.profiles.length <= 50 &&
      args.profiles.every(p => nonemptyText(p) && p.length <= PROFILE_VALUE_LIMIT);
    const hasNotes = typeof args.notes === 'string' && args.notes.length <= 500;
    const hasGroup = typeof args.group === 'string' && args.group.length <= 80;
    if (Object.keys(args).some(key => !allowed.includes(key)) ||
        (hasSingle && hasBatch) || (!hasSingle && !hasBatch) ||
        (args.notes !== undefined && !hasNotes) ||
        (args.group !== undefined && !hasGroup) ||
        (!hasNotes && !hasGroup)) {
      return 'updateProfile only updates notes and/or group for one profile or 1–50 profiles (never proxy, fingerprint, or delete).';
    }
  }
  if (action === 'close') {
    const allowed = ['id', 'profile', 'keepProfileOpen'];
    const hasId = nonemptyText(args.id) && args.id.length <= 128;
    const hasProfile = nonemptyText(args.profile) && args.profile.length <= PROFILE_VALUE_LIMIT;
    if (Object.keys(args).some(key => !allowed.includes(key)) ||
        (hasId && hasProfile) || (!hasId && !hasProfile) ||
        (args.id !== undefined && !hasId) ||
        (args.profile !== undefined && !hasProfile) ||
        (args.keepProfileOpen !== undefined && typeof args.keepProfileOpen !== 'boolean')) {
      return 'close expects either a tab id or a profile name/ID (not both).';
    }
  }
  if (args.diagnostics !== undefined && (typeof args.diagnostics !== 'boolean' || !['act', 'submitJob'].includes(action))) {
    return 'Provide diagnostics as a boolean on act or submitJob';
  }
  if (['service', 'disconnectTaskSession'].includes(action) && Object.keys(args).length) {
    return action + ' does not take any arguments';
  }
  if (action === 'finishTask' && (!validTaskId(args.taskId) || Object.keys(args).some(key => key !== 'taskId'))) {
    return 'finishTask expects only an optional taskId';
  }
  if (action === 'open' && (Object.keys(args).some(key => !['url', 'profile', 'newProfile', 'taskId', 'ephemeral', 'timeoutMs'].includes(key)) ||
      !validTaskId(args.taskId) ||
      !optionalText(args.url, 4096) || !optionalText(args.profile, PROFILE_VALUE_LIMIT) ||
      !optionalText(args.newProfile, PROFILE_VALUE_LIMIT) || (args.profile !== undefined && args.newProfile !== undefined) ||
      (args.ephemeral !== undefined && typeof args.ephemeral !== 'boolean') ||
      (args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 3000 || args.timeoutMs > 60_000)) ||
      (args.ephemeral === true && (!args.taskId || args.profile !== undefined || args.newProfile !== undefined)))) {
    if (args.ephemeral === true) return 'A temporary Profile requires taskId and is exclusive with profile and newProfile';
    return 'open expects at most one existing profile or new profile name, an optional URL, and an optional timeoutMs (3000–60000)';
  }
  if (action === 'act' && args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs < 3000 || args.timeoutMs > 60_000)) {
    return 'act timeoutMs must be an integer from 3000 to 60000';
  }
  if (action === 'act' && args.dialogAction !== undefined && !['accept', 'dismiss'].includes(args.dialogAction)) {
    return 'act dialogAction must be accept or dismiss';
  }
  if (action === 'act' && args.promptText !== undefined && (typeof args.promptText !== 'string' || args.promptText.length > 500)) {
    return 'act promptText must be a string up to 500 characters';
  }
  if (['act', 'batch'].includes(action) && !validTaskId(args.taskId)) return 'Use a taskId of up to 80 letters, digits, hyphens or underscores';
  if (action === 'requestCollection' && (Object.keys(args).some(key => !['id', 'reason'].includes(key)) ||
      !nonemptyText(args.id) || args.id.length > 128 || !nonemptyText(args.reason) || args.reason.length > COLLECTION_REASON_LIMIT)) {
    return 'requestCollection expects a window ID and a reason of up to 400 characters';
  }
  if (action === 'requestVerification' && (Object.keys(args).some(key => !['id', 'reason', 'jobId', 'watch'].includes(key)) ||
      !nonemptyText(args.id) || args.id.length > 128 || !nonemptyText(args.reason) || args.reason.length > 400 ||
      !optionalText(args.jobId, 128) || !validVerificationWatch(args.watch))) {
    return 'Provide the tab ID and verification reason, and optionally both the challenge and ready selectors.';
  }
  if (action === 'resumeVerification' && (Object.keys(args).some(key => !['id', 'userConfirmed'].includes(key)) ||
      !nonemptyText(args.id) || args.id.length > 128 || args.userConfirmed !== true)) {
    return 'Provide the tab ID and userConfirmed:true only after the user confirms they completed this verification.';
  }
  if (action === 'act' && ['upload', 'uploadChooser', 'dropFiles'].includes(args.type)) {
    const { id, ref, revision, frameId, files, scope, operationId } = args;
    if (Object.keys(args).some(key => !['id', 'type', 'ref', 'revision', 'frameId', 'files', 'scope', 'operationId', 'taskId', 'diagnostics'].includes(key)) ||
        !nonemptyText(id) || id.length > 128 || !nonemptyText(ref) || ref.length > 128 ||
        !nonemptyText(revision) || revision.length > 128 || !optionalText(frameId, 128) ||
        !optionalText(scope, 150) || !optionalText(operationId, 120) ||
        !validUploadPaths(files)) {
      return `Use upload/dropFiles with a current ref and revision and 1–${MAX_UPLOAD_FILES} absolute local file paths.`;
    }
  } else if (Object.hasOwn(args, 'files')) {
    return 'Use files with a single upload, uploadChooser, or dropFiles action.';
  }
  if (action === 'act' && (usesCoordinates(args) || ['captureId', 'point', 'to'].some(key => Object.hasOwn(args, key))) &&
      (!usesCoordinates(args) || !validGesture(args))) {
    return 'Use a current captureId with image-pixel point coordinates. Use to only for drag.';
  }
  if (action === 'act' && (currentFocusActions.includes(args.type) || args.focusId !== undefined || args.imagePath !== undefined)) {
    const allowedFocusType = currentFocusActions.includes(args.type) ||
      (args.focusId !== undefined && optionalFocusActions.includes(args.type) && args.imagePath === undefined);
    if (!allowedFocusType || !validFocusInput(args)) {
      return 'Use a current focusId with text for type, content for pasteContent, key for press, or one absolute imagePath for pasteImage.';
    }
  }
  if (action === 'observe' && ((args.focus !== undefined && typeof args.focus !== 'boolean') ||
      (args.includeExtensions !== undefined && typeof args.includeExtensions !== 'boolean'))) {
    return 'observe expects boolean focus and includeExtensions options.';
  }
}

function validMatch(match, roles) {
  return Boolean(match && typeof match === 'object' &&
    Object.keys(match).every(key => ['name', 'role', 'context', 'frameId'].includes(key)) &&
    nonemptyText(match.name) && match.name.length <= 200 && roles.includes(match.role) &&
    (match.context === undefined || (nonemptyText(match.context) && match.context.length <= 200)) &&
    (match.frameId === undefined || (nonemptyText(match.frameId) && match.frameId.length <= 128)));
}

function validClickMatch(args) {
  const { type, match, waitFor } = args;
  if (type !== 'click' || Object.hasOwn(args, 'ref') || !validMatch(match, CLICK_MATCH_ROLES)) return false;
  return nonemptyText(waitFor) || Boolean(waitFor && typeof waitFor === 'object' &&
    (nonemptyText(waitFor.text) || nonemptyText(waitFor.textGone) || nonemptyText(waitFor.targetText) ||
    nonemptyText(waitFor.url) || nonemptyText(waitFor.selector) || nonemptyText(waitFor.selectorGone) ||
    nonemptyText(waitFor.responseUrlIncludes) ||
    waitFor.download === true || nonemptyText(waitFor.download) || waitFor.openedWindow === true || Boolean(waitFor.response)));
}

async function startGateway({ dispatch, endpointFile = defaultEndpointFile(), onClientActivity, onRejected }) {
  if (typeof dispatch !== 'function') throw new TypeError('dispatch must be a function');
  await fs.mkdir(path.dirname(endpointFile), { recursive: true, mode: 0o700 });

  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from(`Bearer ${token}`);
  let port;
  const server = http.createServer({ requestTimeout: 15_000 }, (request, response) => {
    if (request.headers.host !== `${HOST}:${port}` || request.headers.origin ||
        !authorized(request.headers.authorization, authorization)) {
      reply(response, 403, { error: 'Local gateway authorization failed' });
      return;
    }
    if (request.method === 'GET' && request.url === HEALTH) {
      reply(response, 200, { ready: true });
      return;
    }
    if (request.method !== 'POST' || request.url !== ROUTE) {
      reply(response, 404, { error: 'Unknown route' });
      return;
    }

    const chunks = [];
    let bytes = 0;
    request.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST) {
        if (!response.writableEnded) reply(response, 413, { error: 'Command exceeds the input limit' });
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', () => {
      if (!response.writableEnded && !response.destroyed) reply(response, 400, { error: 'Incomplete command' });
    });
    request.on('end', async () => {
      if (response.writableEnded || response.destroyed) return;
      const client = headerClient(request.headers);
      let rejectedAction = 'request', rejectedArgs = {};
      const recordRejection = (code, message) => {
        try { onRejected?.({ action: rejectedAction, args: rejectedArgs, client, code, message }); }
        catch { /* Diagnostics may not change a command's response. */ }
      };
      const invalid = message => {
        recordRejection('invalid_arguments', message);
        reply(response, 400, { error: message });
      };
      let command;
      try {
        command = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        invalid('Expected a JSON command');
        return;
      }
      const { action, args = {} } = command || {};
      if (!ACTIONS.has(action) || !args || typeof args !== 'object' || Array.isArray(args)) {
        invalid('Unknown or invalid browser command');
        return;
      }
      rejectedAction = action;
      rejectedArgs = args;
      const { geometry, receiptOnly, ...browserArgs } = args;
      if (geometry !== undefined && (typeof geometry !== 'boolean' || !SNAPSHOT_ACTIONS.has(action))) {
        invalid('geometry must be a boolean on observe, find, act, wait, or batch');
        return;
      }
      if (receiptOnly !== undefined && (typeof receiptOnly !== 'boolean' || !RECEIPT_ACTIONS.has(action))) {
        invalid('receiptOnly must be a boolean on act or wait');
        return;
      }
      const serviceError = validateServiceAction(action, browserArgs);
      if (serviceError) {
        invalid(serviceError);
        return;
      }
      if (action === 'find' && ((browserArgs.exact !== undefined && typeof browserArgs.exact !== 'boolean') ||
          (browserArgs.task !== undefined && typeof browserArgs.task !== 'boolean') ||
          (browserArgs.context !== undefined && (typeof browserArgs.context !== 'string' ||
            !browserArgs.context.trim() || browserArgs.context.length > 200)))) {
        invalid('find expects boolean exact and task flags and a nonempty context of up to 200 characters');
        return;
      }
      if (action === 'act' && browserArgs.type === 'setChecked') {
        if (!validMatch(browserArgs.match, ['checkbox', 'switch']) || typeof browserArgs.checked !== 'boolean' ||
            Object.hasOwn(browserArgs, 'ref') || Object.hasOwn(browserArgs, 'waitFor')) {
          invalid('Use a named checkbox or switch and a boolean checked value for setChecked. The action verifies its own outcome.');
          return;
        }
      } else if (Object.hasOwn(browserArgs, 'checked')) {
        invalid('Use checked with a single setChecked action');
        return;
      } else if (Object.hasOwn(browserArgs, 'match') && (action !== 'act' || !validClickMatch(browserArgs))) {
        invalid('Use match with one named button, link, or disclosuretriangle and an explicit waitFor outcome. Supply exactly one target.');
        return;
      }
      if (action === 'batch') {
        const steps = browserArgs.steps;
        if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_FORM_STEPS || steps.some(step =>
          !step || Array.isArray(step) || typeof step !== 'object')) {
          invalid(`A batch accepts 1–${MAX_FORM_STEPS} browser actions.`);
          return;
        }
        if (steps.length > 1 && !validFormBatch(steps)) {
          invalid(validateFormBatchError(steps) || 'A multi-step batch requires valid fill, selectOption, setChecked, click, press, or waitFor steps.');
          return;
        }
        if (browserArgs.steps.some(step => step && (Object.hasOwn(step, 'files') || ['upload', 'uploadChooser', 'dropFiles'].includes(step.type)))) {
          invalid('Use browser_act for upload, uploadChooser, or dropFiles.');
          return;
        }
        if (browserArgs.steps.some(step => step && (coordinateTypes.includes(step.type) || usesCoordinates(step) ||
            currentFocusActions.includes(step.type)))) {
          invalid('Use browser_act for image-coordinate or current-focus input.');
          return;
        }
        if (steps.length === 1 && browserArgs.steps.some(step => step &&
            (Object.hasOwn(step, 'match') || Object.hasOwn(step, 'checked') || step.type === 'setChecked'))) {
          invalid('Use match with a single click or setChecked action');
          return;
        }
      }
      response.once('close', () => {
        if (!response.writableEnded) recordRejection('client_disconnected', 'The caller disconnected during the browser command.');
      });
      const notify = (phase, openedId) => {
        if (!client || typeof onClientActivity !== 'function') return;
        const windowId = activityWindow(browserArgs.id) || activityWindow(openedId);
        try {
          Promise.resolve(onClientActivity({ ...client, action, ...(windowId && { windowId }), phase })).catch(() => {});
        } catch {
          // Monitoring is independent of the browser command.
        }
      };
      notify('running');
      try {
        if (receiptOnly === true && geometry !== true) browserArgs.receiptOnly = true;
        const result = await dispatch(action, browserArgs, 'external', client);
        reply(response, 200, { result: projectBrowserResponse(action, result, geometry, receiptOnly) ?? null });
        const failed = failedOutcome(result) || (Array.isArray(result?.results) && result.results.some(failedOutcome));
        notify(failed ? 'failed' : 'completed', action === 'open' ? result?.id : undefined);
      } catch (error) {
        notify('failed');
        reply(response, 409, { error: error.message, ...(typeof error.code === 'string' && { code: error.code }),
          ...(error.diagnostic && { diagnostic: error.diagnostic }), ...(error.profileConflict && { profileConflict: error.profileConflict }) });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, () => {
      server.off('error', reject);
      port = server.address().port;
      resolve();
    });
  });

  const endpoint = { port, token };
  const temporary = `${endpointFile}.${process.pid}.${token.slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(endpoint), { mode: 0o600, flag: 'wx' });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fs.rename(temporary, endpointFile);
        break;
      } catch (error) {
        // Windows readers can briefly hold the previous file after a restart.
        if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await delay(30 * 2 ** attempt);
      }
    }
  } catch (error) {
    server.close();
    await fs.rm(temporary, { force: true });
    throw error;
  }

  let closing;
  function close() {
    if (!closing) closing = (async () => {
      await new Promise(resolve => server.close(resolve));
      const current = await fs.readFile(endpointFile, 'utf8').catch(() => null);
      if (current === JSON.stringify(endpoint)) await fs.rm(endpointFile, { force: true });
    })();
    return closing;
  }

  return { close, endpointFile };
}

module.exports = { HOST, ROUTE, HEALTH, MAX_REQUEST, MAX_RESPONSE, CLICK_MATCH_ROLES,
  PROFILE_VALUE_LIMIT, COLLECTION_REASON_LIMIT, agentName, defaultEndpointFile, startGateway };
