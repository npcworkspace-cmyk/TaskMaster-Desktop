#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash, randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { HOST, ROUTE, MAX_REQUEST, MAX_RESPONSE, CLICK_MATCH_ROLES, PROFILE_VALUE_LIMIT, COLLECTION_REASON_LIMIT,
  agentName: sanitizeAgentName, defaultEndpointFile } = require('../src/gateway.cjs');
const { createEndpointResolver, desktopLauncher } = require('../src/client-wake.cjs');
const { MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, MAX_LONG_IMAGE_HEIGHT, MIN_VIEWPORT_SIDE, MAX_VIEWPORT_WIDTH,
  MAX_VIEWPORT_HEIGHT } = require('../src/visual.cjs');
const { MAX_READ: MAX_PAGE_ERRORS_READ } = require('../src/page-errors.cjs');
const { MAX_UPLOAD_FILES, MAX_UPLOAD_PATH, validUploadPaths } = require('../src/file-upload.cjs');
const { alternatePointerTypes, coordinateTypes, pressKeys } = require('../src/realtime-input.cjs');
const { currentFocusActions, MAX_FOCUS_TEXT } = require('../src/focus-input.cjs');
const { FORM_TARGET_ROLES, MAX_FORM_STEPS, MAX_FORM_TEXT, MAX_FORM_OPTION, validFormBatch } = require('../src/form-batch.cjs');
const { PROFILE_LEASE_ACTIONS } = require('../src/agent-profile-leases.cjs');
const { mcpGuides } = require('./mcp-guides.cjs');
const { validateSkillManifest, renderSkillMarkdown } = require('../src/site-skills.cjs');
const { version } = require('../package.json');

function loadBuiltinSiteSkillsSync() {
  const builtinDir = path.join(__dirname, '..', 'src', 'site-skills');
  if (!fsSync.existsSync(builtinDir)) return [];
  const items = [];
  for (const file of fsSync.readdirSync(builtinDir)) {
    if (!file.toLowerCase().endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fsSync.readFileSync(path.join(builtinDir, file), 'utf8'));
      const validated = validateSkillManifest(raw, { fallbackName: path.basename(file, '.json') });
      items.push({ ...validated, uri: `taskmaster://site-skills/${validated.id}`, enabled: true });
    } catch {}
  }
  return items;
}

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const coordinateCommands = { 'click-at': 'clickAt', 'hover-at': 'hoverAt', drag: 'drag', 'wheel-at': 'wheelAt' };
const RECEIPT_COMMANDS = new Set(['wait', 'click', 'click-match', 'set-checked', 'upload', 'upload-chooser', 'fill', 'press',
  'hover', 'dblclick', 'right-click', ...Object.keys(coordinateCommands), 'type', 'paste-image', 'select-option', 'navigate', 'back', 'reload', 'scroll']);
const GEOMETRY_COMMANDS = new Set([...RECEIPT_COMMANDS, 'observe', 'find', 'batch']);
const string = { type: 'string' };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const id = { type: 'string', description: 'Window ID from browser_list' };
const taskId = { type: 'string', minLength: 1, maxLength: 80, pattern: TASK_ID.source,
  description: 'Unique ID for one user task. Reuse it on that task’s opens and finish call.' };
const frameId = { type: 'string', minLength: 1, description: 'Frame ID from observe or find' };
const groupName = { type: 'string', minLength: 1, maxLength: 200, description: 'Match a normalized group or parent name exactly' };
const geometry = { type: 'boolean', description: 'Include routine snapshot coordinates where available' };
const receiptOnly = { type: 'boolean', description: 'When only confirmation is needed, return page identity without a verified snapshot. Blockers and failures keep their evidence.' };
const diagnostics = { type: 'boolean', description: 'Allow an optional local failure image for an eligible ordinary page. A failure always returns compact diagnostic metadata. Images are only returned on an explicit browser_diagnostic request.' };
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const download = {
  description: 'Wait for this filename or any download. A completed download returns its absolute saved path and byte count.',
  anyOf: [string, { type: 'boolean', const: true }],
};
const waitCondition = { anyOf: [
  string,
  { type: 'object', additionalProperties: false, properties: { text: string, textGone: string, url: string, selector: string, selectorGone: string, frameId,
    state: { enum: ['visible', 'hidden', 'attached', 'detached'] }, download, responseUrlIncludes: string,
    response: { type: 'object', additionalProperties: false, properties: { urlIncludes: string, method: string, status: integer(100, 599) } } } },
  { type: 'object', required: ['sceneChanged'], additionalProperties: false, properties: { sceneChanged: { const: true } } },
] };
const crop = { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
  properties: { x: number, y: number, width: number, height: number } };
const imagePoint = { type: 'object', additionalProperties: false, required: ['x', 'y'],
  properties: { x: { type: 'integer', minimum: 0 }, y: { type: 'integer', minimum: 0 } } };
const fields = { type: 'object', additionalProperties: { type: 'object', required: ['type'], additionalProperties: false,
  properties: { selector: string, type: { enum: ['text', 'number', 'link', 'attribute', 'boolean'] }, attribute: string } } };
const crawlProject = { type: 'object', additionalProperties: false, required: ['seeds'], properties: {
  purpose: { type: 'string', maxLength: 160, description: 'Short task name the user will recognize when asking to resume.' },
  seeds: { type: 'array', minItems: 1, maxItems: 256, items: string }, followLinks: boolean,
  scope: { type: 'array', minItems: 1, maxItems: 32, items: string,
    description: 'Absolute HTTP(S) origin/path prefixes, e.g. https://example.org/reports/. Exact origin and path-segment boundary. Defaults to seed origins.' },
  maxPages: integer(1, 5000),
  concurrency: integer(1, 16), perOrigin: integer(1, 8), maxBytes: integer(1024, 8388608), retries: integer(0, 4),
  deadlineMs: integer(1000, 43200000), requestTimeoutMs: integer(500, 120000),
  render: { enum: ['http', 'browser'], description: 'http is fastest for public HTML/JSON/text. browser runs JavaScript via warm-pooled Chromium tabs.' },
  authenticated: { type: 'boolean', description: 'Requires render:"browser". Runs inside the owning Profile (both Native Chrome and BitBrowser) with real cookies, proxy, fingerprint, and foreground verification handoff.' },
  useProfileProxy: { type: 'boolean', description: 'For Native Chrome Profiles with a configured proxy, route http crawl requests through the Profile proxy bridge.' },
  resourcePolicy: { enum: ['turbo', 'media', 'none'], description: 'Browser resource blocking policy. Default turbo blocks images, fonts, video/audio, and trackers for maximum speed; media blocks audio/video; none loads all resources.' },
  extractMode: { enum: ['raw', 'article', 'table', 'rows'], description: 'Structured browser extraction mode: raw (title+text+links), article (clean Shadow-DOM Markdown), table (structured tables), or rows (selector + fields).' },
  selector: { type: 'string', maxLength: 320, description: 'CSS selector for extractMode:"rows" or optional table container.' },
  fields,
  maxChars: integer(200, 65536),
  scrollSteps: { ...integer(0, 20), description: 'Optional incremental auto-scroll steps per page in browser mode (stops early when page height plateaus).' },
  scrollDelayMs: integer(100, 2000),
  linkSelector: { type: 'string', maxLength: 300, description: 'Optional CSS selector restricting links followed when followLinks:true.' },
  urlPattern: { type: 'string', maxLength: 200, description: 'Optional regex filtering discovered URLs when followLinks:true.' },
  feedPrefix: { type: 'string', maxLength: 200, description: 'Optional API path prefix to capture 2xx JSON/GraphQL responses during browser crawl.' },
  feedAllowSubdomains: boolean,
  feedPick: { type: 'array', maxItems: 24, items: string },
  feedGraphqlOperation: { type: 'string', maxLength: 120 },
  strategy: { enum: ['auto', 'fast', 'cautious'], description: 'Default auto starts with turbo resource blocking and domcontentloaded early triggering, falling back to cautious on readiness timeout. cautious loads all resources at lower concurrency.' },
  readySelector: { type: 'string', maxLength: 300, description: 'CSS selector to wait for in browser mode (MutationObserver instant wake).' },
  maxOutputBytes: integer(1024, 536870912),
} };
const actionProperties = {
  type: { enum: ['click', 'fill', 'press', 'hover', ...alternatePointerTypes, 'selectOption', 'navigate', 'back', 'reload', 'scroll'] },
  ref: { type: 'string', description: 'Exact element ref from a recent snapshot' },
  frameId,
  key: { enum: pressKeys, description: 'Keyboard input to the intended current ref. Escape can use the current focus.' },
  option: { oneOf: [
    { type: 'object', properties: { value: string }, required: ['value'], additionalProperties: false },
    { type: 'object', properties: { label: string }, required: ['label'], additionalProperties: false },
  ] },
  text: { type: 'string', maxLength: MAX_FOCUS_TEXT, description: 'fill replaces field content. type inserts at the current selection or caret.' },
  url: string,
  revision: string,
  operationId: { type: 'string', description: 'Stable ID to reuse when checking or retrying this action' },
  scope: string,
  direction: { enum: ['up', 'down', 'left', 'right'] },
  amount: { type: 'number' },
  waitFor: { description: 'Expected outcome. Supports text, textGone (wait for spinner/text to disappear), selector, selectorGone, responseUrlIncludes, download, targetText, or openedWindow.', anyOf: [
    string, { type: 'object', properties: { text: string, textGone: string, url: string,
      selector: string, selectorGone: string, state: { enum: ['visible', 'hidden', 'attached', 'detached'] }, frameId,
      targetText: { type: 'string', minLength: 1, description: 'Exact resulting field value in the target row.' },
      targetField: { type: 'string', minLength: 1, maxLength: 100, description: 'Exact column name from the row.' },
      recordId: { type: 'string', minLength: 1, maxLength: 120, description: 'Exact record ID for targetText when available.' },
      download, openedWindow: { const: true }, responseUrlIncludes: string,
      response: { type: 'object', additionalProperties: false, properties: { urlIncludes: string, method: string, status: integer(100, 599) } },
      timeoutMs: number },
      additionalProperties: false },
  ] },
};

