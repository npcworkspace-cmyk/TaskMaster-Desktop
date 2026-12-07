'use strict';

const { FORM_TARGET_ROLES } = require('./form-batch.cjs');

const { createHash, randomUUID } = require('node:crypto');
const { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { isAbsolute } = path;
const { setTimeout: delay } = require('node:timers/promises');
const { Parser: HtmlParser } = require('htmlparser2');
const { PageSignals } = require('./page-signals.cjs');
const { FrameSessions, flattenFrames } = require('./frame-sessions.cjs');
const { loadWithinDeadline } = require('./navigation-admission.cjs');
const { extractionOptions, readRows, readArticle, readTable, checkSelector, checkSelectorGone, selectorValue } = require('./dom-read.cjs');

// Tab-scoped copy capture hook (#H7 / #DB2 / #DB-P1-2):
// Captures text copied BY THIS TAB (via navigator.clipboard.writeText/write, document.execCommand('copy'), or copy events)
// into a non-enumerable symbol slot so readClipboard works reliably on offscreen/headless Chrome and NEVER exposes
// unrelated host desktop OS clipboard contents from other apps or profiles.
const TAB_CLIPBOARD_HOOK_SOURCE = `(() => {
  const INSTALLED = Symbol.for('__tm_tab_clip_installed__');
  const SLOT = Symbol.for('__tm_tab_clip__');
  if (window[INSTALLED]) return;
  Object.defineProperty(window, INSTALLED, { value: true, configurable: false, enumerable: false });
  const MAX_LEN = 16384;
  const record = (text, source) => {
    try {
      const s = typeof text === 'string' ? text : String(text ?? '');
      if (!s) return;
      const truncated = s.length > MAX_LEN;
      window[SLOT] = { text: truncated ? s.slice(0, MAX_LEN) : s, length: s.length, truncated, source, at: Date.now() };
    } catch {}
  };
  const readActiveSelection = () => {
    try {
      let el = document.activeElement;
      for (let d = 0; el && el.shadowRoot && el.shadowRoot.activeElement && d < 12; d++) {
        el = el.shadowRoot.activeElement;
      }
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.selectionStart === 'number') {
        const s = el.value.slice(el.selectionStart, el.selectionEnd);
        if (s) return s;
      }
      const sel = window.getSelection?.()?.toString?.() || '';
      if (sel) return sel;
    } catch {}
    return '';
  };
  try {
    const proto = typeof Clipboard !== 'undefined' && Clipboard.prototype;
    if (proto && typeof proto.writeText === 'function') {
      const origWriteText = proto.writeText;
      proto.writeText = function writeText(text) {
        record(text, 'clipboard.writeText');
        return origWriteText.apply(this, arguments);
      };
    }
    if (proto && typeof proto.write === 'function') {
      const origWrite = proto.write;
      proto.write = function write(items) {
        try {
          if (Array.isArray(items)) {
            for (const item of items) {
              if (item && typeof item.getType === 'function' && Array.isArray(item.types) && item.types.includes('text/plain')) {
                Promise.resolve(item.getType('text/plain')).then(b => b?.text?.()).then(t => { if (t) record(t, 'clipboard.write'); }).catch(() => {});
              }
            }
          }
        } catch {}
        return origWrite.apply(this, arguments);
      };
    }
  } catch {}
  try {
    if (typeof Document !== 'undefined' && Document.prototype && typeof Document.prototype.execCommand === 'function') {
      const origExec = Document.prototype.execCommand;
      Document.prototype.execCommand = function execCommand(cmd) {
        const isCopy = String(cmd || '').toLowerCase() === 'copy';
        const selBefore = isCopy ? readActiveSelection() : '';
        const res = origExec.apply(this, arguments);
        if (isCopy && selBefore) record(selBefore, 'execCommand.copy');
        return res;
      };
    }
  } catch {}
  try {
    document.addEventListener('copy', (e) => {
      const cd = e?.clipboardData;
      if (cd && typeof cd.setData === 'function') {
        const origSetData = cd.setData.bind(cd);
        try {
          cd.setData = (type, data) => {
            if (String(type || '').toLowerCase() === 'text/plain' || String(type || '').toLowerCase() === 'text') {
              record(data, 'copy.event');
            }
            return origSetData(type, data);
          };
        } catch {}
      }
      const sel = readActiveSelection();
      if (sel) record(sel, 'copy.selection');
    }, true);
  } catch {}
})();`;
const { classifyPageResource, RESOURCE_EVIDENCE_ATTRIBUTES } = require('./page-resources.cjs');
const { canFocus, measureFocusedCandidates, focusSignature } = require('./focused-find.cjs');
const { uploadFiles } = require('./file-upload.cjs');
const { chooserCandidate, chooserControls, ownedUploadInput } = require('./file-chooser.cjs');
const { alternatePointerTypes, keyInput, modifierMask, scrollChain, sendPointer, usesCoordinates, validGesture } = require('./realtime-input.cjs');
const { activeNode, currentFocusActions, optionalFocusActions, editorState, imageFile, selectedImage, validFocusInput } = require('./focus-input.cjs');
const { validViewportOptions, jpegDimensions } = require('./visual.cjs');

// Wraps a captured JPEG into a spec-compliant single-page PDF 1.4 (/Filter /DCTDecode)
// for legacy headed Chromium kernels (<109) where Page.printToPDF returns "Printing is not available" (#35).
function jpegToPdfBuffer(jpegBuf, width, height) {
  const w = Math.max(1, Math.round(Number(width) || 612));
  const h = Math.max(1, Math.round(Number(height) || 792));
  const scale = w > 612 ? 612 / w : 1;
  const pw = Math.max(1, Math.round(w * scale));
  const ph = Math.max(1, Math.round(h * scale));
  const contentStream = Buffer.from(`q\n${pw} 0 0 ${ph} 0 0 cm\n/Im0 Do\nQ\n`, 'ascii');
  const header = Buffer.from('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n', 'binary');
  const obj1 = Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii');
  const obj2 = Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'ascii');
  const obj3 = Buffer.from(`3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`, 'ascii');
  const obj4 = Buffer.concat([
    Buffer.from(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBuf.length} >>\nstream\n`, 'ascii'),
    jpegBuf,
    Buffer.from('\nendstream\nendobj\n', 'ascii'),
  ]);
  const obj5 = Buffer.concat([
    Buffer.from(`5 0 obj\n<< /Length ${contentStream.length} >>\nstream\n`, 'ascii'),
    contentStream,
    Buffer.from('endstream\nendobj\n', 'ascii'),
  ]);
  const objects = [obj1, obj2, obj3, obj4, obj5];
  const offsets = [];
  let cursor = header.length;
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += obj.length;
  }
  const xrefStart = cursor;
  const xref = [
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
    ...offsets.map(off => `${String(off).padStart(10, '0')} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  ].join('');
  return Buffer.concat([header, ...objects, Buffer.from(xref, 'ascii')]);
}
const { normalized, includesIdentity, recordIds, recordFields, rowId, rowIdentity, rowTextEvidence,
  stateField, exactRowState, readLiveRow, buildSemanticDiff } = require('./action-evidence.cjs');

const ACTIONABLE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton',
  'treeitem', 'listbox', 'menu', 'fileupload', 'disclosuretriangle',
]);
const READABLE = new Set(['heading', 'status', 'alert', 'dialog', 'alertdialog', 'region']);
const FIELDS = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const CONTEXT = new Set(['row', 'listitem', 'group', 'menu', 'dialog', 'alertdialog', 'form',
  'region', 'tabpanel', 'table', 'grid', 'treegrid', 'article', 'complementary', 'navigation']);
const STATES = new Set(['disabled', 'readonly', 'checked', 'pressed', 'selected', 'expanded', 'required', 'focused', 'modal']);
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericTaskWords = new Set(['请', '帮', '我', '的', '了', '然后', '打开', '网页', '页面', '当前', '查看', '找到', '只', '仅',
  'please', 'the', 'a', 'an', 'of', 'on', 'in', 'and', 'current', 'page', 'open', 'find', 'show']);
const WATCH_MAX_MS = 30 * 60 * 1000;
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

