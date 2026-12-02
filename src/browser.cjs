'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { PageSignals } = require('./page-signals.cjs');
const { FrameSessions, flattenFrames } = require('./frame-sessions.cjs');
const { extractionOptions, readRows, checkSelector, selectorValue } = require('./dom-read.cjs');
const { classifyPageResource, RESOURCE_EVIDENCE_ATTRIBUTES } = require('./page-resources.cjs');
const { canFocus, measureFocusedCandidates, focusSignature } = require('./focused-find.cjs');

const ACTIONABLE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton',
  'treeitem', 'listbox', 'menu', 'fileupload', 'disclosuretriangle',
]);
const READABLE = new Set(['heading', 'status', 'alert', 'dialog', 'alertdialog']);
const FIELDS = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const CONTEXT = new Set(['row', 'listitem', 'group', 'menu', 'dialog', 'alertdialog', 'form',
  'region', 'tabpanel', 'table', 'grid', 'treegrid', 'article', 'complementary', 'navigation']);
const STATES = new Set(['disabled', 'readonly', 'checked', 'pressed', 'selected', 'expanded', 'required', 'focused', 'modal']);
const COMPACT_ROLES = [...new Set([...ACTIONABLE, ...READABLE, ...CONTEXT, 'statictext', 'cell', 'rowheader', 'columnheader'])];
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const DISMISS_LABEL = /\b(?:close|dismiss|cancel|not now)\b|关闭|取消|稍后/i;

function compact(value, max = 120) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function boundedNumber(value, fallback, min, max) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

function contextError(code, message, hit) {
  return Object.assign(new Error(message), { code, hit });
}

function coveringElement(hit, sessionId, message) {
  return contextError('not_actionable', message,
    { ...hit, sessionId });
}

function originUrl(value) {
  if (typeof value !== 'string') throw contextError('invalid_url', 'A website URL is required.');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw contextError('invalid_url', 'Enter a complete HTTP or HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw contextError('invalid_url', 'Only HTTP and HTTPS URLs without credentials are supported.');
  }
  return url.href;
}

function documentKey(frame) {
  return `${frame.sessionId || 'root'}:${frame.id}:${frame.loaderId || ''}`;
}

function topologyMatchesCDP(ledger, frames) {
  return frames[0]?.id === ledger.keys().next().value && frames.every(({ id, loaderId, parentId }) => {
    const frame = ledger.get(id);
    return frame && (!loaderId || frame.loaderId === loaderId) && (!parentId || frame.parentId === parentId);
  });
}

function sameFrameTopology(before, after) {
  if (before.size !== after.size) return false;
  const next = after.values();
  for (const frame of before.values()) {
    const current = next.next().value;
    if (frame.id !== current.id || frame.loaderId !== current.loaderId || frame.parentId !== current.parentId) return false;
  }
  return true;
}

function topologyHasDocument(ledger, target) {
  const { sessionId } = target;
  if (target.frameId) {
    const frame = ledger.get(target.frameId);
    return frame && documentKey({ ...frame, sessionId }) === target.document;
  }
  for (const frame of ledger.values()) {
    if (documentKey({ ...frame, sessionId }) === target.document) return true;
  }
  return false;
}

function linkCompactNodes(nodes) {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  for (const node of nodes) {
    const parent = byId.get(node.parentId);
    if (parent) (parent.childIds ||= []).push(node.nodeId);
  }
  return nodes;
}

function materializeNativeScene(reply, baseline) {
  if (typeof reply?.revision !== 'string' || !reply.revision || !Array.isArray(reply.nodes) ||
      typeof reply.truncated !== 'boolean' || !reply.nodes.every(node => typeof node?.nodeId === 'string' && node.nodeId)) return null;
  const changes = new Map(reply.nodes.map(node => [node.nodeId, node]));
  if (changes.size !== reply.nodes.length) return null;
  if (reply.mode === 'full') return reply.nodes;
  if (!baseline) return null;

  const { removedNodeIds = [], nodeOrder } = reply;
  if (!Array.isArray(removedNodeIds)) return null;
  if (reply.mode === 'unchanged') {
    return baseline.revision === reply.revision && !changes.size && !removedNodeIds.length && !nodeOrder
      ? baseline.nodes : null;
  }
  if (reply.mode !== 'delta' || baseline.revision === reply.revision) return null;
  const byId = new Map(baseline.nodes.map(node => [node.nodeId, node]));
  for (const nodeId of removedNodeIds) if (changes.has(nodeId) || !byId.delete(nodeId)) return null;
  for (const [nodeId, node] of changes) {
    if (!byId.has(nodeId) && !nodeOrder) return null;
    byId.set(nodeId, node);
  }
  if (nodeOrder === undefined) return [...byId.values()];
  if (!Array.isArray(nodeOrder) || nodeOrder.length !== byId.size || new Set(nodeOrder).size !== byId.size ||
      !nodeOrder.every(nodeId => byId.has(nodeId))) return null;
  return nodeOrder.map(nodeId => byId.get(nodeId));
}

function nodeLocationKey(sessionId, frameId, backendId) {
  return `${sessionId || 'root'}:${frameId}:${backendId}`;
}

function viewportFor(metrics, sessionId) {
  return sessionId ? metrics?.cssLayoutViewport : metrics?.cssVisualViewport || metrics?.cssLayoutViewport;
}

function fieldValue(node) {
  const raw = node.value?.value;
  return typeof raw === 'number' ? raw : compact(raw, 120) || undefined;
}

function layoutIndex(response, viewport, sessionId, wantedByFrame) {
  const result = new Map();
  const strings = response?.strings || [];
  const root = response?.documents?.[0];
  if (!root) return result;

  for (const document of response.documents) {
    const frameId = strings[document.frameId];
    const wanted = wantedByFrame.get(frameId);
    if (!wanted?.size) continue;
    const positions = document.layout || {};
    for (const [nodeIndex, backendId] of (document.nodes?.backendNodeId || []).entries()) {
      if (!wanted.has(backendId)) continue;
      const attributes = document.nodes.attributes?.[nodeIndex] || [];
      for (let index = 0; index + 1 < attributes.length; index += 2) {
        if (strings[attributes[index]] === 'type' && strings[attributes[index + 1]]?.toLowerCase() === 'password') {
          result.set(nodeLocationKey(sessionId, frameId, backendId), { password: true });
        }
      }
    }
    // Child-frame bounds are relative to their own document and may be outside the parent viewport.
    if (document !== root) continue;
    for (const [index, bounds] of (positions.bounds || []).entries()) {
      const backendId = document.nodes?.backendNodeId?.[positions.nodeIndex[index]];
      if (!wanted.has(backendId) || !Array.isArray(bounds)) continue;
      const [x, y, width, height] = bounds;
      const left = x - (viewport?.pageX ?? document.scrollOffsetX ?? 0);
      const top = y - (viewport?.pageY ?? document.scrollOffsetY ?? 0);
      const key = nodeLocationKey(sessionId, frameId, backendId);
      const inView = width > 0 && height > 0 && left + width > 0 && top + height > 0
        && left < (viewport?.clientWidth ?? Infinity) && top < (viewport?.clientHeight ?? Infinity);
      result.set(key, { ...result.get(key), inView });
    }
  }
  return result;
}

function supportedRole(node) {
  if (node.ignored || node.backendDOMNodeId === undefined) return undefined;
  const role = node.role?.value?.toLowerCase();
  return ACTIONABLE.has(role) || READABLE.has(role) ? role : undefined;
}

function axContext(node, byId) {
  const ancestors = [];
  const labels = [];
  const name = compact(node.name?.value);
  let parent = byId.get(node.parentId);
  for (let depth = 0; parent && depth < 32; depth += 1) {
    if (parent.backendDOMNodeId !== undefined) ancestors.push(parent.backendDOMNodeId);
    const role = parent.role?.value?.toLowerCase();
    if (labels.length < 4 && CONTEXT.has(role)) {
      let label = compact(parent.name?.value, 100);
      if (!label && ['row', 'listitem'].includes(role)) {
        label = compact((parent.childIds || []).slice(0, 12)
          .map((id) => byId.get(id))
          .filter((child) => child && child.nodeId !== node.nodeId)
          .map((child) => child.name?.value || '')
          .filter(Boolean).join(' | '), 100);
      }
      if (label && label !== name && !labels.includes(label)) labels.push(label);
    }
    parent = byId.get(parent.parentId);
  }
  return { text: labels[0], path: labels.slice(1), ancestors };
}

