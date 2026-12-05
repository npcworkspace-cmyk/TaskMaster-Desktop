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

module.exports = { extractionOptions, readRows, checkSelector, selectorValue };