function frameScope(frames, frameId) {
  if (!frameId) return frames;
  const byId = new Map(frames.map(frame => [frame.id, frame]));
  const target = byId.get(frameId);
  if (!target) throw contextError('frame_unavailable', 'The requested frame is no longer available.');
  const selected = new Set([frames[0], target]);
  let parent = byId.get(target.parentId);
  while (parent && !selected.has(parent)) {
    selected.add(parent);
    parent = byId.get(parent.parentId);
  }
  return [...selected];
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

function monacoContainer(nodes, strings, index) {
  for (let parent = nodes.parentIndex?.[index], depth = 0; parent >= 0 && depth < 12;
    parent = nodes.parentIndex[parent], depth += 1) {
    const attributes = nodes.attributes?.[parent] || [];
    for (let i = 0; i + 1 < attributes.length; i += 2) {
      if (strings[attributes[i]] === 'class' && /(?:^|\s)monaco-editor(?:\s|$)/.test(strings[attributes[i + 1]])) return parent;
    }
  }
  return undefined;
}

function layoutIndex(response, viewport, sessionId, wantedByFrame, choosersByFrame, pointerCandidatesByFrame, cssViewport) {
  const result = new Map();
  const strings = response?.strings || [];
  const root = response?.documents?.[0];
  if (!root) return result;
  const scale = (viewport?.clientWidth > 0 && cssViewport?.clientWidth > 0)
    ? (viewport.clientWidth / cssViewport.clientWidth)
    : 1;

  for (const document of response.documents) {
    const frameId = strings[document.frameId];
    const wanted = wantedByFrame.get(frameId);
    const pointerCandidates = pointerCandidatesByFrame?.get(frameId);
    if (!wanted?.size && !pointerCandidates?.size) continue;
    const positions = document.layout || {};
    const choosers = chooserControls(document, strings, choosersByFrame.get(frameId));
    const editorProxies = new Map();
    const tabIndexNodes = new Set();
    const triggerHintNodes = new Set();
    const TRIGGER_ATTR_RE = /(?:trigger|dropdown|select|picker|toggle|menu|option|btn|button|action|combo)/i;
    for (const [nodeIndex, backendId] of (document.nodes?.backendNodeId || []).entries()) {
      const fileChooser = choosers.has(backendId);
      const isWanted = Boolean(wanted?.has(backendId));
      const isPointerCand = Boolean(pointerCandidates?.has(backendId));
      const tag = strings[document.nodes.nodeName?.[nodeIndex]];
      if (!wanted?.get(backendId) && !fileChooser && !isPointerCand && (tag !== 'INPUT' || !isWanted)) continue;
      const attributes = document.nodes.attributes?.[nodeIndex] || [];
      let password = false;
      let fileInput = false;
      let editorBackendId;
      let hasNonNegTabIndex = false;
      let hasTriggerHint = tag === 'LI';
      const key = nodeLocationKey(sessionId, frameId, backendId);
      for (let index = 0; index + 1 < attributes.length; index += 2) {
        const attribute = strings[attributes[index]], value = strings[attributes[index + 1]];
        if (attribute === 'type') {
          password = value?.toLowerCase() === 'password';
          fileInput = tag === 'INPUT' && value?.toLowerCase() === 'file';
        }
        if (attribute === 'tabindex') {
          const ti = Number.parseInt(value, 10);
          if (Number.isInteger(ti) && ti >= 0) hasNonNegTabIndex = true;
        }
        if (isPointerCand && (attribute === 'onclick' || ((attribute === 'class' || attribute === 'id' || attribute === 'data-action') && TRIGGER_ATTR_RE.test(value || '')))) {
          hasTriggerHint = true;
        }
        if (wanted?.get(backendId) && attribute === 'class' && /(?:^|\s)(?:native-edit-context|inputarea)(?:\s|$)/.test(value)) {
          const parent = monacoContainer(document.nodes, strings, nodeIndex);
          if (parent === undefined) continue;
          editorBackendId = document.nodes.backendNodeId[parent];
          if (!editorProxies.has(parent)) editorProxies.set(parent, []);
          editorProxies.get(parent).push(key);
        }
      }
      if (hasNonNegTabIndex) tabIndexNodes.add(backendId);
      if (hasTriggerHint) triggerHintNodes.add(backendId);
      if (wanted?.get(backendId) || fileChooser || (tag === 'INPUT' && isWanted)) {
        result.set(key, { password, fileInput, fileChooser, nativeFileLabel: fileChooser && tag === 'LABEL', editorBackendId });
      }
    }
    const isRootDoc = document === root;
    const editorVisibility = [];
    for (const [index, bounds] of (positions.bounds || []).entries()) {
      const nodeIndex = positions.nodeIndex[index];
      const backendId = document.nodes?.backendNodeId?.[nodeIndex];
      const proxies = editorProxies.get(nodeIndex);
      const isWanted = Boolean(wanted?.has(backendId));
      const isPointerCand = Boolean(pointerCandidates?.has(backendId));
      if ((!isWanted && !proxies && !isPointerCand) || !Array.isArray(bounds)) continue;
      const [x, y, width, height] = bounds;
      const left = x - (isRootDoc ? (viewport?.pageX ?? document.scrollOffsetX ?? 0) : (document.scrollOffsetX ?? 0));
      const top = y - (isRootDoc ? (viewport?.pageY ?? document.scrollOffsetY ?? 0) : (document.scrollOffsetY ?? 0));
      const key = nodeLocationKey(sessionId, frameId, backendId);
      const inView = width > 0 && height > 0 && left + width > 0 && top + height > 0
        && (!isRootDoc || (left < (viewport?.clientWidth ?? Infinity) && top < (viewport?.clientHeight ?? Infinity)));
      const cssW = Math.round(width / scale);
      const cssH = Math.round(height / scale);
      const rect = (width > 0 && height > 0) ? {
        x: Math.round(left / scale),
        y: Math.round(top / scale),
        width: cssW,
        height: cssH,
      } : undefined;
      const cursorIdx = positions.styles?.[index]?.[0];
      const cursorPointer = cursorIdx !== undefined && strings[cursorIdx] === 'pointer';
      let entry = isWanted ? { ...result.get(key), inView, ...(rect && { rect }) } : null;
      if (isPointerCand && cursorPointer && width >= 4 && height >= 4 && !result.get(key)?.fileChooser) {
        const candMeta = pointerCandidates.get(backendId);
        const isUnmarkedTrigger = Boolean(
          candMeta?.pointerLeaf && triggerHintNodes.has(backendId) &&
          cssW >= 16 && cssW <= 480 && cssH >= 16 && cssH <= 96
        );
        if (tabIndexNodes.has(backendId) || candMeta?.focusable || candMeta?.inInteractiveContainer || isUnmarkedTrigger) {
          entry = {
            ...(entry || result.get(key)),
            inView,
            ...(rect && { rect }),
            heuristicClickable: true,
            heuristicRole: candMeta?.inMenu ? 'menuitem' : 'button',
          };
        }
      }
      if (entry) result.set(key, entry);
      if (proxies) for (const proxy of proxies) editorVisibility.push([proxy, inView]);
    }
    for (const [key, inView] of editorVisibility) result.set(key, { ...result.get(key), inView });
  }
  return result;
}

function heuristicPointerCandidate(node, byId) {
  if (node.ignored || node.backendDOMNodeId === undefined) return null;
  const role = node.role?.value?.toLowerCase() || '';
  if (ACTIONABLE.has(role) || READABLE.has(role)) return null;
  if (!['generic', 'none', 'presentation', 'listitem', 'paragraph', 'group', ''].includes(role)) return null;
  const focusable = Boolean(node.properties?.some(property => property.name === 'focusable' && property.value?.value === true));
  let inMenu = false;
  let inInteractiveContainer = false;
  let parent = byId.get(node.parentId);
  for (let depth = 0; parent && depth < 12; depth += 1) {
    const pRole = parent.role?.value?.toLowerCase() || '';
    if (pRole === 'menu' || pRole === 'listbox') { inMenu = true; inInteractiveContainer = true; break; }
    if (pRole === 'dialog' || pRole === 'alertdialog') { inInteractiveContainer = true; break; }
    parent = byId.get(parent.parentId);
  }
  if (!focusable && !inInteractiveContainer) {
    const label = compact(node.name?.value) || liveRegionText(node, byId);
    if (!label || label.length > 80 || hasActionableDescendant(node, byId)) return null;
    return { focusable: false, inMenu: false, inInteractiveContainer: false, pointerLeaf: true };
  }
  return { focusable, inMenu, inInteractiveContainer };
}

function hasActionableDescendant(node, byId) {
  const stack = [...(node.childIds || []).slice(0, 32)];
  for (let visited = 0; stack.length && visited < 40; visited += 1) {
    const child = byId.get(stack.pop());
    if (!child) continue;
    const cRole = child.role?.value?.toLowerCase() || '';
    if (!child.ignored && ACTIONABLE.has(cRole)) return true;
    if (child.childIds?.length) stack.push(...child.childIds.slice(0, 16));
  }
  return false;
}

function supportedRole(node, byId) {
  if (node.ignored || node.backendDOMNodeId === undefined) return undefined;
  const role = node.role?.value?.toLowerCase();
  if (ACTIONABLE.has(role) || READABLE.has(role)) return role;
  if (!node.properties?.some(property => property.name === 'focusable' && property.value?.value === true) ||
      !node.properties.some(property => property.name === 'editable' && ['plaintext', 'richtext'].includes(property.value?.value))) return undefined;
  let parent = byId.get(node.parentId);
  for (let depth = 0; parent?.ignored && depth < 32; depth += 1) parent = byId.get(parent.parentId);
  if (parent?.properties?.some(property => property.name === 'editable')) return undefined;
  return 'textbox';
}

function duplicateFileLabels(nodes, frame, geometry) {
  const position = id => geometry.get(nodeLocationKey(frame.sessionId, frame.id, id));
  const duplicates = new Set();
  for (const field of nodes) {
    if (field.ignored || !ACTIONABLE.has(field.role?.value?.toLowerCase())) continue;
    const native = position(field.backendDOMNodeId);
    if (!native?.fileInput) continue;
    for (const source of field.name?.sources || []) {
      if (!['label', 'labelfor', 'labelwrapped'].includes(source.nativeSource)) continue;
      for (const related of (source.nativeSourceValue || source.value)?.relatedNodes || []) {
        const label = position(related.backendDOMNodeId);
        if (label?.nativeFileLabel && !(label.inView && native.inView === false)) duplicates.add(related.backendDOMNodeId);
      }
    }
  }
  return duplicates;
}

function liveRegionText(node, byId) {
  const pending = (node.childIds || []).slice(0, 24);
  const parts = [];
  for (let index = 0; index < pending.length && index < 24; index += 1) {
    const child = byId.get(pending[index]);
    if (!child || ACTIONABLE.has(child.role?.value?.toLowerCase())) continue;
    if (!child.ignored && child.role?.value === 'StaticText') {
      const text = compact(child.name?.value);
      if (text) parts.push(text);
    } else if (child.childIds && pending.length < 24) {
      pending.push(...child.childIds.slice(0, 24 - pending.length));
    }
  }
  return compact(parts.join(' '), 160);
}

function labelTextInOrder(label, byId) {
  const pending = [label.nodeId];
  const parts = [];
  for (let visited = 0; pending.length && visited < 24; visited += 1) {
    const node = byId.get(pending.pop());
    if (!node || ACTIONABLE.has(node.role?.value?.toLowerCase())) continue;
    if (!node.ignored && node.role?.value === 'StaticText') parts.push(node.name?.value || '');
    else if (!node.ignored && node.role?.value === 'LineBreak') parts.push(' ');
    else if (node.childIds) pending.push(...node.childIds.slice(0, 24 - visited - 1).reverse());
  }
  return compact(parts.join(''), 100);
}

function checkboxCaption(node, byId) {
  if (node?.role?.value !== 'checkbox') return undefined;
  const childIds = byId.get(node.parentId)?.childIds;
  if (!childIds || childIds.length > 24) return undefined;
  const siblings = childIds.map(id => byId.get(id)).filter(child => child && !child.ignored);
  const associated = new Set((node.name?.sources || [])
    .filter(source => ['label', 'labelfor', 'labelwrapped'].includes(source.nativeSource))
    .flatMap(source => source.nativeSourceValue?.relatedNodes || []).map(item => item.backendDOMNodeId));
  const isLabel = child => child?.role?.value === 'LabelText';
  let labels;
  if (associated.size) {
    labels = siblings.filter(child => isLabel(child) && associated.has(child.backendDOMNodeId));
  } else {
    // A task label next to a single checkbox can qualify its generic accessible name.
    const hasOtherField = siblings.some(child => {
      const role = child.role?.value?.toLowerCase();
      return child !== node && (FIELDS.has(role) || ['checkbox', 'combobox', 'radio', 'switch', 'listbox'].includes(role));
    });
    if (hasOtherField) return undefined;
    const index = siblings.indexOf(node);
    labels = [siblings[index - 1], siblings[index + 1]].filter(isLabel);
  }
  if (labels.length !== 1 || labels[0].backendDOMNodeId === undefined) return undefined;
  const text = labelTextInOrder(labels[0], byId);
  if (!text || labelKey(text) === labelKey(node.name?.value)) return undefined;
  return { text, backendId: labels[0].backendDOMNodeId };
}

const CARD_ROLES = new Set(['article', 'listitem']);
const CARD_BOUNDARIES = new Set([...CARD_ROLES, 'row', 'dialog', 'alertdialog', 'feed', 'menu']);

function cardTitle(container, byId) {
  if (container.backendDOMNodeId === undefined) return undefined;
  const limit = 48;
  const pending = (container.childIds || []).slice(0, limit);
  let clipped = (container.childIds || []).length > limit;
  const headings = [];
  const links = [];
  for (let index = 0; index < pending.length; index += 1) {
    const node = byId.get(pending[index]);
    const role = node?.role?.value?.toLowerCase();
    if (!node || CARD_BOUNDARIES.has(role)) continue;
    if (!node.ignored && node.backendDOMNodeId !== undefined && compact(node.name?.value)) {
      if (role === 'heading') headings.push(node);
      if (role === 'link') links.push(node);
    }
    const children = node.childIds || [];
    const capacity = limit - pending.length;
    if (children.length > capacity) clipped = true;
    pending.push(...children.slice(0, capacity));
  }
  const level = node => node.properties?.find(property => property.name === 'level')?.value?.value ?? 7;
  const highest = headings.length ? Math.min(...headings.map(level)) : undefined;
  const topHeadings = headings.filter(node => level(node) === highest);
  const namedContainer = !container.ignored && compact(container.name?.value) ? container : undefined;
  const explicitlyLabelled = namedContainer?.name.sources?.some(source => source.attribute === 'aria-labelledby' &&
    !source.superseded && compact(source.value?.value));
  const heading = topHeadings.length === 1 ? topHeadings[0] : undefined;
  const label = (explicitlyLabelled ? namedContainer : heading || namedContainer) ||
    (!headings.length && !clipped && links.length === 1 ? links[0] : undefined);
  return label && { text: compact(label.name.value, 100), name: label.name.value,
    containerId: container.backendDOMNodeId, labelId: label.backendDOMNodeId };
}

function axContext(node, byId, cardTitles) {
  const ancestors = [];
  const labels = [];
  const namedAncestors = [];
  const name = compact(node.name?.value);
  let row = node.role?.value?.toLowerCase() === 'row' ? node : undefined;
  let form;
  let articleCard, listItemCard;
  let crossedArticle = false;
  const actionable = ACTIONABLE.has(node.role?.value?.toLowerCase());
  let parent = byId.get(node.parentId);
  for (let depth = 0; parent && depth < 32; depth += 1) {
    if (parent.backendDOMNodeId !== undefined) ancestors.push(parent.backendDOMNodeId);
    const role = parent.role?.value?.toLowerCase();
    if (!row && role === 'row') row = parent;
    if (!form && role === 'form') form = parent;
    if (actionable && !row && !crossedArticle && CARD_ROLES.has(role) && (role === 'article' || !listItemCard)) {
      if (!cardTitles.has(parent.nodeId)) cardTitles.set(parent.nodeId, cardTitle(parent, byId));
      if (role === 'article') {
        crossedArticle = true;
        articleCard = cardTitles.get(parent.nodeId);
      } else listItemCard = cardTitles.get(parent.nodeId);
    }
    if (labels.length < 4 && CONTEXT.has(role)) {
      let label = compact(parent.name?.value, 100);
      if (label) namedAncestors.push(parent.name.value);
      const titledListItem = listItemCard && listItemCard.containerId === parent.backendDOMNodeId;
      if (!label && (role === 'row' || (role === 'listitem' && !titledListItem))) {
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
  const caption = row ? undefined : checkboxCaption(node, byId);
  if (caption) {
    const path = labels.filter(label => label !== caption.text && /[\p{L}\p{N}]/u.test(label)).slice(0, 3);
    return { text: caption.text, path, namedAncestors: [caption.text, ...namedAncestors], ancestors, row, form, caption };
  }
  const card = articleCard || listItemCard;
  if (card && !row && labelKey(card.text) !== labelKey(name)) {
    const path = labels.filter(label => labelKey(label) !== labelKey(card.text)).slice(0, 3);
    return { text: card.text, path, namedAncestors: [card.text, ...namedAncestors], ancestors, row, form, card };
  }
  return { text: labels[0], path: labels.slice(1), namedAncestors, ancestors, row, form };
}

function axRecord(row, byId, key, formKey) {
  const cells = (row.childIds || []).slice(0, 32).map(id => byId.get(id)).filter(Boolean);
  const cellText = node => {
    if (!node) return '';
    const direct = compact(node.name?.value) || liveRegionText(node, byId);
    if (direct) return direct;
    const parts = [];
    for (const childId of (node.childIds || []).slice(0, 8)) {
      const child = byId.get(childId);
      const t = compact(child?.name?.value);
      if (t) parts.push(t);
    }
    return compact(parts.join(' '), 160);
  };
  const rowHeader = cells.find(node => node.role?.value?.toLowerCase() === 'rowheader' && cellText(node));
  const firstNamedCell = cells.find(node => ['cell', 'gridcell'].includes(node.role?.value?.toLowerCase()) && cellText(node));
  const label = compact(cellText(rowHeader) || row.name?.value || cellText(firstNamedCell), 160);
  const fields = new Set();
  for (const cell of cells) {
    const role = cell.role?.value?.toLowerCase();
    if (role === 'row' || ACTIONABLE.has(role)) continue;
    const text = liveRegionText(cell, byId) || (!cell.childIds?.length ? compact(cell.name?.value) : '');
    if (text) fields.add(text);
  }
  return { key, backendId: row.backendDOMNodeId, label, fields: [...fields], formKey };
}

function searchable(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function labelKey(text) {
  return typeof text === 'string' ? text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase() : '';
}

function checkboxState(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

function queryIntent(query, taskQuery) {
  const exclusions = new Set();
  const excludedLabels = new Set();
  const keepOut = new Set();
  const positive = normalized(query).split(/[，,；;。!?！？\n]/u).map(clause => {
    const negative = /不要|不许|(?:^|\s|也)别(?:再|动|改|点|删|暂停|操作)|\b(?:do not|don't|except|excluding)\b/iu.exec(clause);
    if (!negative) return clause;
    const excluded = clause.slice(negative.index);
    for (const id of recordIds(excluded)) {
      exclusions.add(id);
      if (/^(?:不要|别|不许)(?:再)?(?:动|碰|操作)|^(?:except|excluding)\b/iu.test(excluded)) keepOut.add(id);
    }
    const label = /^(?:不要|别|不许)(?:再|去)?(?:动|碰|操作)\s*([^，,。；;]{2,64})$/u.exec(excluded)?.[1]?.trim();
    if (label && !recordIds(label).length) excludedLabels.add(label);
    return clause.slice(0, negative.index);
  }).join(' ');
  const words = [...new Set([...segmenter.segment(positive)].filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => searchable(segment)).filter(word => word && (!taskQuery || !genericTaskWords.has(word))))];
  const positiveIds = recordIds(positive);
  for (const id of positiveIds) if (!keepOut.has(id)) exclusions.delete(id);
  const ids = positiveIds.filter(id => !exclusions.has(id));
  const terms = words.map(word => /^[a-z\d]+$/u.test(word)
    ? new RegExp(`(?<![a-z0-9])${word}(?![a-z0-9])`, 'u') : word);
  const literal = positive.trim();
  return { needle: searchable(positive), literal, terms, ids, exclusions, excludedLabels };
}

function ranked(entries, query, role, frames, criteria = {}, taskQuery = false) {
  const { needle, literal, terms, ids, exclusions, excludedLabels } = queryIntent(query, taskQuery);
  const boundedLiteral = /^[a-z\d_-]+$/u.test(literal);
  const frameNames = new Map([...frames.values()].map(frame => [frame.id, normalized(frame.name)]));
  const evidenceText = value => ({ plain: normalized(value), searchable: searchable(value) });
  const includes = (value, term) => typeof term === 'string' ? value.searchable.includes(term) : term.test(value.plain);
  return entries.map((entry, index) => {
    const { name, context, contextPath, record, description, role: actual, inView, state, value } = entry.data;
    if (role && role !== actual) return null;
    const nameForMatch = entry.accessibleName || (entry.data.role === 'textbox' ? entry.data.name : undefined);
    if (criteria.name && labelKey(nameForMatch) !== criteria.name) return null;
    if (criteria.context && !entry.namedAncestors.some(label => labelKey(label) === criteria.context)) return null;
    const title = evidenceText(name);
    const nearby = evidenceText(context);
    const entity = evidenceText(record);
    const outer = (contextPath || []).map(evidenceText);
    const frame = evidenceText(frameNames.get(entry.frameId));
    const detail = evidenceText(description);
    const field = evidenceText(String(value ?? ''));
    if ([...excludedLabels].some(label => includesIdentity(entity.plain || nearby.plain, label))) return null;
    const identities = ids.length || exclusions.size ? recordIds([title.plain, entity.plain || nearby.plain, ...outer.map(label => label.plain)].join(' ')) : [];
    if (identities.some(id => exclusions.has(id))) return null;
    const idMatched = ids.some(id => identities.includes(id));
    const sources = new Set();
    if (criteria.context) sources.add('context');
    if (idMatched) sources.add('record_id');
    let coverage = 0;
    let nameMatches = 0;
    for (const term of terms) {
      const inName = includes(title, term);
      const inContext = includes(nearby, term) || includes(entity, term) || outer.some(label => includes(label, term));
      const inFrame = includes(frame, term);
      const inDescription = includes(detail, term);
      const inValue = includes(field, term);
      if (!inName && !inContext && !inFrame && !inDescription && !inValue) continue;
      coverage += 1;
      if (inName) { nameMatches += 1; sources.add('name'); }
      if (inContext) sources.add('context');
      if (inFrame) sources.add('frame');
      if (inDescription) sources.add('description');
      if (inValue) sources.add('value');
    }
    const exact = boundedLiteral ? title.plain === literal || nearby.plain === literal : Boolean(needle) &&
      ((title.searchable + nearby.searchable).includes(needle) || (nearby.searchable + title.searchable).includes(needle));
    if (!exact && !coverage && !idMatched) return null;
    const score = (exact ? 18 : 0) + (idMatched ? 50 : 0) + coverage * 12 + nameMatches * 3
      + (inView === true ? 2 : 0) + (ACTIONABLE.has(actual) ? 2 : 0) - (state?.disabled ? 20 : 0);
    const confident = ids.length ? idMatched : exact || coverage >= Math.min(2, Math.max(1, terms.length));
    return { entry, index, score, confident, sources: [...sources] };
  }).filter(Boolean).sort((left, right) => right.score - left.score || left.index - right.index);
}

const PORTAL_ROLES = new Set(['dialog', 'alertdialog', 'listbox', 'menu']);

function forScope(current, region, frameId) {
  const entries = frameId ? current.elements.filter(entry => entry.frameId === frameId) : current.elements;
  if (region === 'visible') {
    const visible = entries.filter(entry => entry.data.inView !== false);
    // Portal priority (#8): float controls inside active visible dialog/listbox/menu portals to the front.
    const portalIds = new Set(visible.filter(entry => PORTAL_ROLES.has(entry.data.role)).map(entry => `${entry.document}:${entry.backendId}`));
    if (!portalIds.size) return visible;
    const inPortal = [];
    const rest = [];
    for (const entry of visible) {
      const key = `${entry.document}:${entry.backendId}`;
      const inside = portalIds.has(key) || (entry.ancestors || []).some(a => portalIds.has(`${entry.document}:${a}`));
      if (inside) inPortal.push(entry);
      else rest.push(entry);
    }
    return [...inPortal, ...rest];
  }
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

function sanitizeDownloadName(raw) {
  const base = path.basename(String(raw || 'download').replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '_')).trim();
  const safe = base && base !== '.' && base !== '..' ? base : 'download';
  return safe.slice(0, 180);
}

function uniqueDownloadTarget(directory, filename) {
  const parsed = path.parse(filename);
  let candidate = path.join(directory, filename);
  for (let i = 1; i <= 500 && existsSync(candidate); i++) {
    candidate = path.join(directory, `${parsed.name} (${i})${parsed.ext}`);
  }
  return candidate;
}

function previewDownloadedText(filePath) {
  if (typeof filePath !== 'string' || !filePath || !existsSync(filePath)) return undefined;
  const ext = path.extname(filePath).toLowerCase();
  if (!['.csv', '.tsv', '.json', '.txt', '.xml', '.yaml', '.yml', '.log', '.md'].includes(ext)) return undefined;
  let fd;
  try {
    const size = statSync(filePath).size;
    if (size <= 0) return { lines: [], truncated: false };
    const sampleLen = Math.min(size, 2048);
    const buf = Buffer.allocUnsafe(sampleLen);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, sampleLen, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
    if (raw.includes('\u0000')) return undefined;
    const allLines = raw.split(/\r?\n/);
    const lines = [];
    let chars = 0;
    let clippedLine = false;
    for (const line of allLines) {
      if (lines.length >= 6) break;
      const clipped = line.slice(0, Math.max(0, 1024 - chars));
      if (clipped.length < line.length) clippedLine = true;
      if (!clipped && line) break;
      lines.push(clipped);
      chars += clipped.length;
      if (chars >= 1024) break;
    }
    return { lines, truncated: size > bytesRead || allLines.length > lines.length || clippedLine };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

function downloadObserver(contents, expected, notify) {
  const expectedName = typeof expected === 'string' ? expected.trim() : '';
  const watching = expected === true || Boolean(expectedName);
  let result, observed;
  let activeGuid = null;
  const completed = Promise.withResolvers();

  // Electron session will-download path (kept for legacy unit-test mocks).
  const listener = (_event, item, source) => {
    if (source !== contents || result) return;
    const name = item.getFilename();
    const download = { name: name.slice(0, 256), state: 'started' };
    const matches = !expectedName || name === expectedName;
    if (matches) result = download;
    else if (!observed) observed = download;
    else return;
    item.once('done', (_event, state) => {
      download.state = state;
      if (state === 'completed') {
        const savedPath = item.getSavePath?.();
        const bytes = item.getReceivedBytes?.();
        if (typeof savedPath === 'string' && isAbsolute(savedPath)) {
          download.path = savedPath;
          const preview = previewDownloadedText(savedPath);
          if (preview) download.preview = preview;
        }
        if (Number.isSafeInteger(bytes) && bytes >= 0) download.bytes = bytes;
      }
      notify();
      if (matches) completed.resolve();
    });
  };

  // Real Chrome / BitBrowser CDP download path (Browser.downloadWillBegin / downloadProgress).
  const onCdpBegin = record => {
    if (!record?.guid || result) return;
    const name = sanitizeDownloadName(record.suggestedFilename || 'download');
    const download = { name: name.slice(0, 256), state: 'started' };
    const matches = !expectedName || name === expectedName || record.suggestedFilename === expectedName;
    if (matches) {
      result = download;
      activeGuid = record.guid;
    } else if (!observed) {
      observed = download;
    }
  };
  const onCdpProgress = record => {
    if (!record?.guid) return;
    const target = record.guid === activeGuid ? result : (!activeGuid ? observed : null);
    if (!target) return;
    if (record.state === 'completed' || record.state === 'canceled') {
      target.state = record.state === 'completed' ? 'completed' : 'cancelled';
      if (record.state === 'completed') {
        if (typeof record.savedPath === 'string' && isAbsolute(record.savedPath)) {
          target.path = record.savedPath;
          if (typeof record.savedName === 'string' && record.savedName) target.name = record.savedName.slice(0, 256);
          if (Number.isSafeInteger(record.bytes) && record.bytes >= 0) target.bytes = record.bytes;
          else { try { target.bytes = statSync(record.savedPath).size; } catch {} }
        } else {
          const dir = contents.downloadDir;
          if (dir && isAbsolute(dir)) {
            const guidFile = path.join(dir, record.guid);
            const directFile = path.join(dir, target.name);
            let finalPath = null;
            if (existsSync(guidFile)) {
              const dest = uniqueDownloadTarget(dir, target.name);
              try { renameSync(guidFile, dest); finalPath = dest; }
              catch { finalPath = guidFile; }
            } else if (existsSync(directFile)) {
              finalPath = directFile;
            }
            if (finalPath) {
              target.path = finalPath;
              try { target.bytes = statSync(finalPath).size; } catch {}
            }
          }
        }
        if (target.bytes === undefined && Number.isSafeInteger(record.receivedBytes) && record.receivedBytes >= 0) {
          target.bytes = record.receivedBytes;
        }
        if (target.path) {
          const preview = previewDownloadedText(target.path);
          if (preview) target.preview = preview;
        }
      }
      notify();
      if (record.guid === activeGuid) completed.resolve();
    }
  };

  return {
    get current() { return result || observed; },
    get matched() { return !watching || result?.state === 'completed'; },
    async wait(ms, signal) {
      if (!watching || result?.state === 'completed') return;
      signal?.throwIfAborted();
      const endTimer = new AbortController();
      try {
        const waitSignal = signal ? AbortSignal.any([signal, endTimer.signal]) : endTimer.signal;
        await Promise.race([completed.promise, delay(Math.max(0, ms), undefined, { signal: waitSignal })]);
      } finally { endTimer.abort(); }
    },
    attach: () => {
      if (!watching) return;
      contents.session?.on('will-download', listener);
      contents.on?.('download-will-begin', onCdpBegin);
      contents.on?.('download-progress', onCdpProgress);
    },
    close: () => {
      if (!watching) return;
      contents.session?.off('will-download', listener);
      contents.off?.('download-will-begin', onCdpBegin);
      contents.off?.('download-progress', onCdpProgress);
    },
  };
}

const SAFE_HTML_TAGS = new Set([
  'p', 'br', 'div', 'span', 'b', 'strong', 'i', 'em', 'u', 's', 'del',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr',
]);
const VOID_HTML_TAGS = new Set(['br', 'hr']);
const DROP_SUBTREE_HTML_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'noscript', 'textarea', 'title',
]);

function escapeHtmlText(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttr(value) {
  return escapeHtmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safePasteHref(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, '').trim();
  if (!cleaned || cleaned.length > 2048) return '';
  if (/^mailto:[^\s@/?#]+@[^\s@/?#]+/i.test(cleaned)) return cleaned;
  if (/^tel:[+\d().\s-]{3,56}$/i.test(cleaned)) return cleaned;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {}
  return '';
}

function sanitizeHtmlFragment(html) {
  const source = String(html || '').slice(0, 100_000);
  const out = [];
  const openStack = [];
  let dropDepth = 0;

  const parser = new HtmlParser({
    onopentag(rawName, attribs = {}) {
      const name = String(rawName || '').toLowerCase();
      if (DROP_SUBTREE_HTML_TAGS.has(name)) {
        dropDepth++;
        return;
      }
      if (dropDepth > 0 || !SAFE_HTML_TAGS.has(name)) return;

      let attrStr = '';
      if (name === 'a' && typeof attribs.href === 'string') {
        const safeHref = safePasteHref(attribs.href);
        if (safeHref) attrStr += ` href="${escapeHtmlAttr(safeHref)}"`;
      } else if (name === 'td' || name === 'th') {
        for (const key of ['colspan', 'rowspan']) {
          const v = typeof attribs[key] === 'string' ? attribs[key].trim() : '';
          if (/^[1-9]\d?$/.test(v)) attrStr += ` ${key}="${v}"`;
        }
      }

      out.push(`<${name}${attrStr}>`);
      if (!VOID_HTML_TAGS.has(name)) openStack.push(name);
    },
    ontext(text) {
      if (dropDepth > 0) return;
      out.push(escapeHtmlText(text));
    },
    onclosetag(rawName) {
      const name = String(rawName || '').toLowerCase();
      if (DROP_SUBTREE_HTML_TAGS.has(name)) {
        if (dropDepth > 0) dropDepth--;
        return;
      }
      if (dropDepth > 0 || VOID_HTML_TAGS.has(name) || !SAFE_HTML_TAGS.has(name)) return;
      const idx = openStack.lastIndexOf(name);
      if (idx === -1) return;
      while (openStack.length > idx) {
        out.push(`</${openStack.pop()}>`);
      }
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });

  parser.write(source);
  parser.end();
  while (openStack.length) {
    out.push(`</${openStack.pop()}>`);
  }
  return out.join('');
}

function tsvToHtmlTable(tsv) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = String(tsv || '').replace(/\r\n/g, '\n').split('\n').filter(line => line.length > 0);
  return '<table><tbody>' + rows.map(line =>
    '<tr>' + line.split('\t').map(cell => `<td>${esc(cell)}</td>`).join('') + '</tr>'
  ).join('') + '</tbody></table>';
}

function parseResponseCondition(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const urlIncludes = compact(raw.urlIncludes, 300);
  const method = typeof raw.method === 'string' && raw.method.trim() ? raw.method.trim().toUpperCase().slice(0, 12) : '';
  const status = Number.isSafeInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : undefined;
  if (!urlIncludes && !method && status === undefined) return undefined;
  return { ...(urlIncludes && { urlIncludes }), ...(method && { method }), ...(status !== undefined && { status }) };
}

function parseCondition(input) {
  const condition = typeof input === 'string' ? (input.toLowerCase() === 'download' ? { download: true } : { text: input }) : input || {};
  const text = compact(condition.text, 240).toLowerCase();
  const textGone = compact(condition.textGone, 240).toLowerCase();
  const targetText = compact(condition.targetText, 240);
  const url = compact(condition.url, 2048);
  const selector = condition.selector === undefined ? undefined : selectorValue(condition.selector);
  const selectorGone = condition.selectorGone === undefined ? undefined : selectorValue(condition.selectorGone);
  const state = condition.state || 'visible';
  if (selector && !['visible', 'hidden', 'attached', 'detached'].includes(state)) {
    throw contextError('invalid_condition', 'Use visible, hidden, attached or detached as the selector state.');
  }
  const download = condition.download === true ? true : compact(condition.download, 256);
  const openedWindow = condition.openedWindow === true;
  const response = parseResponseCondition(
    condition.response || (typeof condition.responseUrlIncludes === 'string' && condition.responseUrlIncludes.trim()
      ? { urlIncludes: condition.responseUrlIncludes.trim() }
      : undefined)
  );
  return { text, textGone, targetText, targetField: compact(condition.targetField, 100), recordId: compact(condition.recordId, 120),
    url, selector, selectorGone, state, download, openedWindow, response, frameId: condition.frameId,
    explicit: Boolean(text || textGone || targetText || url || download || selector || selectorGone || openedWindow || response), timeoutMs: condition.timeoutMs };
}

// The declarations called on live page nodes are fixed. Command arguments remain inert data.
function inspectClickTarget(activate = false, nativeHit) {
  if (!this.isConnected || this.matches(':disabled,[aria-disabled="true"]')) return false;
  const root = this.getRootNode();
  const containsHit = hit => {
    for (let node = hit, depth = 0; node && depth < 96; depth += 1) {
      if (node === this) return true;
      // Assigned nodes follow the rendered slot, then the shadow host.
      let slot = node.assignedSlot;
      if (!slot && root.mode === 'closed' && node.parentNode === root.host) {
        slot = Array.from(root.querySelectorAll('slot')).find(candidate => candidate.assignedNodes().includes(node));
      }
      node = slot || node.parentNode || (node.nodeType === 11 ? node.host : null);
    }
    return false;
  };
  if (nativeHit) return containsHit(nativeHit);
  const rect = this.getBoundingClientRect();
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const right = Math.min(this.ownerDocument.defaultView.innerWidth, rect.right);
  const bottom = Math.min(this.ownerDocument.defaultView.innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return false;
  const center = { x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) };
  const samplePool = [
    center,
    ...Array.from(this.getClientRects()).slice(0, 6).map(fragment => ({
      x: Math.floor((Math.max(left, fragment.left) + Math.min(right, fragment.right)) / 2),
      y: Math.floor((Math.max(top, fragment.top) + Math.min(bottom, fragment.bottom)) / 2),
    })),
    { x: Math.floor(left + (right - left) * 0.2), y: center.y },
    { x: Math.floor(left + (right - left) * 0.8), y: center.y },
    { x: center.x, y: Math.floor(top + (bottom - top) * 0.25) },
    { x: center.x, y: Math.floor(top + (bottom - top) * 0.75) },
  ].filter(c => c.x >= left && c.x < right && c.y >= top && c.y < bottom);
  const seenCoords = new Set();
  const uniqueSamples = samplePool.filter(c => {
    const k = `${c.x},${c.y}`;
    if (seenCoords.has(k)) return false;
    seenCoords.add(k);
    return true;
  });
  const hits = ({ x, y }) => {
    const direct = root.elementFromPoint(x, y);
    if (containsHit(direct)) return true;
    // Closed Shadow DOM pierce: if document.elementFromPoint hits our closed shadow host, CDP dispatches directly into it.
    if (root.nodeType === 11 && root.host) {
      const topHit = this.ownerDocument.elementFromPoint(x, y);
      if (topHit === root.host || root.host.contains(topHit)) return true;
    }
    return false;
  };
  const passing = uniqueSamples.filter(hits);
  const point = passing[0];
  if (!point) return activate ? false : { ...center, covered: true, candidates: uniqueSamples.slice(0, 6) };
  if (activate) {
    const { HTMLElement } = this.ownerDocument.defaultView;
    if (!(this instanceof HTMLElement)) return false;
    HTMLElement.prototype.click.call(this);
  }
  return { ...point, candidates: passing.concat(uniqueSamples.filter(c => !passing.includes(c))).slice(0, 6) };
}

function hasKeyFocus(focus) {
  if (!this.isConnected || this.matches(':disabled,[aria-disabled="true"]') || this.closest('[inert]') || !this.getClientRects().length) return false;
  if (focus) this.focus({ preventScroll: true });
  return this.getRootNode().activeElement === this;
}

function selectNativeOption(option, change) {
  if (!this.isConnected || !this.matches('select:not([multiple]):not(:disabled)') ||
      this.closest('[inert]') || this.matches('[aria-disabled="true"]') || !this.getClientRects().length) return null;
  const matches = Array.from(this.options).filter(candidate =>
    (option.value !== undefined ? candidate.value === option.value : candidate.label === option.label) &&
    !candidate.disabled && !candidate.closest('optgroup[disabled]'));
  if (matches.length !== 1) return null;
  const selected = matches[0];
  const previous = this.selectedIndex;
  if (change && previous !== selected.index) {
    this.selectedIndex = selected.index;
    const { Event } = this.ownerDocument.defaultView;
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { value: selected.value, label: selected.label, selected: this.isConnected && this.selectedIndex === selected.index,
    changed: change && previous !== selected.index };
}

function inferIconControlLabel() {
  if (!this || this.nodeType !== 1 || !this.isConnected) return '';
  const clean = v => String(v || '').replace(/\s+/gu, ' ').trim().slice(0, 80);
  const attrLabel = clean(
    this.getAttribute('title') ||
    this.getAttribute('data-tooltip') ||
    this.getAttribute('data-original-title') ||
    this.getAttribute('data-title') ||
    this.getAttribute('aria-description') ||
    this.querySelector?.('[title]')?.getAttribute('title') ||
    this.querySelector?.('svg title')?.textContent ||
    this.querySelector?.('img[alt]')?.getAttribute('alt') ||
    ''
  );
  if (attrLabel) return attrLabel;
  const hints = [
    this.getAttribute('data-testid'),
    this.getAttribute('name'),
    this.id,
    typeof this.className === 'string' ? this.className : '',
    this.querySelector?.('i,svg,span')?.getAttribute?.('class') || '',
    this.getAttribute('href') || '',
  ].filter(Boolean).join(' ').toLowerCase();
  if (!hints) return '';
  const rules = [
    [/\b(?:save|check|checkmark|tick|confirm|apply|ok|submit)\b|fa-check|icon-check|icon-save/, 'Save'],
    [/\b(?:delete|trash|remove|bin|discard|destroy)\b|fa-trash|icon-trash|icon-delete/, 'Delete'],
    [/\b(?:edit|pencil|pen|modify|rename)\b|fa-edit|fa-pencil|icon-edit/, 'Edit'],
    [/\b(?:close|dismiss|cancel|times)\b|fa-times|fa-close|icon-close/, 'Close'],
    [/\b(?:add|plus|create|new)\b|fa-plus|icon-plus|icon-add/, 'Add'],
    [/\b(?:copy|clipboard|duplicate)\b|fa-copy|icon-copy/, 'Copy'],
    [/\b(?:settings?|gear|cog|config)\b|fa-cog|fa-gear/, 'Settings'],
    [/\b(?:more|ellipsis|kebab|dots|overflow|menu)\b|fa-ellipsis/, 'More'],
    [/\b(?:download|export)\b|fa-download/, 'Download'],
    [/\b(?:refresh|reload|sync)\b|fa-refresh|fa-sync/, 'Refresh'],
    [/\b(?:search|magnify)\b|fa-search/, 'Search'],
  ];
  for (const [re, label] of rules) {
    if (re.test(hints)) return label;
  }
  const testId = clean(this.getAttribute('data-testid'));
  if (testId && testId.length <= 40 && /[a-z]/i.test(testId)) {
    return testId.replace(/[-_]+/g, ' ').trim();
  }
  return '';
}

function fieldMaskedMatch(expected) {
  if (!this || !this.isConnected) return false;
  const raw = typeof this.value === 'string' ? this.value : '';
  if (raw === expected) return true;
  const normNum = s => String(s || '').replace(/[\s,$€£¥₹_%]/g, '').replace(/,/g, '');
  const a = normNum(raw);
  const b = normNum(expected);
  if (a && b && /^-?\d+(?:\.\d+)?$/.test(a) && /^-?\d+(?:\.\d+)?$/.test(b)) {
    return Number(a) === Number(b);
  }
  return false;
}

function selectAriaOption(option, change, scopeMode = 'owned-or-expanded') {
  if (!this.isConnected || this.closest('[inert]') || this.matches(':disabled,[aria-disabled="true"]')) return null;
  const role = (this.getAttribute('role') || '').toLowerCase();
  const root = this.getRootNode();
  const containers = [];
  const isTriggerLike = role === 'combobox' || role === 'button' ||
    Boolean(this.getAttribute('aria-haspopup')) || this.hasAttribute('aria-expanded') ||
    /dropdown|select|picker/i.test(`${this.tagName || ''} ${typeof this.className === 'string' ? this.className : ''}`);
  const explicitExpanded = this.getAttribute('aria-expanded');
  const isExplicitlyCollapsed = explicitExpanded === 'false';
  const isExplicitlyExpanded = explicitExpanded === 'true';
  let hasExplicitOwner = false;
  if (role === 'listbox' || role === 'menu') {
    containers.push(this);
    hasExplicitOwner = true;
  } else {
    const controlled = (this.getAttribute('aria-controls') || this.getAttribute('aria-owns') || '').trim().split(/\s+/u).filter(Boolean);
    for (const id of controlled) {
      const el = root.getElementById?.(id) || this.ownerDocument.getElementById(id);
      if (el) {
        containers.push(el);
        hasExplicitOwner = true;
      }
    }
    if (isTriggerLike) {
      containers.push(this);
      // Only scan document-level portals when:
      // 1) no explicit aria-controls/aria-owns container was declared, AND
      // 2) either this trigger was JUST expanded (scopeMode === 'new-portals-only', ignoring pre-existing unrelated menus),
      //    OR this trigger is ALREADY explicitly expanded (aria-expanded="true", e.g. async autocomplete combobox) (#DB-P2-1).
      const canScanPortals = !hasExplicitOwner && (
        scopeMode === 'new-portals-only' ||
        (scopeMode === 'owned-or-expanded' && isExplicitlyExpanded)
      );
      if (canScanPortals) {
        const preSet = scopeMode === 'new-portals-only' ? window[Symbol.for('__tm_pre_portals__')] : null;
        const portals = this.ownerDocument.querySelectorAll(
          '[role="listbox"],[role="menu"],.pane [role="listbox"],.pane [role="menu"],.pane ul,material-select-dropdown-item,.dropdown-menu,[class*="dropdown"] ul,[class*="select-menu"],[class*="popover"] ul'
        );
        for (const p of portals) {
          if (preSet && preSet.has(p)) continue;
          if (p.isConnected && !p.closest('[hidden],[inert],[aria-hidden="true"]')) {
            const r = p.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) containers.push(p);
          }
        }
      }
    }
  }
  if (!containers.length) return null;

  const norm = v => String(v || '').normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
  const seen = new Set();
  const visitedNodes = new Set();
  const isOptionRole = r => r === 'option' || r === 'menuitemradio' || r === 'menuitem' || (role === 'listbox' && r === 'radio');
  const collectOptions = (node, out = [], depth = 0) => {
    if (!node || depth > 10 || visitedNodes.has(node)) return out;
    visitedNodes.add(node);
    // Recursively enter the container's own shadowRoot as well as slotted elements (#R3).
    if (node.shadowRoot) collectOptions(node.shadowRoot, out, depth + 1);
    if (node.tagName === 'SLOT' && typeof node.assignedElements === 'function') {
      for (const assigned of node.assignedElements({ flatten: true })) {
        const ar = (assigned.getAttribute?.('role') || '').toLowerCase();
        if (isOptionRole(ar) && !seen.has(assigned)) {
          seen.add(assigned);
          out.push(assigned);
        }
        collectOptions(assigned, out, depth + 1);
      }
    }
    const list = node.querySelectorAll ? node.querySelectorAll('*') : [];
    for (const el of list) {
      const r = (el.getAttribute?.('role') || '').toLowerCase();
      if (isOptionRole(r) && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
      if (el.shadowRoot) collectOptions(el.shadowRoot, out, depth + 1);
      if (el.tagName === 'SLOT' && typeof el.assignedElements === 'function') {
        collectOptions(el, out, depth + 1);
      }
    }
    return out;
  };
  const allOptions = [];
  for (const c of containers) collectOptions(c, allOptions);
  // Fallback for legacy ul/li or AngularDart material-select-dropdown-item menus without ARIA role="option" (#H4).
  if (!allOptions.length) {
    for (const c of containers) {
      if (c === this && !/^(UL|OL|SELECT)$/i.test(c.tagName || '')) {
        const innerUl = c.querySelector?.('ul,ol,[class*="dropdown-menu"]');
        if (innerUl && innerUl.getBoundingClientRect().height > 0) {
          for (const li of innerUl.querySelectorAll(':scope > li, material-select-dropdown-item')) {
            if (!seen.has(li)) { seen.add(li); allOptions.push(li); }
          }
        }
        continue;
      }
      const items = c.matches?.('material-select-dropdown-item')
        ? [c]
        : [...(c.querySelectorAll?.(':scope > li, material-select-dropdown-item, :scope > button, :scope > a') || [])];
      for (const item of items) {
        if (!seen.has(item)) { seen.add(item); allOptions.push(item); }
      }
    }
  }
  const isOptionVisible = el => {
    if (!el.isConnected || el.matches(':disabled,[aria-disabled="true"]')) return false;
    let cur = el;
    for (let d = 0; cur && d < 20; d++) {
      if (cur.nodeType === 1) {
        if (cur.matches('[hidden],[inert],[aria-hidden="true"]')) return false;
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
      }
      cur = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
    }
    return true;
  };
  const enabledOptions = allOptions.filter(isOptionVisible);
  if (!enabledOptions.length) {
    // Signal caller that a collapsed/unopened combobox/dropdown trigger needs expanding before selecting options.
    if (!change && scopeMode !== 'new-portals-only' && isTriggerLike && (isExplicitlyCollapsed || !isExplicitlyExpanded)) {
      return { needsExpand: true };
    }
    return null;
  }

  const wantVal = option.value !== undefined ? norm(option.value) : null;
  const wantLabel = option.label !== undefined ? norm(option.label) : null;
  const matches = enabledOptions.filter(el => {
    const elVal = norm(el.getAttribute('data-value') ?? el.getAttribute('value') ?? el.value ?? '');
    const elLabel = norm(el.getAttribute('aria-label') || el.innerText || el.textContent || '');
    if (wantVal !== null) return elVal === wantVal || elLabel === wantVal;
    return elLabel === wantLabel;
  });
  if (matches.length !== 1) return null;
  const target = matches[0];
  const isHostOptionSelected = el => {
    const host = el.getRootNode?.()?.host;
    if (!host || host === this || containers.includes(host)) return false;
    const hr = (host.getAttribute?.('role') || '').toLowerCase();
    if (hr === 'listbox' || hr === 'menu' || hr === 'combobox' || hr === 'dialog') return false;
    return (
      host.getAttribute?.('aria-selected') === 'true' ||
      host.getAttribute?.('aria-checked') === 'true' ||
      host.hasAttribute?.('selected') ||
      host.selected === true ||
      host.checked === true
    );
  };
  const isOptionSelected = el => (
    el.getAttribute('aria-selected') === 'true' ||
    el.getAttribute('aria-checked') === 'true' ||
    el.hasAttribute('selected') ||
    el.selected === true ||
    el.checked === true ||
    el.getAttribute('data-selected') === 'true' ||
    el.getAttribute('data-state') === 'checked' ||
    el.getAttribute('data-state') === 'on' ||
    Boolean(el.querySelector?.('input[type="radio"]:checked,input[type="checkbox"]:checked,[aria-checked="true"],[aria-selected="true"]')) ||
    Boolean(el.shadowRoot?.querySelector?.('input[type="radio"]:checked,input[type="checkbox"]:checked,[aria-checked="true"],[aria-selected="true"]')) ||
    isHostOptionSelected(el)
  );
  const wasSelected = isOptionSelected(target);
  const prevComboText = isTriggerLike ? norm(this.value || this.innerText || this.textContent || '') : '';
  const clicked = Boolean(change && !wasSelected);
  if (clicked) {
    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    target.click();
  }
  const comboChanged = isTriggerLike && (
    norm(this.value || this.innerText || this.textContent || '') !== prevComboText ||
    this.getAttribute('aria-expanded') === 'false'
  );
  const nowSelected = !change
    ? wasSelected
    : (!target.isConnected || !isOptionVisible(target) || isOptionSelected(target) || comboChanged);
  return {
    value: target.getAttribute('data-value') ?? target.getAttribute('value') ?? (target.innerText || target.textContent || '').trim(),
    label: (target.getAttribute('aria-label') || target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim(),
    selected: Boolean(nowSelected),
    changed: Boolean(clicked && nowSelected),
    clicked,
    ariaListbox: true,
  };
}

function detectCoveringOverlays() {
  const vw = window.innerWidth, vh = window.innerHeight;
  if (vw <= 0 || vh <= 0) return [];
  const vwArea = vw * vh;
  const out = [];
  const seen = new Set();
  const inspectCandidate = (el, hostInfo) => {
    if (!el || seen.has(el) || out.length >= 3) return;
    seen.add(el);
    if (el.id === '__tm_som_overlay__' || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
    const role = (el.getAttribute?.('role') || '').toLowerCase();
    if (role === 'dialog' || role === 'alertdialog') return;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0 || st.pointerEvents === 'none') return;
    if (st.position !== 'fixed' && st.position !== 'absolute') return;
    const z = Number.parseInt(st.zIndex, 10);
    if (!Number.isFinite(z) || z < 999) return;
    const r = el.getBoundingClientRect();
    const covArea = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
    if (covArea < vwArea * 0.55) return;
    out.push({
      kind: 'overlay',
      tag: el.tagName.toLowerCase(),
      ...((el.id || hostInfo?.id) && { id: (el.id || hostInfo.id).slice(0, 64) }),
      ...(typeof el.className === 'string' && el.className.trim() && { className: el.className.trim().slice(0, 100) }),
      zIndex: z,
      rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      hint: 'Non-semantic high z-index overlay detected (possibly browser extension); use browser_capture + clickAt to dismiss.',
    });
  };
  const topNodes = document.querySelectorAll('body > *, html > *');
  for (const el of topNodes) {
    if (out.length >= 3) break;
    inspectCandidate(el, null);
    // Also inspect direct children inside open extension Shadow DOM hosts (e.g. Immersive Translate).
    if (el.shadowRoot && out.length < 3) {
      for (const inner of el.shadowRoot.querySelectorAll('*')) {
        if (out.length >= 3) break;
        inspectCandidate(inner, { id: el.id });
      }
    }
  }
  // Fallback center hit-test catches deeply nested fixed overlays.
  if (out.length < 3) {
    let cur = document.elementFromPoint(Math.floor(vw / 2), Math.floor(vh / 2));
    for (let depth = 0; cur && depth < 16 && out.length < 3; depth++) {
      inspectCandidate(cur, null);
      if (cur.shadowRoot) {
        const inner = cur.shadowRoot.elementFromPoint(Math.floor(vw / 2), Math.floor(vh / 2));
        if (inner && inner !== cur) {
          inspectCandidate(inner, { id: cur.id });
          cur = inner;
          continue;
        }
      }
      cur = cur.parentElement;
    }
  }
  return out;
}

function controlPanels() {
  if (!this.isConnected) return [];
  const ids = this.getAttribute('aria-controls')?.trim().split(/\s+/u).slice(0, 8) || [];
  const root = this.getRootNode();
  return ids.map(id => root.getElementById(id)).filter(panel => panel?.getClientRects().length &&
    !panel.closest('[hidden],[inert],[aria-hidden="true"]') && this.ownerDocument.defaultView.getComputedStyle(panel).visibility === 'visible')
    .map(panel => ({ id: panel.id, name: panel.getAttribute('aria-label')?.slice(0, 120) }));
}

function linkDestination() {
  return this.isConnected && this.matches('a[href]') ? this.href : '';
}

function prepareField() {
  if (!this.isConnected || this.matches(':disabled,[readonly]') ||
      this.closest('[inert],[aria-disabled="true"],[aria-readonly="true"]')) return false;
  const input = this.matches('input:not([type=file]),textarea');
  const editContext = this.matches('.monaco-editor .native-edit-context') && this.editContext;
  const codeProxy = editContext || this.matches('.monaco-editor textarea.inputarea,.CodeMirror textarea');
  if (!input && !this.isContentEditable && !editContext) return false;
  const isNodeVisible = el => {
    if (!el || !el.getClientRects().length) return false;
    if (typeof el.checkVisibility === 'function') {
      try { return el.checkVisibility({ opacityProperty: true, visibilityProperty: true }); } catch {}
    }
    // Legacy Chromium (<105, e.g. BitBrowser Chrome 104) fallback (#35).
    const view = el.ownerDocument?.defaultView;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const style = view?.getComputedStyle?.(cur);
      if (!style) continue;
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (Number.parseFloat(style.opacity) === 0) return false;
    }
    return true;
  };
  if (codeProxy) {
    const wrapper = this.closest('.monaco-editor,.CodeMirror');
    if (!isNodeVisible(wrapper) || wrapper.CodeMirror?.getOption?.('readOnly')) return false;
  } else if (!isNodeVisible(this)) return false;
  this.focus();
  if (this.getRootNode().activeElement !== this) return false;
  if (codeProxy) return 'code-proxy';
  if (input && typeof this.select === 'function') {
    this.select();
  } else {
    const selection = this.ownerDocument.getSelection();
    if (!selection) return false;
    selection.selectAllChildren(this);
  }
  return 'native';
}

function checkCodeEditor(expected) {
  if (!this.isConnected || this.getRootNode().activeElement !== this || this.matches(':disabled,[readonly]') ||
      this.closest('[inert],[aria-disabled="true"],[aria-readonly="true"]')) return false;
  const root = this.closest('.monaco-editor,.CodeMirror');
  const checkingSelection = expected === undefined;
  const equal = value => typeof value === 'string' && value.replace(/\r\n/g, '\n') === expected.replace(/\r\n/g, '\n');
  try {
    if (root?.matches('.CodeMirror')) {
      const editor = root.CodeMirror;
      if (!editor) return checkingSelection;
      const doc = editor.getDoc();
      if (editor.getOption('readOnly')) return false;
      return checkingSelection ? doc.listSelections().length === 1 && doc.getSelection('\n') === doc.getValue('\n')
        : equal(doc.getValue('\n'));
    }
    if (root?.matches('.monaco-editor')) {
      const instances = this.ownerDocument.defaultView.monaco?.editor?.getEditors?.() || [];
      const editors = instances.filter(editor => editor.getDomNode() === root);
      if (editors.length !== 1) return checkingSelection;
      const editor = editors[0];
      const model = editor.getModel();
      if (!model) return false;
      if (!checkingSelection) return equal(model.getValue());
      const selections = editor.getSelections();
      return selections?.length === 1 && model.getFullModelRange().equalsRange(selections[0]);
    }
  } catch {
    return false;
  }
  return false;
}

function fieldEquals(expected) {
  if (!this.isConnected) return false;
  if (typeof this.value === 'string') {
    if (this.value === expected) return true;
    // Smart formatted numeric equivalence (#9): e.g. typing "50" into a Google/Meta Ads budget field formatted as "$50.00" or "50,000".
    const stripNum = raw => {
      const cleaned = String(raw || '').trim().replace(/^[$€£¥₹+\s]+|[%\s]+$/g, '').replace(/,/g, '');
      return /^-?\d+(?:\.\d+)?$/.test(cleaned) ? Number(cleaned) : NaN;
    };
    const expNum = stripNum(expected);
    const actNum = stripNum(this.value);
    if (Number.isFinite(expNum) && Number.isFinite(actNum) && Math.abs(expNum - actNum) < 1e-9) return true;
    // Smart Gmail / recipient chip verification (#9): field cleared after converting typed email/tag into a chip in the same group.
    if (expected && this.value.trim() === '') {
      const container = this.closest('[role="combobox"],[role="region"],form,.aH9,.vR,td,div');
      if (container) {
        const needle = expected.trim().toLowerCase();
        const chips = container.querySelectorAll('[data-hovercard-id],[data-email],[role="option"],[role="listitem"],.vN,.chip,.tag');
        for (const chip of chips) {
          const text = (chip.getAttribute('data-hovercard-id') || chip.getAttribute('data-email') || chip.textContent || '').trim().toLowerCase();
          if (text && text.includes(needle)) return true;
        }
      }
    }
    return false;
  }
  if (!this.isContentEditable) return false;

  // Chromium and managed editors may retain a caret placeholder after clearing.
  const placeholder = (node) => node.childNodes.length === 1 && node.firstChild.nodeName === 'BR';
  const first = this.firstChild;
  if (placeholder(this) || (this.childNodes.length === 1 && first.matches?.('div,p') && placeholder(first))) return !expected;
  if (!expected.includes('\n')) return this.innerText === expected;

  // Native and managed editors can store one logical line per block.
  // innerText may count empty caret placeholders and paragraph margins twice.
  const lines = [];
  let leadingLine;
  for (const node of this.childNodes) {
    if (node.nodeName === 'DIV' || node.nodeName === 'P') {
      if (leadingLine !== undefined) {
        lines.push(leadingLine);
        leadingLine = undefined;
      }
      lines.push(placeholder(node) ? '' : node.innerText);
    } else if (node.nodeType === 3 && !lines.length) {
      leadingLine = (leadingLine ?? '') + node.data;
    } else if (node === first && node.nodeName === 'BR') {
      leadingLine = '';
    } else {
      return this.innerText === expected;
    }
  }
  return lines.length ? lines.join('\n') === expected : this.innerText === expected;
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
  constructor({ view, id, nativeDialogs } = {}) {
    this.view = view;
    this.contents = view.webContents;
    this.id = String(id);
    if (nativeDialogs) this.nativeDialogs = nativeDialogs;
    this.queue = Promise.resolve();
    this.refs = new Map();
    this.cache = new Map();
    this.focusedFinds = new Map();
    this.nextRef = 0;
    this.pageKey = null;
    this.currentRevision = null;
    this.signals = new PageSignals(this.contents, (method, params, sessionId) => this.command(method, params, sessionId));
    this.frameSessions = new FrameSessions(this.contents.debugger, (method, params, sessionId) => this.command(method, params, sessionId), this.signals);
    this.actionReceipts = new Map();
    this.visualCaptures = new Map();
    this.revisionFrames = new Map();
    this.recentRevisions = new Map();
    this.lastObservedRefs = new Set();
    this.actionCounter = 0;
    this.tabClipboardSessions = new Set();
    this.mutationPending = new Map();
    this.readPending = new Map();
    this.recentMutations = [];
    this.mutationListeners = new Set();
    if (typeof this.contents.debugger?.on === 'function') {
      const TELEMETRY_WRITE_RE = /(?:^|\/)(?:events?|telemetry|analytics|beacon|metrics|logging|pixel|collect|sentry|datadog|rum|reports?|track(?:ing)?)(?:\/|$|\?)/i;
      const rootDomain = rawUrl => {
        try {
          const h = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
          const parts = h.split('.').filter(Boolean);
          return parts.length <= 2 ? h : parts.slice(-2).join('.');
        } catch { return ''; }
      };
      this.requestMethods = new Map();
      this.contents.debugger.on('message', (_ev, method, params) => {
        if (method === 'Network.requestWillBeSent' && params?.requestId && params?.request?.method) {
          const m = String(params.request.method).toUpperCase();
          this.requestMethods.set(params.requestId, m);
          if (this.requestMethods.size > 512) this.requestMethods.delete(this.requestMethods.keys().next().value);
          const isPing = params.type === 'Ping';
          let pathname = '';
          try { pathname = new URL(params.request.url).pathname.slice(0, 100); } catch {}
          const pageDomain = rootDomain(this.contents.getURL?.() || '');
          const reqDomain = rootDomain(params.request.url || '');
          const firstParty = !pageDomain || !reqDomain || pageDomain === reqDomain;
          if (!isPing && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) {
            const telemetry = !firstParty || TELEMETRY_WRITE_RE.test(pathname);
            this.mutationPending.set(params.requestId, {
              method: m, url: params.request.url, path: pathname, telemetry, at: Date.now(),
            });
            if (this.mutationPending.size > 128) this.mutationPending.delete(this.mutationPending.keys().next().value);
          } else if (m === 'GET' && firstParty && ['XHR', 'Fetch', 'Document'].includes(params.type) && !TELEMETRY_WRITE_RE.test(pathname)) {
            this.readPending.set(params.requestId, { url: params.request.url, path: pathname, at: Date.now() });
            if (this.readPending.size > 64) this.readPending.delete(this.readPending.keys().next().value);
          }
        } else if (method === 'Network.loadingFailed' && params?.requestId) {
          this.requestMethods.delete(params.requestId);
          this.mutationPending.delete(params.requestId);
          this.readPending.delete(params.requestId);
        } else if ((method === 'Network.loadingFinished' || method === 'Network.requestServedFromCache') && params?.requestId) {
          if (this.readPending.delete(params.requestId)) {
            this.signals?.changed();
          }
        } else if (method === 'Network.responseReceived' && params?.requestId && params?.response) {
          const reqMethod = this.requestMethods.get(params.requestId) || '';
          this.requestMethods.delete(params.requestId);
          if (this.readPending.delete(params.requestId)) {
            this.signals?.changed();
          }
          const pending = this.mutationPending.get(params.requestId);
          if (pending) {
            this.mutationPending.delete(params.requestId);
            const rec = { ...pending, status: params.response.status, ok: params.response.status >= 200 && params.response.status < 400 };
            this.recentMutations.push(rec);
            if (this.recentMutations.length > 32) this.recentMutations.shift();
            // Wake active settle loop immediately when a tracked non-telemetry write responds (#R4).
            if (!pending.telemetry) this.signals?.changed();
          }
          for (const listener of this.mutationListeners) {
            try { listener({ ...params, method: reqMethod }); } catch {}
          }
        }
      });
    }
  }

  // Periodic CDP object handle hygiene for 100+ step long operations (#14).
  maybePruneHandles() {
    this.actionCounter++;
    if (this.actionCounter % 40 !== 0) return;
    void this.command('Runtime.releaseObjectGroup', { objectGroup: 'console' }).catch(() => {});
  }

  async ensureTabClipboardHook(sessionId = undefined) {
    const key = sessionId || '__main__';
    if (!this.tabClipboardSessions.has(key)) {
      this.tabClipboardSessions.add(key);
      await this.command('Page.addScriptToEvaluateOnNewDocument', { source: TAB_CLIPBOARD_HOOK_SOURCE }, sessionId).catch(() => {});
    }
    await this.command('Runtime.evaluate', { expression: TAB_CLIPBOARD_HOOK_SOURCE, returnByValue: true }, sessionId).catch(() => {});
  }

  async readTabCapturedClipboard() {
    await this.ensureTabClipboardHook();
    const sessions = [undefined];
    const topo = await this.frameSessions.read().catch(() => null);
    for (const f of topo?.frames || []) {
      if (f?.sessionId && !sessions.includes(f.sessionId) && !String(f.url || '').startsWith('chrome-extension://')) {
        sessions.push(f.sessionId);
      }
    }
    let best = null;
    for (const sid of sessions) {
      if (sid) await this.ensureTabClipboardHook(sid);
      const res = await this.command('Runtime.evaluate', {
        expression: `(() => {
          const slot = window[Symbol.for('__tm_tab_clip__')];
          if (!slot || typeof slot.text !== 'string') return null;
          return { text: slot.text, length: slot.length || slot.text.length, truncated: Boolean(slot.truncated), source: slot.source || 'tab', at: slot.at || 0 };
        })()`,
        returnByValue: true,
      }, sid).catch(() => null);
      const val = res?.result?.value;
      if (val && typeof val.text === 'string' && val.text.length > 0 && (!best || (val.at || 0) >= (best.at || 0))) {
        best = val;
      }
    }
    return best;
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

  async readFrameAX(frame, measure) {
    const params = frame.id === frame.rootFrameId ? {} : { frameId: frame.id };
    const result = await this.command('Accessibility.getFullAXTree', params, frame.sessionId);
    if (measure) result.rawBytes = Buffer.byteLength(JSON.stringify(result));
    return result;
  }

  openedWindow(window, handlers) {
    this.latestOpenedWindow = window;
    if (this.popupEvidence && this.popupEvidence.length < 9) this.popupEvidence.push({ ...window, ...handlers });
    this.signals.changed();
  }

  async computeFrameOffsets(frames, viewports) {
    const offsets = new Map();
    if (!Array.isArray(frames) || frames.length <= 1) return offsets;
    const main = frames.find(f => !f.parentId && !f.sessionId) || frames[0];
    let mainVp = viewports.get(undefined);
    if (!mainVp) {
      const mainLayout = await this.command('Page.getLayoutMetrics', {}, undefined).catch(() => null);
      mainVp = viewportFor(mainLayout, undefined) || { clientWidth: 1280, clientHeight: 800 };
    }
    const rootBox = {
      offsetX: 0,
      offsetY: 0,
      clipLeft: 0,
      clipTop: 0,
      clipRight: mainVp.clientWidth || 1280,
      clipBottom: mainVp.clientHeight || 800,
    };
    offsets.set(main.id, rootBox);
    const frameById = new Map(frames.map(f => [f.id, f]));
    const resolving = new Set();

    const resolveFrame = async frame => {
      if (!frame) return rootBox;
      if (offsets.has(frame.id)) return offsets.get(frame.id);
      if (resolving.has(frame.id)) return null;
      resolving.add(frame.id);
      try {
        const isOopifRoot = Boolean(frame.sessionId && frame.id === frame.rootFrameId);
        const route = isOopifRoot ? this.frameSessions.sessions.get(frame.sessionId) : null;
        const parentSessionId = isOopifRoot ? route?.parentSessionId : frame.sessionId;
        const parentFrame = frame.parentId ? frameById.get(frame.parentId) : null;
        const parentBox = parentFrame
          ? await resolveFrame(parentFrame)
          : (parentSessionId
              ? await resolveFrame(frames.find(f => f.sessionId === parentSessionId && f.id === f.rootFrameId))
              : rootBox);
        if (!parentBox) return null;
        const owner = await this.command('DOM.getFrameOwner', { frameId: frame.id }, parentSessionId).catch(() => null);
        if (!owner?.backendNodeId) return null;
        const boxRes = await this.command('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, parentSessionId).catch(() => null);
        const content = boxRes?.model?.content;
        if (!Array.isArray(content) || content.length < 8) return null;
        const [x0, y0, x1, _y1, _x2, _y2, _x3, y3] = content;
        if (![x0, y0, x1, y3].every(Number.isFinite) || x1 <= x0 || y3 <= y0) return null;
        const offsetX = parentBox.offsetX + x0;
        const offsetY = parentBox.offsetY + y0;
        const box = {
          offsetX,
          offsetY,
          clipLeft: Math.max(parentBox.clipLeft, offsetX),
          clipTop: Math.max(parentBox.clipTop, offsetY),
          clipRight: Math.min(parentBox.clipRight, parentBox.offsetX + x1),
          clipBottom: Math.min(parentBox.clipBottom, parentBox.offsetY + y3),
        };
        offsets.set(frame.id, box);
        return box;
      } finally {
        resolving.delete(frame.id);
      }
    };

    await Promise.all(frames.filter(f => f !== main).map(f => resolveFrame(f).catch(() => null)));
    return offsets;
  }

  async capture(measure = false, semanticsOnly = false, frameId, includeExtensions = false) {
    const topology = await this.frameSessions.read({ includeExtensions });
    const selected = frameScope(topology.frames, frameId);
    const frames = selected.slice(0, 24);
    const main = frames[0];
    this.mainFrameId = main.id;
    const key = documentKey(main);
    const routes = [...new Set(frames.map(frame => frame.sessionId))];
    const axStarted = performance.now();
    let axReadMs;
    const axRequest = Promise.all(frames.map((frame, index) => this.readFrameAX(frame, measure)
      .catch((error) => { if (index === 0) throw error; return { nodes: [], incomplete: true }; }))).then((trees) => {
      axReadMs = Math.round(performance.now() - axStarted);
      return trees;
    });
    const [trees, layouts, metrics] = await Promise.all([
      axRequest,
      semanticsOnly ? [] : Promise.all(routes.map(sessionId =>
        this.command('DOMSnapshot.captureSnapshot', { computedStyles: ['cursor'] }, sessionId).catch(() => null))),
      Promise.all(routes.map(sessionId => this.command('Page.getLayoutMetrics', {}, sessionId).catch(() => null))),
      this.contents.refreshTitle?.().catch(() => null),
    ]);
    const check = await this.frameSessions.read({ includeExtensions });
    const activeFrames = new Set(frameScope(check.frames, frameId).map(documentKey));
    if (activeFrames.size !== selected.length || selected.some(frame => !activeFrames.has(documentKey(frame)))) {
      throw contextError('page_changed', 'The browser frame topology changed while reading the page.');
    }
    if (this.pageKey !== key) {
      this.pageKey = key;
      this.refs.clear();
      this.cache.clear();
      this.focusedFinds.clear();
      this.focusAnchor = undefined;
      this.visualCaptures.clear();
      this.focusAnchor = undefined;
      this.revisionFrames.clear();
      this.recentRevisions.clear();
      this.lastObservedRefs.clear();
      this.currentRevision = null;
    }

    const geometryStarted = measure ? performance.now() : 0;
    const wantedByFrame = new Map();
    const choosersByFrame = new Map();
    const pointerCandidatesByFrame = new Map();
    const nodeMaps = trees.map(tree => new Map((tree.nodes || []).map(node => [node.nodeId, node])));
    if (layouts.length) {
      for (const [index, frame] of frames.entries()) {
        if (!activeFrames.has(documentKey(frame))) continue;
        const wanted = new Map();
        const candidates = new Set();
        const pointerCands = new Map();
        for (const node of trees[index].nodes || []) {
          const role = supportedRole(node, nodeMaps[index]);
          if (role) wanted.set(node.backendDOMNodeId, FIELDS.has(role));
          if (chooserCandidate(node)) {
            candidates.add(node.backendDOMNodeId);
            if (!role) wanted.set(node.backendDOMNodeId, false);
          }
          if (!role) {
            const pCand = heuristicPointerCandidate(node, nodeMaps[index]);
            if (pCand) pointerCands.set(node.backendDOMNodeId, pCand);
          }
        }
        wantedByFrame.set(frame.id, wanted);
        choosersByFrame.set(frame.id, candidates);
        if (pointerCands.size) pointerCandidatesByFrame.set(frame.id, pointerCands);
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
      for (const item of layoutIndex(layouts[index], snapshotViewport || viewport, sessionId, wantedByFrame, choosersByFrame, pointerCandidatesByFrame, viewport)) geometry.set(...item);
    }
    const visibleFrames = frameId ? [...new Set([...frames, ...check.frames.slice(0, 24)])] : frames;
    const framesById = new Map(visibleFrames.map(frame => [frame.id, frame]));
    const needsOffsets = !semanticsOnly && frames.some(f => Boolean(f.parentId || f.sessionId));
    const frameOffsets = needsOffsets
      ? await this.computeFrameOffsets(visibleFrames, viewports).catch(() => new Map())
      : new Map();
    const geometryMs = measure ? performance.now() - geometryStarted : undefined;
    const elements = [];
    const records = new Map();
    const bodyText = [];
    const textByFrame = new Map();
    const activeKeys = new Set();
    const hasFileInput = geometry.values().some(position => position.fileInput);

    for (const [index, frame] of frames.entries()) {
      const frameDocument = documentKey(frame);
      if (!activeFrames.has(frameDocument)) continue;
      const nodes = trees[index].nodes || [];
      const frameText = [];
      const byId = nodeMaps[index];
      const cardTitles = new Map();
      const fileLabels = hasFileInput && duplicateFileLabels(nodes, frame, geometry);
      for (const node of nodes) {
        if (node.ignored) continue;
        const role = node.role?.value || '';
        const position = geometry.get(nodeLocationKey(frame.sessionId, frame.id, node.backendDOMNodeId));
        const isHeuristic = Boolean(position?.heuristicClickable && !hasActionableDescendant(node, byId));
        const name = compact(node.name?.value) || (position?.fileChooser || isHeuristic ||
          ['status', 'alert'].includes(role.toLowerCase()) ? liveRegionText(node, byId) : '');
        if (name && (role === 'StaticText' || READABLE.has(role))) {
          if (bodyText.length < 2500) bodyText.push(name);
          if (frameText.length < 1200) frameText.push(name);
        }
        if (fileLabels && role.toLowerCase() === 'labeltext' && fileLabels.has(node.backendDOMNodeId)) continue;
        const normalizedRole = supportedRole(node, byId)
          || (position?.fileChooser ? 'button' : undefined)
          || (isHeuristic && name ? (position.heuristicRole || 'button') : undefined);
        if (!normalizedRole && role.toLowerCase() !== 'row') continue;
        const context = axContext(node, byId, cardTitles);
        const formKey = context.form?.backendDOMNodeId === undefined ? undefined : frameDocument + ':' + context.form.backendDOMNodeId;
        let record;
        if (context.row?.backendDOMNodeId !== undefined) {
          const key = frameDocument + ':' + context.row.backendDOMNodeId;
          record = records.get(key);
          if (!record) {
            record = axRecord(context.row, byId, key, formKey);
            records.set(key, record);
          }
        }
        if (!normalizedRole) continue;
        const backendId = node.backendDOMNodeId;
        const nodeKey = `${frameDocument}:${backendId}`;
        if (activeKeys.has(nodeKey)) continue;
        activeKeys.add(nodeKey);
        const ref = this.refs.get(nodeKey) || `e${++this.nextRef}`;
        this.refs.set(nodeKey, ref);

        const state = {};
        for (const property of node.properties || []) {
          if (STATES.has(property.name)) state[property.name] = property.value?.value;
        }
        const inferredEditor = normalizedRole === 'textbox' && role.toLowerCase() !== normalizedRole;
        const data = { ref, role: normalizedRole, name: name || (inferredEditor ? 'Editable text' : '') };
        if (position?.fileChooser) data.fileChooser = true;
        if (position?.fileInput) data.fileInput = true;
        // Values need corroborating DOM evidence that the field is not a password.
        const protectedValue = (node.properties || []).some(property => property.name === 'protected' && property.value?.value);
        let value = !semanticsOnly && FIELDS.has(normalizedRole) && !protectedValue && position?.password === false
          ? fieldValue(node) : undefined;
        if (typeof value === 'string' && /^[\u2022\u25cf\u25a0*]+$/u.test(value)) value = undefined;
        if (value !== undefined) data.value = value;
        const labelContext = context.text;
        if (labelContext && labelContext !== name) data.context = labelContext;
        if (context.path.length) data.contextPath = context.path;
        if (record?.label && ACTIONABLE.has(normalizedRole)) data.record = record.label;
        const description = ACTIONABLE.has(normalizedRole) && compact(node.description?.value, 100);
        if (description && description !== name && description !== labelContext) data.description = description;
        if (Object.keys(state).length) data.state = state;
        let finalRect = position?.rect;
        let finalInView = position?.inView;
        if ((frame.parentId || frame.sessionId) && finalRect) {
          const fOff = frameOffsets.get(frame.id);
          if (fOff) {
            finalRect = {
              x: Math.round(finalRect.x + fOff.offsetX),
              y: Math.round(finalRect.y + fOff.offsetY),
              width: finalRect.width,
              height: finalRect.height,
            };
            const clippedVis = fOff.clipRight > fOff.clipLeft && fOff.clipBottom > fOff.clipTop &&
              finalRect.x + finalRect.width > fOff.clipLeft && finalRect.x < fOff.clipRight &&
              finalRect.y + finalRect.height > fOff.clipTop && finalRect.y < fOff.clipBottom;
            finalInView = Boolean(finalInView !== false && clippedVis);
          }
        }
        if (finalInView !== undefined) data.inView = finalInView;
        if (frame.id !== main.id) data.frameId = frame.id;
        elements.push({ data, rect: finalRect, backendId, frameId: frame.id, loaderId: frame.loaderId, sessionId: frame.sessionId, rootFrameId: frame.rootFrameId,
          document: frameDocument, ancestors: context.ancestors, accessibleName: node.name?.value || (isHeuristic ? name : undefined), namedAncestors: context.namedAncestors,
          checkboxCaption: context.caption, card: context.card, editorBackendId: position?.editorBackendId, record, formKey });
      }
      textByFrame.set(frame.id, frameText.join('\n'));
    }
    // Enrich nameless icon-only buttons/links (e.g. Namecheap green-check/trash icons) from title/tooltip/svg/icon class (#H4).
    if (!semanticsOnly) {
      const nameless = elements.filter(e => !e.data.name && ['button', 'link', 'menuitem'].includes(e.data.role)).slice(0, 16);
      if (nameless.length) {
        await Promise.allSettled(nameless.map(async entry => {
          const inferred = await this.withNode(entry, call => call(inferIconControlLabel)).catch(() => '');
          if (typeof inferred === 'string' && inferred.trim()) {
            const cleanLabel = compact(inferred, 80);
            if (cleanLabel) {
              entry.data.name = cleanLabel;
              entry.accessibleName = cleanLabel;
            }
          }
        }));
      }
    }
    const framePrefixes = frameId ? frames.map(frame => `${frame.sessionId || 'root'}:${frame.id}:`) : null;
    const liveDocuments = frameId && !check.incomplete ? new Set(check.frames.map(documentKey)) : null;
    for (const nodeKey of this.refs.keys()) {
      if (activeKeys.has(nodeKey)) continue;
      const missing = liveDocuments && !liveDocuments.has(nodeKey.slice(0, nodeKey.lastIndexOf(':')));
      if (missing || !framePrefixes || framePrefixes.some(prefix => nodeKey.startsWith(prefix))) this.refs.delete(nodeKey);
    }

    const url = this.contents.getURL() || main.url;
    const title = this.contents.getTitle();
    const text = bodyText.join('\n');
    // Strip transient focus state from revision hash (#B9) so auto-focus shifts in modals/menus never cause false stale_ref.
    const stableDataForRevision = d => {
      if (!d.state || !Object.hasOwn(d.state, 'focused')) return d;
      const { focused: _focused, ...restState } = d.state;
      return Object.keys(restState).length ? { ...d, state: restState } : { ...d, state: undefined };
    };
    const revision = semanticsOnly ? undefined : digest([this.id, key, url, title, frameId, this.viewportGeneration,
      elements.map(({ data, card }) => {
        const stable = stableDataForRevision(data);
        return card ? [stable, card.containerId, card.labelId, card.name] : stable;
      })]);
    const effect = semanticsOnly ? undefined : digest([key, url, title, text, elements.map(({ data }) => {
      const { focused, ...state } = data.state || {};
      return [data.ref, data.role, data.name, data.value, data.context, data.contextPath, data.description, state];
    })]);
    if (!semanticsOnly) {
      this.currentRevision = revision;
      if (frameId) {
        this.revisionFrames.delete(revision);
        this.revisionFrames.set(revision, frameId);
        if (this.revisionFrames.size > 24) this.revisionFrames.delete(this.revisionFrames.keys().next().value);
      }
      const dialogRefs = new Set(elements.filter(isVisibleDialog).map(e => e.data.ref));
      const targetsByRef = new Map();
      const roleNameCounts = new Map();
      for (const e of elements) {
        targetsByRef.set(e.data.ref, {
          backendId: e.backendId,
          role: e.data.role,
          name: e.data.name,
          disabled: Boolean(e.data.state?.disabled),
          context: e.data.context || '',
          record: e.record?.label || '',
          card: e.card ? `${e.card.containerId}:${e.card.labelId}:${e.card.name}` : '',
        });
        const rnKey = `${e.data.role}:${labelKey(e.data.name)}`;
        roleNameCounts.set(rnKey, (roleNameCounts.get(rnKey) || 0) + 1);
      }
      this.recentRevisions.delete(revision);
      this.recentRevisions.set(revision, { key, url, frameId, dialogRefs, targetsByRef, roleNameCounts });
      while (this.recentRevisions.size > 10) this.recentRevisions.delete(this.recentRevisions.keys().next().value);
    }
    return { key, frameId: main.id, revision, effect, url, title, elements, records, text, textByFrame, framesById, frameOffsets, viewports, viewport: viewports.get(undefined),
      source: 'chromium-standard',
      scopedFrameId: frameId,
      ...(topology.hiddenExtensionFrames ? { hiddenExtensionFrames: topology.hiddenExtensionFrames } : {}),
      truncated: (!frameId && (topology.incomplete || check.incomplete)) || selected.length > frames.length || trees.some(tree => tree.incomplete),
      metrics: measure ? { axReadMs, geometryMs, geometryNodes: geometry.size,
        rawAxBytes: trees.reduce((sum, tree) => sum + (tree.rawBytes || 0), 0),
        axNodes: trees.reduce((sum, tree) => sum + (tree.nodes?.length || 0), 0) } : undefined };
  }

  // Translation-jitter debounce (#32): retry up to 2 short cycles when dynamic translation overlays mutate DOM mid-capture.
  async readCurrent(measure, semanticsOnly, frameId, includeExtensions = false) {
    let attempts = 0;
    while (true) {
      try {
        return await this.capture(measure, semanticsOnly, frameId, includeExtensions);
      } catch (error) {
        if (error.code !== 'page_changed' || attempts >= 2) throw error;
        attempts++;
        if (attempts > 1) await delay(80);
      }
    }
  }

  rememberSnapshot(current, region, frameId, size, elements, search) {
    const cacheKey = digest([current.key, current.url, current.title, region, frameId, size, elements, search]);
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, { key: current.key, url: current.url, revision: current.revision, region, frameId, size, elements, search });
    while (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value);
    return cacheKey;
  }

  isRevisionStillSafeForTarget(revision, ref, current) {
    if (!revision || !ref) return false;
    const prev = this.recentRevisions.get(revision);
    if (!prev || prev.key !== current.key || prev.url !== current.url) return false;
    const prevTarget = prev.targetsByRef.get(ref);
    if (!prevTarget) return false;
    // Any newly opened visible modal/dialog invalidates prior refs immediately.
    for (const entry of current.elements) {
      if (isVisibleDialog(entry) && !prev.dialogRefs.has(entry.data.ref)) return false;
    }
    const curEntry = current.elements.find(e => e.data.ref === ref);
    if (!curEntry) return false;
    const curCard = curEntry.card ? `${curEntry.card.containerId}:${curEntry.card.labelId}:${curEntry.card.name}` : '';
    const curDisabled = Boolean(curEntry.data.state?.disabled);
    if (curEntry.backendId !== prevTarget.backendId ||
        curEntry.data.role !== prevTarget.role ||
        curEntry.data.name !== prevTarget.name ||
        // Allow disabled -> enabled unlock (e.g. login button enabling after credential fill, #F13.2),
        // while still rejecting enabled -> disabled regressions.
        (curDisabled && !prevTarget.disabled) ||
        (curEntry.data.context || '') !== prevTarget.context ||
        (curEntry.record?.label || '') !== prevTarget.record ||
        curCard !== prevTarget.card) {
      return false;
    }
    // Reject if a new lookalike control with the exact same role + accessible name appeared.
    const rnKey = `${curEntry.data.role}:${labelKey(curEntry.data.name)}`;
    let curCount = 0;
    for (const e of current.elements) {
      if (`${e.data.role}:${labelKey(e.data.name)}` === rnKey) curCount++;
    }
    if (curCount !== (prev.roleNameCounts.get(rnKey) || 0)) return false;
    return true;
  }

  snapshot(current, { limit, since, scope, frameId, geometry } = {}) {
    const size = boundedNumber(limit, 45, 1, 120);
    const region = typeof scope === 'string' && scope ? scope : 'visible';
    const selected = forScope(current, region, frameId);
    const previous = this.cache.get(since) || [...this.cache.values()].find((item) => item.revision === since
      && item.region === region && item.frameId === frameId && item.size === size);
    // Use full-page lastObservedRefs to distinguish TRULY newly mounted controls from pre-existing off-screen sidebar items that merely scrolled into view (#R6).
    const allKnownRefs = this.lastObservedRefs.size > 0
      ? this.lastObservedRefs
      : (previous ? new Set(previous.elements.map(el => el.ref)) : new Set());

    let selectedEntries;
    if (selected.length > size) {
      const dialogIds = new Set(selected.filter(isVisibleDialog).map(e => `${e.document}:${e.backendId}`));
      const primaryFormKeys = new Set();
      const tier0 = []; // focused controls + visible dialogs & their interactive controls
      const tier1 = []; // truly newly mounted actionable controls (e.g. reply textbox + Comment/Cancel)
      const tier2 = []; // pre-existing controls sharing form with tier0/tier1 + status/alert toasts
      const tier3 = []; // other interactive form/action controls
      const tier4 = []; // static headings, disclosuretriangles, generic sidebar links

      for (const entry of selected) {
        const isFocused = entry.data.state?.focused === true;
        const isNew = allKnownRefs.size > 0 && !allKnownRefs.has(entry.data.ref);
        const isActionable = ACTIONABLE.has(entry.data.role);
        if ((isFocused || (isNew && isActionable)) && entry.formKey) primaryFormKeys.add(entry.formKey);
      }

      const HIGH_PRIORITY_ROLES = new Set(['textbox', 'searchbox', 'button', 'combobox', 'listbox', 'menuitem', 'switch', 'checkbox', 'radio', 'tab']);
      for (const entry of selected) {
        const role = entry.data.role;
        const isFocused = entry.data.state?.focused === true;
        const inDialog = isVisibleDialog(entry) || (entry.ancestors || []).some(a => dialogIds.has(`${entry.document}:${a}`));
        const isNew = allKnownRefs.size > 0 && !allKnownRefs.has(entry.data.ref);
        if (isFocused || inDialog) {
          tier0.push(entry);
        } else if (isNew && ACTIONABLE.has(role)) {
          tier1.push(entry);
        } else if ((entry.formKey && primaryFormKeys.has(entry.formKey) && ACTIONABLE.has(role)) || ['status', 'alert'].includes(role) || isNew) {
          tier2.push(entry);
        } else if (HIGH_PRIORITY_ROLES.has(role)) {
          tier3.push(entry);
        } else {
          tier4.push(entry);
        }
      }
      selectedEntries = [...tier0, ...tier1, ...tier2, ...tier3, ...tier4].slice(0, size);
      // Preserve surviving delta ordering when comparable so mode:"delta" still emits newly mounted/focused controls cleanly (#R6).
      if (previous && previous.key === current.key && previous.url === current.url && previous.region === region && previous.frameId === frameId) {
        const priorOrder = new Map(previous.elements.map((el, idx) => [el.ref, idx]));
        const surviving = selectedEntries.filter(e => priorOrder.has(e.data.ref))
          .sort((a, b) => priorOrder.get(a.data.ref) - priorOrder.get(b.data.ref));
        const newlyIncluded = selectedEntries.filter(e => !priorOrder.has(e.data.ref));
        selectedEntries = [...surviving, ...newlyIncluded];
      }
    } else {
      selectedEntries = selected;
    }

    const elements = selectedEntries.map(({ data }) => data);
    const rectByRef = new Map(selectedEntries.filter(e => e.rect).map(e => [e.data.ref, e.rect]));
    let comparable = previous && previous.key === current.key && previous.url === current.url && previous.region === region
      && previous.frameId === frameId && (previous.size === size || previous.search);
    const currentRefs = new Set(elements.map((element) => element.ref));
    this.lastObservedRefs = new Set(current.elements.map(e => e.data.ref));
    const cacheKey = this.rememberSnapshot(current, region, frameId, size, elements);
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
    // Attach viewport rect for geometry:true consumers (#B13); gateway projectBrowserResponse strips rect by default when geometry !== true.
    const outputElements = geometry === false
      ? changed
      : changed.map(el => (rectByRef.has(el.ref) ? { ...el, rect: rectByRef.get(el.ref) } : el));
    return { url: current.url, title: current.title, revision: current.revision, cacheKey, mode, elements: outputElements, removed,
      truncated: current.truncated || selected.length > size, source: current.source, visualSpace: current.visualSpace, ...frameMetadata(current),
      ...dialogMetadata(current) };
  }

  async observe(options = {}) {
    void this.signals.start();
    if (!this.nativeDialogs?.current && !this.contents?._openDialog) {
      void this.ensureTabClipboardHook().catch(() => {});
    }
    const start = performance.now();
    return this.enqueue(async () => {
      // Never deadlock 30s on Page.getFrameTree if a native JS modal dialog is currently open (#N9).
      const activeDialog = this.nativeDialogs?.current?.info
        || (this.contents?._openDialog
          ? {
              kind: 'dialog',
              type: this.contents._openDialog.type,
              dialogType: this.contents._openDialog.type,
              message: String(this.contents._openDialog.message || '').slice(0, 500),
            }
          : null);
      if (activeDialog) {
        const blocker = { ...activeDialog, state: 'open' };
        return {
          url: this.contents.getURL(),
          title: this.contents.getTitle(),
          revision: this.currentRevision || '',
          mode: 'blocked_by_dialog',
          elements: [],
          blockers: [blocker],
          dialog: blocker,
          elapsedMs: Math.round(performance.now() - start),
        };
      }
      const current = await this.readCurrent(options.metrics === true, false, options.frameId, options.includeExtensions === true);
      const snapshot = {
        ...this.snapshot(current, options),
        ...(current.hiddenExtensionFrames ? { hiddenExtensionFrames: current.hiddenExtensionFrames } : {}),
        elapsedMs: Math.round(performance.now() - start),
      };
      if (options.focus === true) {
        snapshot.focus = await this.rememberFocus().catch(() => undefined);
      }
      // Surface high z-index non-semantic full-viewport overlays (e.g. extension popups) in blockers (#B2).
      const overlays = await this.pageEval(current.frameId, detectCoveringOverlays, [], undefined).catch(() => null);
      if (Array.isArray(overlays) && overlays.length) {
        snapshot.blockers = overlays;
      }
      if (current.metrics) snapshot.metrics = { ...current.metrics, payloadBytes: Buffer.byteLength(JSON.stringify(snapshot)) };
      return snapshot;
    });
  }

  async readFocusedFind(query, role, count, criteria, scope = 'all', frameId) {
    const version = this.signals.versionFor(frameId);
    const current = await this.readCurrent(false, true, frameId);
    if (!canFocus(current)) return null;
    const preliminary = ranked(forScope(current, 'all', frameId), query, role, current.framesById, criteria);
    if (preliminary.some(({ entry }) => entry.frameId !== current.frameId)) return null;
    if (!await measureFocusedCandidates(preliminary, current.viewport, (method, params) => this.command(method, params))) return null;
    await this.checkTargetDocument({ document: current.key });
    if (version !== this.signals.versionFor(frameId) || this.contents.getURL() !== current.url) return null;
    const candidates = ranked(forScope(current, scope, frameId), query, role, current.framesById, criteria);
    if (!candidates.length) return null;
    const refs = candidates.slice(0, count).map(({ entry }) => entry.data.ref);
    const signature = focusSignature(current, candidates);
    const revision = `focus_${digest([this.id, signature, query, role, criteria, scope, frameId, refs])}`;
    this.focusedFinds.delete(revision);
    this.focusedFinds.set(revision, { query, role, count, criteria, scope, frameId, refs, signature });
    while (this.focusedFinds.size > 16) this.focusedFinds.delete(this.focusedFinds.keys().next().value);
    return { current, candidates, revision };
  }

  validatesFocusedFind(revision, ref, current) {
    const evidence = this.focusedFinds.get(revision);
    if (!evidence?.refs.includes(ref) || !canFocus(current)) return false;
    const candidates = ranked(forScope(current, evidence.scope, evidence.frameId), evidence.query, evidence.role, current.framesById, evidence.criteria);
    return evidence.signature === focusSignature(current, candidates);
  }

  async focusedActionView(revision, ref) {
    const evidence = this.focusedFinds.get(revision);
    if (!evidence?.refs.includes(ref)) return null;
    const observed = await this.readFocusedFind(evidence.query, evidence.role, evidence.count, evidence.criteria, evidence.scope, evidence.frameId).catch(() => null);
    return observed?.revision === revision ? { ...observed.current, revision } : null;
  }

  async find({ query, scope = 'all', role, limit, frameId, focused = false, exact = false, context, task = false, geometry } = {}, emptyOverviewLimit) {
    void this.signals.start();
    const overviewLimit = emptyOverviewLimit ?? (task ? 20 : undefined);
    const taskQuery = overviewLimit !== undefined;
    const phrase = compact(query, taskQuery ? 1200 : 160);
    const filterRole = compact(role).toLowerCase();
    const roleOnly = !searchable(phrase) && Boolean(filterRole);
    if (!searchable(phrase) && !roleOnly) {
      if (taskQuery) return this.observe({ scope, frameId, limit: overviewLimit, geometry });
      throw contextError('invalid_query', 'A visible text query or role filter is required.');
    }
    return this.enqueue(async () => {
      const started = performance.now();
      const count = boundedNumber(limit, roleOnly ? 20 : 7, 1, 30);
      const criteria = { name: exact === true && !roleOnly ? labelKey(phrase) : undefined, context: labelKey(context) };
      const intent = taskQuery && !roleOnly ? queryIntent(phrase, true) : undefined;
      const exclusions = { ...(intent?.exclusions.size ? { excludedRecordIds: [...intent.exclusions] } : {}),
        ...(intent?.excludedLabels.size ? { excludedRecordLabels: [...intent.excludedLabels] } : {}) };
      const projected = !roleOnly && focused === true && !taskQuery && ['all', 'visible'].includes(scope) && (!frameId || frameId === this.mainFrameId) &&
        (!filterRole || ['button', 'link'].includes(filterRole))
        ? await this.readFocusedFind(phrase, filterRole, count, criteria, scope, frameId).catch(() => null) : null;
      const current = projected?.current || await this.readCurrent(false, false, frameId);
      const scopedEntries = forScope(current, scope, frameId);
      const candidates = projected?.candidates || (roleOnly
        ? scopedEntries
            .filter(entry => entry.data.role === filterRole && (!criteria.context || entry.namedAncestors.some(label => labelKey(label) === criteria.context)))
            .map((entry, index) => ({
              entry,
              index,
              score: (entry.data.inView !== false ? 10 : 0) - (entry.data.state?.disabled ? 20 : 0),
              confident: true,
              sources: ['role'],
            }))
            .sort((a, b) => b.score - a.score || a.index - b.index)
        : ranked(scopedEntries, phrase, filterRole, current.framesById, criteria, taskQuery));
      if (taskQuery && !candidates[0]?.confident) {
        const snapshot = this.snapshot(current, { scope, frameId, limit: overviewLimit, geometry });
        return { ...snapshot, ...exclusions, elapsedMs: Math.round(performance.now() - started) };
      }
      const ambiguous = !roleOnly && candidates.length > 1 && candidates[0].score === candidates[1].score;
      const candidatesToRead = candidates.slice(0, count);
      const liveRows = new Map();
      if (taskQuery) {
        for (const { entry } of candidatesToRead) {
          const row = entry.record;
          if (row?.label && !liveRows.has(row.key) && liveRows.size < 4) liveRows.set(row.key, this.readBoundRow(entry));
        }
      }
      const elements = await Promise.all(candidatesToRead.map(async ({ entry, sources }) => {
        const row = entry.record;
        const live = row && await liveRows.get(row.key);
        const fields = row?.fields.filter(field => normalized(field) !== normalized(row.label)).slice(0, 4).map(field => compact(field, 72));
        const identity = live && normalized(live.label) === normalized(row.label) ? live : undefined;
        const implicitStatus = identity && !identity.namedFields?.length ? stateField(identity) : undefined;
        return {
          ...entry.data,
          ...(geometry !== false && entry.rect ? { rect: entry.rect } : {}),
          ...(fields?.length ? { recordFields: fields } : {}), matchedOn: sources,
          ...(identity?.namedFields?.length ? { fields: identity.namedFields.slice(0, 8) } : {}),
          ...(implicitStatus ? { rowStatus: { field: '状态', value: implicitStatus.value } } : {}),
          ...(rowId(identity) ? { recordId: rowId(identity) } : {}), ...(identity?.table ? { table: identity.table } : {}),
        };
      }));
      if (taskQuery) {
        const refs = new Set(elements.map(element => element.ref));
        const support = scopedEntries.filter(({ data }) => !refs.has(data.ref) &&
          (['heading', 'alert', 'status', 'searchbox'].includes(data.role) || (data.role === 'tab' && data.state?.selected === true)));
        elements.push(...support.slice(0, 5).map(entry => entry.data));
      }
      const revision = projected?.revision || current.revision;
      const search = { query: phrase, scope, role, limit, frameId, exact, context, focused: Boolean(projected), overviewLimit };
      const cacheKey = this.rememberSnapshot({ ...current, revision }, scope, frameId, elements.length, elements, search);
      return {
        url: current.url, title: current.title, revision, cacheKey, mode: 'full', source: current.source,
        visualSpace: current.visualSpace, ...exclusions,
        elements,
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
    try {
      if (evaluated.exceptionDetails) {
        const description = evaluated.exceptionDetails.exception?.description || '';
        const invalid = description.includes('SyntaxError');
        throw contextError(invalid ? 'invalid_selector' : 'page_changed',
          invalid ? 'The CSS selector could not be parsed.' : 'The page changed while the browser was reading it.');
      }
      return evaluated.result?.value;
    } finally {
      await this.releaseRuntimeObjects(sessionId, evaluated.result, evaluated.exceptionDetails?.exception);
    }
  }

  async releaseRuntimeObjects(sessionId, ...objects) {
    const ids = new Set(objects.map(object => object?.objectId).filter(Boolean));
    if (!ids.size || this.contents.isDestroyed?.() || !this.contents.debugger.isAttached()) return;
    await Promise.allSettled([...ids].map(async objectId =>
      this.command('Runtime.releaseObject', { objectId }, sessionId)));
  }

  async extract(options = {}) {
    const mode = options.mode;
    if (mode !== undefined && !['article', 'table', 'pdf'].includes(mode)) {
      throw contextError('invalid_mode', 'extract mode must be article, table, or pdf.');
    }
    const spec = mode ? null : extractionOptions(options);
    return this.enqueue(async () => {
      const started = performance.now();
      const current = options.revision ? await this.readCurrent() : null;
      if (current && options.revision !== current.revision) throw contextError('stale_ref', 'Read the new page before extracting.');
      const before = options.frameId
        ? (current ? current.framesById.get(options.frameId) : (await this.frameSessions.read()).frames.find(frame => frame.id === options.frameId))
        : (await this.command('Page.getFrameTree')).frameTree.frame;
      if (!before) throw contextError('frame_unavailable', 'The requested frame is no longer available.');
      if (current && !options.frameId && current.key !== documentKey(before)) throw contextError('page_changed', 'The page changed while extracting.');

      // Managed PDF export via CDP Page.printToPDF (#M8), with legacy headed Chromium (<109) DCTDecode PDF fallback (#35).
      if (mode === 'pdf') {
        let buf;
        let pdfFallback = null;
        try {
          const printed = await this.command('Page.printToPDF', {
            printBackground: true,
            preferCSSPageSize: true,
          }, before.sessionId);
          buf = Buffer.from(printed?.data || '', 'base64');
        } catch (printErr) {
          if (!/printing is not available|not implemented|not supported/i.test(String(printErr?.message || ''))) {
            throw printErr;
          }
          if (typeof this.contents.bringToFront === 'function') {
            await this.contents.bringToFront().catch(() => {});
          }
          const shot = await this.command('Page.captureScreenshot', {
            format: 'jpeg',
            quality: 85,
            fromSurface: true,
            captureBeyondViewport: true,
          }, before.sessionId);
          const jpegBuf = Buffer.from(shot?.data || '', 'base64');
          const dims = jpegDimensions(jpegBuf);
          if (!dims || jpegBuf.length < 32) throw printErr;
          buf = jpegToPdfBuffer(jpegBuf, dims.width, dims.height);
          pdfFallback = 'jpeg-pdf';
        }
        const outDir = this.contents.downloadDir || path.join(tmpdir(), 'taskmaster-pdf');
        mkdirSync(outDir, { recursive: true });
        const rawTitle = sanitizeDownloadName((this.contents.getTitle() || 'page').slice(0, 80));
        const filename = rawTitle.toLowerCase().endsWith('.pdf') ? rawTitle : `${rawTitle}.pdf`;
        const targetPath = uniqueDownloadTarget(outDir, filename);
        writeFileSync(targetPath, buf);
        return {
          mode: 'pdf',
          url: before.url,
          title: this.contents.getTitle() || '',
          path: targetPath,
          filename: path.basename(targetPath),
          bytes: buf.length,
          ...(pdfFallback ? { fallback: pdfFallback } : {}),
          elapsedMs: Math.round(performance.now() - started),
        };
      }

      if (mode === 'article') {
        const result = await this.pageEval(before.id, readArticle, [{ maxChars: boundedNumber(options.maxChars, 24000, 500, 65536) }], before.sessionId);
        return { url: before.url, ...(options.frameId ? { frameId: before.id } : {}), ...(current ? { revision: current.revision } : {}), ...result,
          elapsedMs: Math.round(performance.now() - started) };
      }

      if (mode === 'table') {
        const tableOpts = {
          selector: typeof options.selector === 'string' && options.selector.trim() ? selectorValue(options.selector) : '',
          offset: Number.isSafeInteger(options.offset) ? Math.max(0, options.offset) : 0,
          limit: Number.isInteger(options.limit) ? Math.max(1, Math.min(200, options.limit)) : 100,
        };
        const result = await this.pageEval(before.id, readTable, [tableOpts], before.sessionId);
        return { url: before.url, ...(options.frameId ? { frameId: before.id } : {}), ...(current ? { revision: current.revision } : {}), ...result,
          elapsedMs: Math.round(performance.now() - started) };
      }

      // Built-in PDF viewer text extraction: detect .pdf URL or Chrome's embedded PDF viewer (#M6)
      const isPdfUrl = typeof before.url === 'string' && /\.pdf(?:$|[?#])/i.test(before.url);
      if (isPdfUrl && !options.rows) {
        const ax = await this.readFrameAX(before, false).catch(() => ({ nodes: [] }));
        const lines = [];
        for (const n of ax.nodes || []) {
          if (n.ignored) continue;
          const v = compact(n.name?.value, 1000);
          if (v && (n.role?.value === 'StaticText' || n.role?.value === 'InlineTextBox')) {
            if (lines.length < 4000) lines.push(v);
          }
        }
        const pdfText = [...new Set(lines)].join('\n').slice(0, 65536);
        if (pdfText) {
          return {
            url: before.url,
            isPdf: true,
            title: this.contents.getTitle() || path.basename(new URL(before.url).pathname),
            text: pdfText,
            elapsedMs: Math.round(performance.now() - started),
          };
        }
      }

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

  async selectorGoneMatches(page, selector, frameIdOpt, targetFrameId) {
    if (!selector) return true;
    const frameId = frameIdOpt || targetFrameId || page.frameId;
    const route = page.framesById?.get(frameId) || (frameId === page.frameId ? { id: frameId, sessionId: page.sessionId } : null);
    return Boolean(route && await this.pageEval(route.id, checkSelectorGone, [selector], route.sessionId));
  }

  async waitForScene(since, timeoutMs, { watch = false, signal } = {}) {
    const baseline = this.cache.get(since);
    if (!baseline) throw contextError('stale_ref', 'Use a current observe cacheKey to wait for a scene change.');
    const options = { since, limit: baseline.size, scope: baseline.region, frameId: baseline.frameId };
    const started = performance.now();
    const deadline = started + boundedNumber(timeoutMs, watch ? 180000 : 5000, 50, watch ? WATCH_MAX_MS : 25000);
    await this.signals.start();
    let snapshot;
    do {
      signal?.throwIfAborted();
      const version = this.signals.version;
      snapshot = baseline.search ? await this.find(baseline.search, baseline.search.overviewLimit) :
        await this.enqueue(async () => this.snapshot(await this.readCurrent(false, false, options.frameId), options));
      if (snapshot.cacheKey !== since || performance.now() >= deadline) break;
      await this.pauseObservation(version, deadline, watch, signal);
    } while (performance.now() <= deadline);
    const verified = snapshot.cacheKey !== since;
    if (!verified && baseline.search) snapshot = { ...snapshot, mode: 'unchanged', elements: [], removed: [] };
    return { ok: true, verified, snapshot, elapsedMs: Math.round(performance.now() - started) };
  }

  pauseObservation(version, deadline, watch, signal) {
    const refresh = watch ? (this.signals.ready ? 2000 : 450) : (this.signals.ready ? 450 : 100);
    return this.signals.wait(version, Math.min(refresh, deadline - performance.now()), signal);
  }

  async wait({ condition: input, timeoutMs, limit, scope, since, frameId } = {}, { watch = false, signal } = {}) {
    signal?.throwIfAborted();
    if (input?.sceneChanged === true) return this.waitForScene(since, timeoutMs ?? input.timeoutMs, { watch, signal });
    const condition = parseCondition(input);
    condition.frameId ||= frameId;
    if (!condition.explicit || condition.targetText || condition.openedWindow) throw contextError('invalid_condition', 'Give a page observation condition.');
    const started = performance.now();
    const deadline = started + boundedNumber(timeoutMs ?? condition.timeoutMs, watch ? 180000 : 5000, 50, watch ? WATCH_MAX_MS : 180000);
    let matchedResp = null;
    let respListener = null;
    let respAcquired = false;
    if (condition.response) {
      respListener = params => {
        if (matchedResp) return;
        const r = params.response || {};
        if (condition.response.urlIncludes && !String(r.url || '').includes(condition.response.urlIncludes)) return;
        if (condition.response.method && params.method !== condition.response.method) return;
        if (condition.response.status !== undefined && r.status !== condition.response.status) return;
        matchedResp = { url: r.url, status: r.status, method: params.method || undefined };
        this.signals.changed();
      };
      respAcquired = typeof this.contents.acquireNetworkDomain === 'function';
      if (respAcquired) await this.contents.acquireNetworkDomain();
      else await this.command('Network.enable').catch(() => {});
      this.mutationListeners.add(respListener);
    }
    const downloads = downloadObserver(this.contents, condition.download, () => this.signals.changed());
    downloads.attach();
    try {
      await this.signals.start();
      if (condition.response && !condition.text && !condition.textGone && !condition.url && !condition.selector && !condition.selectorGone && !condition.download) {
        while (!matchedResp && performance.now() < deadline) {
          signal?.throwIfAborted();
          const version = this.signals.version;
          await this.pauseObservation(version, deadline, watch, signal);
        }
        return {
          ok: true,
          verified: Boolean(matchedResp),
          ...(matchedResp && { response: matchedResp }),
          snapshot: await this.observe({ limit, scope, since, frameId }),
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      if ((condition.selector || condition.selectorGone) && !condition.text && !condition.textGone && !condition.url && !condition.download && !condition.response) {
        let matched = false;
        do {
          signal?.throwIfAborted();
          const version = this.signals.version;
          matched = await this.enqueue(async () => {
            let routeFrame;
            if (condition.frameId) {
              const { frames } = await this.frameSessions.read();
              const target = frames.find(frame => frame.id === condition.frameId);
              if (!target) return false;
              routeFrame = { frameId: target.id, sessionId: target.sessionId };
            } else {
              const { frameTree } = await this.command('Page.getFrameTree');
              routeFrame = { frameId: frameTree.frame.id };
            }
            const okSel = !condition.selector || await this.selectorMatches(routeFrame, condition);
            const okGone = !condition.selectorGone || await this.selectorGoneMatches(routeFrame, condition.selectorGone, condition.frameId);
            return okSel && okGone;
          });
          if (matched || performance.now() >= deadline) break;
          await this.pauseObservation(version, deadline, watch, signal);
        } while (performance.now() <= deadline);
        const snapshot = await this.observe({ limit, scope, since, frameId });
        return { ok: true, verified: matched, snapshot, elapsedMs: Math.round(performance.now() - started) };
      }
      let matched = false;
      do {
        signal?.throwIfAborted();
        const version = this.signals.version;
        matched = await this.enqueue(async () => {
          if (condition.response && !matchedResp) return false;
          const page = await this.readCurrent(false, true, condition.frameId);
          const route = condition.frameId ? page.framesById.get(condition.frameId) : null;
          const text = condition.frameId ? page.textByFrame.get(condition.frameId) || '' : page.text;
          const okSel = await this.selectorMatches(page, condition);
          const okGone = !condition.selectorGone || await this.selectorGoneMatches(page, condition.selectorGone, condition.frameId);
          return (!condition.frameId || Boolean(route)) && downloads.matched &&
            (!condition.url || (route?.url || page.url).includes(condition.url)) &&
            (!condition.text || text.toLowerCase().includes(condition.text)) &&
            (!condition.textGone || !text.toLowerCase().includes(condition.textGone)) &&
            okSel && okGone;
        });
        if (matched || performance.now() >= deadline) break;
        await this.pauseObservation(version, deadline, watch, signal);
      } while (performance.now() <= deadline);
      return {
        ok: true,
        verified: matched,
        ...(matchedResp ? { response: matchedResp } : {}),
        ...(downloads.current ? { download: downloads.current } : {}),
        snapshot: await this.observe({ limit, scope, since, frameId }),
        elapsedMs: Math.round(performance.now() - started),
      };
    } finally {
      downloads.close();
      if (respListener) this.mutationListeners.delete(respListener);
      if (respAcquired) await this.contents.releaseNetworkDomain().catch(() => {});
    }
  }

  async resolveCaptureRegion(options) {
    await this.signals.start();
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
    const documentRect = options.fullPage && (await this.command('Page.getLayoutMetrics')).cssContentSize;
    let target, quad;
    let rect = options.fullPage ? documentRect : options.rect || bounds;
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
    if (!options.fullPage) {
      const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
      rect = { x, y, width: Math.min(bounds.width, rect.x + rect.width) - x,
        height: Math.min(bounds.height, rect.y + rect.height) - y };
      if (!(rect.width > 0 && rect.height > 0)) throw contextError('unavailable', 'The requested region is outside the viewport.');
    }
    const viewportFields = ['pageX', 'pageY', 'clientWidth', 'clientHeight', 'scale', 'offsetX', 'offsetY', 'zoom'];
    const transform = { scale: viewport.scale, offsetX: viewport.offsetX, offsetY: viewport.offsetY, zoom: viewport.zoom };
    const childFrames = [];
    if (options.annotate === true && !options.fullPage && current.frameOffsets?.size > 1) {
      for (const [fid, fOff] of current.frameOffsets.entries()) {
        if (fid === current.frameId) continue;
        const fMeta = current.framesById?.get(fid);
        if (!fMeta || String(fMeta.url || '').startsWith('chrome-extension://')) continue;
        if (fOff.clipRight <= fOff.clipLeft || fOff.clipBottom <= fOff.clipTop) continue;
        childFrames.push({
          frameId: fid,
          sessionId: fMeta.sessionId,
          ...fOff,
        });
      }
      childFrames.sort((a, b) => (a.offsetY - b.offsetY) || (a.offsetX - b.offsetX));
    }
    return { title: current.title, url: current.url, revision: current.revision, rect, viewport: { ...bounds, ...transform }, scroll,
      ...(childFrames.length ? { childFrames } : {}),
      verify: async () => {
        await this.checkTargetDocument({ document: current.key });
        const metrics = await this.command('Page.getLayoutMetrics');
        const refreshed = metrics.cssVisualViewport || metrics.cssLayoutViewport;
        if (!refreshed) {
          throw contextError('stale_ref', 'The viewport changed during capture.');
        }
        if (options.fullPage) {
          // captureBeyondViewport temporarily toggles the ~15px OS scrollbar on tall pages (#F12):
          // verify zoom/scale and document dimensions (within scrollbar tolerance) without false stale_ref.
          if (refreshed.scale !== viewport.scale || refreshed.zoom !== viewport.zoom ||
              Math.abs((refreshed.clientWidth || 0) - (viewport.clientWidth || 0)) > 20 ||
              Math.abs((refreshed.clientHeight || 0) - (viewport.clientHeight || 0)) > 20) {
            throw contextError('stale_ref', 'The viewport changed during capture.');
          }
          if (Math.abs((metrics.cssContentSize?.width || 0) - (documentRect?.width || 0)) > 20 ||
              Math.abs((metrics.cssContentSize?.height || 0) - (documentRect?.height || 0)) > 20) {
            throw contextError('stale_ref', 'The document size changed during capture.');
          }
        } else if (viewportFields.some(field => refreshed[field] !== viewport[field])) {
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

  async setViewport(options) {
    if (!validViewportOptions(options)) throw contextError('invalid_viewport', 'Use a bounded width and height or reset the viewport.');
    return this.enqueue(async () => {
      const { reset, width, height } = options;
      const getTargetWindow = async () => {
        const targetId = this.contents?.targetId;
        if (targetId) {
          const byId = await this.command('Browser.getWindowForTarget', { targetId }).catch(() => null);
          if (byId?.windowId) return byId;
        }
        return this.command('Browser.getWindowForTarget').catch(() => null);
      };
      if (reset) {
        await this.command('Emulation.clearDeviceMetricsOverride');
        await this.command('Emulation.resetPageScaleFactor').catch(() => {});
        await this.command('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }).catch(() => {});
        // Only restore saved native OS window bounds if they actually drifted; never mutate untouched high-DPI bounds (#R1).
        if (this._nativeWindowBounds?.windowId && this._nativeWindowBounds.bounds?.windowState === 'normal') {
          try {
            const curWin = await getTargetWindow();
            const saved = this._nativeWindowBounds.bounds;
            if (curWin?.windowId === this._nativeWindowBounds.windowId && curWin.bounds?.windowState === 'normal' &&
                (Math.abs((curWin.bounds.width || 0) - saved.width) > 2 || Math.abs((curWin.bounds.height || 0) - saved.height) > 2)) {
              await this.command('Browser.setWindowBounds', {
                windowId: curWin.windowId,
                bounds: {
                  ...(Number.isFinite(saved.left) ? { left: saved.left } : {}),
                  ...(Number.isFinite(saved.top) ? { top: saved.top } : {}),
                  width: saved.width,
                  height: saved.height,
                },
              });
            }
          } catch {}
        }
      } else {
        if (!this._overriddenViewport) {
          const [pre, preWin] = await Promise.all([
            this.command('Page.getLayoutMetrics').catch(() => null),
            getTargetWindow(),
          ]);
          const preVp = pre?.cssVisualViewport || pre?.cssLayoutViewport;
          if (preVp?.clientWidth > 0 && preVp?.clientHeight > 0) {
            this._nativeViewport = { width: preVp.clientWidth, height: preVp.clientHeight, scale: preVp.scale ?? 1 };
          }
          if (preWin?.windowId && preWin.bounds?.width > 0 && preWin.bounds?.height > 0) {
            this._nativeWindowBounds = { windowId: preWin.windowId, bounds: { ...preWin.bounds } };
          }
        }
        await this.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
        this._overriddenViewport = { width, height };
      }
      this.viewportGeneration = (this.viewportGeneration || 0) + 1;
      this.currentRevision = null;
      this.cache.clear();
      this.focusedFinds.clear();
      this.visualCaptures.clear();
      this.revisionFrames.clear();
      this.recentRevisions.clear();
      this.signals.changed();

      const waitLayoutFrame = () => this.command('Runtime.evaluate', {
        expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
        awaitPromise: true,
        returnByValue: true,
      }).catch(() => null);

      let metrics = await this.command('Page.getLayoutMetrics');
      let layoutVp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
      if (reset) {
        const expectedNative = this._nativeViewport;
        const overridden = this._overriddenViewport;
        await waitLayoutFrame();
        metrics = await this.command('Page.getLayoutMetrics').catch(() => metrics);
        layoutVp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};

        const isSettled = vp => {
          const w = vp?.clientWidth || 0;
          const h = vp?.clientHeight || 0;
          const sc = vp?.scale ?? 1;
          const stillOverridden = overridden && Math.abs(h - overridden.height) <= 2 && Math.abs(w - overridden.width) <= 24;
          const matchesNative = !expectedNative || (Math.abs(h - expectedNative.height) <= 16 && Math.abs(w - expectedNative.width) <= 24);
          return !stillOverridden && matchesNative && Math.abs(sc - 1) <= 0.02 && w > 0 && h > 0;
        };

        const pollSettled = async (ms) => {
          const until = Date.now() + ms;
          while (!isSettled(layoutVp) && Date.now() < until) {
            await delay(35);
            metrics = await this.command('Page.getLayoutMetrics').catch(() => metrics);
            layoutVp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
          }
        };

        await pollSettled(350);

        // Chromium 158 bug (#R1): an earlier Page.captureScreenshot({ clip: { scale < 1 } }) can poison
        // RenderWidgetHostView's restored surface size (e.g. 640x399 or 753x384) after clearDeviceMetricsOverride.
        // Force a real native WM_SIZE / compositor resize back to exact saved native bounds without DPR scaling.
        if (expectedNative && !isSettled(layoutVp)) {
          try {
            const win = await getTargetWindow();
            const saved = this._nativeWindowBounds?.bounds;
            if (win?.windowId && win.bounds?.width > 0 && win.bounds?.height > 0) {
              if (win.bounds.windowState === 'normal') {
                const baseW = (saved?.windowState === 'normal' && saved.width > 0) ? saved.width : win.bounds.width;
                const baseH = (saved?.windowState === 'normal' && saved.height > 0) ? saved.height : win.bounds.height;
                await this.command('Browser.setWindowBounds', {
                  windowId: win.windowId,
                  bounds: { width: baseW + 1, height: baseH },
                });
                await delay(80);
                await this.command('Browser.setWindowBounds', {
                  windowId: win.windowId,
                  bounds: {
                    ...(Number.isFinite(saved?.left) ? { left: saved.left } : {}),
                    ...(Number.isFinite(saved?.top) ? { top: saved.top } : {}),
                    width: baseW,
                    height: baseH,
                  },
                });
                await delay(80);
                await waitLayoutFrame();
                metrics = await this.command('Page.getLayoutMetrics').catch(() => metrics);
                layoutVp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
                await pollSettled(400);
              } else if (win.bounds.windowState === 'maximized') {
                await this.command('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
                await delay(80);
                await this.command('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'maximized' } });
                await delay(100);
                await waitLayoutFrame();
                metrics = await this.command('Page.getLayoutMetrics').catch(() => metrics);
                layoutVp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
                await pollSettled(400);
              }
            }
          } catch {}
        }

        // Secondary fallback if Browser.setWindowBounds is unavailable in the host environment.
        if (expectedNative && !isSettled(layoutVp)) {
          await this.command('Emulation.setDeviceMetricsOverride', {
            width: Math.round(expectedNative.width),
            height: Math.round(expectedNative.height),
            deviceScaleFactor: 0,
            mobile: false,
          }).catch(() => {});
          await delay(50);
          await this.command('Emulation.clearDeviceMetricsOverride').catch(() => {});
          await this.command('Emulation.resetPageScaleFactor').catch(() => {});
          await this.command('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }).catch(() => {});
          await waitLayoutFrame();
          metrics = await this.command('Page.getLayoutMetrics').catch(() => metrics);
          layoutVp = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
          await pollSettled(400);
        }
        this._nativeViewport = null;
        this._nativeWindowBounds = null;
        this._overriddenViewport = null;
      }
      return {
        ok: true,
        viewport: {
          width: Number.isFinite(layoutVp.clientWidth) ? Math.round(layoutVp.clientWidth) : layoutVp.clientWidth,
          height: Number.isFinite(layoutVp.clientHeight) ? Math.round(layoutVp.clientHeight) : layoutVp.clientHeight,
          overridden: !reset,
        },
        ...(reset ? {} : { requested: { width, height } }),
      };
    });
  }

  rememberVisualCapture(capture) {
    const id = randomUUID();
    if (this.visualCaptures.size >= 12) this.visualCaptures.delete(this.visualCaptures.keys().next().value);
    this.visualCaptures.set(id, { ...capture, version: this.signals.visualVersion });
    return id;
  }

  async visualPoints(options, revision) {
    const capture = this.visualCaptures.get(options.captureId);
    if (!capture || capture.revision !== revision || capture.version !== this.signals.visualVersion ||
        (options.revision !== undefined && options.revision !== revision)) {
      throw contextError('stale_ref', 'Take a fresh screenshot of the current viewport before using coordinates.');
    }
    const { rect, width, height } = capture;
    const translate = ({ x, y }) => {
      if (x >= width || y >= height) throw contextError('invalid_target', 'The point is outside the captured image.');
      return { x: rect.x + (x + 0.5) * rect.width / width, y: rect.y + (y + 0.5) * rect.height / height };
    };
    const points = [translate(options.point)];
    if (options.to) points.push(translate(options.to));
    await capture.verify?.();
    if (capture.version !== this.signals.visualVersion) throw contextError('stale_ref', 'The page changed after the screenshot.');
    return points;
  }

  async visualRoute(point, page) {
    let sessionId;
    for (let depth = 0; depth < 12; depth += 1) {
      const frameId = this.frameSessions.sessions.get(sessionId)?.rootFrameId || page.frameId;
      const route = { frameId, sessionId, point };
      const children = [...this.frameSessions.sessions.values()].filter(child => child.parentSessionId === sessionId);
      if (!children.length) return route;
      // Resilient hit-test (#B2): if an extension overlay / unresolvable Shadow DOM node causes DOM.getNodeForLocation
      // to throw, fall back cleanly to dispatching physical CDP pointer events at the current route.
      let hit;
      try {
        hit = await this.command('DOM.getNodeForLocation', { x: Math.floor(point.x), y: Math.floor(point.y) }, sessionId);
      } catch {
        return route;
      }
      if (!hit) return route;
      const owner = hit.backendNodeId && await this.command('DOM.describeNode',
        { backendNodeId: hit.backendNodeId, depth: 0 }, sessionId).catch(() => null);
      const child = children.find(item => item.rootFrameId === (owner?.node?.frameId || hit.frameId));
      if (!child) return route;
      let backendNodeId, model, size;
      try {
        ({ backendNodeId } = await this.command('DOM.getFrameOwner', { frameId: child.rootFrameId }, sessionId));
        [{ model }, size] = await Promise.all([this.command('DOM.getBoxModel', { backendNodeId }, sessionId),
          this.pageEval(child.rootFrameId, frameWindowSize, [], child.sessionId)]);
      } catch {
        return route;
      }
      const [x0, y0, x1, y1, x2, y2, x3, y3] = model.content;
      if (!model.content.every(Number.isFinite) || !size?.width || !size?.height || x1 <= x0 || y3 <= y0 ||
          Math.abs(y1 - y0) > 1 || Math.abs(x3 - x0) > 1 || Math.abs(x2 - x1) > 1 || Math.abs(y2 - y3) > 1 ||
          point.x < x0 || point.x >= x1 || point.y < y0 || point.y >= y3) {
        throw contextError('frame_geometry_unavailable', 'The screenshot point cannot be mapped into this frame.');
      }
      const frame = page.framesById.get(child.rootFrameId);
      if (!frame) throw contextError('frame_unavailable', 'The screenshot frame is no longer available.');
      await this.checkTargetDocument({ document: documentKey(frame), sessionId: child.sessionId });
      point = { x: (point.x - x0) * size.width / (x1 - x0), y: (point.y - y0) * size.height / (y3 - y0) };
      sessionId = child.sessionId;
    }
    throw contextError('frame_unavailable', 'The screenshot frame nesting exceeds the input limit.');
  }

  async preview() {
    return this.enqueue(async () => {
      try {
        const image = await this.contents.capturePage({ x: 0, y: 0, width: 0, height: 0 }, { stayHidden: true })
          .catch(() => null);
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
      try {
        if (result.exceptionDetails) throw contextError('stale_ref', 'The browser could not inspect the element safely.');
        return result.result?.value;
      } finally {
        await this.releaseRuntimeObjects(sessionId, result.result, result.exceptionDetails?.exception);
      }
    };
    try {
      return await run(call, objectId);
    } finally {
      await this.releaseRuntimeObjects(sessionId, resolved.object);
    }
  }

  async checkTargetDocument(target) {
    const { sessionId } = target;
    const sessions = this.frameSessions.sessions;
    if (sessionId && !sessions.has(sessionId)) {
      throw contextError('stale_ref', 'The frame disconnected. Read the page again.');
    }
    // Only CDP can establish which renderer session currently owns a subframe.
    const value = await this.command('Page.getFrameTree', {}, sessionId).catch(error => {
      if (!sessionId) throw error;
      throw contextError('stale_ref', 'The frame disconnected. Read the page again.');
    });
    if (sessionId && !sessions.has(sessionId)) {
      throw contextError('stale_ref', 'The frame disconnected. Read the page again.');
    }
    if (!flattenFrames(value.frameTree, sessionId).some(frame => documentKey(frame) === target.document)) {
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
      const [child, owner] = await Promise.all([
        this.pageEval(route.rootFrameId, frameWindowSize, [], sessionId),
        this.command('DOM.getFrameOwner', { frameId: route.rootFrameId }, parent),
      ]);
      const readParentBox = async () => {
        const [parentDimensions, { model }] = await Promise.all([
          this.command('Page.getLayoutMetrics', {}, parent),
          this.command('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, parent),
        ]);
        const parentViewport = viewportFor(parentDimensions, parent);
        const [x0, y0, x1, y1, x2, y2, x3, y3] = model.content;
        if (![x0, y0, x1, y1, x2, y2, x3, y3].every(Number.isFinite) || !child?.width || !child?.height ||
            !parentViewport?.clientWidth || !parentViewport?.clientHeight || x1 <= x0 || y3 <= y0 ||
            Math.abs(y1 - y0) > 1 || Math.abs(x3 - x0) > 1 || Math.abs(x2 - x1) > 1 || Math.abs(y2 - y3) > 1) {
          throw contextError('frame_geometry_unavailable', 'Could not verify the frame embedding geometry.');
        }
        return { parentViewport, x0, y0, x1, y3 };
      };
      if (point.x < 0 || point.y < 0 || point.x >= child.width || point.y >= child.height) {
        throw contextError('not_actionable', 'The control lies outside the frame viewport.');
      }
      const childPoint = point;
      let box = await readParentBox();
      point = { x: Math.floor(box.x0 + childPoint.x * (box.x1 - box.x0) / child.width),
        y: Math.floor(box.y0 + childPoint.y * (box.y3 - box.y0) / child.height) };
      if (point.x < 0 || point.y < 0 || point.x >= box.parentViewport.clientWidth || point.y >= box.parentViewport.clientHeight) {
        // Legacy Chromium (<109) and scrolled embeds do not always scroll ancestor documents when scrolling inside an OOPIF.
        await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, parent).catch(() => {});
        box = await readParentBox();
        point = { x: Math.floor(box.x0 + childPoint.x * (box.x1 - box.x0) / child.width),
          y: Math.floor(box.y0 + childPoint.y * (box.y3 - box.y0) / child.height) };
      }
      if (point.x < 0 || point.y < 0 || point.x >= box.parentViewport.clientWidth || point.y >= box.parentViewport.clientHeight) {
        throw contextError('not_actionable', 'The frame is clipped by its parent viewport.');
      }
      const hit = await this.command('DOM.getNodeForLocation', {
        x: Math.floor(point.x + (box.parentViewport.pageX || 0)),
        y: Math.floor(point.y + (box.parentViewport.pageY || 0)),
      }, parent);
      if (hit.backendNodeId !== owner.backendNodeId) throw coveringElement(hit, parent, 'Another element covers the frame.');
      sessionId = parent;
    }
  }

  async confirmCheckbox(target, expected) {
    const { nodes } = target.checkboxCaption ? await this.readFrameAX({
      id: target.frameId, rootFrameId: target.rootFrameId, sessionId: target.sessionId,
    }, false) : await this.command('Accessibility.getPartialAXTree', {
      backendNodeId: target.backendId, fetchRelatives: false,
    }, target.sessionId);
    const node = nodes?.find(node => !node.ignored && node.backendDOMNodeId === target.backendId);
    const checked = node?.properties?.find(property => property.name === 'checked')?.value?.value;
    const disabled = node?.properties?.some(property => ['disabled', 'readonly'].includes(property.name) && property.value?.value === true);
    const nodeRole = node?.role?.value?.toLowerCase();
    if (!['checkbox', 'switch'].includes(nodeRole) || labelKey(node.name?.value) !== labelKey(target.accessibleName) ||
        checkboxState(checked) !== expected || disabled) {
      throw contextError('state_changed', 'The toggle control changed before its state could be confirmed. Read it again.');
    }
    if (target.checkboxCaption) {
      const caption = checkboxCaption(node, new Map(nodes.map(item => [item.nodeId, item])));
      if (caption?.backendId !== target.checkboxCaption.backendId || labelKey(caption?.text) !== labelKey(target.checkboxCaption.text)) {
        throw contextError('stale_ref', 'The checkbox label changed. Read the intended item before acting.');
      }
    }
    await this.checkTargetDocument(target);
  }

  async confirmCard(target) {
    const { card, sessionId } = target;
    const read = backendNodeId => this.command('Accessibility.getPartialAXTree', { backendNodeId }, sessionId)
      .then(response => response.nodes).catch(() => []);
    const [controls, labels] = await Promise.all([read(target.backendId), read(card.labelId)]);
    const control = controls.find(node => node.backendDOMNodeId === target.backendId && !node.ignored);
    const label = labels.find(node => node.backendDOMNodeId === card.labelId && !node.ignored);
    const belongsToCard = (node, nodes) => {
      const byId = new Map(nodes.map(item => [item.nodeId, item]));
      for (let depth = 0; node && depth < 32; depth += 1) {
        if (node.backendDOMNodeId === card.containerId) return true;
        if (node.role?.value === 'article') return false;
        node = byId.get(node.parentId);
      }
      return false;
    };
    if (labelKey(control?.name?.value) !== labelKey(target.accessibleName) || labelKey(label?.name?.value) !== labelKey(card.name) ||
        !belongsToCard(control, controls) || !belongsToCard(label, labels)) {
      throw contextError('stale_ref', 'The control’s card or title changed. Read the intended card before acting.');
    }
  }

  async click(target, nativeInput, priorChecked, liveCheck, hover = false, pointerType = 'click', beforeDispatch, modifiers = 0, onScroll) {
    return this.withNode(target, async (call, objectId) => {
      const { sessionId } = target;
      await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendId }, sessionId);
      onScroll?.();
      const point = await call(inspectClickTarget);
      if (!point) throw contextError('not_actionable', 'The control is disabled, obscured, or outside the viewport.');
      const sampleList = Array.isArray(point.candidates) && point.candidates.length ? point.candidates : [point];
      const firstRouted = await this.routedPoint(target, sampleList[0]);
      if (sessionId) await this.checkFrameEmbedding(sessionId, firstRouted);
      if (!nativeInput && !point.covered) {
        await this.checkTargetDocument(target);
        if (!(await call(inspectClickTarget, [true], true))) {
          throw contextError('not_actionable', 'The control is disabled, obscured, or outside the viewport.');
        }
        return false;
      }
      const metrics = await this.command('Page.getLayoutMetrics', {}, sessionId);
      const viewport = viewportFor(metrics, sessionId);

      // Multi-point CDP hit-test (#B12): if center is clipped by a floating badge/extension icon,
      // automatically probe interior offsets before failing with not_actionable.
      let chosenPoint = null;
      let firstCoveringError = null;
      for (let i = 0; i < sampleList.length; i += 1) {
        const candidate = i === 0 ? firstRouted : await this.routedPoint(target, sampleList[i]).catch(() => null);
        if (!candidate) continue;
        const hitPoint = { x: Math.floor(candidate.x + (viewport?.pageX || 0)), y: Math.floor(candidate.y + (viewport?.pageY || 0)) };
        let hit;
        try {
          hit = await this.command('DOM.getNodeForLocation', hitPoint, sessionId);
        } catch (hitErr) {
          if (!sessionId || !/no node found/i.test(String(hitErr?.message || ''))) {
            if (!firstCoveringError) firstCoveringError = hitErr;
            continue;
          }
          const childScroll = await this.pageEval(target.rootFrameId, () => ({
            x: window.scrollX || 0, y: window.scrollY || 0,
          }), [], sessionId).catch(() => ({ x: 0, y: 0 }));
          hit = await this.command('DOM.getNodeForLocation', {
            x: Math.floor(candidate.x + (childScroll?.x || 0)),
            y: Math.floor(candidate.y + (childScroll?.y || 0)),
          }, sessionId).catch(() => null);
        }
        if (!hit?.backendNodeId) {
          if (!firstCoveringError) firstCoveringError = contextError('not_actionable', 'The click target could not be confirmed.');
          continue;
        }
        if (hit.frameId !== target.frameId) {
          if (!firstCoveringError) firstCoveringError = coveringElement(hit, sessionId, 'A different frame covers the control.');
          continue;
        }
        if (hit.backendNodeId === target.backendId) {
          chosenPoint = candidate;
          break;
        }
        const { object } = await this.command('DOM.resolveNode', { backendNodeId: hit.backendNodeId }, sessionId).catch(() => ({}));
        if (!object?.objectId) {
          if (!firstCoveringError) firstCoveringError = coveringElement(hit, sessionId, 'Another element covers the control.');
          continue;
        }
        let checked;
        try {
          checked = await this.command('Runtime.callFunctionOn', {
            objectId, functionDeclaration: inspectClickTarget.toString(),
            arguments: [{ value: false }, { objectId: object.objectId }], returnByValue: true,
          }, sessionId);
          if (checked.result?.value === true) {
            chosenPoint = candidate;
            break;
          }
          if (!firstCoveringError) firstCoveringError = coveringElement(hit, sessionId, 'Another element covers the control.');
        } finally {
          await this.releaseRuntimeObjects(sessionId, object, checked?.result, checked?.exceptionDetails?.exception);
        }
      }
      if (!chosenPoint && !hover && firstCoveringError?.hit?.backendNodeId) {
        // #R8 & #H3: Auto-dodge small fixed floating widgets (vertical) AND sticky/frozen table columns (horizontal, e.g. Meta Ads Manager).
        let coverInfo = null;
        try {
          const hitObj = await this.command('DOM.resolveNode', { backendNodeId: firstCoveringError.hit.backendNodeId }, sessionId).catch(() => null);
          if (hitObj?.object?.objectId) {
            try {
              const checkRes = await this.command('Runtime.callFunctionOn', {
                objectId: hitObj.object.objectId,
                functionDeclaration: `function () {
                  const vw = window.innerWidth || 1, vh = window.innerHeight || 1;
                  let cur = this;
                  for (let d = 0; cur && d < 16; d++) {
                    if (cur.nodeType === 1) {
                      const st = getComputedStyle(cur);
                      if (st.position === 'fixed' || st.position === 'sticky') {
                        const r = cur.getBoundingClientRect();
                        const smallFixed = r.width > 0 && r.height > 0 && (r.width * r.height) < (vw * vh * 0.08);
                        if (st.position === 'sticky') {
                          // Find the enclosing horizontal scroll container so narrow/dual-sticky tables classify left vs right accurately (#DB3).
                          let sc = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
                          let scRect = { left: 0, right: vw, width: vw };
                          for (let sd = 0; sc && sd < 16; sd++) {
                            if (sc.nodeType === 1) {
                              const scSt = getComputedStyle(sc);
                              if (sc.scrollWidth > sc.clientWidth + 1 && !['hidden', 'visible', 'clip'].includes(scSt.overflowX)) {
                                scRect = sc.getBoundingClientRect();
                                break;
                              }
                            }
                            sc = sc.assignedSlot || sc.parentElement || sc.getRootNode?.()?.host || null;
                          }
                          const isEdgeSticky = r.width > 0 && r.width < Math.max(vw, scRect.width) * 0.7;
                          let stickyEdge = null;
                          if (isEdgeSticky) {
                            const hasRight = st.right !== 'auto' && st.right !== '';
                            const hasLeft = st.left !== 'auto' && st.left !== '';
                            if (hasRight && !hasLeft) stickyEdge = 'right';
                            else if (hasLeft && !hasRight) stickyEdge = 'left';
                            else stickyEdge = (r.left - scRect.left) <= (scRect.right - r.right) ? 'left' : 'right';
                          }
                          return { smallFixed, stickyEdge, coverWidth: Math.round(r.width) };
                        }
                        return { smallFixed, stickyEdge: null, coverWidth: Math.round(r.width) };
                      }
                    }
                    cur = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
                  }
                  return null;
                }`,
                returnByValue: true,
              }, sessionId);
              coverInfo = checkRes?.result?.value || null;
            } finally {
              await this.releaseRuntimeObjects(sessionId, hitObj.object);
            }
          }
        } catch {}

        const retryHitAfterScroll = async () => {
          const retryPoint = await call(inspectClickTarget).catch(() => null);
          if (!retryPoint) return false;
          const retrySamples = Array.isArray(retryPoint.candidates) && retryPoint.candidates.length ? retryPoint.candidates : [retryPoint];
          const retryMetrics = await this.command('Page.getLayoutMetrics', {}, sessionId).catch(() => metrics);
          const retryVp = viewportFor(retryMetrics, sessionId);
          for (const s of retrySamples) {
            const cand = await this.routedPoint(target, s).catch(() => null);
            if (!cand) continue;
            const hit = await this.command('DOM.getNodeForLocation', {
              x: Math.floor(cand.x + (retryVp?.pageX || 0)),
              y: Math.floor(cand.y + (retryVp?.pageY || 0)),
            }, sessionId).catch(() => null);
            if (!hit?.backendNodeId || hit.frameId !== target.frameId) continue;
            if (hit.backendNodeId === target.backendId) { chosenPoint = cand; return true; }
            const { object } = await this.command('DOM.resolveNode', { backendNodeId: hit.backendNodeId }, sessionId).catch(() => ({}));
            if (!object?.objectId) continue;
            let checked;
            try {
              checked = await this.command('Runtime.callFunctionOn', {
                objectId, functionDeclaration: inspectClickTarget.toString(),
                arguments: [{ value: false }, { objectId: object.objectId }], returnByValue: true,
              }, sessionId);
              if (checked.result?.value === true) { chosenPoint = cand; return true; }
            } finally {
              await this.releaseRuntimeObjects(sessionId, object, checked?.result, checked?.exceptionDetails?.exception);
            }
          }
          return false;
        };

        if (coverInfo?.stickyEdge) {
          // Step 1: Center target horizontally inside its scroll container first so narrow dual-sticky gaps
          // (left sticky + right sticky) are never overshot by a blind fixed delta (#DB3).
          const centered = await call(function centerTargetHorizontally() {
            let cur = this.assignedSlot || this.parentElement || this.getRootNode?.()?.host || null;
            for (let d = 0; cur && d < 24; d++) {
              if (cur.nodeType === 1) {
                const st = getComputedStyle(cur);
                if (cur.scrollWidth > cur.clientWidth + 1 && !['hidden', 'visible', 'clip'].includes(st.overflowX)) {
                  const scRect = cur.getBoundingClientRect();
                  const tRect = this.getBoundingClientRect();
                  const dx = Math.round((tRect.left + tRect.width / 2) - (scRect.left + scRect.width / 2));
                  if (Math.abs(dx) < 2) return false;
                  const beforeX = cur.scrollLeft;
                  try { cur.scrollBy({ left: dx, behavior: 'instant' }); } catch { cur.scrollLeft = beforeX + dx; }
                  if (cur.scrollLeft === beforeX) cur.scrollLeft = beforeX + dx;
                  return cur.scrollLeft !== beforeX;
                }
              }
              cur = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
            }
            return false;
          }).catch(() => false);
          if (centered) {
            onScroll?.();
            await delay(40);
            await retryHitAfterScroll();
          }
          if (!chosenPoint) {
            const step = Math.max(72, (coverInfo.coverWidth || 120) + 24);
            const deltas = coverInfo.stickyEdge === 'left'
              ? [-step, -step * 2, step, step * 2]
              : [step, step * 2, -step, -step * 2];
            for (const deltaX of deltas) {
              const scrolled = await call(function scrollHorizontalAncestor(dx) {
                let cur = this.assignedSlot || this.parentElement || this.getRootNode?.()?.host || null;
                for (let d = 0; cur && d < 24; d++) {
                  if (cur.nodeType === 1) {
                    const st = getComputedStyle(cur);
                    if (cur.scrollWidth > cur.clientWidth + 1 && !['hidden', 'visible', 'clip'].includes(st.overflowX)) {
                      const beforeX = cur.scrollLeft;
                      try { cur.scrollBy({ left: dx, behavior: 'instant' }); } catch { cur.scrollLeft = beforeX + dx; }
                      if (cur.scrollLeft === beforeX) cur.scrollLeft = beforeX + dx;
                      return cur.scrollLeft !== beforeX;
                    }
                  }
                  cur = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
                }
                return false;
              }, [deltaX]).catch(() => false);
              if (!scrolled) continue;
              onScroll?.();
              await delay(40);
              if (await retryHitAfterScroll()) break;
            }
          }
        }

        if (!chosenPoint && coverInfo?.smallFixed) {
          for (const deltaY of [120, -240, 360]) {
            await this.pageEval(target.frameId || target.rootFrameId, scrollPage, [0, deltaY], sessionId).catch(() => {});
            onScroll?.();
            await delay(40);
            if (await retryHitAfterScroll()) break;
          }
        }
      }
      if (!chosenPoint) {
        throw firstCoveringError || contextError('not_actionable', 'The click target could not be confirmed.');
      }
      const { x, y } = chosenPoint;
      if (!nativeInput) throw contextError('not_actionable', 'The control is obscured or outside the viewport.');
      const confirm = priorChecked === undefined ? this.checkTargetDocument(target) : this.confirmCheckbox(target, priorChecked);
      if (target.card) await Promise.all([confirm, this.confirmCard(target)]);
      else await confirm;
      if (liveCheck) {
        const row = await call(readLiveRow);
        if (rowIdentity(row) !== liveCheck.identity) throw contextError('stale_ref', 'The row now belongs to another record. Read it before clicking.');
        if (liveCheck.expected) {
          const current = stateField(row, liveCheck.field);
          if (!current || normalized(current.value) !== normalized(liveCheck.previous)) {
            if (current && normalized(current.value) === normalized(liveCheck.expected)) return { alreadySatisfied: true, row, text: current.value };
            throw contextError('state_changed', 'The target field changed before the click. Read its current value.');
          }
        }
      }
      await beforeDispatch?.();
      await sendPointer((method, params) => this.command(method, params, sessionId), hover ? 'hover' : pointerType, { x, y },
        { modifiers, beforeRepeat: () => this.checkTargetDocument(target) });
      return hover;
    });
  }

  async activeEditor() {
    const { frames } = await this.frameSessions.read();
    let frame = frames[0];
    for (let depth = 0; frame && depth < 24; depth += 1) {
      const { id: frameId, sessionId } = frame;
      const { executionContextId } = await this.command('Page.createIsolatedWorld', { frameId, worldName: 'TaskMaster.read' }, sessionId);
      const evaluated = await this.command('Runtime.evaluate', {
        contextId: executionContextId, expression: `(${activeNode.toString()})()`, returnByValue: false
      }, sessionId);
      const objectId = evaluated.result?.objectId;
      if (!objectId) return undefined;
      try {
        const { node } = await this.command('DOM.describeNode', { objectId, depth: 0 }, sessionId);
        if (['IFRAME', 'FRAME'].includes(node.nodeName)) {
          const descendant = frames.find(item => item.id === node.frameId);
          if (descendant) {
            frame = descendant;
          } else {
            const children = frames.filter(item => item.parentId === frameId);
            const owners = await Promise.all(children.map(child =>
              this.command('DOM.getFrameOwner', { frameId: child.id }, sessionId).catch(() => null)));
            frame = children[owners.findIndex(owner => owner?.backendNodeId === node.backendDOMNodeId)];
          }
          continue;
        }
        const target = { document: documentKey(frame), frameId, sessionId, backendId: node.backendNodeId };
        return await this.withNode(target, call => call(editorState, [false])) ? target : undefined;
      } finally {
        await this.releaseRuntimeObjects(sessionId, evaluated.result);
      }
    }
  }

  async rememberFocus() {
    const active = await this.activeEditor();
    this.focusAnchor = active && { ...active, focusId: randomUUID() };
    return active && { focusId: this.focusAnchor.focusId, frameId: active.frameId };
  }

  async editFocus(options, onDispatch, signal) {
    const target = this.focusAnchor;
    if (!target || target.focusId !== options.focusId) {
      throw contextError('stale_focus', 'Read the current editing focus before sending input.');
    }
    const image = options.type === 'pasteImage' ? await imageFile(options.imagePath) : undefined;
    const active = await this.activeEditor();
    if (!active || active.document !== target.document || active.backendId !== target.backendId ||
        active.sessionId !== target.sessionId) throw contextError('stale_focus', 'Editing focus moved before input.');
    return this.withNode(target, async call => {
      await this.checkTargetDocument(target);
      const before = await call(editorState, [!image]);
      if (!before) throw contextError('stale_focus', 'The focused editor is no longer available.');
      signal?.throwIfAborted();
      onDispatch();
      if (image) {
        await call(selectedImage, [image.name, image.mime, image.encoded], true);
        return false;
      }
      if (before.protected) {
        await this.command('Input.insertText', { text: options.text }, target.sessionId);
        const after = await call(editorState, [true]).catch(() => null);
        const replaced = Number.isInteger(before.start) && Number.isInteger(before.end) ? Math.max(0, before.end - before.start) : 0;
        return Boolean(after?.protected && Number.isInteger(before.length) && after.length === before.length - replaced + options.text.length);
      }
      const { start, end, value } = before;
      await this.command('Input.insertText', { text: options.text }, target.sessionId);
      if (!Number.isInteger(start) || !Number.isInteger(end) || value.length >= 80000) return false;
      const after = await call(editorState, [true]).catch(() => null);
      return after?.value === value.slice(0, start) + options.text + value.slice(end);
    });
  }

  async press(target, key, onInput) {
    const { commands, ...input } = keyInput(key);
    const send = async sessionId => {
      onInput?.();
      await this.command('Input.dispatchKeyEvent', { ...input, type: 'keyDown', ...(key === 'Enter' ? { text: '\r' } : {}),
        ...(commands && { commands }) }, sessionId);
      await this.command('Input.dispatchKeyEvent', { ...input, type: 'keyUp' }, sessionId);
    };
    if (target.backendId === undefined) {
      await this.checkTargetDocument(target);
      await send(target.sessionId);
      return true;
    }
    return this.withNode(target, async call => {
      if (!await call(hasKeyFocus, [true])) throw contextError('not_actionable', 'Keyboard focus could not be placed on the intended control.');
      await this.checkTargetDocument(target);
      if (!await call(hasKeyFocus, [false])) throw contextError('not_actionable', 'Keyboard focus moved before the key was sent.');
      await send(target.sessionId);
      return true;
    });
  }

  async selectOption(target, option, onDispatch) {
    return this.withNode(target, async call => {
      const selected = await call(selectNativeOption, [option, false]);
      if (selected) {
        await this.checkTargetDocument(target);
        if (selected.selected) return selected;
        onDispatch?.();
        const changed = await call(selectNativeOption, [option, true]);
        if (!changed) throw contextError('not_actionable', 'The selected option changed before it could be applied.');
        return changed;
      }
      // Fallback for ARIA listbox / combobox controls with role="option" (#B11, #F5, #DB-P2-1).
      let ariaScope = 'owned-or-expanded';
      let ariaPre = await call(selectAriaOption, [option, false, ariaScope]);
      let markedPrePortals = false;
      try {
        if (ariaPre?.needsExpand) {
          await call(function snapshotExistingPortals() {
            const sym = Symbol.for('__tm_pre_portals__');
            const set = new Set();
            const portals = this.ownerDocument.querySelectorAll(
              '[role="listbox"],[role="menu"],.pane [role="listbox"],.pane [role="menu"],.pane ul,material-select-dropdown-item,.dropdown-menu,[class*="dropdown"] ul,[class*="select-menu"],[class*="popover"] ul'
            );
            for (const p of portals) {
              if (p.isConnected && !p.closest('[hidden],[inert],[aria-hidden="true"]')) {
                const r = p.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) set.add(p);
              }
            }
            window[sym] = set;
            return true;
          }).catch(() => {});
          markedPrePortals = true;
          await call(function expandCombobox() { this.click(); return true; }, [], true);
          await delay(140);
          ariaScope = 'new-portals-only';
          ariaPre = await call(selectAriaOption, [option, false, ariaScope]);
        }
        if (!ariaPre || ariaPre.needsExpand) {
          throw contextError('not_actionable', 'Select one explicit enabled option in a native select or ARIA listbox control.');
        }
        await this.checkTargetDocument(target);
        if (ariaPre.selected) return ariaPre;
        const ariaChanged = await call(selectAriaOption, [option, true, ariaScope], true);
        if (ariaChanged?.clicked) onDispatch?.();
        if (ariaChanged?.selected) return ariaChanged;
        // Lit / React / Vue Shadow DOM listboxes update aria-selected asynchronously on microtask/rAF (#F5).
        if (ariaChanged?.clicked) {
          for (const waitMs of [25, 45, 70, 100, 140, 180]) {
            await delay(waitMs);
            const recheck = await call(selectAriaOption, [option, false, ariaScope]).catch(() => null);
            if (recheck?.selected) {
              return { ...recheck, selected: true, changed: true };
            }
            if (recheck === null) {
              const containerStillOpen = await call(function isListboxStillOpen() {
                if (!this.isConnected) return false;
                if (this.matches?.('[hidden],[inert],[aria-hidden="true"]')) return false;
                const r = this.getBoundingClientRect?.();
                if (!r || r.width === 0 || r.height === 0) return false;
                if (this.getAttribute('aria-expanded') === 'false') return false;
                return true;
              }).catch(() => false);
              if (!containerStillOpen) {
                return { ...ariaChanged, selected: true, changed: true };
              }
            }
          }
          throw contextError('not_actionable', 'The selected ARIA option did not become selected after clicking.');
        }
        throw contextError('not_actionable', 'The selected ARIA option changed before it could be applied.');
      } finally {
        if (markedPrePortals) {
          await call(function clearPrePortals() { delete window[Symbol.for('__tm_pre_portals__')]; return true; }).catch(() => {});
        }
      }
    });
  }

  async readBoundRow(target) {
    if (!target?.record) return null;
    const row = { ...target, backendId: target.record.backendId };
    const result = await this.withNode(row, call => call(readLiveRow)).catch(() => null);
    return typeof result?.label === 'string' && Array.isArray(result.fields) ? result : null;
  }

  async checkActionOutcome(operationId, timeoutMs, expectedText, expectedField) {
    return this.enqueue(async () => {
      const check = this.actionReceipts.get(operationId)?.check;
      if (!check) return { verified: false };
      const { target, identity } = check;
      const expected = expectedText === undefined ? check.expected : expectedText;
      const field = check.field || expectedField;
      const deadline = performance.now() + boundedNumber(timeoutMs, 0, 0, 1000);
      while (this.contents.getURL() === check.url) {
        const wakeVersion = this.signals.version;
        const version = this.signals.versionFor(target.frameId);
        const row = await this.readBoundRow(target);
        if (!row || rowIdentity(row) !== identity) break;
        const after = row.fields.slice(0, 8);
        const matched = !row.hasDialog && exactRowState(row, expected, field);
        if (matched) {
          const current = await this.checkTargetDocument(target).then(() => true, () => false);
          if (!current || this.contents.getURL() !== check.url) break;
          if (version === this.signals.versionFor(target.frameId)) return { verified: true, record: row.label, after,
            evidence: { record: row.label, source: 'target_row', text: matched, ...(field ? { field } : {}) } };
        }
        const remaining = deadline - performance.now();
        if (!expected || row.hasDialog || remaining <= 0) return { verified: false, record: row.label, after };
        await this.signals.wait(wakeVersion, Math.min(160, remaining));
      }
      return { verified: false };
    });
  }

  async waitForBoundRow(target, original, expected, field, url, deadline, signal) {
    const identity = rowIdentity(original);
    do {
      signal?.throwIfAborted();
      const wakeVersion = this.signals.version;
      const version = this.signals.versionFor(target.frameId);
      const row = await this.readBoundRow(target);
      if (!row || row.hasDialog || rowIdentity(row) !== identity || this.contents.getURL() !== url) return null;
      const matched = exactRowState(row, expected, field);
      if (matched) {
        const current = await this.checkTargetDocument(target).then(() => true, () => false);
        if (!current || this.contents.getURL() !== url) return null;
        if (version === this.signals.versionFor(target.frameId)) return { row, matched };
      }
      if (performance.now() >= deadline) return null;
      await this.signals.wait(wakeVersion, Math.min(250, deadline - performance.now()), signal);
    } while (performance.now() <= deadline);
    return null;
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
    const tag = compact(node?.localName, 24);
    const attributes = {};
    const rawAttributes = node?.attributes || [];
    for (let index = 0; index + 1 < rawAttributes.length; index += 2) {
      if (RESOURCE_EVIDENCE_ATTRIBUTES.includes(rawAttributes[index])) attributes[rawAttributes[index]] = rawAttributes[index + 1];
    }
    const frame = current?.framesById.get(frameId);
    const resource = classifyPageResource({ tag, role, name, attributes, adFrameStatus: frame?.parentId ? frame.adFrameStatus : undefined });
    let actions = entry ? dialogActions(current, entry) : [];
    // Blocker close-button auto-hint (#8): for non-dialog overlays (cookie banners, modals without role=dialog), surface visible dismiss controls.
    if (!actions.length && current?.elements?.length) {
      actions = current.elements
        .filter(item => item.frameId === frameId && item.data.inView !== false &&
          ACTIONABLE.has(item.data.role) && item.data.state?.disabled !== true &&
          DISMISS_LABEL.test(item.data.name || ''))
        .slice(0, 4)
        .map(({ data: { ref, role: r, name: n } }) => ({ ref, role: r, name: n }));
    }
    let extraDom = null;
    try {
      const resolved = await this.command('DOM.resolveNode', { backendNodeId }, sessionId).catch(() => null);
      const oid = resolved?.object?.objectId;
      if (oid) {
        try {
          const res = await this.command('Runtime.callFunctionOn', {
            objectId: oid,
            functionDeclaration: `function () {
              const r = this.getBoundingClientRect ? this.getBoundingClientRect() : null;
              const cls = typeof this.className === 'string' ? this.className : (this.getAttribute?.('class') || '');
              const txt = (this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim();
              return {
                id: (this.id || '').slice(0, 64),
                className: cls.replace(/\\s+/g, ' ').trim().slice(0, 120),
                text: txt.slice(0, 80),
                rect: r ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : undefined,
              };
            }`,
            returnByValue: true,
          }, sessionId);
          extraDom = res?.result?.value || null;
        } finally {
          await this.releaseRuntimeObjects(sessionId, resolved.object);
        }
      }
    } catch {}
    return { kind: isDialog ? 'dialog' : 'element', frameId,
      ...(role ? { role } : {}), ...(name ? { name } : {}), ...(tag ? { tag } : {}),
      ...(extraDom?.id ? { id: extraDom.id } : {}),
      ...(extraDom?.className ? { className: extraDom.className } : {}),
      ...(extraDom?.text ? { text: extraDom.text } : {}),
      ...(extraDom?.rect ? { rect: extraDom.rect } : {}),
      ...(resource ? { resource } : {}),
      ...(entry ? { ref: entry.data.ref, revision: current.revision } : {}),
      actions };
  }

  async dropFiles(target, files, onDispatch) {
    const selection = files.map(({ name, bytes }) => ({ name, bytes }));
    await this.checkTargetDocument(target);
    const point = await this.withNode(target, async call => {
      await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendId }, target.sessionId).catch(() => {});
      return call(inspectClickTarget);
    });
    if (!point || point.covered) throw contextError('not_actionable', 'The drop zone is disabled, obscured, or outside the viewport.');
    const routed = await this.routedPoint(target, point);
    const paths = files.map(f => f.path);
    const dragData = { items: [], files: paths, dragOperationsMask: 1 };

    // Attach short-lived probe to verify whether the page actually consumes dragover/drop via preventDefault (#B4).
    const probeKey = `__tmDropProbe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await this.withNode(target, call => call(function installDropProbe(key) {
      const state = { dragOverPrevented: false, dropPrevented: false };
      const onDragOver = e => { if (e.defaultPrevented) state.dragOverPrevented = true; };
      const onDrop = e => { if (e.defaultPrevented) state.dropPrevented = true; };
      const roots = [this, this.getRootNode?.(), document].filter(Boolean);
      const uniqueRoots = [...new Set(roots)];
      for (const r of uniqueRoots) {
        r.addEventListener('dragover', onDragOver, false);
        r.addEventListener('drop', onDrop, false);
      }
      globalThis[key] = {
        readAndClean() {
          for (const r of uniqueRoots) {
            r.removeEventListener('dragover', onDragOver, false);
            r.removeEventListener('drop', onDrop, false);
          }
          delete globalThis[key];
          return state;
        },
      };
      return true;
    }, [probeKey])).catch(() => {});

    onDispatch();
    let probeResult = { dragOverPrevented: false, dropPrevented: false };
    try {
      await this.command('Input.dispatchDragEvent', { type: 'dragEnter', x: routed.x, y: routed.y, data: dragData }, target.sessionId);
      await this.command('Input.dispatchDragEvent', { type: 'dragOver', x: routed.x, y: routed.y, data: dragData }, target.sessionId);
      await this.command('Input.dispatchDragEvent', { type: 'drop', x: routed.x, y: routed.y, data: dragData }, target.sessionId);
      await delay(120);
    } finally {
      const readRes = await this.withNode(target, call => call(function cleanupDropProbe(key) {
        return globalThis[key]?.readAndClean?.() || null;
      }, [probeKey])).catch(async () => {
        const fb = await this.command('Runtime.evaluate', {
          expression: `globalThis[${JSON.stringify(probeKey)}]?.readAndClean?.() || null`,
          returnByValue: true,
        }, target.sessionId).catch(() => null);
        return fb?.result?.value || null;
      });
      if (readRes) probeResult = readRes;
    }
    return {
      count: selection.length,
      files: selection,
      dropped: true,
      handled: Boolean(probeResult.dragOverPrevented || probeResult.dropPrevented),
      dragOverPrevented: Boolean(probeResult.dragOverPrevented),
      dropPrevented: Boolean(probeResult.dropPrevented),
    };
  }

  async upload(target, files, onDispatch, allowHidden = false, context = {}) {
    const selection = files.map(({ name, bytes }) => ({ name, bytes }));
    await this.checkTargetDocument(target);
    return this.withNode(target, async (call, objectId) => {
      // Serialized into the target's renderer by withNode.
      function inspectFileInput(expected, hidden) {
        if (!this.isConnected || this.localName !== 'input' || this.type !== 'file') return null;
        if (!expected) {
          if (this.webkitdirectory || this.matches(':disabled') || this.closest('[aria-disabled="true"],[inert]') ||
              (!hidden && (!this.getClientRects().length || getComputedStyle(this).visibility !== 'visible'))) return null;
          return { multiple: this.multiple };
        }
        const selected = this.files;
        return Boolean(selected && selected.length === expected.length &&
          expected.every(({ name, bytes }, index) => selected[index].name === name && selected[index].size === bytes));
      }
      const input = await call(inspectFileInput, [null, allowHidden]);
      if (!input) throw contextError('invalid_upload_target', 'Choose a visible, enabled native file input.');
      if (files.length > 1 && !input.multiple) {
        throw contextError('upload_single_file', 'This input accepts a single file.');
      }

      // Install capture/bubble probe on rootNode (document or shadowRoot) so capture ALWAYS runs BEFORE target's own listeners (#R2).
      const probeKey = `__tmUploadProbe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const beforeSigVersion = this.signals?.version ?? 0;
      await call(function installUploadProbe(key, expected) {
        const st = { sawSelectionAtCapture: false, changeFired: false, clearedAfterChange: false, disconnectedAfterChange: false };
        const matchesFiles = list => Boolean(list && list.length === expected.length &&
          expected.every((f, i) => list[i]?.name === f.name && list[i]?.size === f.bytes));
        const inputEl = this;
        const root = inputEl.getRootNode?.() || inputEl.ownerDocument || document;
        const onCapture = e => {
          if (e.target !== inputEl) return;
          st.changeFired = true;
          if (matchesFiles(inputEl.files)) st.sawSelectionAtCapture = true;
        };
        const onBubble = e => {
          if (e.target !== inputEl) return;
          if (st.sawSelectionAtCapture && (!inputEl.files || inputEl.files.length === 0)) {
            st.clearedAfterChange = true;
          }
        };
        root.addEventListener('change', onCapture, true);
        root.addEventListener('input', onCapture, true);
        root.addEventListener('change', onBubble, false);
        globalThis[key] = {
          readAndClean: () => {
            root.removeEventListener('change', onCapture, true);
            root.removeEventListener('input', onCapture, true);
            root.removeEventListener('change', onBubble, false);
            if (st.sawSelectionAtCapture && (!inputEl.files || inputEl.files.length === 0)) {
              st.clearedAfterChange = true;
            }
            if (!inputEl.isConnected) {
              st.disconnectedAfterChange = true;
            }
            delete globalThis[key];
            return st;
          },
        };
        return true;
      }, [probeKey, selection]).catch(() => {});

      const startedAt = context.actionStartedAt || Date.now();
      let probeState = null;
      try {
        onDispatch();
        await this.command('DOM.setFileInputFiles', { objectId, files: files.map(file => file.path) }, target.sessionId);
        // Signal A: Traditional form / avatar modal retains input.files.
        if (await call(inspectFileInput, [selection])) {
          await this.checkTargetDocument(target);
          return { files: selection };
        }
      } finally {
        probeState = await call(function readUploadProbe(key) {
          return globalThis[key]?.readAndClean?.() || null;
        }, [probeKey]).catch(() => null);
      }

      // Signal B (#R2): Page synchronously received the exact files in `change` and intentionally cleared `input.value = ""`
      // or unmounted the input (or triggered DOM/upload mutation). Verify short settle evidence instead of false upload_unconfirmed.
      const consumedSync = Boolean(probeState?.sawSelectionAtCapture && (probeState?.clearedAfterChange || probeState?.disconnectedAfterChange));
      let hasUploadEvidence = consumedSync;
      if (!hasUploadEvidence && probeState?.changeFired) {
        const settleEnd = Date.now() + 350;
        while (Date.now() < settleEnd) {
          const hasNet = this.recentMutations.some(m => m.at >= startedAt && !m.telemetry) ||
            [...this.mutationPending.values()].some(m => m.at >= startedAt && !m.telemetry);
          const hasDomMutation = Boolean(probeState?.sawSelectionAtCapture && (this.signals?.version ?? 0) !== beforeSigVersion);
          if (hasNet || hasDomMutation) { hasUploadEvidence = true; break; }
          await delay(70);
        }
      }
      if (hasUploadEvidence) {
        await this.checkTargetDocument(target);
        return { files: selection, consumedByPage: true };
      }
      throw contextError('upload_unconfirmed', 'The page did not retain the requested file selection. Read its current state before retrying.');
    });
  }

  async chooserInputId(target) {
    const { sessionId } = target;
    return this.withNode(target, async (_call, objectId) => {
      const { result, exceptionDetails } = await this.command('Runtime.callFunctionOn', {
        objectId, functionDeclaration: ownedUploadInput.toString(),
      }, sessionId);
      try {
        if (result?.subtype !== 'node' || !result.objectId || exceptionDetails) return undefined;
        const { node } = await this.command('DOM.describeNode', { objectId: result.objectId, depth: 0 }, sessionId);
        return node?.backendNodeId;
      } finally {
        await this.releaseRuntimeObjects(sessionId, result, exceptionDetails?.exception);
      }
    });
  }

  async uploadChooser(target, files, onDispatch, signal, context = {}) {
    const { frameId, sessionId } = target;
    const { debugger: debuggerApi } = this.contents;
    // Allow both statically linked file inputs AND Shadow DOM / JS-created file choosers (#B3).
    const staticBackendId = await this.chooserInputId(target).catch(() => undefined);
    const opened = Promise.withResolvers();
    let received, ambiguous = false, intercepting = false;
    const onMessage = (_event, method, params, senderSession) => {
      if (method !== 'Page.fileChooserOpened' || (senderSession || undefined) !== sessionId) return;
      if (received) ambiguous = true;
      received ||= params;
      opened.resolve();
    };
    try {
      await this.click(target, true, undefined, undefined, false, 'click', async () => {
        signal?.throwIfAborted();
        debuggerApi.on('message', onMessage);
        intercepting = true;
        await this.command('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId);
        signal?.throwIfAborted();
        onDispatch();
      });
      const timeout = new AbortController();
      try {
        await Promise.race([opened.promise, delay(1200, undefined, {
          ref: false, signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
        })]);
      } finally {
        timeout.abort();
      }
      if (!received) {
        if (!staticBackendId) {
          throw contextError('invalid_upload_target', 'The control did not open a file chooser and is not linked to an enabled file input.');
        }
        throw contextError('file_chooser_missing', 'The control did not open a file chooser. Read the page before retrying.');
      }
      if (ambiguous || (received.frameId && received.frameId !== frameId) || !received.backendNodeId) {
        throw contextError('file_chooser_mismatch', 'The chooser did not belong to the selected control. No files were selected.');
      }
      if (staticBackendId) {
        const currentInput = await this.chooserInputId(target).catch(() => undefined);
        if (received.backendNodeId !== staticBackendId || currentInput !== staticBackendId) {
          throw contextError('file_chooser_mismatch', 'The chooser did not belong to the selected control. No files were selected.');
        }
      }
      signal?.throwIfAborted();
      const targetBackendId = staticBackendId || received.backendNodeId;
      try {
        return await this.upload({ ...target, backendId: targetBackendId }, files, onDispatch, true, context);
      } catch (uploadErr) {
        // Detached / dynamically constructed JS <input type="file"> (e.g. Reddit / React uploaders):
        // inject directly via CDP DOM.setFileInputFiles using the intercepted backendNodeId.
        if (staticBackendId || !['invalid_upload_target', 'stale_ref'].includes(uploadErr?.code)) throw uploadErr;
        if (files.length > 1 && received.mode === 'selectSingle') {
          throw contextError('upload_single_file', 'This file chooser accepts a single file.');
        }
        await this.command('DOM.setFileInputFiles', {
          backendNodeId: targetBackendId,
          files: files.map(file => file.path),
        }, sessionId);
        return { files: files.map(({ name, bytes }) => ({ name, bytes })), viaFileChooser: true };
      }
    } finally {
      if (intercepting) {
        debuggerApi.removeListener('message', onMessage);
        await this.command('Page.setInterceptFileChooserDialog', { enabled: false }, sessionId).catch(() => {});
      }
    }
  }

  async fill(target, text, nativeInput) {
    if (typeof text !== 'string' || text.length > 20000) throw contextError('invalid_text', 'Fill requires text of up to 20,000 characters.');
    return this.withNode(target, async (call) => {
      const { sessionId } = target;
      if (sessionId) {
        const surface = target.editorBackendId ? { ...target, backendId: target.editorBackendId } : target;
        const verifyEmbedding = async inspect => {
          await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: surface.backendId }, sessionId);
          const point = await inspect(inspectClickTarget);
          if (!point || point.covered) throw contextError('not_actionable', 'The field is disabled, obscured, or outside the viewport.');
          await this.checkFrameEmbedding(sessionId, await this.routedPoint(surface, point));
        };
        if (surface === target) await verifyEmbedding(call);
        else await this.withNode(surface, verifyEmbedding);
      }
      if (!nativeInput) {
        await this.checkTargetDocument(target);
        return Boolean(await call(fillHiddenField, [text], true));
      }
      const field = await call(prepareField);
      if (!field) throw contextError('not_actionable', 'This control cannot edit text.');
      await this.checkTargetDocument(target);
      if (field === 'code-proxy') {
        // Select the editor document through its keyboard handler, not the hidden input's buffer.
        const key = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: process.platform === 'darwin' ? 4 : 2 };
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown' }, sessionId);
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyUp' }, sessionId);
        if (!await call(checkCodeEditor)) throw contextError('not_actionable', 'The editor did not retain focus and select its document.');
        await this.checkTargetDocument(target);
      }
      if (text) {
        await this.command('Input.insertText', { text }, sessionId);
      } else {
        const key = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 };
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyDown' }, sessionId);
        await this.command('Input.dispatchKeyEvent', { ...key, type: 'keyUp' }, sessionId);
      }
      if (await call(field === 'code-proxy' ? checkCodeEditor : fieldEquals, [text])) return true;
      // #H3: Masked/controlled React input fallback (e.g. Meta Ads "$50.00" currency fields that format or bounce back insertText).
      // Recheck focus & document before sending destructive/replacement keystrokes so a focus redirect never overwrites a neighbor (#DB-P1-4).
      if (field !== 'code-proxy' && text) {
        if (await call(fieldMaskedMatch, [text])) return true;
        const isRegularInput = await call(function isControlledTextInput() {
          return this.isConnected && !this.disabled && !this.readOnly &&
            (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') && (this.type || '').toLowerCase() !== 'password';
        }).catch(() => false);
        if (isRegularInput) {
          const focused = await call(function focusSelectAndVerify() {
            if (!this.isConnected || this.disabled || this.readOnly) return false;
            this.focus({ preventScroll: true });
            const hasFocus = this.getRootNode?.().activeElement === this;
            if (!hasFocus) return false;
            try { this.select?.(); } catch {}
            return this.getRootNode?.().activeElement === this;
          }).catch(() => false);
          if (!focused) return false;
          await this.checkTargetDocument(target);
          const mod = process.platform === 'darwin' ? 4 : 2;
          await this.command('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod }, sessionId);
          await this.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: mod }, sessionId);
          if (!await call(hasKeyFocus, [false]).catch(() => false)) return false;
          await this.checkTargetDocument(target);
          await this.command('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, sessionId);
          await this.command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, sessionId);
          if (text.length <= 64) {
            for (const ch of text) {
              if (!await call(hasKeyFocus, [false]).catch(() => false)) return false;
              await this.checkTargetDocument(target);
              await this.command('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, sessionId);
              await this.command('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, sessionId);
            }
          } else {
            if (!await call(hasKeyFocus, [false]).catch(() => false)) return false;
            await this.checkTargetDocument(target);
            await this.command('Input.insertText', { text }, sessionId);
          }
          await delay(40);
          return Boolean(await call(fieldEquals, [text]) || await call(fieldMaskedMatch, [text]));
        }
      }
      return false;
    });
  }

  async act(options = {}, owner, { formBatch = false } = {}) {
    const run = () => this.nativeDialogs
      ? this.nativeDialogs.runAction(options, (signal, armDialogPolicy) => this.runAction(options, signal, formBatch, armDialogPolicy))
      : this.runAction(options, undefined, formBatch);
    const { operationId } = options;
    if (operationId !== undefined) {
      if (typeof operationId !== 'string' || !/^[a-z\d_-]{4,120}$/i.test(operationId)) {
        return { ok: false, verified: false, code: 'invalid_operation_id', error: 'Use a stable 4–120 character action ID.' };
      }
      const fingerprint = digest([options.type, options.ref, options.url, options.text, options.revision, options.direction,
        options.amount, options.frameId, options.waitFor, options.scope, options.limit, options.since, options.fullAfter,
        options.receiptOnly === true, options.match, options.checked, options.key, options.option, options.files,
        options.captureId, options.point, options.to, options.deltaX, options.deltaY, options.focusId, options.imagePath,
        options.content, options.format, options.modifiers, options.dialogAction, options.promptText,
        owner?.sessionId, owner?.taskId]);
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
      receipt.promise = run().finally(() => { receipt.finished = true; });
      this.actionReceipts.set(operationId, receipt);
      return receipt.promise;
    }
    return run();
  }

  async runAction(options, signal, formBatch = false, armDialogPolicy = null) {
    const start = performance.now();
    return this.enqueue(async () => {
      const { type, ref, text, url, revision, waitFor, direction, amount, match, checked, operationId, key, option } = options;
      const settingCheckbox = type === 'setChecked';
      const usingChooser = type === 'uploadChooser';
      const droppingFiles = type === 'dropFiles';
      const selectingFiles = type === 'upload' || usingChooser || droppingFiles;
      const actionStartedAt = Date.now();
      const visualPointer = usesCoordinates(options);
      const editsFocus = currentFocusActions.includes(type);
      const alternatePointer = alternatePointerTypes.includes(type);
      const selectsTarget = !visualPointer && (settingCheckbox || selectingFiles || alternatePointer ||
        ['click', 'fill', 'hover', 'selectOption', 'scrollIntoView'].includes(type) ||
        (['press', 'scrollContainer', 'pasteContent'].includes(type) && Boolean(ref)));
      let responseWaitListener;
      let responseWaitAcquired = false;
      let matchedResponse = null;
      let attempted = false;
      let dispatched = false;
      let clickScrolled = false;
      let downloads;
      let releaseSurface;
      let target;
      let before;
      let beforeSignals;
      let snapshotOptions;
      let baseline;
      let resolvedMatch;
      let priorChecked;
      let rowBefore;
      let rowAfter;
      let liveBefore;
      let boundField;
      let textEvidence;
      let focusedBefore = false;
      let expectedTabUrl;
      let openedDetail;
      let selection;
      const popups = [];
      let popupFinalizing = false;
      const popupInput = ['click', 'clickAt', 'dblclick'].includes(type) || (type === 'press' && key === 'Enter');
      const markPopupInput = () => { if (popupInput) this.popupEvidence = popups; };
      const windowOpened = () => {
        if (popups.length >= 9) return undefined;
        // Single newly opened tab during this click/Enter is unambiguously the popup even if it started at about:blank or 302-redirected (#F2).
        if (popups.length === 1) return popups[0];
        if (expectedTabUrl) {
          const exact = popups.filter(w => w.url === expectedTabUrl);
          if (exact.length === 1) return exact[0];
          try {
            const expHost = new URL(expectedTabUrl).hostname.toLowerCase().replace(/^www\./, '');
            const byHost = popups.filter(w => {
              try { return new URL(w.url).hostname.toLowerCase().replace(/^www\./, '') === expHost; } catch { return false; }
            });
            if (byHost.length === 1) return byHost[0];
          } catch {}
        }
        return undefined;
      };
      const verifiedTab = () => Boolean(windowOpened());
      const finish = async (result) => {
        const opened = windowOpened();
        let openedWindow;
        if (opened) {
          popupFinalizing = true;
          try {
            openedWindow = opened.read ? await opened.read().catch(() => undefined) : { id: opened.id, url: opened.url, title: '' };
            if (windowOpened() !== opened) openedWindow = undefined;
            if (openedWindow) opened.claim?.();
          } finally { if (this.popupEvidence === popups) this.popupEvidence = undefined; }
        }
        if (!openedWindow && (result.state === 'opened_window' || (result.verified && waitFor?.openedWindow === true))) {
          result = { ...result, state: undefined, verified: false, feedback: 'The browser could not identify one opened tab.' };
        }
        const state = result.state || (result.blocker?.kind === 'dialog' ? 'awaiting_confirmation'
          : result.verified ? 'confirmed' : result.dialogClosed ? 'dialog_closed'
            : dispatched || result.code === 'outcome_unknown' ? 'unknown' : 'blocked');
        const outcome = { state, dispatched,
          ...(target?.record ? { record: target.record.label, before: rowBefore || recordFields(target.record),
            ...(rowAfter ? { after: rowAfter } : {}) } : {}),
          ...(rowId(liveBefore) ? { recordId: rowId(liveBefore) } : {}), ...(boundField ? { field: boundField } : {}),
          ...(textEvidence && result.verified ? { evidence: textEvidence } : {}),
          ...(result.pendingMutations?.length ? { pendingMutations: result.pendingMutations } : {}),
          ...(focusedBefore ? { scopedPreflight: true } : {}) };
        return { ...result, outcome, type,
          ...(openedWindow ? { openedWindow, openedWindowId: openedWindow.id, openedWindowUrl: openedWindow.url || opened.url } : {}),
          ...(openedDetail ? { openedDetail } : {}), ...(selection ? { selection } : {}),
          elapsedMs: Math.round(performance.now() - start) };
      };
      try {
        signal?.throwIfAborted();
        if (!selectsTarget && !visualPointer && !editsFocus && !['navigate', 'back', 'reload', 'scroll', 'press', 'scrollContainer', 'pasteContent', 'readSelection', 'readClipboard'].includes(type)) {
          throw contextError('invalid_action', 'Use a documented browser action type.');
        }
        if (visualPointer && !validGesture(options)) {
          throw contextError('invalid_target', 'Use a current captureId and image coordinates. Drag needs a destination in the same screenshot.');
        }
        if (editsFocus && !validFocusInput(options)) {
          throw contextError('invalid_target', 'Use the current focusId and either text or one local image path.');
        }
        if (options.focusId !== undefined && optionalFocusActions.includes(type) && !validFocusInput(options)) {
          throw contextError('invalid_target', 'Use a current focusId with content for pasteContent or key for press.');
        }
        if (selectingFiles && (typeof ref !== 'string' || !ref || typeof revision !== 'string' || !revision ||
            match !== undefined || waitFor !== undefined)) {
          throw contextError('invalid_upload', 'Upload takes a current ref, its revision, and absolute local files.');
        }
        const selectedFiles = selectingFiles ? await uploadFiles(options.files) : undefined;
        if (type === 'press' && (typeof key !== 'string' || !keyInput(key) || (key !== 'Escape' && !ref && !options.focusId))) {
          throw contextError('invalid_target', 'Use a supported key with the intended control ref or focusId. Escape can use the current focus.');
        }
        if (type === 'selectOption' && (!option || Array.isArray(option) ||
            ((typeof option.value === 'string') === (typeof option.label === 'string')) ||
            String(option.value ?? option.label).length > 240)) {
          throw contextError('invalid_target', 'Supply exactly one native option value or label.');
        }
        // Quick readSelection (never exposes password input selection; honors frameId / OOPIFs, #v132-4)
        if (type === 'readSelection') {
          const readSelectionInDoc = function readSelectionInDoc() {
            let el = document.activeElement;
            for (let d = 0; el && el.shadowRoot && el.shadowRoot.activeElement && d < 12; d++) {
              el = el.shadowRoot.activeElement;
            }
            if (el && el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') {
              return { text: '', protected: true };
            }
            if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.selectionStart === 'number') {
              const s = el.value.slice(el.selectionStart, el.selectionEnd);
              if (s) return { text: s.slice(0, 20000), protected: false };
            }
            const rootSel = el?.getRootNode?.()?.getSelection?.()?.toString?.() || '';
            const winSel = window.getSelection?.()?.toString?.() || '';
            const s = (rootSel || winSel).slice(0, 20000);
            return { text: s, protected: false };
          };
          let val = { text: '', protected: false };
          if (options.frameId) {
            const topo = await this.frameSessions.read();
            const targetFrame = topo.frames.find(f => f.id === options.frameId);
            if (!targetFrame) throw contextError('frame_unavailable', 'The requested frame is no longer available.');
            val = await this.pageEval(targetFrame.id, readSelectionInDoc, [], targetFrame.sessionId) || val;
          } else {
            const sel = await this.command('Runtime.evaluate', {
              expression: `(${readSelectionInDoc.toString()})()`,
              returnByValue: true,
            });
            val = sel?.result?.value || val;
            if (!val.text && !val.protected && this.focusAnchor?.frameId && this.focusAnchor.frameId !== this.mainFrameId) {
              const subVal = await this.pageEval(this.focusAnchor.frameId, readSelectionInDoc, [], this.focusAnchor.sessionId).catch(() => null);
              if (subVal && (subVal.text || subVal.protected)) val = subVal;
            }
          }
          return finish({
            ok: true,
            verified: true,
            selectionText: val.text,
            ...(val.protected ? { protected: true } : {}),
            ...(options.frameId ? { frameId: options.frameId } : {}),
            feedback: val.protected ? 'Selection inside a password input is redacted.' : 'Read current selection.',
          });
        }

        // Tab-scoped clipboard read (#H7 / #DB2 / #DB-P1-2):
        // Reads ONLY text explicitly copied within this authorized tab (never leaks host desktop OS clipboard).
        if (type === 'readClipboard') {
          attempted = dispatched = true;
          const captured = await this.readTabCapturedClipboard();
          if (!captured) {
            return finish({
              ok: false,
              verified: false,
              code: 'clipboard_empty_in_tab',
              clipboard: { text: '', length: 0, truncated: false, scope: 'tab' },
              error: 'No text has been copied in this tab yet. Click the page Copy button or trigger copy in this tab first.',
            });
          }
          const maxLen = 16384;
          const rawText = String(captured.text || '');
          const truncated = Boolean(captured.truncated) || rawText.length > maxLen;
          const textOut = rawText.length > maxLen ? rawText.slice(0, maxLen) : rawText;
          return finish({
            ok: true,
            verified: true,
            clipboard: { text: textOut, length: captured.length || rawText.length, truncated, scope: 'tab', source: captured.source },
            feedback: 'Read text copied by this tab.',
          });
        }

        // Quick pasteContent without touching OS clipboard (#7, #34, #H6, #DB4, #DB-P2-2, #v132-3 focusId support)
        if (type === 'pasteContent' && !ref) {
          const fmt = ['html', 'tsv'].includes(options.format) ? options.format : 'text';
          const rawContent = typeof options.content === 'string' ? options.content : (typeof text === 'string' ? text : '');
          if (!rawContent || rawContent.length > 100_000) throw contextError('invalid_text', 'pasteContent requires content up to 100,000 characters.');
          const plain = rawContent;
          const html = fmt === 'html' ? sanitizeHtmlFragment(rawContent) : fmt === 'tsv' ? tsvToHtmlTable(rawContent) : '';
          if (options.focusId) {
            const focusTarget = this.focusAnchor;
            if (!focusTarget || focusTarget.focusId !== options.focusId) {
              throw contextError('stale_focus', 'Read the current editing focus before pasting.');
            }
            const active = await this.activeEditor();
            if (!active || active.document !== focusTarget.document || active.backendId !== focusTarget.backendId ||
                active.sessionId !== focusTarget.sessionId) {
              throw contextError('stale_focus', 'Editing focus moved before pasting.');
            }
            attempted = dispatched = true;
            const pastedFocus = await this.withNode(focusTarget, async call => {
              const first = await call(function syntheticPasteFocus(p, h, f) {
                const NON_TEXT = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
                if (!this.isConnected || this.closest?.('[inert]') || this.matches?.(':disabled,[aria-disabled="true"]')) {
                  return { ok: false, code: 'not_editable' };
                }
                const isInput = this.tagName === 'TEXTAREA' || (this.tagName === 'INPUT' && !NON_TEXT.has((this.type || 'text').toLowerCase()));
                const editable = (isInput && !this.readOnly) || Boolean(this.isContentEditable) || Boolean(this.editContext);
                if (!editable) return { ok: false, code: 'not_editable' };
                const readVal = () => this.editContext ? String(this.editContext.text ?? '')
                  : isInput ? String(this.value ?? '') : String(this.innerText ?? this.textContent ?? '');
                const beforeText = readVal();
                const dt = new DataTransfer();
                dt.setData('text/plain', p);
                if (h) dt.setData('text/html', h);
                const ev = new ClipboardEvent('paste', { bubbles: true, composed: true, cancelable: true, clipboardData: dt });
                const notCanceled = this.dispatchEvent(ev);
                let afterText = readVal();
                let handledByPage = !notCanceled && (afterText !== beforeText || beforeText === p);
                let fallbackUsed = false;
                if (notCanceled) {
                  if (h && this.isContentEditable) fallbackUsed = document.execCommand('insertHTML', false, h);
                  else if (isInput) {
                    const s = this.selectionStart ?? this.value.length;
                    const e = this.selectionEnd ?? this.value.length;
                    this.setRangeText(p, s, e, 'end');
                    this.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: p }));
                    this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                    fallbackUsed = true;
                  } else if (this.isContentEditable) fallbackUsed = document.execCommand('insertText', false, p);
                  afterText = readVal();
                  if (fallbackUsed && afterText === beforeText && beforeText !== p) fallbackUsed = false;
                }
                return { ok: true, editable: true, handledByPage, fallbackUsed, beforeText, afterText, format: f };
              }, [plain, html, fmt]);
              if (!first?.ok || !first.editable) return first;
              if (!first.handledByPage && !first.fallbackUsed) {
                await this.checkTargetDocument(focusTarget);
                await this.command('Input.insertText', { text: plain }, focusTarget.sessionId);
                const postText = await call(function readAfterCdpFocusPaste() {
                  const NON_TEXT = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
                  if (this.editContext) return String(this.editContext.text ?? '');
                  const isInp = this.tagName === 'TEXTAREA' || (this.tagName === 'INPUT' && !NON_TEXT.has((this.type || 'text').toLowerCase()));
                  return isInp ? String(this.value ?? '') : String(this.innerText ?? this.textContent ?? '');
                }).catch(() => '');
                const cdpConfirmed = postText !== first.beforeText || (first.beforeText === plain && postText === plain);
                return { ok: cdpConfirmed, editable: true, handledByPage: false, fallbackUsed: cdpConfirmed, cdpInsertText: cdpConfirmed, format: fmt };
              }
              return { ok: true, editable: true, handledByPage: first.handledByPage, fallbackUsed: first.fallbackUsed, format: fmt };
            });
            if (!pastedFocus?.editable) {
              return finish({
                ok: false,
                verified: false,
                code: 'not_editable',
                error: 'pasteContent requires an editable focused input, textarea, or contenteditable target.',
              });
            }
            const afterPaste = await this.readCurrent(false, false, options.frameId).catch(() => null);
            const pasteVerified = Boolean(pastedFocus.handledByPage || pastedFocus.fallbackUsed);
            const { editable: _ed, ...publicPaste } = pastedFocus;
            return finish({
              ok: pasteVerified,
              verified: pasteVerified,
              ...(!pasteVerified ? { code: 'paste_unconfirmed', error: 'The editor did not accept the pasted content.' } : {}),
              paste: publicPaste,
              ...(afterPaste ? { revision: afterPaste.revision, snapshot: this.snapshot(afterPaste, { scope: options.scope, limit: options.limit, frameId: options.frameId, geometry: options.geometry }) } : {}),
              feedback: pasteVerified ? 'Dispatched isolated synthetic paste onto focused editor.' : 'Paste was dispatched, but the focused editor did not change.',
            });
          }
          attempted = dispatched = true;
          const readActiveEditableExpr = `(() => {
            const NON_TEXT = new Set(['button','submit','reset','checkbox','radio','file','image','hidden','range','color']);
            let t = document.activeElement;
            for (let d = 0; t && t.shadowRoot && t.shadowRoot.activeElement && d < 12; d++) t = t.shadowRoot.activeElement;
            if (!t || !t.isConnected || t.closest?.('[inert]') || t.matches?.(':disabled,[aria-disabled="true"]')) return { editable: false, text: '' };
            const isInput = t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !NON_TEXT.has((t.type || 'text').toLowerCase()));
            const editable = (isInput && !t.readOnly) || Boolean(t.isContentEditable);
            const curText = isInput ? String(t.value ?? '') : (t.isContentEditable ? String(t.innerText ?? t.textContent ?? '') : '');
            return { editable, text: curText };
          })()`;
          const pasted = await this.command('Runtime.evaluate', {
            expression: `((plain, html, fmt) => {
              const NON_TEXT = new Set(['button','submit','reset','checkbox','radio','file','image','hidden','range','color']);
              let target = document.activeElement;
              for (let d = 0; target && target.shadowRoot && target.shadowRoot.activeElement && d < 12; d++) {
                target = target.shadowRoot.activeElement;
              }
              if (!target || !target.isConnected || target.closest?.('[inert]') || target.matches?.(':disabled,[aria-disabled="true"]')) {
                return { ok: false, code: 'not_editable' };
              }
              const isInput = target.tagName === 'TEXTAREA' || (target.tagName === 'INPUT' && !NON_TEXT.has((target.type || 'text').toLowerCase()));
              const editable = (isInput && !target.readOnly) || Boolean(target.isContentEditable);
              if (!editable) return { ok: false, code: 'not_editable' };
              const readVal = () => isInput ? String(target.value ?? '') : String(target.innerText ?? target.textContent ?? '');
              const beforeText = readVal();
              const dt = new DataTransfer();
              dt.setData('text/plain', plain);
              if (html) dt.setData('text/html', html);
              const ev = new ClipboardEvent('paste', { bubbles: true, composed: true, cancelable: true, clipboardData: dt });
              const notCanceled = target.dispatchEvent(ev);
              let afterText = readVal();
              let handledByPage = !notCanceled && (afterText !== beforeText || beforeText === plain);
              let fallbackUsed = false;
              if (notCanceled) {
                if (html && target.isContentEditable) {
                  fallbackUsed = document.execCommand('insertHTML', false, html);
                } else if (isInput) {
                  const s = target.selectionStart ?? target.value.length;
                  const e = target.selectionEnd ?? target.value.length;
                  target.setRangeText(plain, s, e, 'end');
                  target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: plain }));
                  target.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                  fallbackUsed = true;
                } else if (target.isContentEditable) {
                  fallbackUsed = document.execCommand('insertText', false, plain);
                }
                afterText = readVal();
                if (fallbackUsed && afterText === beforeText && beforeText !== plain) fallbackUsed = false;
              }
              return { ok: true, editable: true, handledByPage, fallbackUsed, beforeText, afterText, format: fmt };
            })(${JSON.stringify(plain)}, ${JSON.stringify(html)}, ${JSON.stringify(fmt)})`,
            returnByValue: true,
          });
          let resVal = pasted?.result?.value || { ok: false, code: 'not_editable' };
          if (!resVal.ok || !resVal.editable) {
            return finish({
              ok: false,
              verified: false,
              code: 'not_editable',
              error: 'pasteContent requires an editable focused input, textarea, or contenteditable target.',
            });
          }
          if (!resVal.handledByPage && !resVal.fallbackUsed) {
            // Lossless CDP fallback for CodeMirror 6 / Monaco / editors that swallow synthetic paste without inserting (#H6, #DB4, #DB-P2-2).
            const focusCheck = await this.command('Runtime.evaluate', { expression: readActiveEditableExpr, returnByValue: true }).catch(() => null);
            if (!focusCheck?.result?.value?.editable) {
              return finish({ ok: false, verified: false, code: 'not_editable', error: 'Editable focus moved before native paste fallback.' });
            }
            await this.command('Input.insertText', { text: plain });
            const postCheck = await this.command('Runtime.evaluate', { expression: readActiveEditableExpr, returnByValue: true }).catch(() => null);
            const postText = String(postCheck?.result?.value?.text ?? '');
            const cdpConfirmed = postText !== resVal.beforeText || (resVal.beforeText === plain && postText === plain);
            resVal = { ok: cdpConfirmed, handledByPage: false, fallbackUsed: cdpConfirmed, cdpInsertText: cdpConfirmed, format: fmt };
          } else {
            resVal = { ok: true, handledByPage: resVal.handledByPage, fallbackUsed: resVal.fallbackUsed, format: fmt };
          }
          const afterPaste = await this.readCurrent(false, false, options.frameId).catch(() => null);
          const pasteVerified = Boolean(resVal.handledByPage || resVal.fallbackUsed);
          return finish({
            ok: pasteVerified,
            verified: pasteVerified,
            ...(!pasteVerified ? { code: 'paste_unconfirmed', error: 'The editor did not accept the pasted content.' } : {}),
            paste: resVal,
            ...(afterPaste ? { revision: afterPaste.revision, snapshot: this.snapshot(afterPaste, { scope: options.scope, limit: options.limit, frameId: options.frameId, geometry: options.geometry }) } : {}),
            feedback: pasteVerified ? 'Dispatched isolated synthetic paste without touching OS clipboard.' : 'Paste was dispatched, but the editable target did not change.',
          });
        }

        // Quick scrollContainer without ref (scrolls primary page container and returns boundary flags)
        if (type === 'scrollContainer' && !ref) {
          const dx = Number.isFinite(options.deltaX) ? options.deltaX : (direction === 'left' ? -(amount || 400) : direction === 'right' ? (amount || 400) : 0);
          const dy = Number.isFinite(options.deltaY) ? options.deltaY : (direction === 'up' ? -(amount || 500) : direction === 'down' || !dx ? (amount || 500) : 0);
          attempted = dispatched = true;
          const sr = await this.command('Runtime.evaluate', {
            expression: `((dx, dy) => {
              const el = document.scrollingElement || document.documentElement;
              const prevX = el.scrollLeft, prevY = el.scrollTop;
              el.scrollBy(dx, dy);
              const scrollTop = Math.round(el.scrollTop), scrollLeft = Math.round(el.scrollLeft);
              const scrollHeight = Math.round(el.scrollHeight), clientHeight = Math.round(el.clientHeight);
              const scrollWidth = Math.round(el.scrollWidth), clientWidth = Math.round(el.clientWidth);
              const scrollable = (dy !== 0 && scrollHeight > clientHeight + 1) || (dx !== 0 && scrollWidth > clientWidth + 1);
              return {
                moved: scrollTop !== Math.round(prevY) || scrollLeft !== Math.round(prevX),
                scrollable,
                scrollTop, scrollLeft, scrollHeight, clientHeight, scrollWidth, clientWidth,
                atTop: scrollTop <= 0,
                atBottom: scrollTop + clientHeight >= scrollHeight - 2,
                atLeft: scrollLeft <= 0,
                atRight: scrollLeft + clientWidth >= scrollWidth - 2,
              };
            })(${JSON.stringify(dx)}, ${JSON.stringify(dy)})`,
            returnByValue: true,
          });
          const s = sr?.result?.value || {};
          const afterScroll = await this.readCurrent(false, false, options.frameId).catch(() => null);
          const scrollMsg = !s.scrollable ? 'Container is not scrollable.'
            : (dy < 0 && s.atTop) ? 'Reached top of scroll container.'
            : (dy > 0 && s.atBottom) ? 'Reached bottom of scroll container.'
            : (dx < 0 && s.atLeft) ? 'Reached start of scroll container.'
            : (dx > 0 && s.atRight) ? 'Reached end of scroll container.'
            : 'Scrolled container.';
          return finish({
            ok: true,
            verified: true,
            scroll: s,
            ...(afterScroll ? { revision: afterScroll.revision, snapshot: this.snapshot(afterScroll, { scope: options.scope, limit: options.limit, frameId: options.frameId, geometry: options.geometry }) } : {}),
            feedback: scrollMsg,
          });
        }

        const condition = parseCondition(waitFor);
        const { explicit } = condition;
        if (condition.response) {
          responseWaitListener = params => {
            if (matchedResponse) return;
            const r = params.response || {};
            if (condition.response.urlIncludes && !String(r.url || '').includes(condition.response.urlIncludes)) return;
            if (condition.response.method && params.method !== condition.response.method) return;
            if (condition.response.status !== undefined && r.status !== condition.response.status) return;
            matchedResponse = { url: r.url, status: r.status, method: params.method || undefined };
            this.signals.changed();
          };
          if (typeof this.contents.acquireNetworkDomain === 'function') {
            await this.contents.acquireNetworkDomain();
            responseWaitAcquired = true;
          } else {
            await this.command('Network.enable').catch(() => {});
          }
          this.mutationListeners.add(responseWaitListener);
        }
        if (type === 'type' && options.receiptOnly === true && waitFor === undefined) {
          releaseSurface = await this.nativeSurface?.();
          if (!releaseSurface && (this.presented === false || this.view.getVisible?.() === false)) {
            throw contextError('input_surface_unavailable', 'The trusted input surface is unavailable.');
          }
          const verified = await this.editFocus(options, () => { attempted = dispatched = true; }, signal);
          return finish({ ok: true, verified,
            feedback: verified ? 'Text insertion was verified in the focused editor.'
              : 'Text was sent. Read the focused editor to confirm the update.',
            page: { url: this.contents.getURL(), title: this.contents.getTitle(), source: 'chromium-standard' } });
        }
        if (condition.targetText && (type !== 'click' || condition.text || condition.url || condition.selector || condition.download || condition.openedWindow)) {
          throw contextError('invalid_condition', 'Use targetText as the sole outcome for a click in a business row.');
        }
        if (condition.openedWindow && !popupInput) throw contextError('invalid_condition', 'Wait for a new tab after a click or Enter.');
        if ((condition.targetField || condition.recordId) && !condition.targetText) {
          throw contextError('invalid_condition', 'targetField and recordId require an exact targetText outcome.');
        }
        if (settingCheckbox && (!match || typeof checked !== 'boolean' || waitFor !== undefined)) {
          throw contextError('invalid_target', 'Setting a checkbox requires one exact checkbox and a boolean checked state.');
        }
        const exactFormEdit = formBatch && Object.hasOwn(FORM_TARGET_ROLES, type);
        const matchRoles = exactFormEdit ? FORM_TARGET_ROLES[type] : settingCheckbox ? ['checkbox', 'switch'] : ['button', 'link', 'disclosuretriangle'];
        if (match !== undefined && ((!exactFormEdit && !settingCheckbox && (type !== 'click' || !explicit)) || ref !== undefined || !match ||
            !matchRoles.includes(match.role) || typeof match.name !== 'string' ||
            !labelKey(match.name) || match.name.length > 200 ||
            (match.context !== undefined && (typeof match.context !== 'string' || !labelKey(match.context) || match.context.length > 200)) ||
            (match.frameId !== undefined && (typeof match.frameId !== 'string' || !match.frameId || match.frameId.length > 128)))) {
          throw contextError('invalid_target', settingCheckbox ? 'The checkbox target requires one exact name and a checkbox role.' :
            'An exact click requires one name and role, an explicit result condition, and no ref.');
        }
        const name = labelKey(match?.name), context = labelKey(match?.context);
        const exactCandidates = page => forScope(page, options.scope || 'all', match.frameId).filter(entry =>
          entry.data.role === match.role && labelKey(entry.accessibleName) === name &&
          (!context || entry.namedAncestors.some(label => labelKey(label) === context)));
        const timeout = boundedNumber(condition.timeoutMs, explicit ? 2500 : 550, 50, 6000);
        downloads = downloadObserver(this.contents, condition.download, () => this.signals.changed());
        const matches = async (page, liveRow) => {
          if (condition.response && !matchedResponse) return false;
          if (condition.openedWindow && !verifiedTab()) return false;
          const refFrame = condition.frameId || target?.frameId;
          const route = condition.frameId ? page.framesById.get(condition.frameId) : null;
          const content = refFrame && refFrame !== page.frameId ? page.textByFrame.get(refFrame) || '' : page.text;
          if (condition.targetText) {
            const record = page.records.get(target.record.key);
            if (!record || normalized(record.label) !== normalized(target.record.label)) return false;
            const version = this.signals.versionFor(target.frameId);
            const row = liveRow || await this.readBoundRow(target);
            const matched = row && rowIdentity(row) === rowIdentity(liveBefore) && exactRowState(row, condition.targetText, boundField);
            textEvidence = matched ? { record: row.label, source: 'target_row', text: matched, ...(boundField ? { field: boundField } : {}) } : undefined;
            if (!textEvidence) return false;
            await this.checkTargetDocument(target);
            if (version !== this.signals.versionFor(target.frameId) || this.contents.getURL() !== page.url) return false;
          } else if (target?.record && condition.text) {
            // Opportunistically attach row evidence when present, but NEVER restrict plain waitFor.text to row-only (#v132-2).
            textEvidence = rowTextEvidence(page, target, condition.text);
          }
          const okSel = await this.selectorMatches(page, condition, refFrame);
          const okGone = !condition.selectorGone || await this.selectorGoneMatches(page, condition.selectorGone, condition.frameId, refFrame);
          return (!condition.frameId || Boolean(route)) && downloads.matched
            && (!condition.text || Boolean(textEvidence) || content.toLowerCase().includes(condition.text))
            && (!condition.textGone || !content.toLowerCase().includes(condition.textGone))
            && (!condition.url || (route?.url || page.url).includes(condition.url))
            && okSel && okGone;
        };
        const isDisappearanceOnly = Boolean(
          explicit &&
          (condition.textGone || condition.selectorGone || ['hidden', 'detached'].includes(condition.state)) &&
          !condition.text && !condition.url && !condition.download && !condition.response &&
          !condition.openedWindow && !condition.targetText &&
          !(condition.selector && !['hidden', 'detached'].includes(condition.state))
        );
        // A parked tab's visible input lease restores the same viewport used
        // for its screenshot. Compare revisions after acquiring that surface.
        if (visualPointer) releaseSurface = await this.nativeSurface?.();
        await this.signals.start();
        await this.ensureTabClipboardHook();
        const last = this.currentRevision;
        beforeSignals = this.signals.version;
        if (type === 'click' && ref && !match && explicit && !condition.url && !options.geometry) {
          before = await this.focusedActionView(revision, ref);
          focusedBefore = Boolean(before);
        }
        const observedFrame = visualPointer ? undefined : this.revisionFrames.get(revision || last) || this.focusedFinds.get(revision)?.frameId;
        before ||= await this.readCurrent(false, false, observedFrame ?? (revision ? undefined : match?.frameId));
        const expectedRevision = match ? revision ?? before.revision : revision ?? last;
        if (selectsTarget && expectedRevision !== before.revision &&
            !(type === 'click' && this.validatesFocusedFind(revision, ref, before)) &&
            !this.isRevisionStillSafeForTarget(expectedRevision, ref, before)) {
          return finish({ ok: false, verified: false, code: 'stale_ref', error: 'The page changed. Read the new snapshot before acting.', snapshot: this.snapshot(before, { geometry: options.geometry }) });
        }
        snapshotOptions = { scope: options.scope, limit: options.limit, frameId: options.frameId || before.scopedFrameId, geometry: options.geometry };
        baseline = this.snapshot(before, snapshotOptions);
        if (selectsTarget) {
          if (match) {
            if (before.truncated) return finish({ ok: false, verified: false, code: 'incomplete_snapshot', snapshot: baseline,
              error: 'The page state is incomplete. Read the intended region before acting.' });
            const candidates = exactCandidates(before);
            if (candidates.length !== 1) return finish({ ok: false, verified: false,
              code: candidates.length ? 'ambiguous_target' : 'target_not_found',
              error: 'An exact action requires one matching control.', matching: candidates.length,
              candidates: candidates.slice(0, 5).map(entry => entry.data) });
            [target] = candidates;
            const { ref: targetRef, role, name: targetName, context: nearest, contextPath } = target.data;
            resolvedMatch = { ref: targetRef, role, name: targetName, context: nearest, contextPath, frameId: target.frameId };
          } else {
            target = before.elements.find((element) => element.data.ref === ref);
          }
          if (!target) throw contextError('stale_ref', 'The element reference is missing from the current page.');
          if (condition.targetText && (!target.record?.label || (condition.frameId && condition.frameId !== target.frameId))) {
            throw contextError('invalid_target', 'The expected state needs an identified row in the target frame.');
          }
          if (condition.targetText && normalized(condition.targetText) === normalized(target.record.label)) {
            throw contextError('invalid_condition', 'Use the expected field value as targetText. The row name only identifies the record.');
          }
          if (Array.isArray(options.unconfirmedRefs) && options.unconfirmedRefs.includes(target.data.ref)) {
            throw contextError('previous_outcome_unknown', 'Read the previous result before attempting the same control again.');
          }
          if (!['scrollIntoView', 'scrollContainer'].includes(type) && (!ACTIONABLE.has(target.data.role) || target.data.state?.disabled === true)) {
            throw contextError('not_actionable', 'This element is not an enabled control.');
          }
          if (type === 'scrollIntoView') {
            attempted = dispatched = true;
            const sv = await this.withNode(target, async call => {
              await this.command('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendId }, target.sessionId).catch(() => {});
              return call(function scrollTargetIntoCenter() {
                this.scrollIntoView({ block: 'center', inline: 'nearest' });
                const r = this.getBoundingClientRect();
                return {
                  x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height),
                  inView: r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth,
                };
              });
            });
            const afterSv = await this.readCurrent(false, false, before.scopedFrameId).catch(() => null);
            return finish({
              ok: true,
              verified: Boolean(sv?.inView),
              rect: sv,
              ...(afterSv ? { revision: afterSv.revision, snapshot: this.snapshot(afterSv, { ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline.cacheKey }) } : {}),
              feedback: 'Scrolled target into view.',
            });
          }
          if (type === 'scrollContainer') {
            const dx = Number.isFinite(options.deltaX) ? options.deltaX : (direction === 'left' ? -(amount || 400) : direction === 'right' ? (amount || 400) : 0);
            const dy = Number.isFinite(options.deltaY) ? options.deltaY : (direction === 'up' ? -(amount || 500) : direction === 'down' || !dx ? (amount || 500) : 0);
            attempted = dispatched = true;
            const sc = await this.withNode(target, call => call(function scrollBox(x, y) {
              const isAxisScrollable = (el, axX, axY) => {
                if (!el || el.nodeType !== 1) return false;
                const st = getComputedStyle(el);
                const canY = axY !== 0 && el.scrollHeight > el.clientHeight + 1 && !['hidden', 'visible', 'clip'].includes(st.overflowY);
                const canX = axX !== 0 && el.scrollWidth > el.clientWidth + 1 && !['hidden', 'visible', 'clip'].includes(st.overflowX);
                return canY || canX;
              };
              // Walk up DOM / Shadow host chain to find nearest truly scrollable ancestor (#B15).
              let container = this;
              let usedAncestor = false;
              if (!isAxisScrollable(container, x, y)) {
                let cur = this.assignedSlot || this.parentElement || (this.getRootNode?.()?.host || null);
                for (let depth = 0; cur && depth < 32; depth++) {
                  if (isAxisScrollable(cur, x, y)) {
                    container = cur;
                    usedAncestor = true;
                    break;
                  }
                  cur = cur.assignedSlot || cur.parentElement || (cur.getRootNode?.()?.host || null);
                }
                if (!usedAncestor) {
                  const docEl = this.ownerDocument?.scrollingElement || this.ownerDocument?.documentElement;
                  if (docEl && ((y !== 0 && docEl.scrollHeight > docEl.clientHeight + 1) || (x !== 0 && docEl.scrollWidth > docEl.clientWidth + 1))) {
                    container = docEl;
                    usedAncestor = true;
                  }
                }
              }
              const scrollable = (y !== 0 && container.scrollHeight > container.clientHeight + 1) ||
                (x !== 0 && container.scrollWidth > container.clientWidth + 1);
              const prevX = container.scrollLeft, prevY = container.scrollTop;
              container.scrollBy(x, y);
              const scrollTop = Math.round(container.scrollTop), scrollLeft = Math.round(container.scrollLeft);
              const scrollHeight = Math.round(container.scrollHeight), clientHeight = Math.round(container.clientHeight);
              const scrollWidth = Math.round(container.scrollWidth), clientWidth = Math.round(container.clientWidth);
              return {
                moved: scrollTop !== Math.round(prevY) || scrollLeft !== Math.round(prevX),
                scrollable,
                usedAncestor,
                scrollTop, scrollLeft, scrollHeight, clientHeight, scrollWidth, clientWidth,
                atTop: scrollTop <= 0,
                atBottom: scrollTop + clientHeight >= scrollHeight - 2,
                atLeft: scrollLeft <= 0,
                atRight: scrollLeft + clientWidth >= scrollWidth - 2,
              };
            }, [dx, dy]));
            const afterSc = await this.readCurrent(false, false, before.scopedFrameId).catch(() => null);
            const scFeedback = !sc?.scrollable ? 'Target container is not scrollable.'
              : (dy < 0 && sc.atTop) ? 'Reached top of scroll container.'
              : (dy > 0 && sc.atBottom) ? 'Reached bottom of scroll container.'
              : (dx < 0 && sc.atLeft) ? 'Reached start of scroll container.'
              : (dx > 0 && sc.atRight) ? 'Reached end of scroll container.'
              : 'Scrolled target container.';
            return finish({
              ok: true,
              verified: true,
              scroll: sc,
              ...(afterSc ? { revision: afterSc.revision, snapshot: this.snapshot(afterSc, { ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline.cacheKey }) } : {}),
              feedback: scFeedback,
            });
          }
          if (type === 'pasteContent') {
            const fmt = ['html', 'tsv'].includes(options.format) ? options.format : 'text';
            const rawContent = typeof options.content === 'string' ? options.content : (typeof text === 'string' ? text : '');
            if (!rawContent || rawContent.length > 100_000) throw contextError('invalid_text', 'pasteContent requires content up to 100,000 characters.');
            const plain = rawContent;
            const html = fmt === 'html' ? sanitizeHtmlFragment(rawContent) : fmt === 'tsv' ? tsvToHtmlTable(rawContent) : '';
            attempted = dispatched = true;
            let pasted = await this.withNode(target, async call => {
              const first = await call(function syntheticPaste(p, h, f) {
                const NON_TEXT = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
                if (!this.isConnected || this.closest?.('[inert]') || this.matches?.(':disabled,[aria-disabled="true"]')) {
                  return { ok: false, code: 'not_editable' };
                }
                const isEditableNode = el => {
                  if (!el || !el.isConnected || el.closest?.('[inert]') || el.matches?.(':disabled,[aria-disabled="true"]')) return false;
                  const isInp = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !NON_TEXT.has((el.type || 'text').toLowerCase()));
                  return (isInp && !el.readOnly) || Boolean(el.isContentEditable);
                };
                this.focus?.({ preventScroll: false });
                let dest = this;
                if (!isEditableNode(dest)) {
                  let active = document.activeElement;
                  for (let d = 0; active && active.shadowRoot && active.shadowRoot.activeElement && d < 12; d++) {
                    active = active.shadowRoot.activeElement;
                  }
                  if (active && (this.contains(active) || active.getRootNode?.()?.host === this) && isEditableNode(active)) {
                    dest = active;
                  } else {
                    return { ok: false, code: 'not_editable' };
                  }
                }
                const isInput = dest.tagName === 'TEXTAREA' || (dest.tagName === 'INPUT' && !NON_TEXT.has((dest.type || 'text').toLowerCase()));
                const readVal = () => isInput ? String(dest.value ?? '') : String(dest.innerText ?? dest.textContent ?? '');
                const beforeText = readVal();
                const dt = new DataTransfer();
                dt.setData('text/plain', p);
                if (h) dt.setData('text/html', h);
                const ev = new ClipboardEvent('paste', { bubbles: true, composed: true, cancelable: true, clipboardData: dt });
                const notCanceled = dest.dispatchEvent(ev);
                let afterText = readVal();
                let handledByPage = !notCanceled && (afterText !== beforeText || beforeText === p);
                let fallbackUsed = false;
                if (notCanceled) {
                  if (h && dest.isContentEditable) fallbackUsed = document.execCommand('insertHTML', false, h);
                  else if (isInput) {
                    const s = dest.selectionStart ?? dest.value.length;
                    const e = dest.selectionEnd ?? dest.value.length;
                    dest.setRangeText(p, s, e, 'end');
                    dest.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: p }));
                    dest.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                    fallbackUsed = true;
                  } else if (dest.isContentEditable) fallbackUsed = document.execCommand('insertText', false, p);
                  afterText = readVal();
                  if (fallbackUsed && afterText === beforeText && beforeText !== p) fallbackUsed = false;
                }
                return { ok: true, editable: true, handledByPage, fallbackUsed, beforeText, afterText, format: f };
              }, [plain, html, fmt]);
              if (!first?.ok || !first.editable) return first;
              if (!first.handledByPage && !first.fallbackUsed) {
                const stillFocused = await call(function verifyEditableFocus() {
                  const NON_TEXT = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
                  let active = document.activeElement;
                  for (let d = 0; active && active.shadowRoot && active.shadowRoot.activeElement && d < 12; d++) {
                    active = active.shadowRoot.activeElement;
                  }
                  if (!active || !active.isConnected) return false;
                  const isInp = active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && !NON_TEXT.has((active.type || 'text').toLowerCase()));
                  return (isInp && !active.readOnly) || Boolean(active.isContentEditable);
                }).catch(() => false);
                if (!stillFocused) return { ok: false, code: 'not_editable' };
                await this.checkTargetDocument(target);
                await this.command('Input.insertText', { text: plain }, target.sessionId);
                const postText = await call(function readAfterCdpPaste() {
                  const NON_TEXT = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
                  let dest = this;
                  const isInpSelf = dest.tagName === 'TEXTAREA' || (dest.tagName === 'INPUT' && !NON_TEXT.has((dest.type || 'text').toLowerCase()));
                  if (!isInpSelf && !dest.isContentEditable) {
                    let active = document.activeElement;
                    for (let d = 0; active && active.shadowRoot && active.shadowRoot.activeElement && d < 12; d++) {
                      active = active.shadowRoot.activeElement;
                    }
                    if (active) dest = active;
                  }
                  const isInp = dest.tagName === 'TEXTAREA' || (dest.tagName === 'INPUT' && !NON_TEXT.has((dest.type || 'text').toLowerCase()));
                  return isInp ? String(dest.value ?? '') : String(dest.innerText ?? dest.textContent ?? '');
                }).catch(() => '');
                const cdpConfirmed = postText !== first.beforeText || (first.beforeText === plain && postText === plain);
                return { ok: cdpConfirmed, editable: true, handledByPage: false, fallbackUsed: cdpConfirmed, cdpInsertText: cdpConfirmed, format: fmt };
              }
              return { ok: true, editable: true, handledByPage: first.handledByPage, fallbackUsed: first.fallbackUsed, format: fmt };
            });
            if (!pasted?.editable) {
              return finish({
                ok: false,
                verified: false,
                code: 'not_editable',
                error: 'pasteContent requires an editable input, textarea, or contenteditable target.',
              });
            }
            const afterPaste = await this.readCurrent(false, false, before.scopedFrameId).catch(() => null);
            const pasteVerified = Boolean(pasted?.handledByPage || pasted?.fallbackUsed);
            const { editable: _ed, ...publicPaste } = pasted;
            return finish({
              ok: pasteVerified,
              verified: pasteVerified,
              ...(!pasteVerified ? { code: 'paste_unconfirmed', error: 'The editor did not accept the pasted content.' } : {}),
              paste: publicPaste,
              ...(afterPaste ? { revision: afterPaste.revision, snapshot: this.snapshot(afterPaste, { ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline.cacheKey }) } : {}),
              feedback: pasteVerified ? 'Dispatched isolated synthetic paste onto target.' : 'Paste was dispatched, but the editable target did not change.',
            });
          }
          if (selectingFiles) {
            const onDispatch = () => { attempted = dispatched = true; };
            if (usingChooser) {
              releaseSurface = await this.nativeSurface?.();
              if (!releaseSurface && (this.presented === false || this.view.getVisible?.() === false)) {
                throw contextError('input_surface_unavailable', 'The trusted input surface is unavailable.');
              }
            }
            const upload = droppingFiles
              ? await this.dropFiles(target, selectedFiles, onDispatch)
              : usingChooser
                ? await this.uploadChooser(target, selectedFiles, onDispatch, signal, { actionStartedAt })
                : await this.upload(target, selectedFiles, onDispatch, false, { actionStartedAt });
            if (!droppingFiles && options.receiptOnly) {
              return finish({
                ok: true,
                verified: true,
                upload,
                feedback: 'The file selection was verified on the original input.',
                page: { title: this.contents.getTitle(), url: this.contents.getURL(), source: before.source },
              });
            }
            const after = await this.readCurrent(false, false, before.scopedFrameId);
            const dropVerified = !droppingFiles || Boolean(
              upload.handled || after.effect !== before.effect || this.recentMutations.some(m => m.at >= actionStartedAt),
            );
            const receipt = {
              ok: true,
              verified: dropVerified,
              ...(droppingFiles && !dropVerified ? { state: 'unhandled' } : {}),
              upload: droppingFiles ? { ...upload, handled: dropVerified } : upload,
              feedback: droppingFiles
                ? (dropVerified ? 'The files were dropped onto the target drop zone.' : 'Drop events were dispatched, but the target did not handle dragover/drop.')
                : 'The file selection was verified on the original input.',
            };
            if (options.receiptOnly) return finish({ ...receipt,
              page: { title: this.contents.getTitle(), url: this.contents.getURL(), revision: after.revision, source: before.source } });
            return finish({ ...receipt, snapshot: this.snapshot(after,
              { ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline.cacheKey }) });
          }
          if (settingCheckbox) {
            priorChecked = checkboxState(target.data.state?.checked);
            if (priorChecked === undefined || target.data.state?.readonly === true) {
              throw contextError('not_actionable', 'The checkbox needs a readable two-state value and must allow changes.');
            }
            if (priorChecked === checked) {
              await this.confirmCheckbox(target, checked);
              return finish({ ok: true, verified: true, state: 'already_satisfied', changed: false, checked, target: resolvedMatch,
                feedback: 'The checkbox was already in the requested state.', snapshot: baseline });
            }
          }
        }
        if ((type === 'click' || alternatePointer) && target?.record?.label) {
          liveBefore = await this.readBoundRow(target);
          if (liveBefore && normalized(liveBefore.label) !== normalized(target.record.label)) {
            throw contextError('stale_ref', 'The row identity changed. Read the target before clicking.');
          }
          if (liveBefore) rowBefore = liveBefore.fields.slice(0, 8);
        }
        if (condition.targetText && !liveBefore) throw contextError('invalid_target', 'The target row needs a readable visible state.');
        if (target?.record && Array.isArray(options.excludedRecordIds) && options.excludedRecordIds.includes(normalized(rowId(liveBefore || target.record)))) {
          throw contextError('excluded_record', 'The user excluded this record.');
        }
        if (target?.record && Array.isArray(options.excludedRecordLabels) &&
            options.excludedRecordLabels.some(label => includesIdentity(target.record.label, label))) {
          throw contextError('excluded_record', 'The user excluded this record.');
        }
        if (condition.targetText) {
          if (condition.recordId && normalized(rowId(liveBefore)) !== normalized(condition.recordId)) {
            throw contextError('invalid_target', 'The supplied record ID does not belong to the target row.');
          }
          const field = stateField(liveBefore, condition.targetField);
          if (!field) {
            const names = (liveBefore.namedFields || []).map(item => item.name).slice(0, 12);
            if (!names.length && stateField(liveBefore)) names.push('状态');
            throw contextError('ambiguous_field', names.length ? `Use one exact targetField from this row: ${names.join(', ')}.` :
              'No unique state field is readable in this row. Inspect its structure before clicking.');
          }
          boundField = field.name || condition.targetField;
        }
        const alreadyMatched = explicit && await matches(before, liveBefore);
        // For disappearance-only waitFor (e.g. click Save -> spinner appears -> spinner disappears),
        // initial absence means we must wait for post-dispatch appearance followed by disappearance (#DB-P2-3).
        const waitAppearThenDisappear = Boolean(isDisappearanceOnly && alreadyMatched);
        if (condition.targetText && alreadyMatched) {
          return finish({ ok: true, verified: true, state: 'already_satisfied', changed: false,
            target: resolvedMatch,
            feedback: 'The target row already has the requested state.', snapshot: baseline });
        }
        if (match && alreadyMatched && !waitAppearThenDisappear) return finish({ ok: false, verified: false, code: 'condition_already_present',
          error: 'The expected condition is already present. Inspect the state before clicking.', target: resolvedMatch });
        const storedAction = operationId && this.actionReceipts.get(operationId);
        if (storedAction && liveBefore) {
          storedAction.check = { target, identity: rowIdentity(liveBefore), field: boundField || (condition.targetText ? '状态' : undefined),
            expected: condition.targetText || condition.text, url: before.url };
        }
        const closingDialog = type === 'click' && DISMISS_LABEL.test(target?.data.name || '')
          ? before.elements.find(entry => isVisibleDialog(entry) &&
            entry.document === target.document && target.ancestors.includes(entry.backendId)) :
          type === 'press' && key === 'Escape' ? before.elements.find(entry => isVisibleDialog(entry) &&
            (!target || (entry.document === target.document && (entry.backendId === target.backendId || target.ancestors.includes(entry.backendId))))) : undefined;
        const detailAction = type === 'click' && !explicit && target?.record?.label &&
          /查看|详情|展开|打开|编辑|\b(?:details?|view|expand|open|edit)\b/i.test(target.data.name);
        const openPanels = detailAction ? await this.withNode(target, call => call(controlPanels)) : null;
        const panelIds = new Set(Array.isArray(openPanels) ? openPanels.map(panel => panel.id) : []);
        if (popupInput && target?.data.role === 'link') {
          expectedTabUrl = await this.withNode(target, call => call(linkDestination));
        }
        signal?.throwIfAborted();
        downloads.attach();
        if (!visualPointer && (selectsTarget || editsFocus || type === 'scroll' || type === 'press')) {
          releaseSurface = await this.nativeSurface?.();
        }
        const nativeInput = Boolean(releaseSurface) || (this.presented !== false && this.view.getVisible?.() !== false);
        if ((selectsTarget || visualPointer || editsFocus || type === 'press') && !nativeInput) {
          throw contextError('input_surface_unavailable', 'The trusted input surface is unavailable.');
        }
        let initialScroll, scrollFrame, wheelRoute, wheelBefore;
        let beforeOverlaysCount = 0;
        let verified = false;
        // Arm dialogAction policy ONLY right before verified input dispatch (never before ref/stale validation, #DB-P1-3).
        if (visualPointer) {
          if (type === 'clickAt') {
            const preOv = await this.pageEval(before.frameId, detectCoveringOverlays, [], undefined).catch(() => null);
            beforeOverlaysCount = Array.isArray(preOv) ? preOv.length : 0;
          }
          const [point, to] = await this.visualPoints(options, before.revision);
          const route = type === 'drag' ? { point, frameId: before.frameId } : await this.visualRoute(point, before);
          if (route.sessionId) await this.visualPoints(options, before.revision);
          signal?.throwIfAborted();
          if (type === 'wheelAt') {
            wheelRoute = route;
            wheelBefore = await this.pageEval(route.frameId, scrollChain, [route.point], route.sessionId).catch(() => null);
            await this.visualPoints(options, before.revision);
            attempted = dispatched = true;
            armDialogPolicy?.();
            await this.command('Input.dispatchMouseEvent', { ...route.point, type: 'mouseWheel',
              deltaX: options.deltaX ?? 0, deltaY: options.deltaY ?? 0 }, route.sessionId);
          } else {
            await sendPointer((method, params) => this.command(method, params, route.sessionId), type, route.point, {
              to, onDispatch: () => { attempted = dispatched = true; armDialogPolicy?.(); markPopupInput(); }, beforeRepeat: () => this.visualPoints(options, before.revision),
            });
          }
          verified = type === 'hoverAt';
        } else if (editsFocus) {
          verified = await this.editFocus(options, () => { attempted = dispatched = true; armDialogPolicy?.(); }, signal);
        } else if (type === 'press') {
          let pressTarget = target;
          if (!pressTarget && options.focusId) {
            const focusTarget = this.focusAnchor;
            if (!focusTarget || focusTarget.focusId !== options.focusId) {
              throw contextError('stale_focus', 'Read the current editing focus before sending keys.');
            }
            const active = await this.activeEditor();
            if (!active || active.document !== focusTarget.document || active.backendId !== focusTarget.backendId ||
                active.sessionId !== focusTarget.sessionId) {
              throw contextError('stale_focus', 'Editing focus moved before sending keys.');
            }
            pressTarget = focusTarget;
          }
          const frame = before.framesById.get(options.frameId || before.frameId);
          if (!pressTarget && !frame) throw contextError('frame_unavailable', 'The requested keyboard frame is no longer available.');
          attempted = true;
          armDialogPolicy?.();
          verified = await this.press(pressTarget || { document: documentKey(frame), sessionId: frame.sessionId }, key, markPopupInput);
        } else if (type === 'selectOption') {
          attempted = true;
          selection = await this.selectOption(target, option, () => { dispatched = true; armDialogPolicy?.(); });
          verified = selection.selected;
        } else if (target) {
          attempted = true;
          const liveCheck = liveBefore && { identity: rowIdentity(liveBefore), expected: condition.targetText,
            field: boundField, previous: stateField(liveBefore, boundField)?.value };
          verified = type === 'fill' ? (armDialogPolicy?.(), await this.fill(target, text, nativeInput))
            : await this.click(target, nativeInput, priorChecked, liveCheck, type === 'hover', type,
              type === 'click' || alternatePointer ? () => { dispatched = true; armDialogPolicy?.(); markPopupInput(); } : undefined,
              modifierMask(options.modifiers), () => { clickScrolled = true; });
          if (verified?.alreadySatisfied) {
            rowAfter = recordFields(verified.row);
            textEvidence = { record: verified.row.label, source: 'target_row', text: verified.text, ...(boundField ? { field: boundField } : {}) };
            return finish({ ok: true, verified: true, state: 'already_satisfied', changed: false,
              feedback: 'The target field reached the requested state before input.', snapshot: baseline });
          }
        } else if (type === 'navigate') {
          const destination = originUrl(url);
          attempted = true;
          armDialogPolicy?.();
          await loadWithinDeadline(this.contents, destination, options.timeoutMs);
          verified = true;
        } else if (type === 'back') {
          if (!this.contents.navigationHistory.canGoBack()) throw contextError('no_history', 'No previous page is available.');
          attempted = true;
          armDialogPolicy?.();
          this.contents.navigationHistory.goBack();
        } else if (type === 'reload') {
          attempted = true;
          armDialogPolicy?.();
          const reloadRequestedAt = performance.now();
          const reloadWait = typeof this.contents.once === 'function' ? new Promise(resolve => {
            const timer = setTimeout(() => { cleanup(); resolve(); }, 5000);
            timer.unref?.();
            let startedNewLoad = false;
            const onStart = () => { startedNewLoad = true; };
            const onFinish = () => {
              if (startedNewLoad || performance.now() - reloadRequestedAt >= 100) {
                cleanup();
                resolve();
              }
            };
            const onStop = () => { if (startedNewLoad) { cleanup(); resolve(); } };
            const cleanup = () => {
              clearTimeout(timer);
              this.contents.off?.('did-start-loading', onStart);
              this.contents.off?.('did-start-navigation', onStart);
              this.contents.off?.('did-navigate', onStart);
              this.contents.off?.('did-finish-load', onFinish);
              this.contents.off?.('did-stop-loading', onStop);
            };
            this.contents.on?.('did-start-loading', onStart);
            this.contents.on?.('did-start-navigation', onStart);
            this.contents.on?.('did-navigate', onStart);
            this.contents.on?.('did-finish-load', onFinish);
            this.contents.on?.('did-stop-loading', onStop);
          }) : null;
          this.contents.reload();
          if (reloadWait) await reloadWait;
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

        signal?.throwIfAborted();
        dispatched = type !== 'selectOption' || selection.changed;
        const deadline = performance.now() + timeout;
        let extendedDeadline = deadline;
        const actionMutationsNow = () => this.recentMutations.filter(m => m.at >= actionStartedAt);
        const pendingWritesNow = () => [...this.mutationPending.values()].filter(m => m.at >= actionStartedAt && !m.telemetry);
        const hasPendingWrite = () => pendingWritesNow().length > 0;
        const hasPendingRead = () => {
          const nowTs = Date.now();
          return [...this.readPending.values()].some(m => m.at >= actionStartedAt && nowTs - m.at < 5000);
        };
        const hasSucceededWrite = () => actionMutationsNow().some(m => m.ok && !m.telemetry);
        const downloadOnly = Boolean(condition.download && !condition.text && !condition.url && !condition.selector);
        if (downloadOnly) await downloads.wait(timeout, signal);
        if (options.receiptOnly === true && downloadOnly && typeof condition.download === 'string' && downloads.matched) {
          return finish({ ok: true, verified: true, feedback: 'The expected download completed.', download: downloads.current,
            ...(resolvedMatch ? { target: resolvedMatch } : {}),
            page: { title: this.contents.getTitle(), url: this.contents.getURL() } });
        }
        if (!options.fullAfter && condition.targetText && !liveBefore.hasDialog) {
          const local = await this.waitForBoundRow(target, liveBefore, condition.targetText, boundField, before.url, deadline, signal);
          if (local) {
            rowAfter = local.row.fields.slice(0, 8);
            textEvidence = { record: liveBefore.label, source: 'target_row', text: local.matched, ...(boundField ? { field: boundField } : {}) };
            return finish({ ok: true, verified: true, changed: true,
              target: { ref, name: target.data.name, record: liveBefore.label, frameId: target.frameId },
              feedback: 'The requested state was verified in the same target row.',
              page: { title: this.contents.getTitle(), url: before.url, source: before.source } });
          }
        }
        let version = this.signals.version;
        let after = await this.readCurrent(false, false, before.scopedFrameId);
        // Settle blank/loading frame right after reload or cross-document redirect (#B14 / #F6).
        const readReadyState = async () => {
          try {
            const res = await this.command('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
            return res?.result?.value || 'complete';
          } catch {
            return 'complete';
          }
        };
        const hasVisibleActionable = cur => cur.elements.some(e => ACTIONABLE.has(e.data.role) && e.data.inView !== false);
        const needsHydrate = type === 'reload' || after.key !== before.key || (after.url !== before.url && !after.elements.length);
        if (needsHydrate) {
          let readyState = await readReadyState();
          const hydrateStart = performance.now();
          const maxHydrateMs = type === 'reload' ? 2200 : 1800;
          const hydrateUntil = hydrateStart + maxHydrateMs;
          while (performance.now() < hydrateUntil) {
            const emptyOrLoading = !after.elements.length || readyState === 'loading' || (!after.title && hasPendingRead());
            const missingActionable = !hasVisibleActionable(after) && (performance.now() - hydrateStart < (hasPendingRead() ? 1500 : 900));
            if (!emptyOrLoading && !missingActionable) break;
            await this.signals.wait(version, Math.min(200, hydrateUntil - performance.now()), signal).catch(() => {});
            version = this.signals.version;
            after = await this.readCurrent(false, false, before.scopedFrameId);
            readyState = await readReadyState();
          }
        } else if (after.url !== before.url && after.title === before.title && after.key === before.key) {
          await this.signals.wait(version, 350, signal).catch(() => {});
          version = this.signals.version;
          after = await this.readCurrent(false, false, before.scopedFrameId);
        }
        const newDocument = () => after.key !== before.key || after.url !== before.url;
        const scrolled = async () => {
          const route = after.framesById.get(scrollFrame.id);
          if (!route || documentKey(route) !== documentKey(scrollFrame)) return false;
          const state = route.id !== route.rootFrameId ? await this.pageEval(route.id, readScroll, [], route.sessionId)
            : after.viewports.get(route.sessionId);
          return Boolean(state && (state.pageX !== initialScroll.pageX || state.pageY !== initialScroll.pageY));
        };
        const changed = async () => {
          if (type === 'scroll') return scrolled();
          if (verifiedTab()) return true;
          if (!target?.record) return after.effect !== before.effect;
          if (!detailAction) return false;
          if (newDocument()) {
            const identity = rowId(liveBefore) || target.record.label;
            const search = (() => { try { return decodeURIComponent(after.url); } catch { return after.url; } })();
            if (includesIdentity(search, identity) || includesIdentity(after.title, identity)) {
              openedDetail = { url: after.url, record: target.record.label };
              return true;
            }
            return false;
          }
          const panels = await this.withNode(target, call => call(controlPanels)).catch(() => []);
          const revealed = panels.find(panel => !panelIds.has(panel.id));
          const expanded = after.elements.find(entry => entry.document === target.document && entry.backendId === target.backendId);
          const region = after.elements.find(({ data, document }) => document === target.document && ['region', 'heading'].includes(data.role) &&
            data.inView !== false && includesIdentity(data.name, target.record.label) && /详情|编辑|\b(?:details?|edit)\b/i.test(data.name) &&
            !before.elements.some(entry => entry.data.ref === data.ref && entry.data.inView !== false));
          if (revealed || region || (expanded?.data.state?.expanded === true && target.data.state?.expanded === false)) {
            openedDetail = { record: target.record.label, ...(revealed ? { ...revealed } : {}),
              ...(region ? { ref: region.data.ref, name: region.data.name } : {}) };
            return true;
          }
          return false;
        };
        let sawDisappearanceTargetPresent = !waitAppearThenDisappear;
        const confirmed = async () => {
          const nowMatched = await matches(after);
          if (waitAppearThenDisappear) {
            if (!nowMatched) {
              sawDisappearanceTargetPresent = true;
              return false;
            }
            return sawDisappearanceTargetPresent;
          }
          return nowMatched && (!alreadyMatched || (type === 'fill' && verified)
            || (['navigate', 'back', 'reload'].includes(type) && newDocument()));
        };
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
        const readOutcome = async () => {
          if (!explicit && type === 'wheelAt' && after.key === before.key) {
            if (!Array.isArray(wheelBefore)) return after.effect !== before.effect;
            const positions = await this.pageEval(wheelRoute.frameId, scrollChain, [wheelRoute.point], wheelRoute.sessionId).catch(() => null);
            return Array.isArray(positions) && positions.some((position, index) => wheelBefore[index] &&
              (position[0] !== wheelBefore[index][0] || position[1] !== wheelBefore[index][1]));
          }
          if (!explicit && (visualPointer || alternatePointer || editsFocus)) return verified;
          if (!settingCheckbox) {
            if (explicit) return confirmed();
            return verified || await changed() || hasSucceededWrite();
          }
          if (modal || after.truncated) return false;
          // A checkbox/switch can rename itself to describe the next action (#B11).
          const current = after.elements.find(entry => entry.document === target.document &&
            entry.backendId === target.backendId && ['checkbox', 'switch'].includes(entry.data.role));
          if (!current || checkboxState(current.data.state?.checked) !== checked) return false;
          if (target.record && current.record?.key !== target.record.key) return false;
          if (target.checkboxCaption) {
            return current.checkboxCaption?.backendId === target.checkboxCaption.backendId &&
              labelKey(current.checkboxCaption.text) === labelKey(target.checkboxCaption.text);
          }
          return true;
        };
        let outcome = await readOutcome();
        const conditionCanVerify = (!alreadyMatched || waitAppearThenDisappear || Boolean(closingDialog) ||
          ['fill', 'navigate', 'back', 'reload'].includes(type)) &&
          (explicit || type === 'wheelAt' || (!visualPointer && !alternatePointer && !editsFocus));
        const maxWriteDeadline = Math.max(deadline, performance.now() + 2600);
        while (conditionCanVerify && !downloadOnly && !outcome && !closedDialog) {
          if (modal) break;
          // Dynamically extend settle window up to 2.5s whenever an async write (POST/PUT/PATCH/DELETE) is in flight (#R4).
          if (!explicit && hasPendingWrite()) {
            extendedDeadline = Math.min(maxWriteDeadline, Math.max(extendedDeadline, performance.now() + 2000));
          }
          const now = performance.now();
          if (now >= extendedDeadline) break;
          const pollSlice = waitAppearThenDisappear && !sawDisappearanceTargetPresent ? 60 : (this.signals.ready ? 350 : 100);
          await this.signals.wait(version, Math.min(pollSlice, extendedDeadline - now), signal);
          version = this.signals.version;
          after = await this.readCurrent(false, false, before.scopedFrameId);
          modal = newModal();
          closedDialog = didCloseDialog();
          outcome = await readOutcome();
        }
        // #R5: Settle SPA history.pushState / replaceState transitions so title and main DOM reflect the NEW route.
        const isSpaRouteChange = (() => {
          if (after.url === before.url || after.key !== before.key || !['click', 'press', 'clickAt'].includes(type)) return false;
          try {
            const u0 = new URL(before.url), u1 = new URL(after.url);
            if (u0.origin === u1.origin && u0.pathname === u1.pathname && u0.search === u1.search) return false; // pure #hash jump
          } catch {}
          return true;
        })();
        if (isSpaRouteChange) {
          const beforeRefSet = new Set(before.elements.map(e => e.data.ref));
          const beforeHeadings = new Set(before.elements
            .filter(e => e.data.role === 'heading' && e.data.name)
            .map(e => `${e.data.ref}:${e.data.name}`));
          const isDomSwapped = cur => {
            if (cur.title && cur.title !== before.title) return true;
            if (!beforeRefSet.size) return cur.elements.length > 0;
            // Detect heading or main-content swap even when a large persistent sidebar keeps overall ref overlap high (#R5).
            if (cur.elements.some(e => e.data.role === 'heading' && e.data.name && !beforeHeadings.has(`${e.data.ref}:${e.data.name}`))) {
              return true;
            }
            let surviving = 0;
            let addedActionable = 0;
            for (const e of cur.elements) {
              if (beforeRefSet.has(e.data.ref)) surviving++;
              else if (ACTIONABLE.has(e.data.role)) addedActionable++;
            }
            const removed = beforeRefSet.size - surviving;
            if (removed >= 1 && addedActionable >= 1) return true;
            const overlap = surviving / Math.max(1, Math.min(beforeRefSet.size, cur.elements.length));
            return cur.elements.length > 0 && overlap < 0.78;
          };
          const spaEnd = performance.now() + 1800;
          let swappedAt = isDomSwapped(after) ? performance.now() : 0;
          while (performance.now() < spaEnd) {
            if (swappedAt && !hasPendingRead() && performance.now() - swappedAt >= 140) break;
            await this.signals.wait(version, Math.min(200, spaEnd - performance.now()), signal).catch(() => {});
            version = this.signals.version;
            after = await this.readCurrent(false, false, before.scopedFrameId);
            if (isDomSwapped(after)) {
              if (!swappedAt || hasPendingRead()) swappedAt = performance.now();
            }
          }
        }
        if (target?.record) {
          const row = after.records.get(target.record.key);
          if (row && normalized(row.label) === normalized(target.record.label)) rowAfter = recordFields(row);
        }
        const actionMutations = actionMutationsNow();
        const pendingMutationsList = pendingWritesNow().map(({ method, path: p }) => ({ method, path: p }));
        const writeSucceeded = hasSucceededWrite();
        const writePending = !writeSucceeded && pendingMutationsList.length > 0;
        let clickAtDismissedOverlay = false;
        if (type === 'clickAt' && !explicit) {
          if (beforeOverlaysCount > 0 || after.effect === before.effect) {
            await delay(120);
            after = await this.readCurrent(false, false, before.scopedFrameId).catch(() => after);
          }
          if (beforeOverlaysCount > 0) {
            const postOv = await this.pageEval(after.frameId, detectCoveringOverlays, [], undefined).catch(() => null);
            const afterOverlaysCount = Array.isArray(postOv) ? postOv.length : 0;
            if (afterOverlaysCount < beforeOverlaysCount) clickAtDismissedOverlay = true;
          }
        }
        const diff = buildSemanticDiff(before, after, actionMutations);
        if (explicit) verified = !modal && outcome;
        else if (type === 'back' || type === 'reload') verified = newDocument() || after.elements.length > 0;
        else if (type === 'scroll' || type === 'wheelAt') verified = outcome;
        else if (type === 'clickAt') verified = Boolean(verified || clickAtDismissedOverlay || (diff?.removedCount > 0) || after.effect !== before.effect || writeSucceeded);
        else if (type === 'click' || settingCheckbox) verified = !modal && (outcome || (!settingCheckbox && writeSucceeded));
        let feedback = verified ? (explicit ? 'The expected page state was verified.' : writeSucceeded ? 'The browser observed a successful write request for this action.' : 'The browser reported the resulting state.')
          : writePending ? 'A write request is still in flight; observe before retrying to avoid duplicate submission.'
          : 'The action ran, but its effect could not be verified.';
        if (settingCheckbox && verified) feedback = 'The toggle control is in the requested state.';
        if (openedDetail && verified) feedback = 'The detail view for the target record opened.';
        if (verifiedTab()) feedback = 'A new tab was opened in this Profile.';
        const blocker = !verified && modal ? { kind: 'dialog', ...modal.data, frameId: modal.frameId,
          revision: after.revision, actions: dialogActions(after, modal) } : undefined;
        if (!verified && alreadyMatched) feedback = 'The expected condition was already present before the action.';
        else if (!verified && explicit) feedback = 'The action ran, but the expected condition did not appear.';
        const dialogClosed = closedDialog ? { ref: closingDialog.data.ref, name: closingDialog.data.name, frameId: closingDialog.frameId } : undefined;
        if (dialogClosed) feedback = 'The dialog closed. Continue the remaining task from the refreshed page.';
        if (blocker) feedback = 'A new modal opened before the expected page state could be verified.';
        const download = downloads.current;
        const state = verified && !explicit ? (openedDetail ? 'opened_detail' : verifiedTab() ? 'opened_window' :
          ['hover', 'hoverAt'].includes(type) ? 'pointer_moved' : type === 'press' ? 'key_sent' :
            type === 'selectOption' && !dispatched ? 'already_satisfied' : undefined)
          : (!verified && writePending && !modal ? 'pending_async' : undefined);
        const inputFocus = dispatched && !blocker && ['clickAt', 'dblclick'].includes(type)
          ? await this.rememberFocus().catch(() => undefined) : undefined;
        const focused = inputFocus && !explicit && !verified;
        return finish({ ok: true, verified: Boolean(verified || focused), ...(inputFocus && { focus: inputFocus }),
          ...(state || focused ? { state: state || 'focus_acquired' } : {}),
          ...(writePending ? { pendingMutations: pendingMutationsList } : {}),
          feedback: focused ? 'The browser identified the current editing focus.' : feedback, ...(download ? { download } : {}), ...(blocker ? { blocker } : {}),
          ...(matchedResponse ? { response: matchedResponse } : {}),
          ...(settingCheckbox && verified ? { changed: true, checked } : {}),
          ...(resolvedMatch ? { target: resolvedMatch } : {}),
          ...(dialogClosed ? { dialogClosed } : {}),
          ...(diff ? { diff } : {}),
          snapshot: this.snapshot(after, { ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline.cacheKey }) });
      } catch (error) {
        if ((error?.code === 'target_closed' || this.contents.isDestroyed?.()) && this.openerWindowId) {
          return finish({
            ok: true,
            verified: true,
            code: 'popup_closed_return_to_opener',
            state: 'popup_closed',
            openerWindowId: this.openerWindowId,
            feedback: 'The popup window closed after the action. Continue from openerWindowId.',
          });
        }
        const known = typeof error.code === 'string' && /^[a-z_]+$/u.test(error.code);
        let blocker;
        let snapshot;
        if (error.hit?.backendNodeId || clickScrolled) {
          // Always refresh live snapshot if click scrolled the viewport before failing (#B9) so follow-up capture gets fresh revision.
          const current = (!clickScrolled && beforeSignals === this.signals.version)
            ? before
            : await this.readCurrent(false, false, before?.scopedFrameId).catch(() => before);
          if (error.hit?.backendNodeId) {
            blocker = await this.describeBlocker(error.hit, current).catch(() => undefined);
          }
          if (current && (blocker || clickScrolled)) {
            snapshot = this.snapshot(current, {
              ...snapshotOptions, since: options.fullAfter ? undefined : options.since || baseline?.cacheKey,
            });
          }
        }
        return finish({ ok: false, verified: false, code: known ? error.code : (attempted ? 'outcome_unknown' : 'browser_error'),
          ...(blocker ? { blocker } : {}), ...(snapshot ? { snapshot } : {}),
          error: known ? error.message : (attempted ? 'The browser could not confirm the outcome. Observe before retrying.' : 'The browser could not complete this operation.') });
      } finally {
        if (responseWaitListener) this.mutationListeners.delete(responseWaitListener);
        if (responseWaitAcquired) void this.contents.releaseNetworkDomain?.().catch(() => {});
        if (!popupFinalizing && this.popupEvidence === popups) this.popupEvidence = undefined;
        releaseSurface?.();
        downloads?.close();
        this.maybePruneHandles();
      }
    });
  }
}

module.exports = { BrowserEngine, sanitizeHtmlFragment };