const formValues = {
  text: { ...actionProperties.text, maxLength: MAX_FORM_TEXT },
  option: { oneOf: ['value', 'label'].map(key => ({
    type: 'object', additionalProperties: false, required: [key],
    properties: { [key]: { type: 'string', maxLength: MAX_FORM_OPTION, ...(key === 'label' && { minLength: 1 }) } },
  })) },
  checked: boolean,
};
const formStep = (type, property) => ({
  type: 'object', additionalProperties: false, required: ['type', 'match', property],
  properties: {
    type: { const: type },
    match: { type: 'object', additionalProperties: false, required: ['name', 'role'], properties: {
      name: { type: 'string', minLength: 1, maxLength: 200 }, role: { enum: FORM_TARGET_ROLES[type] },
      context: groupName, frameId: { ...frameId, maxLength: 128 },
    } },
    [property]: formValues[property],
  },
});

const project = {
  type: 'object', additionalProperties: false,
  required: ['background', 'customLogic', 'purpose', 'range', 'stop', 'output', 'recovery'],
  properties: {
    background: { type: 'boolean', const: true, description: 'User selected background batch execution.' },
    customLogic: { type: 'boolean', const: true, description: 'The task needs custom steps beyond extract, feed and crawl.' },
    purpose: { ...string, minLength: 1, maxLength: 1000, description: 'What the task delivers, e.g. Audit report fields.' },
    range: { ...string, minLength: 1, maxLength: 1000, description: 'Allowed site, pages, records and scope, e.g. Only the current report.' },
    stop: { ...string, minLength: 1, maxLength: 1000, description: 'Completion and safety bounds, e.g. Stop after 50 rows or the last page.' },
    output: { ...string, minLength: 1, maxLength: 1000, description: 'Describe the returned JSON shape, e.g. An array of {title,url}. The app chooses and manages the file path.' },
    recovery: { ...string, minLength: 1, maxLength: 1000, description: 'State saved at checkpoints and how to resume, e.g. Restore the next page and seen IDs.' },
    maxDurationMs: { ...integer(1000, 86400000), description: 'Execution deadline in milliseconds. Defaults to two hours.' },
  },
};

function tool(name, action, description, properties, required = [], readOnly = false) {
  return { action, tool: { name, description, inputSchema: {
    type: 'object', properties, required, additionalProperties: false,
  }, ...(readOnly && { annotations: { readOnlyHint: true } }),
  ...(['close', 'finishTask', 'cancelJob'].includes(action) && { annotations: { readOnlyHint: false, destructiveHint: true } }) } };
}

