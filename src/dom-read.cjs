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
  const elements = document.querySelectorAll(selector);
  const normalize = value => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 480);
  let used = 0;
  function field(root, spec) {
    const el = spec.selector ? root.querySelector(spec.selector) : root;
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

// Selector-free Readability-style clean Markdown article extractor (#M8).
function readArticle({ maxChars = 24000 } = {}) {
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME', 'NAV', 'FOOTER', 'ASIDE', 'HEADER', 'FORM', 'BUTTON']);
  const root = document.querySelector('article,main,[role="main"]') || document.body;
  if (!root) return { mode: 'article', title: document.title || '', markdown: '', textLength: 0 };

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

  const blocks = [];
  let chars = 0;
  const push = line => {
    const trimmed = line.trim();
    if (!trimmed || chars >= maxChars) return;
    blocks.push(trimmed);
    chars += trimmed.length + 2;
  };

  function walk(node) {
    if (!node || chars >= maxChars) return;
    if (node.nodeType === 1) {
      if (skipTags.has(node.tagName)) return;
      if (node.matches?.('[hidden],[aria-hidden="true"]')) return;
      const tag = node.tagName;
      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = clean(node.innerText);
        if (txt) push('#'.repeat(level) + ' ' + txt);
        return;
      }
      if (tag === 'LI') {
        const txt = clean(node.innerText);
        if (txt) push('- ' + txt);
        return;
      }
      if (tag === 'P' || tag === 'BLOCKQUOTE') {
        const parts = [];
        for (const child of node.childNodes) {
          if (child.nodeType === 3) parts.push(child.textContent);
          else if (child.nodeType === 1 && child.tagName === 'A') {
            const label = clean(child.textContent);
            const href = safeHref(child.getAttribute('href'));
            parts.push(href && label ? `[${label}](${href})` : label);
          } else if (child.nodeType === 1 && !skipTags.has(child.tagName)) {
            parts.push(child.textContent);
          }
        }
        const txt = clean(parts.join(''));
        if (txt) push((tag === 'BLOCKQUOTE' ? '> ' : '') + txt);
        return;
      }
      if (tag === 'A' && !node.closest('p,li,h1,h2,h3,h4,h5,h6')) {
        const href = safeHref(node.getAttribute('href'));
        const label = clean(node.textContent);
        if (href && (href.startsWith('mailto:') || href.startsWith('tel:'))) {
          push(`[${label || href}](${href})`);
          return;
        }
      }
      for (const child of node.children) walk(child);
    }
  }
  walk(root);
  const markdown = (blocks.length ? blocks.join('\n\n') : clean(root.innerText)).slice(0, maxChars);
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

module.exports = { extractionOptions, readRows, readArticle, readTable, checkSelector, selectorValue };