function searchable(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function ranked(entries, query, role, frames) {
  const needle = searchable(query);
  const words = [...new Set([...segmenter.segment(query)].filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => searchable(segment)).filter(Boolean))];
  const frameNames = new Map([...frames.values()].map(frame => [frame.id, searchable(frame.name)]));
  return entries.map((entry, index) => {
    const { name, context, contextPath, description, role: actual, inView, state, value } = entry.data;
    if (role && role !== actual) return null;
    const title = searchable(name);
    const nearby = searchable(context);
    const outer = (contextPath || []).map(searchable);
    const frame = frameNames.get(entry.frameId) || '';
    const detail = searchable(description);
    const field = searchable(value);
    const sources = new Set();
    let coverage = 0;
    let nameMatches = 0;
    for (const word of words) {
      const inName = title.includes(word);
      const inContext = nearby.includes(word) || outer.some(label => label.includes(word));
      const inFrame = frame.includes(word);
      const inDescription = detail.includes(word);
      const inValue = field.includes(word);
      if (!inName && !inContext && !inFrame && !inDescription && !inValue) continue;
      coverage += 1;
      if (inName) { nameMatches += 1; sources.add('name'); }
      if (inContext) sources.add('context');
      if (inFrame) sources.add('frame');
      if (inDescription) sources.add('description');
      if (inValue) sources.add('value');
    }
    const exact = (title + nearby).includes(needle) || (nearby + title).includes(needle);
    if (!exact && !coverage) return null;
    const score = (exact ? 18 : 0) + coverage * 12 + nameMatches * 3
      + (inView === true ? 2 : 0) + (ACTIONABLE.has(actual) ? 2 : 0) - (state?.disabled ? 20 : 0);
    return { entry, index, score, sources: [...sources] };
  }).filter(Boolean).sort((left, right) => right.score - left.score || left.index - right.index);
}

function forScope(current, region, frameId) {
  const entries = frameId ? current.elements.filter(entry => entry.frameId === frameId) : current.elements;
  if (region === 'visible') return entries.filter(entry => entry.data.inView !== false);
  if (region === 'all') return entries;
  const scopeEntry = entries.find(entry => entry.data.ref === region);
  if (!scopeEntry) return [];
  return entries.filter(entry => entry.document === scopeEntry.document
    && (entry === scopeEntry || entry.ancestors.includes(scopeEntry.backendId)));
}

function frameMetadata(current) {
  if (current.framesById.size < 2) return {};
  return { frames: [...current.framesById.values()].map(frame => {
    const top = frame.id === current.frameId;
    const name = top ? '' : compact(frame.name, 60);
    const origin = /^https?:\/\//i.test(frame.url) ? new URL(frame.url).origin : undefined;
    const resource = top ? null : classifyPageResource({ tag: 'iframe', name: frame.name,
      url: frame.url, adFrameStatus: frame.adFrameStatus });
    return { frameId: frame.id, top, crossProcess: Boolean(frame.sessionId),
      ...(!top && origin ? { origin } : {}), ...(name ? { name } : {}),
      ...(frame.parentId ? { parentFrameId: frame.parentId } : {}), ...(resource ? { resource } : {}) };
  }) };
}

function dialogActions(current, dialog) {
  return current.elements.filter(entry => entry.document === dialog.document &&
    entry.ancestors.includes(dialog.backendId) && ACTIONABLE.has(entry.data.role) &&
    entry.data.inView !== false && entry.data.state?.disabled !== true)
    .sort((a, b) => Number(DISMISS_LABEL.test(b.data.name)) - Number(DISMISS_LABEL.test(a.data.name)))
    .slice(0, 4).map(({ data: { ref, role, name } }) => ({ ref, role, name }));
}

function isVisibleDialog({ data }) {
  return ['dialog', 'alertdialog'].includes(data.role) && data.inView !== false;
}

function dialogMetadata(current) {
  const dialogs = current.elements.filter(isVisibleDialog)
    .slice(0, 3).map(entry => ({ ...entry.data, actions: dialogActions(current, entry) }));
  return dialogs.length ? { dialogs } : {};
}

function downloadObserver(contents, expected, notify) {
  const expectedName = typeof expected === 'string' ? expected.trim() : '';
  const watching = expected === true || Boolean(expectedName);
  let result;
  const completed = Promise.withResolvers();
  const listener = (_event, item, source) => {
    if (source !== contents || result) return;
    const name = item.getFilename();
    if (expectedName && name !== expectedName) return;
    result = { name: name.slice(0, 256), state: 'started' };
    item.once('done', (_event, state) => { result.state = state; notify(); completed.resolve(); });
  };
  return {
    get current() { return result; },
    get matched() { return !watching || result?.state === 'completed'; },
    async wait(ms) {
      if (!watching || result?.state === 'completed') return;
      let timer;
      try {
        await Promise.race([completed.promise, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, ms)); })]);
      } finally { clearTimeout(timer); }
    },
    attach: () => { if (watching) contents.session?.on('will-download', listener); },
    close: () => { if (watching) contents.session?.off('will-download', listener); }
  };
}

function parseCondition(input) {
  const condition = typeof input === 'string' ? (input.toLowerCase() === 'download' ? { download: true } : { text: input }) : input || {};
  const text = compact(condition.text, 240).toLowerCase();
  const url = compact(condition.url, 2048);
  const selector = condition.selector === undefined ? undefined : selectorValue(condition.selector);
  const state = condition.state || 'visible';
  if (selector && !['visible', 'hidden', 'attached', 'detached'].includes(state)) {
    throw contextError('invalid_condition', 'Use visible, hidden, attached or detached as the selector state.');
  }
  const download = condition.download === true ? true : compact(condition.download, 256);
  return { text, url, selector, state, download, frameId: condition.frameId,
    explicit: Boolean(text || url || download || selector), timeoutMs: condition.timeoutMs };
}