const tools = [
  tool('browser_list', 'list', 'List windows as an array, 20 by default. To see more, increase offset by the number returned and stop after a short page. mode is realtime or collection. batchEnabled aliases collectionEnabled.', {
    profile: { ...string, description: 'Filter by Profile ID or name' }, offset: integer(0, 10000), limit: { ...integer(1, 100), default: 20 },
  }, [], true),
  tool('browser_profiles', 'profiles', 'List Profiles with optional filters, OR pass profile + detail:true to read full provider-agnostic Profile metadata (platform, url, proxy summary, browser flags, notes, and bound credentials summary).', {
    profile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT, description: 'Single profile ID/name when reading full detail' },
    detail: { type: 'boolean', description: 'When true with profile, returns full ProfileDetail (including BitBrowser /browser/detail or Chrome metadata & credential summary)' },
    includeSecrets: { type: 'boolean', description: 'With detail:true, include plaintext password/TOTP if permitted in settings' },
    group: { type: 'string', maxLength: 100, description: 'Filter by group name' },
    provider: { enum: ['all', 'chrome', 'bitbrowser'], description: 'Filter by engine provider' },
    search: { type: 'string', maxLength: 120, description: 'Search by name, seq, group, ID, or notes' },
    openOnly: { type: 'boolean', description: 'Only return currently running profiles' },
    refresh: { type: 'boolean', description: 'Re-sync fresh BitBrowser list and live PIDs before returning' },
    includeNotes: { type: 'boolean', description: 'Include profile notes (omitted by default when >30 matches)' },
    limit: integer(1, 500),
    offset: integer(0, 10000),
  }, [], true),
  tool('browser_credentials', 'credentials', 'Unified credential & remember-password vault across Chrome, BitBrowser, and all engines: list/get/save/delete credentials, generate live 6-digit TOTP codes, or directly fill login/password/2FA inputs (including Shadow DOM) without relying on Chrome native save-password bubbles.', {
    action: { enum: ['list', 'get', 'save', 'delete', 'fill', 'totp'], description: 'Operation to perform' },
    profile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT, description: 'Target Profile name or ID (optional when window id is given)' },
    id: { type: 'string', description: 'Window ID (required for fill; optional for other actions to infer profile & origin)' },
    frameId: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional explicit child frame ID (from observe/find) to target a trusted third-party login/payment iframe on fill' },
    credentialId: { type: 'string', description: 'Specific credentialId to get, update, delete, or fill' },
    origin: { type: 'string', maxLength: 400, description: 'Site origin or URL (e.g. https://www.reddit.com)' },
    platform: { type: 'string', maxLength: 120, description: 'Platform label (e.g. reddit)' },
    username: { type: 'string', maxLength: 200, description: 'Account username or login ID' },
    password: { type: 'string', maxLength: 512, description: 'Account password (stored encrypted)' },
    totpSecret: { type: 'string', maxLength: 512, description: 'Base32 2FA/TOTP secret or otpauth:// URI (stored encrypted)' },
    email: { type: 'string', maxLength: 200, description: 'Optional bound email' },
    phone: { type: 'string', maxLength: 64, description: 'Optional bound phone number' },
    recoveryNotes: { type: 'string', maxLength: 500, description: 'Optional recovery notes' },
    includeSecrets: { type: 'boolean', description: 'For list: include plaintext secrets if permitted' },
    syncToProvider: { type: 'boolean', description: 'For save on BitBrowser: also sync username/password/2FA back to BitBrowser archive via /browser/update/partial' },
    usernameRef: { type: 'string', description: 'Optional explicit ref for username field on fill' },
    passwordRef: { type: 'string', description: 'Optional explicit ref for password field on fill' },
    totpRef: { type: 'string', description: 'Optional explicit ref for 2FA/TOTP field on fill' },
    mode: { enum: ['fill', 'type'], description: 'Fill method: fast fill (default) or character-by-character type' },
  }, ['action']),
  tool('browser_site_skill', 'siteSkills', 'Read or incrementally evolve domain Site Skills across all browser engines (Chrome & BitBrowser). Use mode:list/read to inspect rules; mode:learn to record a concise verified site lesson for a visited public domain (auto-applies with 1-click rollback & security guardrails); mode:forget, mode:rollback, or mode:delete (custom skills only) to undo or clean up.', {
    mode: { enum: ['list', 'read', 'learn', 'forget', 'rollback', 'delete'], description: 'Operation to perform' },
    id: { type: 'string', minLength: 1, maxLength: 80, description: 'Site Skill ID (e.g. reddit, meta-ads, google-ads)' },
    domain: { type: 'string', minLength: 1, maxLength: 200, description: 'Exact visited domain (e.g. adsmanager.facebook.com)' },
    url: { type: 'string', minLength: 1, maxLength: 2048, description: 'Visited page URL to match or bind skill' },
    windowId: { type: 'string', minLength: 1, maxLength: 128, description: 'Optional window ID to infer the visited domain' },
    name: { type: 'string', minLength: 1, maxLength: 100, description: 'Display name when creating a skill for a new domain' },
    when: { type: 'string', minLength: 2, maxLength: 160, description: 'Concise trigger scenario (e.g. 修改预算掩码输入框)' },
    do: { type: 'string', minLength: 6, maxLength: 360, description: 'Concise verified operational rule (no secrets/passwords/tokens)' },
    ruleId: { type: 'string', minLength: 1, maxLength: 64, description: 'Specific learned rule ID for mode:forget' },
    versionId: { type: 'string', minLength: 1, maxLength: 32, description: 'Optional history snapshot ID for mode:rollback (defaults to latest)' },
  }, ['mode']),
  tool('browser_update_profile', 'updateProfile', 'Update ONLY notes/remark and/or group for one or 1–50 Profiles (never touches proxy, IP, fingerprint, extensions, or deletion). Refreshes local cache automatically.', {
    profile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT, description: 'Single profile name or ID' },
    profiles: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT }, description: 'Batch of 1–50 profile names or IDs' },
    notes: { type: 'string', maxLength: 500, description: 'New remark/notes text' },
    group: { type: 'string', maxLength: 80, description: 'Target group name' },
  }),
  tool('browser_open', 'open', 'Open a tab owned by this MCP connection. Use a unique taskId for each task. A persistent Profile is reserved for one Agent until its tasks finish. Pass timeoutMs (e.g. 10000) to fail fast on slow proxies.', {
    url: string,
    profile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT, description: 'Existing profile name or ID' },
    newProfile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT, description: 'Name of a new persistent Profile.' },
    ephemeral: { type: 'boolean', description: 'Use a task-local in-memory Profile. Requires taskId, and omit profile and newProfile. Finish the task to release it.' },
    timeoutMs: { ...integer(3000, 60000), description: 'Optional page load timeout in ms (default 24000; use 10000 to fail fast on dead proxies).' },
    taskId,
  }),
  tool('browser_close', 'close', 'Close one finished tab by id (auto-closes an agent-launched BitBrowser window when its last tab closes unless keepProfileOpen:true), or force-close an orphan BitBrowser window directly by profile.', {
    id,
    profile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT, description: 'Optional profile name or ID (e.g. bit:<id>) to close directly and release concurrency.' },
    keepProfileOpen: { type: 'boolean', description: 'Keep the underlying BitBrowser window open after closing its last tab.' },
  }),
  tool('browser_finish_task', 'finishTask',
    'Finish this task, release its Profile reservation and close its tabs before replying. Pass the same taskId used on open. Omitting taskId closes only ungrouped tabs owned by this connection. Check skipped for protected tabs and for beforeunload, close_busy, or close_timeout.',
    { taskId }),
  tool('browser_service', 'service', 'Read local service availability, desktop visibility, the managed Chrome/BitBrowser runtime and Electron shell versions, and compatibility details.', {}, [], true),
  tool('browser_request_collection', 'requestCollection', 'Ask the user to switch this Profile to 批量采集. Returns after for browser_wait_collection and collectionEnabled if already enabled.', {
    id, reason: { type: 'string', minLength: 1, maxLength: COLLECTION_REASON_LIMIT },
  }, ['id', 'reason']),
  tool('browser_wait_collection', 'waitCollection', 'Wait for the user to switch the named Profile to collection. Use the after cursor from the request, and continue when ready.', {
    id, after: integer(0, Number.MAX_SAFE_INTEGER), timeoutMs: integer(50, 30000),
  }, ['id'], true),
  tool('browser_observe', 'observe', 'Read page semantics and visible dialogs. Supply the last revision to get changes.', {
    id, since: string, scope: string, frameId, limit: integer(1, 200), geometry,
    focus: { type: 'boolean', description: 'Also check the active editor and return focus.focusId for type or pasteImage.' },
    includeExtensions: { type: 'boolean', description: 'Include chrome-extension:// sidebars (isolated by default).' },
  }, ['id'], true),
  tool('browser_find', 'find', 'Find controls or text by name, context, or pure role filter (query may be omitted when role is given).', {
    id, query: string, role: string, scope: string, frameId, limit: integer(1, 120), geometry,
    exact: { type: 'boolean', description: 'Match the full normalized accessible name' },
    context: groupName,
    task: { type: 'boolean', description: 'Read a user task with record evidence and page context.' },
    focused: { type: 'boolean', description: 'Read geometry only for matched button/link controls when preparing a click. Use observe for a whole-page revision.' },
  }, ['id'], true),
  tool('browser_wait', 'wait', 'Wait for text, a URL, selector state, a download, or a scene change since an observe or find cacheKey.', {
    id, condition: waitCondition, frameId, timeoutMs: integer(1, 180000), since: string, scope: string, limit: integer(1, 120), geometry, receiptOnly,
  }, ['id', 'condition'], true),
  tool('browser_capture', 'capture', 'Capture a viewport JPEG and reuse captureId with image-pixel coordinates. Use ref or a top-viewport CSS rect to crop. Use fullPage alone for a bounded document JPEG without a coordinate action ID.', {
    id, ref: string, rect: crop, revision: string, quality: integer(35, 85), maxWidth: integer(16, MAX_IMAGE_SIDE),
    fullPage: { type: 'boolean', description: 'Capture the rendered document without scrolling. Exclusive with ref and rect.' },
    annotate: { type: 'boolean', description: 'Draw temporary numbered Set-of-Mark badges on visible controls and return marks coordinates (off by default).' },
    maxHeight: { ...integer(16, MAX_LONG_IMAGE_HEIGHT), description: 'Pixel limit. Heights over 1280 require fullPage.' },
    maxBytes: integer(4096, MAX_IMAGE_BYTES),
    frameId: { ...frameId, description: 'Top frame ID only. Use a top-page rect for cross-process frames.' },
  }, ['id', 'revision'], true),
  tool('browser_set_viewport', 'setViewport', 'Set the current tab’s responsive layout with both dimensions in CSS pixels, or reset it to native size. requested echoes the override and is omitted on reset. viewport reports the usable layout area after scrollbars. Obtain a fresh snapshot and capture after changing size.', {
    id, width: integer(MIN_VIEWPORT_SIDE, MAX_VIEWPORT_WIDTH), height: integer(MIN_VIEWPORT_SIDE, MAX_VIEWPORT_HEIGHT),
    reset: { type: 'boolean', const: true, description: 'Restore the native window size. Omit width and height.' },
  }, ['id']),
  tool('browser_diagnostic', 'diagnostic', 'Read a local failure diagnostic by the ID returned in diagnostic.id. Returns up to five action summaries with no typed values. Records expire after 15 minutes or on app exit. Request image only when needed. Sensitive or unavailable views omit the image.', {
    id: { ...string, description: 'Opaque ID from a failed action or background job.' },
    image: { type: 'boolean', description: 'Include the local JPEG if one was retained.' },
  }, ['id'], true),
  tool('browser_page_errors', 'pageErrors', 'On demand, observe same-origin console errors and HTTP 3xx–5xx subresource statuses for up to two minutes. Reloading the same URL clears old rows, keeps the stream active, and captures the new load, including 4xx/5xx document responses. Navigating away ends the stream. Returns active, rows, next and dropped. Rows contain only status/method/resourceType or console category/line, with opaque route/source IDs when available. Pass next as after.', {
    id, mode: { enum: ['start', 'read', 'stop'] },
    after: { ...integer(0, Number.MAX_SAFE_INTEGER), description: 'Read only. Pass next from the latest response to continue without repeats.' },
    limit: { ...integer(1, MAX_PAGE_ERRORS_READ), description: 'Read only. Maximum rows, defaults to 8.' },
  }, ['id', 'mode'], true),
  tool('browser_extract', 'extract', 'Read structured data in the current tab: selector+fields rows, or selector-free mode (article Markdown, structured table, or managed pdf export via Page.printToPDF).', {
    id, mode: { enum: ['article', 'table', 'pdf'] }, selector: string, fields, frameId, revision: string,
    limit: integer(1, 200), maxChars: integer(500, 65536),
    offset: { ...integer(0, Number.MAX_SAFE_INTEGER), description: 'Zero-based row offset. Use next from the preceding result.' },
  }, ['id'], true),
  tool('browser_feed', 'feed', 'Observe bounded 2xx JSON responses (up to 512KB with pick projection, same-site API subdomains, GraphQL operationName filter, and optional WS/SSE streams).', {
    id, mode: { enum: ['start', 'read', 'stop'] },
    prefix: { type: 'string', description: 'Required on start. Path prefix such as /api/items.' },
    allowSubdomains: { type: 'boolean', description: 'Allow same-site API subdomains (e.g. api.example.com).' },
    origin: { type: 'string', description: 'Explicit same-site API origin (e.g. https://api.example.com).' },
    pick: { type: 'array', maxItems: 24, items: string, description: 'Field paths to project (e.g. data.items[].email).' },
    graphqlOperation: { type: 'string', maxLength: 120, description: 'Filter GraphQL requests by operationName.' },
    includeStreams: { type: 'boolean', description: 'Also capture same-site WebSocket and SSE messages.' },
    maxBodyBytes: integer(1024, 524288),
    after: integer(0, Number.MAX_SAFE_INTEGER), limit: integer(1, 20), maxBytes: integer(512, 524288),
  }, ['id', 'mode'], true),
  tool('browser_act', 'act', 'Execute one action on a window. Use captureId and image-pixel points for clickAt, hoverAt and drag. dblclick and rightClick accept a ref or visual points. setChecked requires match with role checkbox and checked. Omit ref and waitFor. upload selects files on a native input. uploadChooser explicitly activates a chooser control. Include waitFor.download for the saved path and bytes.', {
    id, ...actionProperties, geometry, receiptOnly, diagnostics,
    taskId: { ...taskId, description: 'Task for any new tab opened by this action. Include it when using a tab that the user already opened. The original tab stays in its current task or remains unassigned.' },
    type: { enum: [...actionProperties.type.enum, ...coordinateTypes, ...currentFocusActions, 'setChecked', 'upload', 'uploadChooser', 'dropFiles', 'scrollIntoView', 'scrollContainer', 'pasteContent', 'readSelection', 'readClipboard'] },
    dialogAction: { enum: ['accept', 'dismiss'], description: 'How to handle native JS alert/confirm/prompt dialogs triggered by this action (default dismiss; pass accept to confirm delete/save dialogs).' },
    promptText: { type: 'string', maxLength: 500, description: 'Optional text to submit when dialogAction is accept on a JS prompt() dialog.' },
    timeoutMs: { ...integer(3000, 60000), description: 'Optional navigation timeout in ms for type:navigate (default 24000).' },
    modifiers: { type: 'array', maxItems: 4, items: { enum: ['Alt', 'Control', 'Ctrl', 'Meta', 'Shift'] } },
    content: { type: 'string', maxLength: 100000, description: 'For pasteContent (plain text, sanitized HTML, or TSV without touching OS clipboard).' },
    format: { enum: ['text', 'html', 'tsv'] },
    captureId: { type: 'string', description: 'ID from browser_capture for this same window and current viewport.' },
    point: { ...imagePoint, description: 'Start point in the returned JPEG in pixels, measured from its top-left.' },
    to: { ...imagePoint, description: 'Required for drag. Destination point in the same JPEG.' },
    deltaX: { type: 'number', minimum: -4000, maximum: 4000, description: 'Horizontal wheelAt distance in CSS pixels.' },
    deltaY: { type: 'number', minimum: -4000, maximum: 4000, description: 'Vertical wheelAt distance in CSS pixels. Supply a nonzero axis.' },
    focusId: { type: 'string', description: 'For type, pasteImage, pasteContent, or press. Use the focusId returned after clickAt, dblclick or observe with focus:true.' },
    imagePath: { type: 'string', maxLength: MAX_UPLOAD_PATH,
      description: 'For pasteImage. One absolute PNG, JPEG, GIF or WebP path, up to 4 MiB. Verify that the editor handled paste.' },
    ref: { ...actionProperties.ref, description: 'Exact element ref from a recent snapshot. Required for upload. Omit for setChecked.' },
    revision: { ...actionProperties.revision, description: 'Current snapshot revision. Required for upload.' },
    waitFor: { ...actionProperties.waitFor,
      description: actionProperties.waitFor.description + ' Omit for setChecked and file selection, which verify their own outcome.' },
    match: { type: 'object', description: 'Match one exact target. A named click uses waitFor. For setChecked provide role checkbox or switch, the exact name, and row context when names repeat.',
      additionalProperties: false, required: ['name', 'role'], properties: {
        name: { type: 'string', minLength: 1, maxLength: 200 }, role: { enum: [...CLICK_MATCH_ROLES, 'checkbox', 'switch'] },
        context: groupName, frameId: { ...frameId, maxLength: 128 },
      } },
    checked: { type: 'boolean', description: 'Required desired checkbox state for setChecked. Use with match and omit ref and waitFor.' },
    files: { type: 'array', minItems: 1, maxItems: MAX_UPLOAD_FILES,
      items: { type: 'string', minLength: 1, maxLength: MAX_UPLOAD_PATH },
      description: 'For upload or uploadChooser. Explicit absolute paths to regular local files, up to 1 GiB total. Selects files for a separate submission.' },
  }, ['id', 'type']),
  tool('browser_batch', 'batch', 'Run up to 8 circuit-breaking micro-pipeline steps in one window (fill, selectOption, setChecked, click, press, waitFor). Stops at the first failed, unverified, dialog-blocked or unexpected-navigation step.', {
    id, geometry, taskId,
    steps: { type: 'array', minItems: 1, maxItems: MAX_FORM_STEPS,
      if: { maxItems: 1 },
      then: { items: { type: 'object', properties: actionProperties, required: ['type'], additionalProperties: false } },
      else: { items: { oneOf: [
        formStep('fill', 'text'),
        formStep('selectOption', 'option'),
        formStep('setChecked', 'checked'),
        { type: 'object', required: ['type', 'ref'], properties: {
          type: { enum: ['fill', 'selectOption', 'setChecked'] },
          ref: string, revision: string, text: formValues.text, option: formValues.option, checked: boolean,
        }, additionalProperties: false },
        { type: 'object', required: ['type'], properties: {
          type: { enum: ['click', 'press', 'waitFor'] },
          ref: string, revision: string, key: { enum: pressKeys }, condition: waitCondition, timeoutMs: number,
          match: { type: 'object', required: ['name', 'role'], properties: { name: string, role: string, context: groupName, frameId } },
        }, additionalProperties: false },
      ] } },
    },
  }, ['id', 'steps']),
  tool('browser_status', 'status', 'Check a window, its Profile collection mode, and its jobs.', { id }, ['id'], true),
  tool('browser_request_verification', 'requestVerification', 'Pause all automated input for human verification. The app observes the original page read-only for up to 30 minutes and hands back automatically after verified recovery. Supply both selectors if you know them. Returns an after cursor.', {
    id, reason: { type: 'string', maxLength: 400 }, jobId: string,
    watch: { type: 'object', additionalProperties: false, required: ['challengeSelector', 'readySelector'], properties: {
      challengeSelector: { type: 'string', minLength: 1, maxLength: 300, description: 'CSS selector for an observed verification element in the main document.' },
      readySelector: { type: 'string', minLength: 1, maxLength: 300, description: 'CSS selector for normal content that is visible only once verification is complete.' },
    } },
  }, ['id', 'reason']),
  tool('browser_wait_handoff', 'waitHandoff', 'Wait for automatic or manual handback. Retry short wait timeouts with the cursor. On expired:true stop polling and wait for explicit user confirmation in chat. When ready observe again. resumedJobId means the job already resumed.', {
    id, after: integer(0, Number.MAX_SAFE_INTEGER), timeoutMs: integer(50, 30000),
  }, ['id'], true),
  tool('browser_resume_verification', 'resumeVerification', 'Hand back the same paused tab only after the user explicitly tells you here that they completed human verification. For an expired Chromium crawl verification, supply its jobId with the owning window id. This resumes the same session without a Desktop click.', {
    id, jobId: string, userConfirmed: { type: 'boolean', const: true },
  }, ['id', 'userConfirmed']),
  tool('browser_crawl', 'crawl', 'Start a bounded high-speed crawl in a Profile in 批量采集. Supports public http/browser crawl OR authenticated:true browser crawl inside the owning Native Chrome / BitBrowser Profile with turbo resource blocking, domcontentloaded early trigger, structured extraction (article/table/rows), auto-scroll, API feed capture, durable checkpoints, and CSV/JSONL export.', {
    id, project: crawlProject,
  }, ['id', 'project']),
  tool('browser_fanout', 'fanout', 'High-speed parallel extraction across Chrome and BitBrowser with warm worker tab reuse, turbo resource blocking, domcontentloaded early trigger, auto-scroll, API feed capture, and auto-retry: pass id + urls (up to 50 sync / 2000 background), profiles + url, group + url, or per-profile targets:[{profile,url}]. Set background:true for resumable NDJSON jobs with pause/resume/retryFailed and CSV export.', {
    id,
    urls: { type: 'array', minItems: 1, maxItems: 2000, items: string },
    profiles: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT }, description: 'Multi-profile sweep: 1–500 profile IDs/names (Chrome or BitBrowser).' },
    group: { type: 'string', minLength: 1, maxLength: 100, description: 'Sweep all Profiles matching this group name (Chrome and/or BitBrowser).' },
    provider: { enum: ['all', 'chrome', 'bitbrowser'], description: 'Optional provider filter when sweeping by group.' },
    targets: {
      type: 'array', minItems: 1, maxItems: 500,
      description: 'Per-profile custom URL pairs for heterogeneous multi-profile sweeps.',
      items: {
        type: 'object', additionalProperties: false, required: ['profile', 'url'],
        properties: {
          profile: { type: 'string', minLength: 1, maxLength: PROFILE_VALUE_LIMIT },
          url: string,
        },
      },
    },
    url: { ...string, description: 'Target HTTP(S) URL for profiles/group sweep.' },
    purpose: { type: 'string', maxLength: 160, description: 'Short task title shown in Desktop Jobs and Live Actions.' },
    background: { type: 'boolean', description: 'Run asynchronously as a resumable NDJSON job (supports up to 2000 URLs or 500 Profiles, pause/resume/retryFailed, and CSV/JSONL export).' },
    saveToFile: { type: 'boolean', description: 'Also persist synchronous results to NDJSON in the job ledger for CSV/JSONL export.' },
    concurrency: integer(1, 6),
    mode: { enum: ['article', 'table', 'rows'] },
    selector: string, fields, readySelector: string,
    scrollSteps: integer(0, 20), scrollDelayMs: integer(100, 2000),
    feedPrefix: { type: 'string', maxLength: 200 },
    feedAllowSubdomains: boolean,
    feedPick: { type: 'array', maxItems: 24, items: string },
    feedGraphqlOperation: { type: 'string', maxLength: 120 },
    fastLoad: { type: 'boolean', description: 'Default true: blocks non-essential images/fonts/media/trackers and triggers on domcontentloaded.' },
    resourcePolicy: { enum: ['turbo', 'media', 'none'] },
    retries: integer(0, 3),
    timeoutMs: integer(1000, 60000),
    maxChars: integer(200, 65536),
  }),
  tool('browser_crawl_rows', 'crawlRows', 'Read bounded NDJSON rows from a crawl, fanout, or streaming MJS job, OR export the full dataset directly to disk without consuming context tokens by passing exportFormat:"csv"|"jsonl"|"json".', {
    id, jobId: string, after: integer(0, 50000), limit: integer(1, 100),
    includeLinks: { type: 'boolean', description: 'Defaults to true. Set false to omit each row’s links.' },
    maxTextChars: { ...integer(0, 65536), description: 'Maximum text length per row. 0 returns empty text when the row has text. Truncated text is marked with truncated:true.' },
    exportFormat: { enum: ['csv', 'jsonl', 'json'], description: 'Export the full job results directly to disk (UTF-8 BOM CSV for Excel, JSONL, or JSON) and return outputPath + rowCount.' },
    exportPath: { type: 'string', maxLength: 1024, description: 'Optional absolute destination file path when exportFormat is set.' },
  }, ['jobId'], true),
  tool('browser_jobs', 'jobs', 'Read the local task ledger across app restarts. Lists purpose, Profile, provider (chrome/bitbrowser), status, progress, canResume, canRetryFailed, canExport and canCancel.', {
    id, jobId: string, recoverableOnly: boolean, limit: integer(1, 100),
  }, [], true),
  tool('browser_wait_job', 'waitJob', 'Wait up to 30 seconds for this job to settle. Inspect job.verification on a Chromium crawl. If its state is expired, stop polling and wait for the user to confirm in chat, then call browser_resume_verification with the owning window and jobId. Otherwise repeat when ready is false.', {
    jobId: string, timeoutMs: integer(50, 30000),
  }, ['jobId'], true),
  tool('browser_job_result', 'jobResult', 'Read a completed MJS job’s managed JSON result in bounded text chunks. Continue with next as offset until done. For streaming rows (api.emit) or crawl/fanout jobs use browser_crawl_rows.', {
    jobId: string, offset: integer(0, 524288), limit: integer(1, 20000),
  }, ['jobId'], true),
  tool('browser_submit_job', 'submitJob', 'Run a standardized custom .mjs driver in background after user switches Profile to 批量采集. Read taskmaster://docs/job-contract first (provides 3 minimal templates and fast driver API: setResourceBlocking, goto, scroll, sleep, observe, act, extract, wait, feed, emit, emitBatch, step, checkpoint, progress, recovered).', {
    id, filename: { ...string, description: 'Absolute path to a local UTF-8 .mjs file of at most 256 KiB.' }, project, diagnostics,
  }, ['id', 'filename', 'project']),
  tool('browser_resume_job', 'resumeJob', 'Resume a paused/interrupted/failed job from its checkpoint, or set retryFailed:true to retry ONLY the failed URLs/Profiles of a crawl or fanout job without re-running succeeded items.', {
    id, jobId: string,
    retryFailed: { type: 'boolean', description: 'Retry ONLY failed items of a crawl or fanout job while preserving all already-succeeded rows.' },
  }, ['jobId']),
  tool('browser_script_versions', 'scriptVersions', 'List retained reusable MJS versions for this window Profile.', { id }, ['id'], true),
  tool('browser_rerun_script', 'rerunScript', 'Start one historical script version as a fresh job in the same Profile in collection mode.', {
    id, jobId: string,
  }, ['id', 'jobId']),
  tool('browser_stop_job', 'stopJob', 'Pause a background job while keeping its checkpoint available for later resume.', { jobId: string }, ['jobId']),
  tool('browser_cancel_job', 'cancelJob', 'Cancel the named task after the user confirms that exact task. Keeps existing results and marks the task as cancelled in the ledger so it cannot be resumed.', {
    jobId: string, userConfirmed: { type: 'boolean', const: true },
  }, ['jobId', 'userConfirmed']),
];

