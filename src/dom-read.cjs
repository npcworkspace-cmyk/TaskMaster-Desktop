'use strict';

const fieldTypes = new Set(['text', 'number', 'link', 'attribute', 'boolean']);

function selectorValue(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 320) {
    throw Object.assign(new Error('A CSS selector between 1 and 320 characters is required.'), { code: 'invalid_selector' });
  }
  return value.trim();
}

function extractionOptions(options) {
  const selector = selectorValue(options.selector);
  const entries = Object.entries(options.fields || {});
  if (!entries.length || entries.length > 16) {
    throw Object.assign(new Error('Declare 1 to 16 extraction fields.'), { code: 'invalid_fields' });
  }
  const fields = entries.map(([name, spec]) => {
    if (!/^[\p{L}\p{N}_-]{1,48}$/u.test(name) || !spec || !fieldTypes.has(spec.type)) {
      throw Object.assign(new Error('Each field needs a valid name and type.'), { code: 'invalid_fields' });
    }
    if (spec.type === 'attribute' && !/^[a-z][a-z0-9:_-]{0,59}$/i.test(spec.attribute || '')) {
      throw Object.assign(new Error('Attribute fields require a valid HTML attribute name.'), { code: 'invalid_fields' });
    }
    return [name, { type: spec.type, selector: spec.selector ? selectorValue(spec.selector) : '', attribute: spec.attribute }];
  });
  return {
    selector, fields,
    offset: Number.isSafeInteger(options.offset) ? Math.max(0, options.offset) : 0,
    limit: Number.isInteger(options.limit) ? Math.max(1, Math.min(200, options.limit)) : 40
  };
}

function readRows({ selector, fields, offset, limit }) {
  const deepQueryAll = (root, sel, out = [], seen = new Set(), depth = 0) => {
    if (!root || depth > 10) return out;
    try {
      for (const el of root.querySelectorAll(sel)) {
        if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
    } catch {}
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) deepQueryAll(el.shadowRoot, sel, out, seen, depth + 1);
    }
    return out;
  };
  const lightMatches = document.querySelectorAll(selector);
  const elements = lightMatches.length ? Array.from(lightMatches) : deepQueryAll(document, selector);
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 480);
  let used = 0;
  function field(root, spec) {
    let el = spec.selector ? root.querySelector(spec.selector) : root;
    if (!el && spec.selector) {
      if (root.shadowRoot) el = deepQueryAll(root.shadowRoot, spec.selector)[0] || null;
      if (!el) el = deepQueryAll(root, spec.selector)[0] || null;
    }
    if (!el) return spec.type === 'boolean' ? false : null;
    if (el.matches('input[type=file]')) {
      const attribute = spec.attribute?.toLowerCase();
      return spec.type === 'attribute' && ['type', 'accept', 'multiple'].includes(attribute) && el.hasAttribute(attribute)
        ? normalize(el.getAttribute(attribute)) : null;
    }
    if (el.matches('input[type=password],input[type=hidden]')) return null;
    if (spec.type === 'boolean') return typeof el.checked === 'boolean' ? el.checked : true;
    if (spec.type === 'attribute') return el.hasAttribute(spec.attribute) ? normalize(el.getAttribute(spec.attribute)) : null;
    if (spec.type === 'link') {
      try {
        const value = el.getAttribute('href');
        if (!value) return null;
        const trimmed = value.trim();
        if (/^mailto:/i.test(trimmed)) {
          const clean = trimmed.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 320);
          return /^mailto:[^\s@/?#]+@[^\s@/?#]+/i.test(clean) ? clean : null;
        }
        if (/^tel:/i.test(trimmed)) {
          const clean = trimmed.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64);
          return /^tel:[+\d().\s-]{3,56}$/i.test(clean) ? clean : null;
        }
        const url = new URL(trimmed, document.baseURI);
        return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href.slice(0, 2048) : null;
      } catch { return null; }
    }
    const value = normalize(el.textContent);
    if (spec.type !== 'number') return value;
    const number = value.replace(/[ ,\u00a0]/g, '');
    return /^[-+]?\d+(\.\d+)?$/.test(number) && Number.isFinite(Number(number)) ? Number(number) : null;
  }
  const rows = [];
  for (let index = offset; index < Math.min(elements.length, offset + limit); index += 1) {
    const values = Object.fromEntries(fields.map(([name, spec]) => [name, field(elements[index], spec)]));
    const size = JSON.stringify(values).length;
    if (used + size > 24000 && rows.length) break;
    used += size;
    rows.push(values);
  }
  const next = offset + rows.length;
  return { rows, count: elements.length, next: next < elements.length ? next : null };
}