// The declarations called on live page nodes are fixed. Command arguments remain inert data.
function inspectClickTarget(activate = false) {
  if (!this.isConnected || this.matches(':disabled,[aria-disabled="true"]')) return false;
  const rect = this.getBoundingClientRect();
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(this.ownerDocument.defaultView.innerWidth, rect.right);
  const bottom = Math.min(this.ownerDocument.defaultView.innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return false;
  const root = this.getRootNode();
  const x = Math.floor((left + right) / 2);
  const y = Math.floor((top + bottom) / 2);
  const hit = root.elementFromPoint(x, y);
  if (!hit || (hit !== this && !this.contains(hit))) return activate ? false : { x, y, covered: true };
  if (activate) {
    const { HTMLElement } = this.ownerDocument.defaultView;
    if (!(this instanceof HTMLElement)) return false;
    HTMLElement.prototype.click.call(this);
  }
  return { x, y };
}

function prepareField() {
  if (!this.isConnected || this.matches(':disabled,[readonly],[aria-disabled="true"],[aria-readonly="true"]')) return false;
  const input = this.matches('input:not([type=file]),textarea');
  if (!input && !this.isContentEditable) return false;
  this.focus();
  if (this.getRootNode().activeElement !== this) return false;
  if (input && typeof this.select === 'function') {
    this.select();
  } else {
    const selection = this.ownerDocument.getSelection();
    if (!selection) return false;
    selection.selectAllChildren(this);
  }
  return true;
}

function fieldEquals(expected) {
  return this.isConnected && (typeof this.value === 'string' ? this.value : this.innerText) === expected;
}

function scrollPage(deltaX, deltaY) {
  window.scrollBy(deltaX, deltaY);
}

function readScroll() {
  return { pageX: window.scrollX, pageY: window.scrollY };
}

function frameWindowSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

function fillHiddenField(text) {
  if (!this.isConnected || this.matches(':disabled,[readonly],[aria-disabled="true"],[aria-readonly="true"]')) return false;
  const { HTMLInputElement, HTMLTextAreaElement, InputEvent } = this.ownerDocument.defaultView;
  const fieldPrototype = this instanceof HTMLInputElement ? HTMLInputElement.prototype
    : this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : null;
  if (this.matches('input[type=file]') || (!fieldPrototype && !this.isContentEditable)) return false;
  const init = { bubbles: true, composed: true, inputType: 'insertReplacementText', data: text };
  if (!this.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) return false;
  if (fieldPrototype) Object.getOwnPropertyDescriptor(fieldPrototype, 'value').set.call(this, text);
  else this.textContent = text;
  this.dispatchEvent(new InputEvent('input', init));
  return (fieldPrototype ? this.value : this.innerText) === text;
}

class BrowserEngine {
  constructor({ view, id }) {
    this.view = view;
    this.contents = view.webContents;
    this.id = String(id);
    this.queue = Promise.resolve();
    this.refs = new Map();
    this.cache = new Map();
    this.focusedFinds = new Map();
    this.nextRef = 0;
    this.pageKey = null;
    this.currentRevision = null;
    this.compactProtocol = process.env.TASKMASTER_AX_BACKEND === 'standard' ? false : null;
    this.useNativeContent = process.env.TASKMASTER_AX_BACKEND !== 'standard' &&
      typeof this.contents.getTaskmasterPageContent === 'function';
    this.useNativeFrameTopology = typeof this.contents.getTaskmasterFrameTopology === 'function';
    this.nativeSceneProtocol = this.useNativeContent;
    this.nativeScenes = new Map();
    this.contents.debugger.on?.('detach', () => this.nativeScenes.clear());
    this.signals = new PageSignals(this.contents, (method, params, sessionId) => this.command(method, params, sessionId));
    this.frameSessions = new FrameSessions(this.contents.debugger, (method, params, sessionId) => this.command(method, params, sessionId), this.signals);
    this.actionReceipts = new Map();
    this.nativeValidation = this.useNativeContent;
  }

  enqueue(run) {
    const task = this.queue.then(run);
    this.queue = task.catch(() => {});
    return task;
  }

  command(method, params = {}, sessionId) {
    const target = this.contents.debugger;
    if (!target.isAttached()) target.attach('1.3');
    return target.sendCommand(method, params, sessionId || undefined);
  }

  readNativeFrameTopology() {
    if (!this.useNativeFrameTopology) return null;
    try {
      const value = JSON.parse(this.contents.getTaskmasterFrameTopology());
      if (value?.complete !== true || !Array.isArray(value.frames) || !value.frames.length) return null;
      const ledger = new Map();
      for (const frame of value.frames) {
        const { frameId: id, loaderId, parentFrameId: parentId } = frame || {};
        if (typeof id !== 'string' || !id || typeof loaderId !== 'string' || !loaderId || ledger.has(id) ||
            (ledger.size ? !ledger.has(parentId) : parentId !== undefined)) return null;
        ledger.set(id, { id, loaderId, parentId });
      }
      return ledger;
    } catch {
      return null;
    }
  }

  async readNativeScene(frame, measure) {
    const key = documentKey(frame);
    const baseline = this.nativeScenes.get(key);
    const params = { roles: COMPACT_ROLES, maxNodes: 2048, maxVisited: 40000 };
    const read = (since) => this.command('Accessibility.getTaskmasterScene', {
      ...params, ...(since ? { sinceRevision: since.revision } : {}),
    }, frame.sessionId);
    try {
      let reply = await read(baseline);
      let rawBytes = measure ? Buffer.byteLength(JSON.stringify(reply ?? null)) : undefined;
      let nodes = materializeNativeScene(reply, baseline);
      if (!nodes && baseline) {
        this.nativeScenes.delete(key);
        reply = await read();
        if (measure) rawBytes += Buffer.byteLength(JSON.stringify(reply ?? null));
        nodes = materializeNativeScene(reply);
      }
      if (!nodes) return { rawBytes };
      const scene = nodes === baseline?.nodes ? baseline : { revision: reply.revision, nodes };
      this.nativeScenes.set(key, scene);
      // A pending or capped scene may differ from the fresh action projection.
      if (reply.refreshPending || reply.truncated) return { rawBytes };
      scene.linkedNodes ??= linkCompactNodes(nodes.map(node => ({ ...node, childIds: [] })));
      return { rawBytes, tree: { ...reply, nodes: scene.linkedNodes, rawBytes, nativeScene: true } };
    } catch (error) {
      this.nativeScenes.delete(key);
      if (!frame.sessionId && /method not found|wasn.t found|unknown method/i.test(error.message)) {
        this.nativeSceneProtocol = false;
        this.nativeScenes.clear();
      }
      return {};
    }
  }

  async readFrameAX(frame, measure, preferNativeScene) {
    let nativeBytes;
    if (preferNativeScene && this.nativeSceneProtocol && frame.id === frame.rootFrameId && frame.loaderId) {
      const native = await this.readNativeScene(frame, measure);
      if (native.tree) return native.tree;
      nativeBytes = native.rawBytes;
    }
    const tree = await this.axTree(frame.id === frame.rootFrameId ? {} : { frameId: frame.id }, measure, frame.sessionId);
    return nativeBytes ? { ...tree, rawBytes: nativeBytes + (tree.rawBytes || 0) } : tree;
  }

  async axTree(params, measure, sessionId) {
    if (this.compactProtocol !== false) {
      try {
        const result = await this.command('Accessibility.getCompactAXTree', {
          ...params, roles: COMPACT_ROLES, maxNodes: 2048, maxVisited: 40000,
          ...(this.useNativeContent ? { includeVisualEvidence: true } : {}),
        }, sessionId);
        const rawBytes = measure ? Buffer.byteLength(JSON.stringify(result)) : undefined;
        this.compactProtocol = true;
        // The compact response removes large child arrays. Rebuild parent/child
        // links among emitted nodes for lightweight table and list context.
        return { ...result, nodes: linkCompactNodes(result.nodes), rawBytes };
      } catch (error) {
        if (this.compactProtocol || !/method not found|wasn.t found|unknown method/i.test(error.message)) throw error;
        this.compactProtocol = false;
      }
    }
    const result = await this.command('Accessibility.getFullAXTree', params, sessionId);
    return measure ? { ...result, rawBytes: Buffer.byteLength(JSON.stringify(result)) } : result;
  }

  async capture(measure = false, semanticsOnly = false, preferNativeScene = false) {
    const nativeBefore = this.readNativeFrameTopology();
    const topology = await this.frameSessions.read();
    if (nativeBefore && !topologyMatchesCDP(nativeBefore, topology.frames)) {
      throw contextError('page_changed', 'The browser frame topology changed before reading the page.');
    }
    const frames = topology.frames.slice(0, 24);
    const main = frames[0];
    const key = documentKey(main);
    const routes = [...new Set(frames.map(frame => frame.sessionId))];
    const axStarted = performance.now();
    let axReadMs;
    const axRequest = Promise.all(frames.map((frame, index) => this.readFrameAX(frame, measure, preferNativeScene)
      .catch((error) => { if (index === 0) throw error; return { nodes: [], incomplete: true }; }))).then((trees) => {
      axReadMs = Math.round(performance.now() - axStarted);
      return trees;
    });
    const readLayouts = () => Promise.all(routes.map(sessionId =>
      this.command('DOMSnapshot.captureSnapshot', { computedStyles: [] }, sessionId).catch(() => null)));
    const readGeometry = semanticsOnly ? Promise.resolve({ layouts: [] }) : this.useNativeContent
      ? axRequest.then(async trees => {
        const scene = trees.every(tree => tree.visualEvidenceAvailable === true && !tree.visualEvidenceTruncated && !tree.incomplete && !tree.truncated &&
          tree.nodes.every(node => !ACTIONABLE.has(supportedRole(node)) || node.visualEvidence));
        if (scene) return { layouts: [], scene: true };
        const native = await Promise.resolve().then(() => this.contents.getTaskmasterPageContent({ limit: 360, visibleOnly: false, includeText: false }))
          .then(raw => typeof raw === 'string' ? JSON.parse(raw) : raw)
          .then(result => result?.source === 'chromium-apc' && Array.isArray(result.elements) && (!result.frameId || result.frameId === main.id) ? result : null)
          .catch(() => null);
        return { layouts: native ? [] : await readLayouts(), native };
      }) : readLayouts().then(layouts => ({ layouts }));
    const [trees, { layouts, native, scene }, metrics] = await Promise.all([
      axRequest,
      readGeometry,
      Promise.all(routes.map(sessionId => this.command('Page.getLayoutMetrics', {}, sessionId).catch(() => null))),
    ]);
    const check = await this.frameSessions.read();
    const nativeAfter = this.readNativeFrameTopology();
    const nativeLedger = nativeAfter || nativeBefore;
    if ((nativeBefore && nativeAfter && !sameFrameTopology(nativeBefore, nativeAfter)) ||
        (nativeLedger && (!topologyMatchesCDP(nativeLedger, topology.frames) || !topologyMatchesCDP(nativeLedger, check.frames)))) {
      throw contextError('page_changed', 'The browser frame topology changed while reading the page.');
    }
    const activeFrames = new Set(check.frames.map(documentKey));
    const capturedFrames = new Set(frames.map(documentKey));
    for (const key of this.nativeScenes.keys()) {
      if (!activeFrames.has(key) || !capturedFrames.has(key)) this.nativeScenes.delete(key);
    }
    if (!activeFrames.has(key)) throw contextError('page_changed', 'The page navigated while its snapshot was being read.');
    if (this.pageKey !== key) {
      this.pageKey = key;
      this.refs.clear();
      this.cache.clear();
      this.focusedFinds.clear();
      this.currentRevision = null;
    }

    const geometryStarted = measure ? performance.now() : 0;
    const wantedByFrame = new Map();
    if (layouts.length) {
      for (const [index, frame] of frames.entries()) {
        if (!activeFrames.has(documentKey(frame))) continue;
        const wanted = new Set();
        for (const node of trees[index].nodes || []) if (supportedRole(node)) wanted.add(node.backendDOMNodeId);
        wantedByFrame.set(frame.id, wanted);
      }
    }
    const geometry = new Map();
    const viewports = new Map();
    for (const [index, sessionId] of routes.entries()) {
      const layout = metrics[index];
      const viewport = viewportFor(layout, sessionId);
      viewports.set(sessionId, viewport);
      // DOMSnapshot bounds are in device coordinates, while action coordinates use CSS pixels.
      const snapshotViewport = sessionId ? layout?.layoutViewport : layout?.visualViewport || layout?.layoutViewport;
      for (const item of layoutIndex(layouts[index], snapshotViewport || viewport, sessionId, wantedByFrame)) geometry.set(...item);
    }
    const framesById = new Map(frames.filter(frame => activeFrames.has(documentKey(frame))).map(frame => [frame.id, frame]));
    if (native) {
      for (const candidate of native.elements) {
        const frame = framesById.get(candidate.frameId);
        if (!frame || !Number.isInteger(candidate.backendDOMNodeId)) continue;
        geometry.set(nodeLocationKey(frame.sessionId, frame.id, candidate.backendDOMNodeId), {
          inView: candidate.visible, actionable: candidate.actionable, nativeContext: compact(candidate.context, 100),
          password: candidate.password
        });
      }
    }
    const geometryMs = measure ? performance.now() - geometryStarted : undefined;
    const elements = [];
    const bodyText = [];
    const textByFrame = new Map();
    const activeKeys = new Set();

    for (const [index, frame] of frames.entries()) {
      const frameDocument = documentKey(frame);
      if (!activeFrames.has(frameDocument)) continue;
      const nodes = trees[index].nodes || [];
      const frameText = [];
      const byId = new Map(nodes.map((node) => [node.nodeId, node]));
      for (const node of nodes) {
        if (node.ignored) continue;
        const role = node.role?.value || '';
        const name = compact(node.name?.value);
        if (name && (role === 'StaticText' || READABLE.has(role))) {
          if (bodyText.length < 2500) bodyText.push(name);
          if (frameText.length < 1200) frameText.push(name);
        }
        const normalizedRole = supportedRole(node);
        if (!normalizedRole) continue;
        const backendId = node.backendDOMNodeId;
        const nodeKey = `${frameDocument}:${backendId}`;
        if (activeKeys.has(nodeKey)) continue;
        activeKeys.add(nodeKey);
        const ref = this.refs.get(nodeKey) || `e${++this.nextRef}`;
        this.refs.set(nodeKey, ref);

        const context = axContext(node, byId);
        const state = {};
        for (const property of node.properties || []) {
          if (STATES.has(property.name)) state[property.name] = property.value?.value;
        }
        const visual = !semanticsOnly && node.visualEvidence;
        const position = geometry.get(nodeLocationKey(frame.sessionId, frame.id, backendId));
        const data = { ref, role: normalizedRole, name };
        // Exclude masked credentials even when the accessible value itself changes.
        const protectedValue = (node.properties || []).some((property) => property.name === 'protected' && property.value?.value);
        const password = visual?.password ?? position?.password;
        let value = !semanticsOnly && FIELDS.has(normalizedRole) && !protectedValue && !password &&
          (!native && !scene || password === false) ? fieldValue(node) : undefined;
        if (typeof value === 'string' && /^[\u2022\u25cf\u25a0*]+$/u.test(value)) value = undefined;
        if (value !== undefined) data.value = value;
        const labelContext = context.text || position?.nativeContext;
        if (labelContext && labelContext !== name) data.context = labelContext;
        if (context.path.length) data.contextPath = context.path;
        const description = ACTIONABLE.has(normalizedRole) && compact(node.description?.value, 100);
        if (description && description !== name && description !== labelContext) data.description = description;
        if (Object.keys(state).length) data.state = state;
        if (typeof visual?.inViewport === 'boolean') data.inView = visual.inViewport;
        else if (position?.inView !== undefined) data.inView = position.inView;
        if (typeof position?.actionable === 'boolean') data.actionable = position.actionable;
        if (visual?.viewportBounds && ['target', 'occluded', 'no_hit'].includes(visual.hit)) {
          const { x, y, width, height } = visual.viewportBounds;
          if ([x, y, width, height].every(Number.isFinite)) {
            data.visual = { viewportBounds: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
              centerHit: visual.hit };
          }
        }
        if (frame.id !== main.id) data.frameId = frame.id;
        elements.push({ data, backendId, frameId: frame.id, loaderId: frame.loaderId, sessionId: frame.sessionId, rootFrameId: frame.rootFrameId,
          document: frameDocument, ancestors: context.ancestors });
      }
      textByFrame.set(frame.id, frameText.join('\n'));
    }
    for (const nodeKey of this.refs.keys()) if (!activeKeys.has(nodeKey)) this.refs.delete(nodeKey);

    const url = this.contents.getURL() || main.url;
    const title = this.contents.getTitle();
    const text = bodyText.join('\n');
    const revision = digest([this.id, key, url, title, elements.map((element) => element.data)]);
    const effect = digest([key, url, title, text, elements.map(({ data }) => {
      const { focused, ...state } = data.state || {};
      return [data.ref, data.role, data.name, data.value, data.context, data.contextPath, data.description, state];
    })]);
    if (!semanticsOnly) this.currentRevision = revision;
    return { key, frameId: main.id, revision, effect, url, title, elements, text, textByFrame, framesById, viewports, viewport: viewports.get(undefined),
      visualSpace: elements.some(({ data }) => data.visual) ? 'renderer-css-viewport' : undefined,
      source: scene ? 'chromium-scene' : native ? 'chromium-apc' : this.compactProtocol || trees.some(tree => tree.nativeScene)
        ? 'chromium-compact' : 'chromium-standard',
      truncated: topology.incomplete || check.incomplete || topology.frames.length > frames.length ||
        activeFrames.size > framesById.size || (nativeLedger?.size || 0) > framesById.size ||
        Boolean(native?.truncated) || trees.some((tree) => tree.truncated || tree.incomplete),
      metrics: measure ? { axReadMs, geometryMs, geometryNodes: geometry.size,
        rawAxBytes: trees.reduce((sum, tree) => sum + (tree.rawBytes || 0), 0),
        axNodes: trees.reduce((sum, tree) => sum + (tree.nodes?.length || 0), 0) } : undefined };
  }

  async readCurrent(measure, semanticsOnly, preferNativeScene) {
    try {
      return await this.capture(measure, semanticsOnly, preferNativeScene);
    } catch (error) {
      if (error.code !== 'page_changed') throw error;
      return this.capture(measure, semanticsOnly, preferNativeScene);
    }
  }

  snapshot(current, { limit, since, scope, frameId } = {}) {
    const size = boundedNumber(limit, 45, 1, 120);
    const region = typeof scope === 'string' && scope ? scope : 'visible';
    const selected = forScope(current, region, frameId);

    const elements = selected.slice(0, size).map((entry) => entry.data);
    const cacheKey = digest([current.key, current.url, current.title, region, frameId, size, elements]);
    const previous = this.cache.get(since) || [...this.cache.values()].find((item) => item.revision === since
      && item.region === region && item.frameId === frameId && item.size === size);
    let comparable = previous && previous.key === current.key && previous.url === current.url && previous.region === region
      && previous.frameId === frameId && previous.size === size;
    const currentRefs = new Set(elements.map((element) => element.ref));
    const record = { key: current.key, url: current.url, revision: current.revision, region, frameId, size, elements };
    this.cache.set(cacheKey, record);
    while (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value);
    let changed = elements;
    let removed = [];
    if (comparable) {
      const prior = new Map(previous.elements.map((element) => [element.ref, JSON.stringify(element)]));
      // Clients keep surviving refs in place and append new ones when applying a delta.
      const patchedOrder = [...prior.keys()].filter(ref => currentRefs.has(ref));
      for (const { ref } of elements) if (!prior.has(ref)) patchedOrder.push(ref);
      comparable = elements.every(({ ref }, index) => ref === patchedOrder[index]);
      if (comparable) {
        changed = elements.filter((element) => prior.get(element.ref) !== JSON.stringify(element));
        removed = previous.elements.filter((element) => !currentRefs.has(element.ref)).map((element) => element.ref);
      }
    }
    const mode = comparable ? (changed.length || removed.length || previous.revision !== current.revision ? 'delta' : 'unchanged') : 'full';
    return { url: current.url, title: current.title, revision: current.revision, cacheKey, mode, elements: changed, removed,
      truncated: current.truncated || selected.length > size, source: current.source, visualSpace: current.visualSpace, ...frameMetadata(current),
      ...dialogMetadata(current) };
  }

  async observe(options = {}) {
    void this.signals.start();
    const start = performance.now();
    return this.enqueue(async () => {
      const current = await this.readCurrent(options.metrics === true, false, true);
      const snapshot = { ...this.snapshot(current, options), elapsedMs: Math.round(performance.now() - start) };
      if (current.metrics) snapshot.metrics = { ...current.metrics, payloadBytes: Buffer.byteLength(JSON.stringify(snapshot)) };
      return snapshot;
    });
  }

  async readFocusedFind(query, role, count) {
    const version = this.signals.version;
    const current = await this.readCurrent(false, true);
    if (!canFocus(current)) return null;
    const preliminary = ranked(current.elements, query, role, current.framesById);
    if (!await measureFocusedCandidates(preliminary, current.viewport, (method, params) => this.command(method, params))) return null;
    await this.checkTargetDocument({ document: current.key });
    if (version !== this.signals.version || this.contents.getURL() !== current.url) return null;
    const candidates = ranked(current.elements, query, role, current.framesById);
    const refs = candidates.slice(0, count).map(({ entry }) => entry.data.ref);
    const signature = focusSignature(current, candidates);
    const revision = `focus_${digest([this.id, signature, query, role, refs])}`;
    this.focusedFinds.delete(revision);
    this.focusedFinds.set(revision, { query, role, refs, signature });
    while (this.focusedFinds.size > 16) this.focusedFinds.delete(this.focusedFinds.keys().next().value);
    return { current, candidates, revision };
  }

  validatesFocusedFind(revision, ref, current) {
    const evidence = this.focusedFinds.get(revision);
    if (!evidence?.refs.includes(ref) || !canFocus(current)) return false;
    const candidates = ranked(current.elements, evidence.query, evidence.role, current.framesById);
    return evidence.signature === focusSignature(current, candidates);
  }

  async find({ query, scope = 'all', role, limit, frameId, focused = false } = {}) {
    void this.signals.start();
    const phrase = compact(query, 160);
    if (!searchable(phrase)) throw contextError('invalid_query', 'A visible text query is required.');
    return this.enqueue(async () => {
      const started = performance.now();
      const filterRole = compact(role).toLowerCase();
      const count = boundedNumber(limit, 7, 1, 30);
      const projected = focused === true && !this.useNativeContent && scope === 'all' && !frameId && ['button', 'link'].includes(filterRole)
        ? await this.readFocusedFind(phrase, filterRole, count).catch(() => null) : null;
      const current = projected?.current || await this.readCurrent(false, false, true);
      const candidates = projected?.candidates || ranked(forScope(current, scope, frameId), phrase, filterRole, current.framesById);
      const ambiguous = candidates.length > 1 && candidates[0].score === candidates[1].score;
      return {
        url: current.url, title: current.title, revision: projected?.revision || current.revision, mode: 'full', source: current.source,
        visualSpace: current.visualSpace,
        elements: candidates.slice(0, count).map(({ entry, sources }) => ({ ...entry.data, matchedOn: sources })),
        matching: candidates.length, truncated: current.truncated || candidates.length > count,
        ...(ambiguous ? { ambiguous: true } : {}),
        ...(projected ? { focused: true } : {}),
        ...frameMetadata(current), ...dialogMetadata(current),
        elapsedMs: Math.round(performance.now() - started)
      };
    });
  }

  async pageEval(frameId, operation, params, sessionId) {
    const { executionContextId } = await this.command('Page.createIsolatedWorld', {
      frameId, worldName: 'TaskMaster.read'
    }, sessionId);
    const evaluated = await this.command('Runtime.evaluate', {
      contextId: executionContextId, expression: `(${operation.toString()})(...${JSON.stringify(params)})`,
      returnByValue: true,
    }, sessionId);
    if (evaluated.exceptionDetails) {
      const description = evaluated.exceptionDetails.exception?.description || '';
      const invalid = description.includes('SyntaxError');
      throw contextError(invalid ? 'invalid_selector' : 'page_changed',
        invalid ? 'The CSS selector could not be parsed.' : 'The page changed while the browser was reading it.');
    }
    return evaluated.result?.value;
  }

  async extract(options = {}) {
    const spec = extractionOptions(options);
    return this.enqueue(async () => {
      const started = performance.now();
      const current = options.revision ? await this.readCurrent() : null;
      if (current && options.revision !== current.revision) throw contextError('stale_ref', 'Read the new page before extracting.');
      const before = options.frameId
        ? (current ? current.framesById.get(options.frameId) : (await this.frameSessions.read()).frames.find(frame => frame.id === options.frameId))
        : (await this.command('Page.getFrameTree')).frameTree.frame;
      if (!before) throw contextError('frame_unavailable', 'The requested frame is no longer available.');
      if (current && !options.frameId && current.key !== documentKey(before)) throw contextError('page_changed', 'The page changed while extracting.');
      const result = await this.pageEval(before.id, readRows, [spec], before.sessionId);
      await this.checkTargetDocument({ document: documentKey(before), sessionId: before.sessionId });
      return { url: before.url, ...(options.frameId ? { frameId: before.id } : {}), ...(current ? { revision: current.revision } : {}), ...result,
        elapsedMs: Math.round(performance.now() - started) };
    });
  }

  async selectorMatches(page, condition, targetFrameId) {
    if (!condition.selector) return true;
    const frameId = condition.frameId || targetFrameId || page.frameId;
    const route = page.framesById?.get(frameId) || (frameId === page.frameId ? { id: frameId, sessionId: page.sessionId } : null);
    return Boolean(route && await this.pageEval(route.id, checkSelector, [condition.selector, condition.state], route.sessionId));
  }

  async waitForScene(since, timeoutMs) {
    const baseline = this.cache.get(since);
    if (!baseline) throw contextError('stale_ref', 'Use a current observe cacheKey to wait for a scene change.');
    const options = { since, limit: baseline.size, scope: baseline.region, frameId: baseline.frameId };
    const started = performance.now();
    const deadline = started + boundedNumber(timeoutMs, 5000, 50, 25000);
    await this.signals.start();
    let snapshot;
    do {
      const version = this.signals.version;
      snapshot = await this.enqueue(async () => this.snapshot(await this.readCurrent(false, false, true), options));
      if (snapshot.cacheKey !== since || performance.now() >= deadline) break;
      await this.signals.wait(version, Math.min(this.signals.ready ? 450 : 100, deadline - performance.now()));
    } while (performance.now() <= deadline);
    return { ok: true, verified: snapshot.cacheKey !== since, snapshot, elapsedMs: Math.round(performance.now() - started) };
  }

  async wait({ condition: input, timeoutMs, limit, scope, since, frameId } = {}) {
    if (input?.sceneChanged === true) return this.waitForScene(since, timeoutMs ?? input.timeoutMs);
    const condition = parseCondition(input);
    condition.frameId ||= frameId;
    if (!condition.explicit) throw contextError('invalid_condition', 'Give a page observation condition.');
    const started = performance.now();
    const deadline = started + boundedNumber(timeoutMs ?? condition.timeoutMs, 5000, 50, 25000);
    const downloads = downloadObserver(this.contents, condition.download, () => this.signals.changed());
    downloads.attach();
    try {
      await this.signals.start();
      if (condition.selector && !condition.text && !condition.url && !condition.download) {
        let matched = false;
        do {
          const version = this.signals.version;
          matched = await this.enqueue(async () => {
            if (condition.frameId) {
              const { frames } = await this.frameSessions.read();
              const target = frames.find(frame => frame.id === condition.frameId);
              return target ? this.selectorMatches({ frameId: target.id, sessionId: target.sessionId }, condition) : false;
            }
            const { frameTree } = await this.command('Page.getFrameTree');
            return this.selectorMatches({ frameId: frameTree.frame.id }, condition);
          });
          if (matched || performance.now() >= deadline) break;
          await this.signals.wait(version, Math.min(this.signals.ready ? 450 : 100, deadline - performance.now()));
        } while (performance.now() <= deadline);
        const snapshot = await this.observe({ limit, scope, since, frameId });
        return { ok: true, verified: matched, snapshot, elapsedMs: Math.round(performance.now() - started) };
      }
      let current, matched = false;
      do {
        const version = this.signals.version;
        ({ current, matched } = await this.enqueue(async () => {
          const page = await this.readCurrent();
          const route = condition.frameId ? page.framesById.get(condition.frameId) : null;
          const text = condition.frameId ? page.textByFrame.get(condition.frameId) || '' : page.text;
          const seen = (!condition.frameId || Boolean(route)) && downloads.matched &&
            (!condition.url || (route?.url || page.url).includes(condition.url)) &&
            (!condition.text || text.toLowerCase().includes(condition.text)) && await this.selectorMatches(page, condition);
          return { current: page, matched: seen };
        }));
        if (matched || performance.now() >= deadline) break;
        await this.signals.wait(version, Math.min(this.signals.ready ? 450 : 100, deadline - performance.now()));
      } while (performance.now() <= deadline);
      return { ok: true, verified: matched, ...(downloads.current ? { download: downloads.current } : {}),
        snapshot: this.snapshot(current, { limit, scope, since, frameId }), elapsedMs: Math.round(performance.now() - started) };
    } finally { downloads.close(); }
  }

  async resolveCaptureRegion(options) {
    const current = await this.readCurrent();
    if (!options.revision || options.revision !== current.revision) {
      throw contextError('stale_ref', 'Read the current page before taking a regional screenshot.');
    }
    if (options.frameId && options.frameId !== current.frameId) {
      throw contextError('visual_frame_unavailable', 'Regional screenshots use the top viewport. Use a top-page rectangle covering the frame.');
    }
    const { viewport } = current;
    if (!viewport?.clientWidth || !viewport?.clientHeight) throw contextError('unavailable', 'The viewport is unavailable.');
    const bounds = { x: 0, y: 0, width: viewport.clientWidth, height: viewport.clientHeight };
    const scroll = { x: viewport.pageX || 0, y: viewport.pageY || 0 };
    let target, quad;
    let rect = options.rect || bounds;
    if (options.ref) {
      target = current.elements.find(entry => entry.data.ref === options.ref);
      if (!target) throw contextError('stale_ref', 'The screenshot reference is no longer attached.');
      if (target.sessionId) {
        throw contextError('visual_frame_unavailable', 'This reference is inside a separate renderer. Use a top-page rectangle covering the frame.');
      }
      const result = await this.command('DOM.getContentQuads', { backendNodeId: target.backendId });
      quad = result.quads.find(points => points.length === 8);
      if (!quad) throw contextError('unavailable', 'The element has no visible geometry.');
      const x = Math.floor(Math.min(quad[0], quad[2], quad[4], quad[6])) - 12;
      const y = Math.floor(Math.min(quad[1], quad[3], quad[5], quad[7])) - 12;
      rect = { x, y, width: Math.ceil(Math.max(quad[0], quad[2], quad[4], quad[6])) - x + 12,
        height: Math.ceil(Math.max(quad[1], quad[3], quad[5], quad[7])) - y + 12 };
    }
    const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
    rect = { x, y, width: Math.min(bounds.width, rect.x + rect.width) - x,
      height: Math.min(bounds.height, rect.y + rect.height) - y };
    if (!(rect.width > 0 && rect.height > 0)) throw contextError('unavailable', 'The requested region is outside the viewport.');
    return { title: current.title, url: current.url, revision: current.revision, rect, viewport: bounds, scroll,
      verify: async () => {
        await this.checkTargetDocument({ document: current.key });
        const metrics = await this.command('Page.getLayoutMetrics');
        const refreshed = metrics.cssVisualViewport || metrics.cssLayoutViewport;
        if (refreshed.pageX !== viewport.pageX || refreshed.pageY !== viewport.pageY ||
            refreshed.clientWidth !== viewport.clientWidth || refreshed.clientHeight !== viewport.clientHeight) {
          throw contextError('stale_ref', 'The viewport changed during capture.');
        }
        if (target) {
          const result = await this.command('DOM.getContentQuads', { backendNodeId: target.backendId });
          if (!result.quads.some(points => points.length === 8 && points.every((value, index) => Math.abs(value - quad[index]) < 1))) {
            throw contextError('stale_ref', 'The target moved during capture.');
          }
        }
      } };
  }

  async preview() {
    return this.enqueue(async () => {
      try {
        const image = await this.contents.capturePage().catch(() => null);
        if (image && !image.isEmpty()) return `data:image/jpeg;base64,${image.toJPEG(72).toString('base64')}`;
        const screenshot = await Promise.race([
          this.command('Page.captureScreenshot', { format: 'jpeg', quality: 70, fromSurface: true }),
          delay(500).then(() => null)
        ]);
        return screenshot?.data ? `data:image/jpeg;base64,${screenshot.data}` : '';
      } catch {
        return '';
      }
    });
  }

  async withNode(target, run) {
    const { sessionId } = target;
    const resolved = await this.command('DOM.resolveNode', { backendNodeId: target.backendId }, sessionId);
    const objectId = resolved.object?.objectId;
    if (!objectId) throw contextError('stale_ref', 'The referenced element is no longer attached.');
    const call = async (fn, values = [], userGesture = false) => {
      const result = await this.command('Runtime.callFunctionOn', {
        objectId, functionDeclaration: fn.toString(), arguments: values.map((value) => ({ value })), returnByValue: true, userGesture,
      }, sessionId);
      if (result.exceptionDetails) throw contextError('stale_ref', 'The browser could not inspect the element safely.');
      return result.result?.value;
    };
    try {
      return await run(call);
    } finally {
      await this.command('Runtime.releaseObject', { objectId }, sessionId).catch(() => {});
    }
  }

  async checkTargetDocument(target) {
    const { sessionId } = target;
    const sessions = this.frameSessions.sessions;
    if (sessionId && !sessions.has(sessionId)) {
      throw contextError('stale_ref', 'The frame disconnected. Read the page again.');
    }
    const nativeBefore = this.readNativeFrameTopology();
    if (nativeBefore && !topologyHasDocument(nativeBefore, target)) {
      throw contextError('stale_ref', 'The element’s document changed. Read the page again.');
    }
    if (!sessionId && nativeBefore && documentKey(nativeBefore.values().next().value) === target.document) return;

    // Only CDP can establish which renderer session currently owns a subframe.
    const value = await this.command('Page.getFrameTree', {}, sessionId).catch(error => {
      if (!sessionId) throw error;
      throw contextError('stale_ref', 'The frame disconnected. Read the page again.');
    });
    if (sessionId && !sessions.has(sessionId)) {
      throw contextError('stale_ref', 'The frame disconnected. Read the page again.');
    }
    const nativeAfter = this.readNativeFrameTopology();
    if ((nativeAfter && !topologyHasDocument(nativeAfter, target)) ||
        !flattenFrames(value.frameTree, sessionId).some(frame => documentKey(frame) === target.document)) {
      throw contextError('stale_ref', 'The element’s document changed. Read the page again.');
    }
  }

  async routedPoint(target, point) {
    if (target.frameId === target.rootFrameId && Number.isInteger(point.x) && Number.isInteger(point.y)) return point;
    const [{ quads }, metrics] = await Promise.all([
      this.command('DOM.getContentQuads', { backendNodeId: target.backendId }, target.sessionId),
      this.command('Page.getLayoutMetrics', {}, target.sessionId),
    ]);
    const quad = quads.find((corners) => corners.length === 8);
    if (!quad) throw contextError('not_actionable', 'The browser could not locate the control.');
    const viewport = viewportFor(metrics, target.sessionId);
    const left = Math.max(0, Math.min(quad[0], quad[2], quad[4], quad[6]));
    const top = Math.max(0, Math.min(quad[1], quad[3], quad[5], quad[7]));
    const right = Math.min(viewport.clientWidth, Math.max(quad[0], quad[2], quad[4], quad[6]));
    const bottom = Math.min(viewport.clientHeight, Math.max(quad[1], quad[3], quad[5], quad[7]));
    if (right <= left || bottom <= top) throw contextError('not_actionable', 'The control is outside the visible page.');
    return { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
  }

  async checkFrameEmbedding(childSessionId, initialPoint) {
    let point = initialPoint;
    const visited = new Set();
    for (let sessionId = childSessionId; sessionId;) {
      const route = this.frameSessions.sessions.get(sessionId);
      if (!route?.rootFrameId || visited.has(sessionId)) throw contextError('stale_ref', 'The frame route changed. Read the page again.');
      visited.add(sessionId);
      const parent = route.parentSessionId;
      const [child, owner, parentDimensions] = await Promise.all([
        this.pageEval(route.rootFrameId, frameWindowSize, [], sessionId),
        this.command('DOM.getFrameOwner', { frameId: route.rootFrameId }, parent),
        this.command('Page.getLayoutMetrics', {}, parent),
      ]);
      const parentViewport = viewportFor(parentDimensions, parent);
      const { model } = await this.command('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, parent);
      const [x0, y0, x1, y1, x2, y2, x3, y3] = model.content;
      if (![x0, y0, x1, y1, x2, y2, x3, y3].every(Number.isFinite) || !child?.width || !child?.height ||
          !parentViewport?.clientWidth || !parentViewport?.clientHeight || x1 <= x0 || y3 <= y0 ||
          Math.abs(y1 - y0) > 1 || Math.abs(x3 - x0) > 1 || Math.abs(x2 - x1) > 1 || Math.abs(y2 - y3) > 1) {
        throw contextError('frame_geometry_unavailable', 'Could not verify the frame embedding geometry.');
      }
      if (point.x < 0 || point.y < 0 || point.x >= child.width || point.y >= child.height) {
        throw contextError('not_actionable', 'The control lies outside the frame viewport.');
      }
      point = { x: Math.floor(x0 + point.x * (x1 - x0) / child.width),
        y: Math.floor(y0 + point.y * (y3 - y0) / child.height) };
      if (point.x < 0 || point.y < 0 || point.x >= parentViewport.clientWidth || point.y >= parentViewport.clientHeight) {
        throw contextError('not_actionable', 'The frame is clipped by its parent viewport.');
      }
      const hit = await this.command('DOM.getNodeForLocation', {
        x: Math.floor(point.x + (parentViewport.pageX || 0)),
        y: Math.floor(point.y + (parentViewport.pageY || 0)),
      }, parent);
      if (hit.backendNodeId !== owner.backendNodeId) throw coveringElement(hit, parent, 'Another element covers the frame.');
      sessionId = parent;
    }
  }

  async click(target, nativeInput) {
    return this.withNode(target, async (call) => {
      const { sessionId } = target;
      await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendId }, sessionId);
      const point = await call(inspectClickTarget);
      if (!point) throw contextError('not_actionable', 'The control is disabled, obscured, or outside the viewport.');
      const { x, y } = await this.routedPoint(target, point);
      if (sessionId) await this.checkFrameEmbedding(sessionId, { x, y });
      if (!nativeInput && !point.covered) {
        await this.checkTargetDocument(target);
        if (!(await call(inspectClickTarget, [true], true))) {
          throw contextError('not_actionable', 'The control is disabled, obscured, or outside the viewport.');
        }
        return false;
      }
      const metrics = await this.command('Page.getLayoutMetrics', {}, sessionId);
      const viewport = viewportFor(metrics, sessionId);
      const hitPoint = { x: Math.floor(x + (viewport?.pageX || 0)), y: Math.floor(y + (viewport?.pageY || 0)) };
      let nativeProof;
      if (this.nativeValidation && target.frameId === target.rootFrameId) {
        try {
          nativeProof = await this.command('DOM.validateTaskmasterTarget', {
            backendDOMNodeId: target.backendId, frameId: target.frameId, ...hitPoint,
            ...(this.useNativeFrameTopology && target.loaderId ? { loaderId: target.loaderId } : {}),
          }, sessionId);
        } catch (error) {
          if (!/method not found|wasn.t found|unknown method/i.test(error.message)) throw error;
          this.nativeValidation = false;
        }
        if (nativeProof && !nativeProof.ready) {
          if (nativeProof.reason !== 'stale_ref' && nativeProof.hitBackendDOMNodeId && nativeProof.hitBackendDOMNodeId !== target.backendId) {
            throw coveringElement({ backendNodeId: nativeProof.hitBackendDOMNodeId, frameId: nativeProof.hitFrameId,
              kind: nativeProof.blockerKind, tag: nativeProof.blockerTag, topLayer: nativeProof.blockerTopLayer,
              adRelated: nativeProof.blockerAdRelated }, sessionId, 'Native browser rejected the target: ' + nativeProof.reason);
          }
          throw contextError(nativeProof.reason === 'stale_ref' ? 'stale_ref' : 'not_actionable',
            'Native browser rejected the target: ' + nativeProof.reason);
        }
      }
      const hit = nativeProof?.ready ? { frameId: target.frameId, backendNodeId: target.backendId } :
        await this.command('DOM.getNodeForLocation', hitPoint, sessionId);
      if (point.covered) {
        if (!hit.backendNodeId || (hit.backendNodeId === target.backendId && hit.frameId === target.frameId)) {
          throw contextError('not_actionable', 'The control changed during the hit check. Read the page again.');
        }
        throw coveringElement(hit, sessionId, 'Another element covers the control.');
      }
      if (hit.frameId !== target.frameId) throw coveringElement(hit, sessionId, 'A different frame covers the control.');
      if (hit.backendNodeId !== target.backendId) {
        const { object } = await this.command('DOM.resolveNode', { backendNodeId: hit.backendNodeId }, sessionId);
        if (!object?.objectId) throw contextError('not_actionable', 'The click target could not be confirmed.');
        try {
          const expected = await this.command('DOM.resolveNode', { backendNodeId: target.backendId }, sessionId);
          if (!expected.object?.objectId) throw contextError('stale_ref', 'The referenced element is no longer attached.');
          try {
            const checked = await this.command('Runtime.callFunctionOn', {
              objectId: expected.object.objectId,
              functionDeclaration: 'function (hit) { return this.isConnected && this.contains(hit); }',
              arguments: [{ objectId: object.objectId }], returnByValue: true,
            }, sessionId);
            if (checked.result?.value !== true) throw coveringElement(hit, sessionId, 'Another element covers the control.');
          } finally {
            await this.command('Runtime.releaseObject', { objectId: expected.object.objectId }, sessionId).catch(() => {});
          }
        } finally {
          await this.command('Runtime.releaseObject', { objectId: object.objectId }, sessionId).catch(() => {});
        }
      }
      await this.checkTargetDocument(target);
      await this.command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, sessionId);
      await this.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, sessionId);
      return false;
    });
  }

  async describeBlocker(hit, current) {
    if (!hit?.backendNodeId || !hit.frameId) return undefined;
    const { backendNodeId, sessionId, frameId } = hit;
    if (current && (!current.framesById.has(frameId) || current.framesById.get(frameId).sessionId !== sessionId)) return undefined;
    const [{ nodes = [] }, { node }] = await Promise.all([
      this.command('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: true }, sessionId).catch(() => ({})),
      this.command('DOM.describeNode', { backendNodeId, depth: 0 }, sessionId).catch(() => ({})),
    ]);
    const found = nodes.find(node => node.backendDOMNodeId === backendNodeId);
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    let dialog = found;
    for (let depth = 0; dialog && depth < 12; depth += 1) {
      if (['dialog', 'alertdialog'].includes(dialog.role?.value)) break;
      dialog = byId.get(dialog.parentId);
    }
    const isDialog = ['dialog', 'alertdialog'].includes(dialog?.role?.value);
    const example = isDialog ? dialog : found;
    const entry = isDialog && current?.elements.find(item => item.frameId === frameId && item.sessionId === sessionId &&
      item.backendId === dialog.backendDOMNodeId);
    const name = compact(example?.name?.value);
    const role = compact(example?.role?.value, 36).toLowerCase();
    const tag = compact(hit.tag || node?.localName, 24);
    const attributes = {};
    const rawAttributes = node?.attributes || [];
    for (let index = 0; index + 1 < rawAttributes.length; index += 2) {
      if (RESOURCE_EVIDENCE_ATTRIBUTES.includes(rawAttributes[index])) attributes[rawAttributes[index]] = rawAttributes[index + 1];
    }
    const frame = current?.framesById.get(frameId);
    const resource = hit.adRelated === true ? { kind: 'ad-like', confidence: 'high', evidence: ['chromium_ad_hit'] }
      : classifyPageResource({ tag, role, name, attributes, adFrameStatus: frame?.parentId ? frame.adFrameStatus : undefined });
    return { kind: isDialog || hit.kind === 'dialog' ? 'dialog' : 'element', frameId,
      ...(role ? { role } : {}), ...(name ? { name } : {}), ...(tag ? { tag } : {}),
      ...(hit.topLayer === true ? { topLayer: true } : {}), ...(resource ? { resource } : {}),
      ...(entry ? { ref: entry.data.ref, revision: current.revision } : {}),
      actions: entry ? dialogActions(current, entry) : [] };
  }

  async fill(target, text, nativeInput) {
    if (typeof text !== 'string' || text.length > 20000) throw contextError('invalid_text', 'Fill requires text of up to 20,000 characters.');
    return this.withNode(target, async (call) => {
      const { sessionId } = target;
      if (sessionId) {
        await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendId }, sessionId);
        const point = await call(inspectClickTarget);
        if (!point) throw contextError('not_actionable', 'The field is disabled, obscured, or outside the viewport.');
        await this.checkFrameEmbedding(sessionId, await this.routedPoint(target, point));
      }
      if (!nativeInput) {
        await this.checkTargetDocument(target);
        return Boolean(await call(fillHiddenField, [text], true));
      }
      if (!(await call(prepareField))) throw contextError('not_actionable', 'This control cannot edit text.');
      await this.checkTargetDocument(target);
      if (text) {
        await this.command('Input.insertText', { text }, sessionId);
      } else {
        const key = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 };
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyDown' }, sessionId);
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyUp' }, sessionId);
      }
      return Boolean(await call(fieldEquals, [text]));
    });
  }

  async act(options = {}) {
    const { operationId } = options;
    if (operationId !== undefined) {
      if (typeof operationId !== 'string' || !/^[a-z\d_-]{4,120}$/i.test(operationId)) {
        return { ok: false, verified: false, code: 'invalid_operation_id', error: 'Use a stable 4–120 character action ID.' };
      }
      const fingerprint = digest([options.type, options.ref, options.url, options.text, options.revision, options.direction,
        options.amount, options.frameId, options.waitFor, options.scope, options.limit, options.since, options.fullAfter]);
      const existing = this.actionReceipts.get(operationId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) return { ok: false, verified: false, code: 'operation_id_conflict',
          error: 'This action ID is already bound to another request.' };
        return { ...await existing.promise, replayed: true };
      }
      if (this.actionReceipts.size >= 256) {
        const finished = [...this.actionReceipts].find(([, receipt]) => receipt.finished);
        if (!finished) return { ok: false, verified: false, code: 'actions_busy', error: 'The action queue is full.' };
        this.actionReceipts.delete(finished[0]);
      }
      const receipt = { fingerprint };
      receipt.promise = this.runAction(options).finally(() => { receipt.finished = true; });
      this.actionReceipts.set(operationId, receipt);
      return receipt.promise;
    }
    return this.runAction(options);
  }

  async runAction(options) {
    const start = performance.now();
    return this.enqueue(async () => {
      const { type, ref, text, url, revision, waitFor, direction, amount } = options;
      const finish = (result) => ({ ...result, type, elapsedMs: Math.round(performance.now() - start) });
      let attempted = false;
      let downloads;
      let releaseSurface;
      let target;
      let before;
      let beforeSignals;
      let snapshotOptions;
      let baseline;
      try {
        if (!['click', 'fill', 'navigate', 'back', 'reload', 'scroll'].includes(type)) {
          throw contextError('invalid_action', 'Use click, fill, navigate, back, reload, or scroll.');
        }
        const condition = parseCondition(waitFor);
        const { explicit } = condition;
        const timeout = boundedNumber(condition.timeoutMs, explicit ? 2500 : 550, 50, 6000);
        downloads = downloadObserver(this.contents, condition.download, () => this.signals.changed());
        const matches = async (page) => {
          const refFrame = condition.frameId || target?.frameId;
          const route = condition.frameId ? page.framesById.get(condition.frameId) : null;
          const content = refFrame && refFrame !== page.frameId ? page.textByFrame.get(refFrame) || '' : page.text;
          return (!condition.frameId || Boolean(route)) && downloads.matched
            && (!condition.text || content.toLowerCase().includes(condition.text))
            && (!condition.url || (route?.url || page.url).includes(condition.url))
            && await this.selectorMatches(page, condition, refFrame);
        };
        await this.signals.start();
        const last = this.currentRevision;
        beforeSignals = this.signals.version;
        before = await this.readCurrent();
        if (['click', 'fill'].includes(type) && (revision ?? last) !== before.revision &&
            !(type === 'click' && this.validatesFocusedFind(revision, ref, before))) {
          return finish({ ok: false, verified: false, code: 'stale_ref', error: 'The page changed. Read the new snapshot before acting.', snapshot: this.snapshot(before) });
        }
        snapshotOptions = { scope: options.scope, limit: options.limit, frameId: options.frameId };
        baseline = this.snapshot(before, snapshotOptions);
        if (['click', 'fill'].includes(type)) {
          target = before.elements.find((element) => element.data.ref === ref);
          if (!target) throw contextError('stale_ref', 'The element reference is missing from the current page.');
          if (!ACTIONABLE.has(target.data.role) || target.data.state?.disabled === true) {
            throw contextError('not_actionable', 'This element is not an enabled control.');
          }
        }
        const alreadyMatched = explicit && await matches(before);
        const closingDialog = type === 'click' && alreadyMatched && condition.text && !condition.url &&
          !condition.selector && !condition.download && DISMISS_LABEL.test(target?.data.name || '')
          ? before.elements.find(entry => isVisibleDialog(entry) && entry.data.name.toLowerCase() === condition.text &&
            entry.document === target.document && target.ancestors.includes(entry.backendId)) : undefined;
        downloads.attach();
        releaseSurface = ['click', 'fill', 'scroll'].includes(type) ? this.nativeSurface?.() : null;
        const nativeInput = Boolean(releaseSurface) || (this.presented !== false && this.view.getVisible?.() !== false);
        let initialScroll, scrollFrame;
        let verified = false;
        if (target) {
          attempted = true;
          verified = type === 'click' ? await this.click(target, nativeInput) : await this.fill(target, text, nativeInput);
        } else if (type === 'navigate') {
          const destination = originUrl(url);
          attempted = true;
          await this.contents.loadURL(destination);
          verified = true;
        } else if (type === 'back') {
          if (!this.contents.navigationHistory.canGoBack()) throw contextError('no_history', 'No previous page is available.');
          attempted = true;
          this.contents.navigationHistory.goBack();
        } else if (type === 'reload') {
          attempted = true;
          this.contents.reload();
        } else {
          scrollFrame = before.framesById.get(options.frameId || before.frameId);
          if (!scrollFrame) throw contextError('frame_unavailable', 'The requested scroll frame is no longer available.');
          const { sessionId } = scrollFrame;
          const viewport = before.viewports.get(sessionId);
          if (!viewport) throw contextError('unavailable', 'The viewport is unavailable.');
          attempted = true;
          const axis = direction ?? text;
          const offset = boundedNumber(amount, 580, 1, 4000) * (['up', 'left'].includes(axis) ? -1 : 1);
          const horizontal = ['left', 'right'].includes(axis);
          const deltaX = horizontal ? offset : 0, deltaY = horizontal ? 0 : offset;
          const x = Math.floor(viewport.clientWidth / 2), y = Math.floor(viewport.clientHeight / 2);
          if (sessionId) await this.checkFrameEmbedding(sessionId, { x, y });
          await this.checkTargetDocument({ document: documentKey(scrollFrame), sessionId });
          const nested = scrollFrame.id !== scrollFrame.rootFrameId;
          initialScroll = nested ? await this.pageEval(scrollFrame.id, readScroll, [], sessionId) : viewport;
          if (!nativeInput || nested) {
            await this.pageEval(scrollFrame.id, scrollPage, [deltaX, deltaY], sessionId);
          } else {
            await this.command('Input.dispatchMouseEvent', {
              type: 'mouseWheel', x, y, deltaY, deltaX,
            }, sessionId);
          }
        }

        const deadline = performance.now() + timeout;
        const downloadOnly = Boolean(condition.download && !condition.text && !condition.url && !condition.selector);
        if (downloadOnly) await downloads.wait(timeout);
        let version = this.signals.version;
        let after = await this.readCurrent();
        const newDocument = () => after.key !== before.key || after.url !== before.url;
        const scrolled = async () => {
          const route = after.framesById.get(scrollFrame.id);
          if (!route || documentKey(route) !== documentKey(scrollFrame)) return false;
          const state = route.id !== route.rootFrameId ? await this.pageEval(route.id, readScroll, [], route.sessionId)
            : after.viewports.get(route.sessionId);
          return Boolean(state && (state.pageX !== initialScroll.pageX || state.pageY !== initialScroll.pageY));
        };
        const changed = () => type === 'scroll' ? scrolled() : after.effect !== before.effect;
        const confirmed = async () => await matches(after) && (!alreadyMatched || (type === 'fill' && verified)
          || (['navigate', 'back', 'reload'].includes(type) && newDocument()));
        const priorModals = new Set(before.elements.filter(entry => isVisibleDialog(entry) && entry.data.state?.modal === true)
          .map(entry => entry.data.ref));
        const newModal = () => after.elements.find(entry => isVisibleDialog(entry) && entry.data.state?.modal === true && !priorModals.has(entry.data.ref));
        const didCloseDialog = () => {
          const route = closingDialog && after.framesById.get(closingDialog.frameId);
          return Boolean(route && !after.truncated && documentKey(route) === closingDialog.document &&
            !after.elements.some(entry => entry.data.ref === closingDialog.data.ref));
        };
        let modal = newModal();
        let closedDialog = didCloseDialog();
        const readOutcome = async () => explicit ? confirmed() : verified || changed();
        let outcome = await readOutcome();
        while (!downloadOnly && performance.now() < deadline && !outcome && !closedDialog) {
          if (modal) break;
          await this.signals.wait(version, Math.min(this.signals.ready ? 450 : 100, deadline - performance.now()));
          version = this.signals.version;
          after = await this.readCurrent();
          modal = newModal();
          closedDialog = didCloseDialog();
          outcome = await readOutcome();
        }
        if (explicit) verified = outcome;
        else if (type === 'back' || type === 'reload') verified = newDocument();
        else if (type === 'scroll') verified = outcome;
        else if (type === 'click') verified = !modal && outcome;
        let feedback = verified ? (explicit ? 'The expected page state was verified.' : 'The browser reported the resulting state.')
          : 'The action ran, but its effect could not be verified.';
        const blocker = !verified && modal ? { kind: 'dialog', ...modal.data, frameId: modal.frameId,
          revision: after.revision, actions: dialogActions(after, modal) } : undefined;
        if (!verified && alreadyMatched) feedback = 'The expected condition was already present before the action.';
        else if (!verified && explicit) feedback = 'The action ran, but the expected condition did not appear.';
        const dialogClosed = closedDialog ? { ref: closingDialog.data.ref, name: closingDialog.data.name, frameId: closingDialog.frameId } : undefined;
        if (dialogClosed) feedback = 'The dialog closed. Its title was already present before the click.';
        if (blocker) feedback = 'A new modal opened before the expected page state could be verified.';
        const download = downloads.current;
        return finish({ ok: true, verified, feedback, ...(download ? { download } : {}), ...(blocker ? { blocker } : {}),
          ...(dialogClosed ? { dialogClosed } : {}),
          snapshot: this.snapshot(after, { ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline.cacheKey }) });
      } catch (error) {
        const known = typeof error.code === 'string' && /^[a-z_]+$/u.test(error.code);
        let blocker;
        let snapshot;
        if (error.hit?.backendNodeId) {
          const current = beforeSignals === this.signals.version ? before : await this.readCurrent().catch(() => undefined);
          blocker = await this.describeBlocker(error.hit, current).catch(() => undefined);
          if (current && blocker) snapshot = this.snapshot(current, {
            ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline?.cacheKey,
          });
        }
        return finish({ ok: false, verified: false, code: known ? error.code : (attempted ? 'outcome_unknown' : 'browser_error'),
          ...(blocker ? { blocker } : {}), ...(snapshot ? { snapshot } : {}),
          error: known ? error.message : (attempted ? 'The browser could not confirm the outcome. Observe before retrying.' : 'The browser could not complete this operation.') });
      } finally {
        releaseSurface?.();
        downloads?.close();
      }
    });
  }
}

module.exports = { BrowserEngine };