const toolsets = {
  interactive: new Set(['list', 'profiles', 'updateProfile', 'credentials', 'siteSkills', 'open', 'close', 'finishTask', 'service', 'requestCollection',
    'observe', 'find', 'wait', 'capture', 'diagnostic', 'extract', 'feed', 'pageErrors', 'act', 'batch', 'status', 'jobs', 'requestVerification', 'waitHandoff', 'resumeVerification']),
  crawl: new Set(['list', 'profiles', 'updateProfile', 'open', 'close', 'finishTask', 'service', 'requestCollection', 'waitCollection',
    'feed', 'status', 'crawl', 'fanout', 'crawlRows', 'jobs', 'waitJob', 'diagnostic', 'resumeJob', 'stopJob', 'cancelJob', 'requestVerification', 'waitHandoff', 'resumeVerification']),
  full: null,
};

function toolsFor(toolset) {
  if (!Object.hasOwn(toolsets, toolset)) throw Error('--toolset must be interactive, crawl or full');
  const actions = toolsets[toolset];
  return actions ? tools.filter(({ action }) => actions.has(action)) : tools;
}

function imageParts(data) {
  if (data?.type !== 'image' || data.mimeType !== 'image/jpeg' || typeof data.data !== 'string' ||
      !Number.isInteger(data.bytes) || data.bytes <= 0 || data.bytes > MAX_IMAGE_BYTES ||
      Buffer.byteLength(data.data, 'base64') !== data.bytes) {
    throw Error('Browser did not return a bounded JPEG image');
  }
  const { type, mimeType, data: pixels, ...metadata } = data;
  return { metadata, image: { type, mimeType, data: pixels } };
}