function checkSelector(selector, state) {
  const el = document.querySelector(selector);
  if (state === 'attached') return Boolean(el);
  if (state === 'detached') return !el;
  const rect = el?.getBoundingClientRect();
  const visible = Boolean(el && rect.width && rect.height &&
    getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
  return state === 'hidden' ? !visible : visible;
}

// Verify EVERY matching element (across document and open Shadow DOM) is absent or invisible (#DB-P2-4).
function checkSelectorGone(selector) {
  const isVisibleEl = el => {
    if (!el || !el.isConnected) return false;
    let cur = el;
    for (let d = 0; cur && d < 24; d++) {
      if (cur.nodeType === 1) {
        if (cur.matches?.('[hidden],[inert],[aria-hidden="true"]')) return false;
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      }
      cur = cur.assignedSlot || cur.parentElement || cur.getRootNode?.()?.host || null;
    }
    const r = el.getBoundingClientRect();
    return Boolean(r.width > 0 && r.height > 0);
  };
  const roots = [document];
  const seenRoots = new Set([document]);
  for (let i = 0; i < roots.length && roots.length < 512; i++) {
    const root = roots[i];
    let matches = [];
    try { matches = root.querySelectorAll(selector); } catch { return false; }
    for (const el of matches) {
      if (isVisibleEl(el)) return false;
    }
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const node of all) {
      if (node.shadowRoot && !seenRoots.has(node.shadowRoot)) {
        seenRoots.add(node.shadowRoot);
        roots.push(node.shadowRoot);
      }
    }
  }
  return true;
}

