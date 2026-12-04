'use strict';

function chooserCandidate(node) {
  const role = node.role?.value?.toLowerCase();
  return !node.ignored && node.backendDOMNodeId !== undefined &&
    (role === 'button' || role === 'labeltext' ||
      (role === 'generic' && node.properties?.some(property => property.name === 'focusable' && property.value?.value === true)));
}

function chooserControls(document, strings, candidates = new Set()) {
  const nodes = document.nodes;
  const tags = nodes?.nodeName || [];
  const inputTag = strings.indexOf('INPUT');
  if (!candidates.size || inputTag < 0 || !tags.includes(inputTag)) return new Set();
  const files = [];
  const ids = new Map();
  const owners = new Map();
  const siblings = new Map();
  for (const [index, tag] of tags.entries()) {
    const candidate = tag !== inputTag && candidates.has(nodes.backendNodeId[index]);
    if (tag !== inputTag && !candidate) continue;
    const raw = nodes.attributes?.[index] || [];
    const attrs = new Map();
    for (let offset = 0; offset < raw.length; offset += 2) attrs.set(strings[raw[offset]], strings[raw[offset + 1]]);
    const parent = nodes.parentIndex[index];
    if (tag === inputTag && attrs.get('type')?.toLowerCase() === 'file') {
      files.push(index);
      if (attrs.get('id')) ids.set(attrs.get('id'), (ids.get(attrs.get('id')) || 0) + 1);
    }
    if (candidate) {
      owners.set(index, attrs);
      siblings.set(parent, (siblings.get(parent) || 0) + 1);
    }
  }
  const descendants = new Map(), directFiles = new Map();
  for (const index of files) {
    const parent = nodes.parentIndex[index];
    directFiles.set(parent, (directFiles.get(parent) || 0) + 1);
    for (let depth = 0, ancestor = parent; depth < 8 && ancestor >= 0; depth++, ancestor = nodes.parentIndex[ancestor]) {
      if (owners.has(ancestor)) descendants.set(ancestor, (descendants.get(ancestor) || 0) + 1);
    }
  }
  const result = new Set();
  for (const [index, attrs] of owners) {
    const parent = nodes.parentIndex[index];
    const linked = (attrs.get('aria-controls') || '').trim().split(/\s+/u).filter(id => ids.get(id) === 1);
    const simpleWrapper = ['DIV', 'SPAN', 'SECTION'].includes(strings[tags[parent]]);
    if (ids.get(attrs.get('for')) === 1 || linked.length === 1 || descendants.get(index) === 1 ||
        (simpleWrapper && directFiles.get(parent) === 1 && siblings.get(parent) === 1)) result.add(nodes.backendNodeId[index]);
  }
  return result;
}

// Serialized into Chromium to identify the one file input that belongs to the
// observed control. The CDP chooser event must match that same input.
function ownedUploadInput() {
  if (!this.isConnected || !this.matches('button,[role="button"],[tabindex],label') ||
      this.closest('[aria-disabled="true"],[inert]') || this.matches(':disabled') ||
      (this.localName === 'button' && this.type === 'submit' && this.form)) return null;
  const files = new Set();
  const selector = 'input[type="file"]';
  if (this.localName === 'label' && this.control?.matches(selector)) files.add(this.control);
  for (const id of (this.getAttribute('aria-controls') || '').trim().split(/\s+/u)) {
    const linked = id && this.getRootNode().getElementById(id);
    if (linked?.matches?.(selector)) files.add(linked);
  }
  for (const field of this.querySelectorAll(selector)) files.add(field);
  if (!files.size && this.parentElement?.matches('div,span,section')) {
    const peers = [...this.parentElement.children];
    if (!peers.some(peer => peer !== this && peer.matches('button,[role="button"],[tabindex],label,a[href]'))) {
      for (const field of peers) if (field.matches(selector)) files.add(field);
    }
  }
  if (files.size !== 1) return null;
  const [field] = files;
  return field.isConnected && !field.webkitdirectory && !field.matches(':disabled') &&
    !field.closest('[aria-disabled="true"],[inert]') ? field : null;
}

module.exports = { chooserCandidate, chooserControls, ownedUploadInput };