function mcpContent(action, data) {
  if (action === 'capture') {
    const { metadata, image } = imageParts(data);
    return [{ type: 'text', text: JSON.stringify(metadata) }, image];
  }
  if (action === 'diagnostic' && data?.image) {
    const { image: payload, ...metadata } = data;
    return [{ type: 'text', text: JSON.stringify(metadata) }, imageParts(payload).image];
  }
  return [{ type: 'text', text: JSON.stringify(data) }];
}

function makeClient(endpointFile, { launch, identity: defaultIdentity } = {}) {
  let connection = new http.Agent({ keepAlive: true });
  let resolveEndpoint = createEndpointResolver({ endpointFile, agent: connection, launch });
  let connectedEndpoint;

  function resetTransport() {
    connectedEndpoint = undefined;
    try { connection.destroy(); } catch {}
    connection = new http.Agent({ keepAlive: true });
    resolveEndpoint = createEndpointResolver({ endpointFile, agent: connection, launch });
  }

  function timeoutFor(action) {
    if (action === 'fanout') return 600_000;
    if (action === 'open' || action === 'close' || action === 'finishTask') return 90_000;
    return 60_000;
  }

  function postOnce(endpoint, body, identity, action, signal) {
    return new Promise((resolve, reject) => {
      const request = http.request({
        host: HOST,
        port: endpoint.port,
        path: ROUTE,
        method: 'POST',
        agent: connection,
        signal,
        headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body), ...(identity && {
            'X-Taskmaster-Agent-Id': identity.id, 'X-Taskmaster-Agent-Name': encodeURIComponent(identity.name),
          }) },
      }, response => {
        const chunks = [];
        let bytes = 0;
        response.on('data', part => {
          bytes += part.length;
          if (bytes > MAX_RESPONSE) response.destroy(Error('Browser result exceeds the response limit'));
          else chunks.push(part);
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
            if (response.statusCode !== 200) {
              reject(Object.assign(Error(data.error || 'Browser command failed'),
                { code: data.code, diagnostic: data.diagnostic, profileConflict: data.profileConflict, httpStatus: response.statusCode }));
            } else {
              resolve(data.result);
            }
          } catch (error) {
            reject(error);
          }
        });
      });
      request.setTimeout(timeoutFor(action), () => request.destroy(Error('Timed out waiting for TaskMaster Desktop')));
      request.on('error', error => {
        const wrapped = error.code === 'ECONNREFUSED'
          ? Object.assign(Error('TaskMaster Desktop is not reachable'), { code: 'ECONNREFUSED', transportError: true })
          : Object.assign(error, { transportError: ['ECONNRESET', 'EPIPE', 'ENOTFOUND', 'UND_ERR_SOCKET'].includes(error.code) });
        reject(wrapped);
      });
      request.end(body);
    });
  }

  const SAFE_REPLAY_ACTIONS = new Set(['list', 'profiles', 'service', 'status', 'observe', 'find', 'extract', 'jobs', 'crawlRows', 'diagnostic']);
  const isSafeReplay = (action, args) =>
    SAFE_REPLAY_ACTIONS.has(action) || (action === 'siteSkills' && (args?.mode === 'list' || args?.mode === 'read'));

  async function send(action, args, identity = defaultIdentity, { connectedOnly = false, noLaunch = false, signal } = {}) {
    signal?.throwIfAborted();
    const body = JSON.stringify({ action, args });
    if (Buffer.byteLength(body) > MAX_REQUEST) throw Error('Command exceeds the input limit');

    for (let attempt = 0; attempt < 2; attempt++) {
      let endpoint;
      if (connectedOnly) {
        endpoint = connectedEndpoint;
      } else if (noLaunch) {
        try { endpoint = JSON.parse(fsSync.readFileSync(endpointFile, 'utf8')); }
        catch { endpoint = null; }
      } else {
        endpoint = await resolveEndpoint();
      }
      signal?.throwIfAborted();
      if (!endpoint) throw Error('There is no active TaskMaster Desktop connection');
      connectedEndpoint = endpoint;
      try {
        return await postOnce(endpoint, body, identity, action, signal);
      } catch (error) {
        const beforeHandler = error?.code === 'ECONNREFUSED' || error?.httpStatus === 401 || error?.httpStatus === 403;
        const midFlightDrop = !beforeHandler && error?.transportError === true;
        if (midFlightDrop && !isSafeReplay(action, args)) {
          // Never replay a mutation whose bytes already reached the server; just reset transport for the NEXT call.
          resetTransport();
          throw error;
        }
        const retryable = !connectedOnly && !noLaunch && !signal?.aborted && attempt === 0 && (beforeHandler || midFlightDrop);
        if (!retryable) throw error;
        // Desktop likely restarted with a fresh port/token; reset keep-alive sockets and reconnect transparently.
        resetTransport();
        await delay(200, undefined, { ref: false });
      }
    }
  }

  return {
    send,
    hasEndpoint: () => Boolean(endpointFile && fsSync.existsSync(endpointFile)),
    close: () => connection.destroy(),
  };
}