// Selector-free Readability-style clean Markdown article extractor (#M8, pierces open Shadow DOM & <slot> #F8).
function readArticle({ maxChars = 24000 } = {}) {
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME', 'NAV', 'FOOTER', 'ASIDE', 'HEADER', 'TEMPLATE', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT']);
  const inlineTags = new Set(['SPAN', 'A', 'STRONG', 'B', 'EM', 'I', 'SMALL', 'CODE', 'KBD', 'MARK', 'ABBR', 'TIME', 'SUB', 'SUP', 'LABEL']);
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const safeHref = raw => {
    if (!raw) return '';
    const t = raw.trim();
    if (/^mailto:[^\s@/?#]+@[^\s@/?#]+/i.test(t)) return t.slice(0, 320);
    if (/^tel:[+\d().\s-]{3,56}$/i.test(t)) return t.slice(0, 64);
    try {
      const u = new URL(t, document.baseURI);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href.slice(0, 512) : '';
    } catch { return ''; }
  };
  const isHidden = el => {
    if (!el || el.nodeType !== 1) return false;
    if (el.matches?.('[hidden],[aria-hidden="true"]')) return true;
    try {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return true;
    } catch {}
    return false;
  };
  const composedChildren = el => {
    if (!el) return [];
    if (el.nodeType === 1 && el.tagName === 'SLOT' && typeof el.assignedNodes === 'function') {
      const assigned = el.assignedNodes({ flatten: true });
      return assigned.length ? assigned : Array.from(el.childNodes);
    }
    if (el.nodeType === 1 && el.shadowRoot) {
      return Array.from(el.shadowRoot.childNodes);
    }
    return Array.from(el.childNodes || []);
  };
  const deepQueryFirst = (node, sel, depth = 0) => {
    if (!node || depth > 8) return null;
    try {
      const direct = node.querySelector?.(sel);
      if (direct) return direct;
    } catch {}
    const list = node.querySelectorAll ? node.querySelectorAll('*') : [];
    for (const el of list) {
      if (el.shadowRoot) {
        const found = deepQueryFirst(el.shadowRoot, sel, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  const root = document.querySelector('article,main,[role="main"]') || deepQueryFirst(document, 'article,main,[role="main"]') || document.body;
  if (!root) return { mode: 'article', title: document.title || '', markdown: '', textLength: 0 };

  const deepText = (node, { withLinks = false, seen = new Set(), depth = 0 } = {}) => {
    if (!node || depth > 24 || seen.has(node)) return '';
    seen.add(node);
    if (node.nodeType === 3) return node.textContent || '';
    if (node.nodeType !== 1) return '';
    if (skipTags.has(node.tagName) || isHidden(node)) return '';
    if (withLinks && node.tagName === 'A') {
      const label = clean(deepText(node, { withLinks: false, seen: new Set(), depth: depth + 1 }));
      const href = safeHref(node.getAttribute('href'));
      return href && label ? `[${label}](${href})` : label;
    }
    const parts = [];
    for (const child of composedChildren(node)) {
      const t = deepText(child, { withLinks, seen, depth: depth + 1 });
      if (t) parts.push(t);
    }
    return parts.join(parts.length > 1 && !inlineTags.has(node.tagName) ? ' ' : '');
  };

  const isPureInline = (el, depth = 0) => {
    if (!el || el.nodeType !== 1 || depth > 6) return false;
    if (!inlineTags.has(el.tagName) || el.shadowRoot) return false;
    for (const c of el.children) {
      if (!isPureInline(c, depth + 1)) return false;
    }
    return true;
  };

  const blocks = [];
  let chars = 0;
  const push = line => {
    const trimmed = clean(line);
    if (!trimmed || chars >= maxChars) return;
    if (blocks.length && blocks[blocks.length - 1] === trimmed) return;
    blocks.push(trimmed);
    chars += trimmed.length + 2;
  };

  const visited = new Set();
  function walk(node, depth = 0) {
    if (!node || chars >= maxChars || depth > 30 || visited.has(node)) return;
    visited.add(node);
    if (node.nodeType !== 1) return;
    if (skipTags.has(node.tagName) || isHidden(node)) return;
    const tag = node.tagName;
    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const txt = clean(deepText(node));
      if (txt) push('#'.repeat(level) + ' ' + txt);
      return;
    }
    if (tag === 'LI' || node.getAttribute?.('role') === 'listitem') {
      const txt = clean(deepText(node, { withLinks: true }));
      if (txt) push('- ' + txt);
      return;
    }
    if (tag === 'P' || tag === 'BLOCKQUOTE') {
      const txt = clean(deepText(node, { withLinks: true }));
      if (txt) push((tag === 'BLOCKQUOTE' ? '> ' : '') + txt);
      return;
    }
    if (tag === 'A' && !node.closest?.('p,li,h1,h2,h3,h4,h5,h6')) {
      const href = safeHref(node.getAttribute('href'));
      const label = clean(deepText(node));
      if (href && (href.startsWith('mailto:') || href.startsWith('tel:'))) {
        push(`[${label || href}](${href})`);
        return;
      }
    }

    const children = composedChildren(node);
    let inlineBuf = [];
    const flushInline = () => {
      if (!inlineBuf.length) return;
      const joined = clean(inlineBuf.join(' '));
      inlineBuf = [];
      if (joined) push(joined);
    };

    for (const child of children) {
      if (chars >= maxChars) break;
      if (child.nodeType === 3) {
        const t = clean(child.textContent);
        if (t) inlineBuf.push(t);
        continue;
      }
      if (child.nodeType !== 1) continue;
      if (skipTags.has(child.tagName) || isHidden(child)) continue;
      if (isPureInline(child)) {
        visited.add(child);
        if (child.tagName === 'A') {
          const href = safeHref(child.getAttribute('href'));
          const label = clean(deepText(child));
          if (href && (href.startsWith('mailto:') || href.startsWith('tel:'))) {
            inlineBuf.push(`[${label || href}](${href})`);
          } else if (label) {
            inlineBuf.push(label);
          }
        } else {
          const t = clean(deepText(child, { withLinks: true }));
          if (t) inlineBuf.push(t);
        }
        continue;
      }
      flushInline();
      walk(child, depth + 1);
    }
    flushInline();
  }

  walk(root);
  const markdown = (blocks.length ? blocks.join('\n\n') : clean(deepText(root))).slice(0, maxChars);
  return {
    mode: 'article',
    title: clean(document.title).slice(0, 300),
    markdown,
    textLength: markdown.length,
  };
}

// Selector-free structured HTML/ARIA table extractor (#M8, includes mailto:/tel:/https: links).
function readTable({ selector = '', offset = 0, limit = 100 } = {}) {
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 320);
  const safeHref = raw => {
    if (!raw) return '';
    const t = raw.trim();
    if (/^mailto:[^\s@/?#]+@[^\s@/?#]+/i.test(t)) return t.slice(0, 320);
    if (/^tel:[+\d().\s-]{3,56}$/i.test(t)) return t.slice(0, 64);
    try {
      const u = new URL(t, document.baseURI);
      return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href.slice(0, 512) : '';
    } catch { return ''; }
  };

  let table = selector ? document.querySelector(selector) : null;
  if (!table) {
    const candidates = Array.from(document.querySelectorAll('table,[role="table"],[role="grid"]'));
    table = candidates.sort((a, b) => b.querySelectorAll('tr,[role="row"]').length - a.querySelectorAll('tr,[role="row"]').length)[0];
  }
  if (!table) return { mode: 'table', headers: [], rows: [], count: 0, next: null };

  const allRows = Array.from(table.querySelectorAll('tr,[role="row"]'));
  if (!allRows.length) return { mode: 'table', headers: [], rows: [], count: 0, next: null };

  let headers = [];
  let dataRows = allRows;
  const headerCells = allRows[0].querySelectorAll('th,[role="columnheader"]');
  if (headerCells.length) {
    const seen = new Map();
    headers = Array.from(headerCells).map((c, idx) => {
      const base = clean(c.innerText) || `col_${idx + 1}`;
      const count = (seen.get(base) || 0) + 1;
      seen.set(base, count);
      return count === 1 ? base : `${base} (${count})`;
    });
    dataRows = allRows.slice(1);
  } else {
    const maxCols = allRows.reduce(
      (max, row) => Math.max(max, row.querySelectorAll('td,th,[role="cell"],[role="gridcell"],[role="rowheader"]').length),
      0,
    );
    headers = Array.from({ length: maxCols }, (_, idx) => `col_${idx + 1}`);
    dataRows = allRows;
  }

  const rows = [];
  let used = 0;
  for (let i = offset; i < Math.min(dataRows.length, offset + limit); i++) {
    const cells = Array.from(dataRows[i].querySelectorAll('td,th,[role="cell"],[role="gridcell"],[role="rowheader"]'));
    if (!cells.length) continue;
    const obj = {};
    const links = [];
    cells.forEach((cell, idx) => {
      const col = headers[idx] || `col_${idx + 1}`;
      obj[col] = clean(cell.innerText);
      const a = cell.querySelector('a[href]');
      if (a) {
        const href = safeHref(a.getAttribute('href'));
        if (href) links.push({ column: col, href });
      }
    });
    if (links.length) obj._links = links;
    const sz = JSON.stringify(obj).length;
    if (used + sz > 32000 && rows.length) break;
    used += sz;
    rows.push(obj);
  }
  const next = offset + rows.length;
  return { mode: 'table', headers, rows, count: dataRows.length, next: next < dataRows.length ? next : null };
}

module.exports = { extractionOptions, readRows, readArticle, readTable, checkSelector, checkSelectorGone, selectorValue };
