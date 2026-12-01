'use strict';

const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const ACTIONABLE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton',
  'treeitem', 'listbox', 'menu', 'fileupload', 'disclosuretriangle',
]);
const READABLE = new Set(['heading', 'status', 'alert', 'dialog', 'alertdialog']);
const FIELDS = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const CONTEXT = new Set(['row', 'listitem', 'group', 'menu', 'dialog', 'alertdialog', 'form']);
const STATES = new Set(['disabled', 'readonly', 'checked', 'pressed', 'selected', 'expanded', 'required', 'focused']);
const COMPACT_ROLES = [...new Set([...ACTIONABLE, ...READABLE, ...CONTEXT, 'statictext', 'cell', 'rowheader', 'columnheader'])];

function compact(value, max = 120) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function boundedNumber(value, fallback, min, max) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

function contextError(code, message) {
  return Object.assign(new Error(message), { code });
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
  return `${frame.id}:${frame.loaderId || ''}`;
}

function flattenFrames(tree) {
  return [tree.frame, ...(tree.childFrames || []).flatMap(flattenFrames)];
}

function fieldValue(node) {
  const raw = node.value?.value;
  return typeof raw === 'number' ? raw : compact(raw, 120) || undefined;
}

function layoutIndex(response, viewport) {
  const result = new Map();
  const strings = response?.strings || [];
  const root = response?.documents?.[0];
  if (!root) return result;

  for (const document of response.documents) {
    const frameId = strings[document.frameId];
    const positions = document.layout || {};
    for (const [nodeIndex, backendId] of (document.nodes?.backendNodeId || []).entries()) {
      const attributes = document.nodes.attributes?.[nodeIndex] || [];
      for (let index = 0; index + 1 < attributes.length; index += 2) {
        if (strings[attributes[index]] === 'type' && strings[attributes[index + 1]]?.toLowerCase() === 'password') {
          result.set(`${frameId}:${backendId}`, { password: true });
        }
      }
    }
    for (const [index, bounds] of (positions.bounds || []).entries()) {
      const backendId = document.nodes?.backendNodeId?.[positions.nodeIndex[index]];
      if (backendId === undefined || !Array.isArray(bounds)) continue;
      // Child-frame bounds are relative to their own document and may be outside the parent viewport.
      if (document !== root) continue;
      const [x, y, width, height] = bounds;
      const left = x - (viewport?.pageX ?? document.scrollOffsetX ?? 0);
      const top = y - (viewport?.pageY ?? document.scrollOffsetY ?? 0);
      const key = `${frameId}:${backendId}`;
      const inView = width > 0 && height > 0 && left + width > 0 && top + height > 0
        && left < (viewport?.clientWidth ?? Infinity) && top < (viewport?.clientHeight ?? Infinity);
      result.set(key, { ...result.get(key), inView });
    }
  }
  return result;
}