async function serveMcp(client, input = process.stdin, output = process.stdout, { toolset = 'full', agentName, terminate } = {}) {
  const available = new Map(toolsFor(toolset).map(entry => [entry.tool.name, entry]));
  const { instructions, resources } = mcpGuides(toolset);
  const catalog = [...available.values()].map(entry => entry.tool);
  const lines = readline.createInterface({ input, crlfDelay: Infinity, terminal: false });
  const pending = new Set();
  const taskBoundaries = new Map();
  const identity = { id: 'mcp-' + randomUUID(), name: agentName || 'MCP Agent' };
  let initialized = false;
  let mayOwnTabs = false;
  let mayOwnProfile = false;
  let tabRequests = 0;
  let outputClosed = false;
  const closeOutput = () => {
    outputClosed = true;
    lines.close();
  };
  const termination = Promise.withResolvers();
  const onTerminate = () => {
    closeOutput();
    termination.resolve();
  };
  const send = (id, value) => {
    if (!outputClosed && !output.destroyed && !output.writableEnded) {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...value })}\n`);
    }
  };

  async function sendTaskBoundary(action, args) {
    const group = args.taskId;
    let state = taskBoundaries.get(group);
    if (!state) {
      state = { work: new Set(), barrier: Promise.resolve() };
      taskBoundaries.set(group, state);
    }
    const finish = action === 'finishTask';
    // A finish waits for this wave. New opens and actions wait behind that finish.
    const ready = finish ? Promise.allSettled(state.work) : state.barrier;
    const work = ready.then(async () => {
      terminate?.throwIfAborted();
      const options = terminate && { signal: terminate };
      if (finish) return client.send(action, args, identity, options);
      tabRequests += 1;
      try {
        const result = await client.send(action, args, identity, options);
        mayOwnTabs = true;
        return result;
      } catch (error) {
        // A transport or execution failure may follow a partially completed open.
        if (error.httpStatus !== 400) mayOwnTabs = true;
        throw error;
      } finally { tabRequests -= 1; }
    });
    if (finish) state.barrier = work.then(() => {}, () => {});
    state.work.add(work);
    try {
      return await work;
    } finally {
      state.work.delete(work);
      if (!state.work.size) taskBoundaries.delete(group);
    }
  }

  async function processLine(line) {
    let request;
    try {
      if (Buffer.byteLength(line) > MAX_REQUEST) throw Error('Input limit exceeded');
      request = JSON.parse(line);
    } catch {
      send(null, { error: { code: -32700, message: 'Invalid JSON line' } });
      return;
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      send(null, { error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    if (!Object.hasOwn(request, 'id')) return;

    const { id: requestId, method, params } = request;
    if (typeof requestId !== 'string' && !Number.isInteger(requestId)) {
      return send(null, { error: { code: -32600, message: 'Invalid request ID' } });
    }
    const result = value => send(requestId, { result: value });
    const error = (code, message) => send(requestId, { error: { code, message } });
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion;
      if (typeof protocolVersion !== 'string') return error(-32602, 'Expected protocolVersion');
      if (!initialized && !agentName) identity.name = sanitizeAgentName(params?.clientInfo?.name) || identity.name;
      initialized = true;
      return result({
        protocolVersion: PROTOCOLS.includes(protocolVersion) ? protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'taskmaster-desktop', version },
        instructions,
      });
    }
    if (method === 'ping') return result({});
    if (!initialized) return error(-32002, 'Initialize the server first');
    if (method === 'tools/list') return result({ tools: catalog });
    if (method === 'resources/list') {
      const staticItems = [...resources].map(([uri, { name }]) => ({ uri, name, mimeType: 'text/markdown' }));
      let dynamicSkills = null;
      if (client.hasEndpoint?.()) {
        dynamicSkills = await client.send('siteSkills', { mode: 'list' }, identity, { noLaunch: true }).catch(() => null);
      }
      const list = Array.isArray(dynamicSkills) ? dynamicSkills : loadBuiltinSiteSkillsSync();
      const skillItems = list
        .filter(s => s?.enabled !== false && s?.uri)
        .map(s => ({
          uri: s.uri,
          name: `Site Skill: ${s.name} (${(s.domains || []).join(', ')})`,
          description: s.summary || '',
          mimeType: 'text/markdown',
        }));
      return result({ resources: [...staticItems, ...skillItems] });
    }
    if (method === 'resources/read') {
      const uri = String(params?.uri || '');
      const resource = resources.get(uri);
      if (resource) return result({ contents: [{ uri, mimeType: 'text/markdown', text: resource.text }] });
      if (uri.startsWith('taskmaster://site-skills/')) {
        const skillId = uri.slice('taskmaster://site-skills/'.length);
        let fetched = null;
        if (client.hasEndpoint?.()) {
          fetched = await client.send('siteSkills', { mode: 'read', id: skillId }, identity, { noLaunch: true }).catch(() => null);
        }
        if (fetched?.text) {
          return result({ contents: [{ uri, mimeType: 'text/markdown', text: fetched.text }] });
        }
        const builtin = loadBuiltinSiteSkillsSync().find(s => s.id === skillId);
        if (builtin) {
          return result({ contents: [{ uri, mimeType: 'text/markdown', text: renderSkillMarkdown(builtin) }] });
        }
      }
      return error(-32002, 'Unknown TaskMaster Desktop resource');
    }
    if (method !== 'tools/call') return error(-32601, 'Method not found');

    const entry = available.get(params?.name);
    if (!entry) return error(-32602, 'Unknown browser tool');
    try {
      const args = params.arguments ?? {};
      if (typeof args !== 'object' || Array.isArray(args)) return error(-32602, 'Expected a tool argument object');
      const taskBoundary = entry.action === 'open' || entry.action === 'finishTask' ||
        (['act', 'batch'].includes(entry.action) && args.taskId !== undefined);
      if (taskBoundary && args.taskId !== undefined && (typeof args.taskId !== 'string' || !TASK_ID.test(args.taskId))) {
        return error(-32602, 'Expected taskId to contain 1–80 letters, digits, hyphens or underscores, starting with a letter or digit');
      }
      if (entry.action === 'finishTask' && Object.keys(args).some(key => key !== 'taskId')) {
        return error(-32602, 'Only taskId is accepted when finishing a browser task');
      }
      if (entry.action === 'open' && (args.ephemeral !== undefined && typeof args.ephemeral !== 'boolean' ||
          args.ephemeral === true && (!args.taskId || args.profile !== undefined || args.newProfile !== undefined))) {
        return error(-32602, 'Ephemeral Profiles require taskId and cannot be combined with profile or newProfile');
      }
      if (PROFILE_LEASE_ACTIONS.has(entry.action)) mayOwnProfile = true;
      const data = taskBoundary ? await sendTaskBoundary(entry.action, args)
        : await client.send(entry.action, entry.action === 'list' ? { limit: 20, ...args } : args, identity);
      if (data?.openedWindowId || (Array.isArray(data?.results) && data.results.some(result => result?.openedWindowId))) {
        mayOwnTabs = true;
      }
      return result({ content: mcpContent(entry.action, data) });
    } catch (cause) {
      const text = cause.code ? `${cause.code}: ${cause.message}` : cause.message;
      return result({ isError: true, content: [{ type: 'text', text }, ...(cause.diagnostic || cause.profileConflict ?
        [{ type: 'text', text: JSON.stringify({ diagnostic: cause.diagnostic, profileConflict: cause.profileConflict }) }] : [])] });
    }
  }

  output.on('close', closeOutput);
  output.on('error', closeOutput);
  terminate?.addEventListener('abort', onTerminate, { once: true });
  if (terminate?.aborted) onTerminate();
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const work = processLine(line);
      pending.add(work);
      work.then(() => pending.delete(work), () => pending.delete(work));
    }
  } finally {
    const settled = Promise.allSettled(pending);
    if (terminate) await Promise.race([settled, termination.promise.then(() => delay(1250, undefined, { ref: false }))]);
    else await settled;
    if (mayOwnTabs || tabRequests || mayOwnProfile) {
      const signal = AbortSignal.timeout(terminate?.aborted ? 2500 : 5000);
      await client.send('disconnectTaskSession', {}, identity, { connectedOnly: true, signal }).catch(() => {});
    }
    terminate?.removeEventListener('abort', onTerminate);
    output.off('close', closeOutput);
    output.off('error', closeOutput);
  }
}

const usage = `TaskMaster Desktop browser commands

  list
  profiles
  open [<url>] [--profile <name-or-id> | --new-profile <name>]
  service
  wake
  request-collection <id> <reason>
  wait-collection <id> [--after <revision>] [--timeout <milliseconds>]
  observe <id> [--since <revision>] [--scope <text>] [--frame <frame-id>] [--limit <count>]
  find <id> <query> [--role <role>] [--scope <text>] [--frame <frame-id>] [--limit <count>] [--focused] [--exact] [--context <name>] [--task]
  wait <id> <text-or-json> [--frame <frame-id>] [--timeout <milliseconds>] [--since <revision>] [--scope <text>] [--limit <count>]
  capture <id> [<ref> | --rect '<json>' | --full-page] --revision <revision> [--frame <top-frame-id>] [--output <file>]
  viewport <id> <width> <height> | viewport <id> reset
    [--quality <number>] [--max-width <pixels>] [--max-height <pixels>] [--max-bytes <bytes>]
  extract <id> <selector> --fields '<json>' [--frame <frame-id>] [--offset <row>] [--limit <rows>] [--revision <revision>]
  feed <id> <start|read|stop> [--prefix <path>] [--after <cursor>] [--limit <rows>] [--max-bytes <bytes>]
  errors <id> <start|read|stop> [--after <cursor>] [--limit <rows>]
  click <id> <ref> [--revision <revision>] [--wait-for <text-or-json>] [--scope <text>]
  click-match <id> <name> --role <${CLICK_MATCH_ROLES.join('|')}> [--context <name>] [--frame <frame-id>] --wait-for <text-or-json>
  set-checked <id> --name <name> --checked <true|false> [--context <name>] [--frame <frame-id>] [--receipt]
  upload <id> <ref> <absolute-path> [<absolute-path> ...] --revision <revision> [--frame <frame-id>] [--op <action-id>] [--receipt]
  upload-chooser <id> <ref> <absolute-path> [<absolute-path> ...] --revision <revision>
  click-at|hover-at <id> <x> <y> --capture <capture-id>
  drag <id> <x> <y> <to-x> <to-y> --capture <capture-id>
  wheel-at <id> <x> <y> --capture <capture-id> [--delta-x <pixels>] [--delta-y <pixels>]
  dblclick|right-click <id> <ref> --revision <revision>
  type <id> <focus-id> <text>
  paste-image <id> <focus-id> <absolute-image-path> [--wait-for <text-or-json>]
  fill <id> <ref> <text> [--revision <revision>]
  press <id> <key> [--ref <ref>] [--frame <frame-id>] [--revision <revision>] [--wait-for <text-or-json>]
  select-option <id> <ref> <value-or-label> [--label] [--revision <revision>]
  hover <id> <ref> [--revision <revision>] [--wait-for <text-or-json>]
  navigate <id> <url>
  back|reload <id>
  scroll <id> [--direction <direction>] [--amount <pixels>]
  batch <id> '<json-array>'
  status <id>
  request-verification <id> <reason> [--job <job-id>]
  wait-handoff <id> [--after <revision>] [--timeout <milliseconds>]
  crawl <id> '<project-json>'
  crawl-rows <id> <job-id> [--after <rows>] [--limit <rows>] [--no-links] [--max-text-chars <characters>]
  jobs [id] [--recoverable] [--limit <jobs>]
  submit-job <id> <filename> --project '<json-object>'
  resume-job [<id>] <job-id>
  script-versions <id>
  rerun-script <id> <job-id>
  stop-job <job-id>
  cancel-job <job-id> --confirm
  mcp [--toolset interactive|crawl|full]

Supply --op <id> for replay safety on a direct action.
Use --geometry on observe, find, wait, batch, or a direct action to include available snapshot coordinates.
Structured crawl requires collection mode on the window’s profile. MJS submission uses its separate batch permission.
Use --receipt on wait or a direct action when confirmation alone suffices. Blockers and failures keep their evidence.
Use --endpoint <file> or TASKMASTER_ENDPOINT_FILE to select a local desktop endpoint.
Supply --agent <name> to label local browser activity.
The installed client wakes the desktop service on the first command when needed.
`;

function jsonValue(value, label) {
  try { return JSON.parse(value); } catch { throw Error(`${label} must be valid JSON`); }
}

function objectValue(value, label) {
  const object = jsonValue(value, label);
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw Error(`${label} must be a JSON object`);
  return object;
}

function optionInteger(value, label, min, max) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!value.trim() || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw Error(`${label} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function conditionValue(condition, label) {
  return condition?.trimStart().startsWith('{') ? objectValue(condition, label) : condition;
}

function getCommand(command, positionals, values) {
  const [window, arg, text] = positionals;
  const withWindow = {
    observe: 1, find: 2, wait: 2, extract: 2, feed: 2, errors: 2, crawl: 2, 'crawl-rows': 2,
    click: 2, 'click-match': 2, 'set-checked': 1, fill: 3, press: 2, hover: 2, dblclick: 2, 'right-click': 2, 'select-option': 3, navigate: 2, back: 1,
    reload: 1, scroll: 1, batch: 2, status: 1, 'submit-job': 2, 'resume-job': 2, 'stop-job': 1, 'cancel-job': 1,
    'request-verification': 2, 'wait-handoff': 1, 'wait-collection': 1, 'script-versions': 1, 'rerun-script': 2,
  };
  if (command === 'list' && !positionals.length) return ['list', {}];
  if (command === 'profiles' && !positionals.length) return ['profiles', {}];
  if (['service', 'wake'].includes(command) && !positionals.length) return ['service', {}];
  if (command === 'open' && positionals.length <= 1) {
    const profile = values.profile;
    const newProfile = values['new-profile'];
    if (profile !== undefined && newProfile !== undefined) throw Error('Choose --profile or --new-profile');
    if ([profile, newProfile].some(value => value !== undefined && (!value.trim() || value.length > PROFILE_VALUE_LIMIT))) {
      throw Error('A profile name or ID must be 1 to ' + PROFILE_VALUE_LIMIT + ' characters');
    }
    return ['open', { url: window, profile, newProfile }];
  }
  if (command === 'request-collection' && positionals.length === 2) {
    if (!window.trim() || !arg.trim() || arg.length > COLLECTION_REASON_LIMIT) {
      throw Error('Provide a window ID and a collection reason of up to ' + COLLECTION_REASON_LIMIT + ' characters');
    }
    return ['requestCollection', { id: window, reason: arg }];
  }
  if (command === 'jobs' && positionals.length < 2) return ['jobs', { ...(window && { id: window }),
    ...(values.recoverable && { recoverableOnly: true }), limit: optionInteger(values.limit, '--limit', 1, 100) }];
  if (command === 'resume-job' && positionals.length === 1) return ['resumeJob', { jobId: window }];
  if (command === 'upload' || command === 'upload-chooser') {
    const files = positionals.slice(2);
    if (!window?.trim() || !arg?.trim() || !values.revision?.trim() || values['wait-for'] !== undefined || !validUploadPaths(files)) {
      throw Error(`upload needs a window ID, ref, --revision, and 1–${MAX_UPLOAD_FILES} absolute local file paths`);
    }
    return ['act', { id: window, type: command === 'upload' ? 'upload' : 'uploadChooser', ref: arg, revision: values.revision, frameId: values.frame, files,
      operationId: values.op, scope: values.scope,
      ...(values.geometry && { geometry: true }), ...(values.receipt && { receiptOnly: true }) }];
  }
  if (command === 'capture') {
    if (positionals.length < 1 || positionals.length > 2 || arg === '' ||
        (arg !== undefined && values.rect !== undefined) ||
        (values['full-page'] && (arg !== undefined || values.rect !== undefined)) || !values.revision) {
      throw Error('capture needs a window ID, --revision and at most one of ref, --rect and --full-page');
    }
    return [command, { id: window, ...(arg ? { ref: arg } : values.rect !== undefined ? { rect: objectValue(values.rect, '--rect') } : {}),
      ...(values['full-page'] && { fullPage: true }),
      revision: values.revision, frameId: values.frame, quality: optionInteger(values.quality, '--quality', 35, 85),
      maxWidth: optionInteger(values['max-width'], '--max-width', 16, MAX_IMAGE_SIDE),
      maxHeight: optionInteger(values['max-height'], '--max-height', 16, values['full-page'] ? MAX_LONG_IMAGE_HEIGHT : MAX_IMAGE_SIDE),
      maxBytes: optionInteger(values['max-bytes'], '--max-bytes', 4096, MAX_IMAGE_BYTES) }];
  }
  if (command === 'viewport') {
    if (window && arg === 'reset' && positionals.length === 2) return ['setViewport', { id: window, reset: true }];
    if (!window || positionals.length !== 3) throw Error('viewport needs a window ID and either width and height or reset');
    return ['setViewport', { id: window,
      width: optionInteger(arg, 'width', MIN_VIEWPORT_SIDE, MAX_VIEWPORT_WIDTH),
      height: optionInteger(text, 'height', MIN_VIEWPORT_SIDE, MAX_VIEWPORT_HEIGHT) }];
  }
  if (Object.hasOwn(coordinateCommands, command)) {
    const expected = command === 'drag' ? 5 : 3;
    if (positionals.length !== expected || !values.capture || values.frame !== undefined) {
      throw Error('Provide the window, image-pixel coordinates and --capture');
    }
    const pointAt = index => ({ x: optionInteger(positionals[index], 'x', 0, MAX_IMAGE_SIDE - 1),
      y: optionInteger(positionals[index + 1], 'y', 0, MAX_IMAGE_SIDE - 1) });
    return ['act', { id: window, type: coordinateCommands[command], captureId: values.capture, point: pointAt(1),
      ...(command === 'drag' && { to: pointAt(3) }), operationId: values.op, waitFor: conditionValue(values['wait-for'], '--wait-for'),
      ...(command === 'wheel-at' && { deltaX: optionInteger(values['delta-x'], '--delta-x', -4000, 4000),
        deltaY: optionInteger(values['delta-y'], '--delta-y', -4000, 4000) }),
      ...(values.receipt && { receiptOnly: true }), ...(values.geometry && { geometry: true }) }];
  }
  if (command === 'type' || command === 'paste-image') {
    if (positionals.length !== 3) throw Error('Provide the window, current focus ID, and text or image path');
    return ['act', { id: window, type: command === 'type' ? 'type' : 'pasteImage', focusId: arg,
      ...(command === 'type' ? { text } : { imagePath: text }), operationId: values.op,
      waitFor: conditionValue(values['wait-for'], '--wait-for'), ...(values.geometry && { geometry: true }),
      ...(values.receipt && { receiptOnly: true }) }];
  }
  if (!Object.hasOwn(withWindow, command) || positionals.length !== withWindow[command]) {
    throw Error(`Invalid command or arguments: ${command}`);
  }

  const args = { id: window, ...(values.geometry && { geometry: true }), ...(values.receipt && { receiptOnly: true }) };
  if (command === 'observe') {
    const { since, scope } = values;
    return [command, { ...args, since, scope, frameId: values.frame, ...(values.focus && { focus: true }),
      limit: optionInteger(values.limit, '--limit', 1, 200) }];
  }
  if (command === 'find') return [command, { ...args, query: arg, scope: values.scope, role: values.role,
    frameId: values.frame, limit: optionInteger(values.limit, '--limit', 1, 120), ...(values.focused && { focused: true }),
    ...(values.exact && { exact: true }), ...(values.task && { task: true }), context: values.context }];
  if (command === 'wait') return [command, { ...args, condition: conditionValue(arg, 'wait condition'), frameId: values.frame,
    timeoutMs: optionInteger(values.timeout, '--timeout', 1, 30000), since: values.since, scope: values.scope,
    limit: optionInteger(values.limit, '--limit', 1, 120) }];
  if (command === 'extract') return [command, { ...args, selector: arg, fields: objectValue(values.fields, '--fields'),
    frameId: values.frame, revision: values.revision, limit: optionInteger(values.limit, '--limit', 1, 200),
    offset: optionInteger(values.offset, '--offset', 0, Number.MAX_SAFE_INTEGER) }];
  if (command === 'feed') {
    if (!['start', 'read', 'stop'].includes(arg)) throw Error('feed mode must be start, read or stop');
    if (arg === 'start' && !values.prefix) throw Error('feed start requires --prefix');
    return [command, { ...args, mode: arg, prefix: values.prefix,
      after: optionInteger(values.after, '--after', 0, Number.MAX_SAFE_INTEGER),
      limit: optionInteger(values.limit, '--limit', 1, 20),
      maxBytes: optionInteger(values['max-bytes'], '--max-bytes', 512, 65536) }];
  }
  if (command === 'errors') {
    if (!['start', 'read', 'stop'].includes(arg)) throw Error('errors mode must be start, read or stop');
    if (arg !== 'read' && (values.after !== undefined || values.limit !== undefined)) {
      throw Error('Only errors read accepts --after and --limit');
    }
    return ['pageErrors', { ...args, mode: arg, after: optionInteger(values.after, '--after', 0, Number.MAX_SAFE_INTEGER),
      limit: optionInteger(values.limit, '--limit', 1, MAX_PAGE_ERRORS_READ) }];
  }
  if (command === 'crawl') return [command, { ...args, project: objectValue(arg, 'crawl project') }];
  if (command === 'crawl-rows') return ['crawlRows', { ...args, jobId: arg,
    after: optionInteger(values.after, '--after', 0, 5000), limit: optionInteger(values.limit, '--limit', 1, 100),
    ...(values['no-links'] ? { includeLinks: false } : {}),
    maxTextChars: optionInteger(values['max-text-chars'], '--max-text-chars', 0, 65536) }];
  if (command === 'status') return [command, args];
  if (command === 'request-verification') return ['requestVerification', { id: window, reason: arg, jobId: values.job }];
  if (command === 'wait-handoff') return ['waitHandoff', { id: window, after: optionInteger(values.after, '--after', 0, Number.MAX_SAFE_INTEGER),
    timeoutMs: optionInteger(values.timeout, '--timeout', 50, 30000) }];
  if (command === 'wait-collection') return ['waitCollection', { id: window, after: optionInteger(values.after, '--after', 0, Number.MAX_SAFE_INTEGER),
    timeoutMs: optionInteger(values.timeout, '--timeout', 50, 30000) }];
  if (command === 'script-versions') return ['scriptVersions', { id: window }];
  if (command === 'rerun-script') return ['rerunScript', { id: window, jobId: arg }];
  if (command === 'batch') {
    const steps = jsonValue(arg, 'actions');
    if (!Array.isArray(steps) || !steps.length || steps.length > MAX_FORM_STEPS) throw Error(`Supply 1 to ${MAX_FORM_STEPS} actions`);
    if (steps.length > 1 && !validFormBatch(steps)) throw Error('A multi-step batch only accepts exact named fill, selectOption and setChecked edits.');
    return [command, { ...args, steps }];
  }
  if (command === 'submit-job') {
    return ['submitJob', { ...args, filename: path.resolve(arg), project: objectValue(values.project, '--project') }];
  }
  if (command === 'resume-job') return ['resumeJob', { ...args, jobId: arg }];
  if (command === 'stop-job') return ['stopJob', { jobId: window }];
  if (command === 'cancel-job') {
    if (!values.confirm) throw Error('cancel-job requires --confirm for the selected task');
    return ['cancelJob', { jobId: window, userConfirmed: true }];
  }

  if (command === 'set-checked') {
    if (!values.name?.trim() || !['true', 'false'].includes(values.checked)) {
      throw Error('set-checked needs --name and --checked true or false');
    }
    if (values['wait-for'] !== undefined) throw Error('set-checked verifies the requested checkbox state');
    return ['act', { ...args, type: 'setChecked', match: { name: values.name, role: 'checkbox', context: values.context, frameId: values.frame },
      checked: values.checked === 'true', operationId: values.op, scope: values.scope }];
  }
  const waitFor = conditionValue(values['wait-for'], '--wait-for');
  if (command === 'click-match') {
    if (!arg.trim() || !CLICK_MATCH_ROLES.includes(values.role) || !values['wait-for']?.trim()) {
      throw Error(`click-match needs a control name, --role (${CLICK_MATCH_ROLES.join(', ')}), and --wait-for`);
    }
    return ['act', { ...args, type: 'click', match: { name: arg, role: values.role, context: values.context, frameId: values.frame },
      revision: values.revision, operationId: values.op, scope: values.scope, waitFor }];
  }
  const amount = values.amount === undefined ? undefined : Number(values.amount);
  if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0)) throw Error('--amount must be positive');
  if (values.direction && !['up', 'down', 'left', 'right'].includes(values.direction)) {
    throw Error('--direction must be up, down, left or right');
  }
  if (command === 'press' && (!pressKeys.includes(arg) || (arg !== 'Escape' && !values.ref?.trim()))) {
    throw Error('Use a supported key with --ref. Escape can use current focus');
  }
  const type = command === 'select-option' ? 'selectOption' : command === 'right-click' ? 'rightClick' : command;
  return ['act', { ...args, type,
    revision: values.revision, operationId: values.op, scope: values.scope, waitFor,
    ...(command === 'navigate' && { url: arg }),
    ...(['click', 'fill', 'hover', 'select-option', 'dblclick', 'right-click'].includes(command) && { ref: arg }),
    ...(command === 'fill' && { text }),
    ...(command === 'press' && { key: arg, ref: values.ref, frameId: values.frame }),
    ...(command === 'select-option' && { option: values.label ? { label: text } : { value: text } }),
    ...(command === 'scroll' && { amount, direction: values.direction }),
  }];
}