function axContext(node, byId) {
  const ancestors = [];
  let text = '';
  let parent = byId.get(node.parentId);
  for (let depth = 0; parent && depth < 12; depth += 1) {
    if (parent.backendDOMNodeId !== undefined) ancestors.push(parent.backendDOMNodeId);
    if (!text && CONTEXT.has(parent.role?.value)) {
      text = compact(parent.name?.value, 100);
      if (!text && ['row', 'listitem'].includes(parent.role.value)) {
        text = compact((parent.childIds || []).slice(0, 12)
          .map((id) => byId.get(id))
          .filter((child) => child && child.nodeId !== node.nodeId)
          .map((child) => child.name?.value || '')
          .filter(Boolean).join(' | '), 100);
      }
    }
    parent = byId.get(parent.parentId);
  }
  return { text, ancestors };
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
  const hit = root.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  if (!hit || (hit !== this && !this.contains(hit))) return false;
  if (activate) {
    const { HTMLElement } = this.ownerDocument.defaultView;
    if (!(this instanceof HTMLElement)) return false;
    HTMLElement.prototype.click.call(this);
  }
  return true;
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
    this.nextRef = 0;
    this.pageKey = null;
    this.currentRevision = null;
    this.compactProtocol = process.env.TASKMASTER_AX_BACKEND === 'standard' ? false : null;
  }

  enqueue(run) {
    const task = this.queue.then(run);
    this.queue = task.catch(() => {});
    return task;
  }

  command(method, params = {}) {
    const target = this.contents.debugger;
    if (!target.isAttached()) target.attach('1.3');
    return target.sendCommand(method, params);
  }

  async axTree(params, measure) {
    if (this.compactProtocol !== false) {
      try {
        const result = await this.command('Accessibility.getCompactAXTree', {
          ...params, roles: COMPACT_ROLES, maxNodes: 2048, maxVisited: 40000,
        });
        const rawBytes = measure ? Buffer.byteLength(JSON.stringify(result)) : undefined;
        this.compactProtocol = true;
        // The compact response removes large child arrays. Rebuild parent/child
        // links among emitted nodes for lightweight table and list context.
        const nodes = new Map(result.nodes.map((node) => [node.nodeId, node]));
        for (const node of result.nodes) {
          const parent = nodes.get(node.parentId);
          if (parent) (parent.childIds ||= []).push(node.nodeId);
        }
        return { ...result, rawBytes };
      } catch (error) {
        if (this.compactProtocol || !/method not found|wasn.t found|unknown method/i.test(error.message)) throw error;
        this.compactProtocol = false;
      }
    }
    const result = await this.command('Accessibility.getFullAXTree', params);
    return measure ? { ...result, rawBytes: Buffer.byteLength(JSON.stringify(result)) } : result;
  }

  async capture(measure = false) {
    const oldTree = await this.command('Page.getFrameTree');
    const frames = flattenFrames(oldTree.frameTree).slice(0, 15);
    const main = frames[0];
    const key = documentKey(main);
    const axStarted = performance.now();
    let axReadMs;
    const axRequest = Promise.all(frames.map((frame, index) => this.axTree(index ? { frameId: frame.id } : {}, measure)
      .catch((error) => { if (index === 0) throw error; return { nodes: [] }; }))).then((trees) => {
      axReadMs = Math.round(performance.now() - axStarted);
      return trees;
    });
    const [trees, dom, metrics] = await Promise.all([
      axRequest,
      this.command('DOMSnapshot.captureSnapshot', { computedStyles: [] }).catch(() => null),
      this.command('Page.getLayoutMetrics').catch(() => null),
    ]);
    const check = await this.command('Page.getFrameTree');
    const activeFrames = new Set(flattenFrames(check.frameTree).map(documentKey));
    if (!activeFrames.has(key)) throw contextError('page_changed', 'The page navigated while its snapshot was being read.');
    if (this.pageKey !== key) {
      this.pageKey = key;
      this.refs.clear();
      this.cache.clear();
      this.currentRevision = null;
    }

    const geometry = layoutIndex(dom, metrics?.cssVisualViewport || metrics?.cssLayoutViewport);
    const elements = [];
    const bodyText = [];
    const activeKeys = new Set();

    for (const [index, frame] of frames.entries()) {
      const frameDocument = documentKey(frame);
      if (!activeFrames.has(frameDocument)) continue;
      const nodes = trees[index].nodes || [];
      const byId = new Map(nodes.map((node) => [node.nodeId, node]));
      for (const node of nodes) {
        if (node.ignored) continue;
        const role = node.role?.value || '';
        const name = compact(node.name?.value);
        if (name && bodyText.length < 2500 && (role === 'StaticText' || READABLE.has(role))) bodyText.push(name);
        const normalizedRole = role.toLowerCase();
        if ((!ACTIONABLE.has(normalizedRole) && !READABLE.has(normalizedRole)) || node.backendDOMNodeId === undefined) continue;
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
        const position = geometry.get(`${frame.id}:${backendId}`);
        const data = { ref, role: normalizedRole, name };
        // Exclude masked credentials even when the accessible value itself changes.
        const protectedValue = (node.properties || []).some((property) => property.name === 'protected' && property.value?.value);
        let value = FIELDS.has(normalizedRole) && !protectedValue && !position?.password ? fieldValue(node) : undefined;
        if (typeof value === 'string' && /^[\u2022\u25cf\u25a0*]+$/u.test(value)) value = undefined;
        if (value !== undefined) data.value = value;
        if (context.text && context.text !== name) data.context = context.text;
        if (Object.keys(state).length) data.state = state;
        if (position?.inView !== undefined) data.inView = position.inView;
        elements.push({ data, backendId, frameId: frame.id, document: frameDocument, ancestors: context.ancestors });
      }
    }
    for (const nodeKey of this.refs.keys()) if (!activeKeys.has(nodeKey)) this.refs.delete(nodeKey);

    const url = this.contents.getURL() || main.url;
    const title = this.contents.getTitle();
    const text = bodyText.join('\n');
    const revision = digest([this.id, key, url, title, elements.map((element) => element.data)]);
    const effect = digest([key, url, title, text, elements.map(({ data }) => {
      const { focused, ...state } = data.state || {};
      return [data.ref, data.role, data.name, data.value, data.context, state];
    })]);
    this.currentRevision = revision;
    return { key, revision, effect, url, title, elements, text, viewport: metrics?.cssVisualViewport || metrics?.cssLayoutViewport,
      source: this.compactProtocol ? 'chromium-compact' : 'chromium-standard', truncated: trees.some((tree) => tree.truncated),
      metrics: measure ? { axReadMs, rawAxBytes: trees.reduce((sum, tree) => sum + (tree.rawBytes || 0), 0),
        axNodes: trees.reduce((sum, tree) => sum + (tree.nodes?.length || 0), 0) } : undefined };
  }

  async readCurrent(measure) {
    try {
      return await this.capture(measure);
    } catch (error) {
      if (error.code !== 'page_changed') throw error;
      return this.capture(measure);
    }
  }

  snapshot(current, { limit, since, scope } = {}) {
    const size = boundedNumber(limit, 45, 1, 120);
    const region = typeof scope === 'string' && scope ? scope : 'visible';
    const scopeEntry = current.elements.find((entry) => entry.data.ref === region);
    let selected;
    if (region === 'visible') selected = current.elements.filter((entry) => entry.data.inView !== false);
    else if (region === 'all') selected = current.elements;
    else if (scopeEntry) selected = current.elements.filter((entry) => entry.document === scopeEntry.document
      && (entry === scopeEntry || entry.ancestors.includes(scopeEntry.backendId)));
    else selected = [];

    const elements = selected.slice(0, size).map((entry) => entry.data);
    const cacheKey = digest([current.key, current.url, current.title, region, size, elements]);
    const previous = this.cache.get(since) || [...this.cache.values()].find((item) => item.revision === since && item.region === region && item.size === size);
    const comparable = previous && previous.key === current.key && previous.url === current.url && previous.region === region && previous.size === size;
    const currentRefs = new Set(elements.map((element) => element.ref));
    const record = { key: current.key, url: current.url, revision: current.revision, region, size, elements };
    this.cache.set(cacheKey, record);
    while (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value);
    let changed = elements;
    let removed = [];
    if (comparable) {
      const prior = new Map(previous.elements.map((element) => [element.ref, JSON.stringify(element)]));
      changed = elements.filter((element) => prior.get(element.ref) !== JSON.stringify(element));
      removed = previous.elements.filter((element) => !currentRefs.has(element.ref)).map((element) => element.ref);
    }
    const mode = comparable ? (changed.length || removed.length || previous.revision !== current.revision ? 'delta' : 'unchanged') : 'full';
    return { url: current.url, title: current.title, revision: current.revision, cacheKey, mode, elements: changed, removed,
      truncated: current.truncated || selected.length > size, source: current.source };
  }

  async observe(options = {}) {
    const start = performance.now();
    return this.enqueue(async () => {
      const current = await this.readCurrent(options.metrics === true);
      const snapshot = { ...this.snapshot(current, options), elapsedMs: Math.round(performance.now() - start) };
      if (current.metrics) snapshot.metrics = { ...current.metrics, payloadBytes: Buffer.byteLength(JSON.stringify(snapshot)) };
      return snapshot;
    });
  }

  async preview() {
    return this.enqueue(async () => {
      try {
        const image = await this.contents.capturePage();
        if (image.isEmpty()) {
          const screenshot = await Promise.race([
            this.command('Page.captureScreenshot', { format: 'jpeg', quality: 70, fromSurface: false }),
            delay(500).then(() => null)
          ]);
          return screenshot?.data ? `data:image/jpeg;base64,${screenshot.data}` : '';
        }
        return `data:image/jpeg;base64,${image.toJPEG(72).toString('base64')}`;
      } catch {
        return '';
      }
    });
  }

  async withNode(target, run) {
    const resolved = await this.command('DOM.resolveNode', { backendNodeId: target.backendId });
    const objectId = resolved.object?.objectId;
    if (!objectId) throw contextError('stale_ref', 'The referenced element is no longer attached.');
    const call = async (fn, values = [], userGesture = false) => {
      const result = await this.command('Runtime.callFunctionOn', {
        objectId, functionDeclaration: fn.toString(), arguments: values.map((value) => ({ value })), returnByValue: true, userGesture,
      });
      if (result.exceptionDetails) throw contextError('stale_ref', 'The browser could not inspect the element safely.');
      return result.result?.value;
    };
    try {
      return await run(call);
    } finally {
      await this.command('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }

  async checkTargetDocument(target) {
    const value = await this.command('Page.getFrameTree');
    if (!flattenFrames(value.frameTree).some((frame) => documentKey(frame) === target.document)) {
      throw contextError('stale_ref', 'The element’s document changed. Read the page again.');
    }
  }

  async click(target) {
    return this.withNode(target, async (call) => {
      await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendId });
      // Hidden WebContentsViews drop native pointer events. Activate the verified DOM
      // node directly in that case, before any pointer event has been sent.
      if (this.presented === false || this.view.getVisible?.() === false) {
        await this.checkTargetDocument(target);
        if (!(await call(inspectClickTarget, [true], true))) {
          throw contextError('not_actionable', 'The control is disabled, obscured, or outside the viewport.');
        }
        return false;
      }
      if (!(await call(inspectClickTarget))) throw contextError('not_actionable', 'The control is disabled, obscured, or outside the viewport.');
      const { quads } = await this.command('DOM.getContentQuads', { backendNodeId: target.backendId });
      const quad = quads.find((corners) => corners.length === 8);
      if (!quad) throw contextError('not_actionable', 'The browser could not locate the control.');
      const { cssVisualViewport, cssLayoutViewport } = await this.command('Page.getLayoutMetrics');
      const viewport = cssVisualViewport || cssLayoutViewport;
      const left = Math.max(0, Math.min(quad[0], quad[2], quad[4], quad[6]));
      const top = Math.max(0, Math.min(quad[1], quad[3], quad[5], quad[7]));
      const right = Math.min(viewport.clientWidth, Math.max(quad[0], quad[2], quad[4], quad[6]));
      const bottom = Math.min(viewport.clientHeight, Math.max(quad[1], quad[3], quad[5], quad[7]));
      if (right <= left || bottom <= top) throw contextError('not_actionable', 'The control is outside the visible page.');
      const x = Math.floor((left + right) / 2);
      const y = Math.floor((top + bottom) / 2);
      const hit = await this.command('DOM.getNodeForLocation', { x, y });
      if (hit.frameId !== target.frameId) throw contextError('not_actionable', 'A different frame covers the control.');
      if (hit.backendNodeId !== target.backendId) {
        const { object } = await this.command('DOM.resolveNode', { backendNodeId: hit.backendNodeId });
        if (!object?.objectId) throw contextError('not_actionable', 'The click target could not be confirmed.');
        try {
          const expected = await this.command('DOM.resolveNode', { backendNodeId: target.backendId });
          if (!expected.object?.objectId) throw contextError('stale_ref', 'The referenced element is no longer attached.');
          try {
            const checked = await this.command('Runtime.callFunctionOn', {
              objectId: expected.object.objectId,
              functionDeclaration: 'function (hit) { return this.isConnected && this.contains(hit); }',
              arguments: [{ objectId: object.objectId }], returnByValue: true,
            });
            if (checked.result?.value !== true) throw contextError('not_actionable', 'Another element covers the control.');
          } finally {
            await this.command('Runtime.releaseObject', { objectId: expected.object.objectId }).catch(() => {});
          }
        } finally {
          await this.command('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});
        }
      }
      await this.checkTargetDocument(target);
      await this.command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await this.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      return false;
    });
  }

  async fill(target, text) {
    if (typeof text !== 'string' || text.length > 20000) throw contextError('invalid_text', 'Fill requires text of up to 20,000 characters.');
    return this.withNode(target, async (call) => {
      if (this.presented === false || this.view.getVisible?.() === false) {
        await this.checkTargetDocument(target);
        return Boolean(await call(fillHiddenField, [text], true));
      }
      if (!(await call(prepareField))) throw contextError('not_actionable', 'This control cannot edit text.');
      await this.checkTargetDocument(target);
      if (text) {
        await this.command('Input.insertText', { text });
      } else {
        const key = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 };
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyDown' });
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
      }
      return Boolean(await call(fieldEquals, [text]));
    });
  }

  async act(options = {}) {
    const start = performance.now();
    return this.enqueue(async () => {
      const { type, ref, text, url, revision, waitFor, direction, amount } = options;
      const wait = typeof waitFor === 'string' ? (waitFor.toLowerCase() === 'download' ? { download: true } : { text: waitFor }) : waitFor;
      const expectedText = compact(wait?.text, 240).toLowerCase();
      const expectedUrl = compact(wait?.url, 2048);
      const expectedDownloadName = typeof wait?.download === 'string' ? wait.download.trim() : '';
      const expectedDownload = wait?.download === true || Boolean(expectedDownloadName);
      const explicit = Boolean(expectedText || expectedUrl || expectedDownload);
      const timeout = boundedNumber(wait?.timeoutMs, explicit ? 2500 : 550, 100, 6000);
      const finish = (result) => ({ ...result, type, elapsedMs: Math.round(performance.now() - start) });
      let attempted = false;
      let download = null;
      const onDownload = (_event, item, contents) => {
        if (contents !== this.contents || download) return;
        const name = item.getFilename();
        if (expectedDownloadName && name !== expectedDownloadName) return;
        download = { name: name.slice(0, 256), state: 'started' };
        item.once('done', (_event, state) => { download.state = state; });
      };
      const matches = (page) => (!expectedText || page.text.toLowerCase().includes(expectedText))
        && (!expectedUrl || page.url.includes(expectedUrl)) && (!expectedDownload || download?.state === 'completed');
      try {
        if (!['click', 'fill', 'navigate', 'back', 'reload', 'scroll'].includes(type)) {
          throw contextError('invalid_action', 'Use click, fill, navigate, back, reload, or scroll.');
        }
        const last = this.currentRevision;
        const before = await this.readCurrent();
        if (['click', 'fill'].includes(type) && (revision ?? last) !== before.revision) {
          return finish({ ok: false, verified: false, code: 'stale_ref', error: 'The page changed. Read the new snapshot before acting.', snapshot: this.snapshot(before) });
        }
        const baseline = this.snapshot(before);
        const alreadyMatched = explicit && matches(before);
        if (expectedDownload) this.contents.session.on('will-download', onDownload);
        let verified = false;
        if (type === 'click' || type === 'fill') {
          const target = before.elements.find((element) => element.data.ref === ref);
          if (!target) throw contextError('stale_ref', 'The element reference is missing from the current page.');
          if (!ACTIONABLE.has(target.data.role) || target.data.state?.disabled === true) {
            throw contextError('not_actionable', 'This element is not an enabled control.');
          }
          attempted = true;
          verified = type === 'click' ? await this.click(target) : await this.fill(target, text);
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
          const viewport = before.viewport;
          if (!viewport) throw contextError('unavailable', 'The viewport is unavailable.');
          attempted = true;
          const offset = boundedNumber(amount, 580, 1, 4000) * ((direction ?? text) === 'up' ? -1 : 1);
          if (this.presented === false || this.view.getVisible?.() === false) {
            await this.command('Runtime.evaluate', { expression: `window.scrollBy(0, ${offset})` });
          } else {
            await this.command('Input.dispatchMouseEvent', {
              type: 'mouseWheel', x: Math.round(viewport.clientWidth / 2), y: Math.round(viewport.clientHeight / 2), deltaY: offset, deltaX: 0,
            });
          }
        }

        const deadline = performance.now() + timeout;
        let after = await this.readCurrent();
        const newDocument = () => after.key !== before.key || after.url !== before.url;
        const scrolled = () => after.viewport?.pageY !== before.viewport?.pageY;
        const changed = () => type === 'scroll' ? scrolled() : after.effect !== before.effect;
        const confirmed = () => matches(after) && (!alreadyMatched || (type === 'fill' && verified)
          || (['navigate', 'back', 'reload'].includes(type) && newDocument()));
        while (performance.now() < deadline && (explicit ? !confirmed() : !verified && !changed())) {
          await delay(100);
          after = await this.readCurrent();
        }
        if (explicit) verified = confirmed();
        else if (type === 'back' || type === 'reload') verified = newDocument();
        else if (type === 'scroll') verified = scrolled();
        else if (type === 'click') verified = changed();
        let feedback = verified ? (explicit ? 'The expected page state was verified.' : 'The browser reported the resulting state.')
          : 'The action ran, but its effect could not be verified.';
        if (!verified && alreadyMatched) feedback = 'The expected condition was already present before the action.';
        else if (!verified && explicit) feedback = 'The action ran, but the expected condition did not appear.';
        return finish({ ok: true, verified, feedback, ...(download ? { download } : {}), snapshot: this.snapshot(after, { since: baseline.cacheKey }) });
      } catch (error) {
        const known = typeof error.code === 'string' && /^[a-z_]+$/u.test(error.code);
        return finish({ ok: false, verified: false, code: known ? error.code : (attempted ? 'outcome_unknown' : 'browser_error'),
          error: known ? error.message : (attempted ? 'The browser could not confirm the outcome. Observe before retrying.' : 'The browser could not complete this operation.') });
      } finally {
        if (expectedDownload) this.contents.session?.off('will-download', onDownload);
      }
    });
  }
}

module.exports = { BrowserEngine };