async function runCli(argv = process.argv.slice(2)) {
  let client;
  try {
    const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
      help: { type: 'boolean', short: 'h' }, endpoint: { type: 'string' }, agent: { type: 'string' },
      since: { type: 'string' }, scope: { type: 'string' }, limit: { type: 'string' },
      revision: { type: 'string' }, 'wait-for': { type: 'string' }, project: { type: 'string' },
      direction: { type: 'string' }, amount: { type: 'string' }, op: { type: 'string' },
      'delta-x': { type: 'string' }, 'delta-y': { type: 'string' }, focus: { type: 'boolean' },
      role: { type: 'string' }, timeout: { type: 'string' }, rect: { type: 'string' }, capture: { type: 'string' }, quality: { type: 'string' },
      'max-width': { type: 'string' }, 'max-height': { type: 'string' }, 'max-bytes': { type: 'string' }, 'full-page': { type: 'boolean' },
      fields: { type: 'string' }, after: { type: 'string' }, offset: { type: 'string' },
      'no-links': { type: 'boolean' }, 'max-text-chars': { type: 'string' },
      prefix: { type: 'string' }, output: { type: 'string' }, toolset: { type: 'string' },
      frame: { type: 'string' }, focused: { type: 'boolean' }, geometry: { type: 'boolean' }, receipt: { type: 'boolean' },
      exact: { type: 'boolean' }, context: { type: 'string' }, name: { type: 'string' }, checked: { type: 'string' },
      task: { type: 'boolean' }, ref: { type: 'string' }, label: { type: 'boolean' },
      job: { type: 'string' }, recoverable: { type: 'boolean' }, confirm: { type: 'boolean' },
      profile: { type: 'string' }, 'new-profile': { type: 'string' },
    } });
    const [command, ...args] = positionals;
    if (values.help || !command || command === 'help') {
      process.stdout.write(usage);
      return 0;
    }
    if (values.output && command !== 'capture') throw Error('--output is only available for capture');
    if (values.recoverable !== undefined && command !== 'jobs') throw Error('--recoverable is only available for jobs');
    if (values.confirm !== undefined && command !== 'cancel-job') throw Error('--confirm is only available for cancel-job');
    if (values.capture !== undefined && !Object.hasOwn(coordinateCommands, command)) throw Error('--capture is only for coordinate actions');
    if (values.focus !== undefined && command !== 'observe') throw Error('--focus is only for observe');
    if ((values['delta-x'] !== undefined || values['delta-y'] !== undefined) && command !== 'wheel-at') {
      throw Error('--delta-x and --delta-y are only for wheel-at');
    }
    if ((values.profile !== undefined || values['new-profile'] !== undefined) && command !== 'open') {
      throw Error('--profile and --new-profile are only available for open');
    }
    if (values.focused !== undefined && command !== 'find') throw Error('--focused is only available for find');
    if (values['full-page'] !== undefined && command !== 'capture') throw Error('--full-page is only available for capture');
    if (values.exact !== undefined && command !== 'find') throw Error('--exact is only available for find');
    if (values.task !== undefined && command !== 'find') throw Error('--task is only available for find');
    if (values.ref !== undefined && command !== 'press') throw Error('--ref is only available for press');
    if (values.label !== undefined && command !== 'select-option') throw Error('--label is only available for select-option');
    if (values.context !== undefined && !['find', 'click-match', 'set-checked'].includes(command)) {
      throw Error('--context is only available for find, click-match and set-checked');
    }
    if ((values.name !== undefined || values.checked !== undefined) && command !== 'set-checked') {
      throw Error('--name and --checked are only available for set-checked');
    }
    if (values.geometry !== undefined && !GEOMETRY_COMMANDS.has(command)) {
      throw Error('--geometry is only available for observe, find, wait, batch and direct browser actions');
    }
    if (values.receipt !== undefined && !RECEIPT_COMMANDS.has(command)) {
      throw Error('--receipt is only available for wait and direct browser actions');
    }
    if (values.toolset !== undefined && command !== 'mcp') throw Error('--toolset is only available for mcp');
    if (values.frame !== undefined) {
      if (!['capture', 'click-match', 'extract', 'find', 'observe', 'set-checked', 'upload', 'wait', 'press'].includes(command)) {
        throw Error('--frame is only available for capture, click-match, extract, find, observe, set-checked, upload, wait and press');
      }
      if (!values.frame.trim()) throw Error('--frame requires a frame ID');
    }
    if (values.endpoint !== undefined && !values.endpoint.trim()) throw Error('--endpoint requires a file');
    const launch = desktopLauncher({ explicitEndpoint: values.endpoint !== undefined });
    const explicitName = sanitizeAgentName(values.agent);
    if (values.agent !== undefined && !explicitName) throw Error('--agent requires a readable name');
    const cliName = explicitName || 'TaskMaster CLI';
    const identity = { id: 'cli-' + createHash('sha256').update(cliName).digest('hex').slice(0, 24), name: cliName };
    client = makeClient(values.endpoint ?? defaultEndpointFile(), { launch, identity });
    if (command === 'mcp') {
      if (args.length) throw Error('mcp does not accept positional arguments');
      const termination = process.platform === 'win32' ? undefined : new AbortController();
      const onTerminate = () => termination.abort();
      if (termination) process.once('SIGTERM', onTerminate);
      try {
        await serveMcp(client, process.stdin, process.stdout,
          { toolset: values.toolset, agentName: explicitName, terminate: termination?.signal });
        if (termination?.signal.aborted) return 143;
      } finally {
        if (termination) process.off('SIGTERM', onTerminate);
      }
    } else {
      let data = await client.send(...getCommand(command, args, values));
      if (values.output) {
        const { image, metadata } = imageParts(data);
        const file = path.resolve(values.output);
        await fs.writeFile(file, Buffer.from(image.data, 'base64'), { flag: 'wx', mode: 0o600 });
        data = { ...metadata, file, mimeType: image.mimeType };
      }
      process.stdout.write(`${JSON.stringify(data)}\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error.code ? `${error.code}: ` : ''}${error.message}\n`);
    return 1;
  } finally {
    client?.close();
  }
}

if (require.main === module) runCli().then(code => { process.exitCode = code; });

module.exports = { runCli, serveMcp, makeClient, toolsFor };
