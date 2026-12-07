'use strict';

function normalized(value) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase() : '';
}

function recordIds(value) {
  return [...new Set(normalized(value).match(/(?<![a-z\d_-])[a-z][a-z\d]{0,12}[-_]\d+(?:[-_]\d+)*(?![a-z\d_-])/gu) || [])];
}

function rowId(row) {
  if (!row) return '';
  if (row.recordId) return row.recordId;
  const ids = recordIds(row.label);
  return ids.length === 1 ? ids[0] : '';
}

function rowIdentity(row) {
  return row?.label ? JSON.stringify([normalized(row.label), normalized(rowId(row))]) : '';
}

function includesIdentity(text, label) {
  const identity = normalized(label);
  if (!identity) return false;
  const escaped = identity.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'u').test(normalized(text));
}

function rowTextEvidence(page, target, expected) {
  const bound = target?.record;
  const row = bound && page.records.get(bound.key);
  if (!row?.label || normalized(row.label) !== normalized(bound.label)) return undefined;
  const text = normalized(expected);
  const match = row.fields.find(value => normalized(value) !== normalized(row.label) && normalized(value).includes(text));
  if (match) return { record: row.label, source: 'target_row', text: match };

  // A status outside the row needs an explicit link to that row or its single-record form.
  const uniqueForm = row.formKey && [...page.records.values()].filter(record => record.formKey === row.formKey).length === 1;
  const status = page.elements.find(entry => entry.document === target.document &&
    entry.data.role === 'status' && entry.data.inView !== false &&
    (!entry.record || entry.record.key === row.key) && normalized(entry.data.name).includes(text) &&
    (includesIdentity(entry.data.name, row.label) ||
      (uniqueForm && entry.formKey === row.formKey && normalized(entry.data.name) === text)));
  if (status) return { record: row.label, source: 'linked_status', text: status.data.name };
}

function stateField(row, name) {
  if (!row?.label) return undefined;
  const fields = row.namedFields || [];
  const key = normalized(name);
  const candidates = fields.filter(field => key ? normalized(field.name) === key : /状态|\b(?:status|state)\b/iu.test(field.name));
  if (candidates.length) return candidates.length === 1 ? candidates[0] : undefined;
  if (key && (fields.length || !/^(?:状态|status|state)$/iu.test(key))) return undefined;
  const statuses = row.statusFields || [];
  if (statuses.length) return statuses.length === 1 ? { value: statuses[0] } : undefined;
  if (fields.length) return undefined;
  const values = row.fields.filter(value => normalized(value) !== normalized(row.label));
  return values.length === 1 ? { value: values[0] } : undefined;
}

function exactRowState(row, expected, name) {
  const text = normalized(expected);
  if (!row || !text || text === normalized(row.label)) return undefined;
  const field = stateField(row, name);
  return field && normalized(field.value) === text ? field.value : undefined;
}

function recordFields(record) {
  return record?.fields.slice(0, 8) || [];
}

// Executed with a fixed declaration on an already-resolved DOM node.
function readLiveRow() {
  const rowSelector = 'tr,[role="row"]';
  const row = this.closest(rowSelector);
  if (!row?.isConnected) return null;
  const visible = node => node.getClientRects().length > 0 && !node.closest('[hidden],[inert],[aria-hidden="true"]') &&
    node.ownerDocument.defaultView.getComputedStyle(node).visibility === 'visible';
  if (!visible(row)) return null;
  const clean = value => String(value || '').replace(/\s+/gu, ' ').trim().slice(0, 240);
  const controls = 'button,a[href],input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="switch"],[contenteditable]';
  const cellSelector = 'th,td,[role="cell"],[role="gridcell"],[role="rowheader"]';
  const statusSelector = '[role="status"],[role="alert"]';
  const candidates = row.querySelectorAll(cellSelector + ',' + statusSelector);
  if (candidates.length > 48) return null;
  const table = row.closest('table,[role="table"],[role="grid"],[role="treegrid"]');
  const nativeHeaders = table?.tHead?.rows.length === 1 ? Array.from(table.tHead.rows[0].cells) : [];
  const simpleColumns = nativeHeaders.length > 0 && Array.from(row.cells || []).length === nativeHeaders.length &&
    [...nativeHeaders, ...row.cells].every(cell => cell.colSpan === 1 && cell.rowSpan === 1) &&
    !table.querySelector('td[rowspan]:not([rowspan="1"]),th[rowspan]:not([rowspan="1"])');
  const ariaHeaders = !simpleColumns && table?.matches('[role="table"],[role="grid"],[role="treegrid"]')
    ? Array.from(table.querySelectorAll('[role="columnheader"][aria-colindex]')).slice(0, 64) : [];
  const headerFor = node => {
    const explicit = clean(node.getAttribute('headers')).split(' ').filter(Boolean)
      .map(id => node.getRootNode().getElementById(id)).filter(header => header && table &&
        header.closest('table,[role="table"],[role="grid"],[role="treegrid"]') === table &&
        header.matches('th:not([scope="row"]):not([scope="rowgroup"]),[role="columnheader"]'));
    if (explicit.length) return explicit.length === 1 ? explicit[0] : undefined;
    if (simpleColumns && Number.isInteger(node.cellIndex)) return nativeHeaders[node.cellIndex];
    const index = node.getAttribute('aria-colindex');
    const matches = index ? ariaHeaders.filter(header => header.getAttribute('aria-colindex') === index) : [];
    return matches.length === 1 ? matches[0] : undefined;
  };
  const fields = [], cells = [], allCells = [], namedFields = [], statusFields = [];
  for (const node of candidates) {
    if (node.closest(rowSelector) !== row || !visible(node)) continue;
    const isCell = node.matches(cellSelector);
    const isStatus = node.matches(statusSelector);
    const hasControl = Boolean(node.closest(controls) || node.querySelector(controls));
    const text = clean(node.innerText);
    if (isCell && text) {
      allCells.push({ node, text, hasControl });
    }
    if (hasControl) continue;
    if (text) fields.push(text);
    if (text && isStatus) statusFields.push(text);
    if (isCell) {
      if (text) cells.push({ node, text });
      const header = headerFor(node);
      const name = clean(header?.getAttribute('aria-label') || header?.textContent);
      if (name) namedFields.push({ name, value: text });
    }
  }
  // Match observe's axRecord label口径: include cells whose 1st column is a <button>/<a> (e.g. Meta/Google Ads campaign name, #v132-1).
  const rowHeaderCell = allCells.find(({ node }) => node.matches('th[scope="row"],[role="rowheader"]'));
  const firstLabelCell = rowHeaderCell || allCells[0];
  const label = rowHeaderCell?.text || clean(row.getAttribute('aria-label')) || firstLabelCell?.text;
  if (!label) return null;
  if (firstLabelCell?.hasControl && !fields.some(f => f === firstLabelCell.text)) {
    fields.unshift(firstLabelCell.text);
  }
  const dialogs = row.ownerDocument.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
  const hasDialog = dialogs.length > 24 || Array.from(dialogs).some(visible);
  const idFields = namedFields.filter(field => /^(?:id|(?:活动|订单|商品|记录)\s*(?:ID|编号)|(?:campaign|order|product|record)\s+(?:id|number))$/iu.test(field.name));
  const recordId = idFields.length === 1 ? idFields[0].value : undefined;
  return { label, recordId, fields: [...new Set(fields)].slice(0, 16), namedFields: namedFields.slice(0, 16),
    statusFields: [...new Set(statusFields)], table: clean(table?.getAttribute('aria-label') || table?.caption?.textContent), hasDialog };
}

function buildSemanticDiff(before, after, mutations = []) {
  if (!before || !after) return undefined;
  const diff = {};
  if (after.url !== before.url) diff.urlChanged = after.url;
  if (after.title !== before.title && after.title) diff.titleChanged = after.title.slice(0, 120);

  const beforeMap = new Map(before.elements.map(e => [e.data.ref, e.data]));
  const afterMap = new Map(after.elements.map(e => [e.data.ref, e.data]));

  const addedDialogs = [];
  const closedDialogs = [];
  const toasts = [];
  const changedValues = [];
  let addedCount = 0;
  let removedCount = 0;

  for (const [ref, d] of afterMap) {
    const prev = beforeMap.get(ref);
    if (!prev) {
      addedCount++;
      if (['dialog', 'alertdialog'].includes(d.role) && d.inView !== false && addedDialogs.length < 3) {
        addedDialogs.push({ ref, name: (d.name || '').slice(0, 80) });
      }
      if (['status', 'alert'].includes(d.role) && d.name && d.inView !== false && toasts.length < 3) {
        toasts.push(d.name.slice(0, 140));
      }
    } else if (prev.value !== d.value && d.value !== undefined && changedValues.length < 4) {
      changedValues.push({ ref, name: (d.name || '').slice(0, 60), value: String(d.value).slice(0, 80) });
    } else if (['status', 'alert'].includes(d.role) && d.name && prev.name !== d.name && d.inView !== false && toasts.length < 3) {
      toasts.push(d.name.slice(0, 140));
    }
  }
  for (const [ref, prev] of beforeMap) {
    if (!afterMap.has(ref)) {
      removedCount++;
      if (['dialog', 'alertdialog'].includes(prev.role) && prev.inView !== false && closedDialogs.length < 3) {
        closedDialogs.push({ ref, name: (prev.name || '').slice(0, 80) });
      }
    }
  }

  if (addedDialogs.length) diff.addedDialogs = addedDialogs;
  if (closedDialogs.length) diff.closedDialogs = closedDialogs;
  if (toasts.length) diff.toasts = toasts;
  if (changedValues.length) diff.changedValues = changedValues;
  if (addedCount) diff.addedCount = addedCount;
  if (removedCount) diff.removedCount = removedCount;
  if (Array.isArray(mutations) && mutations.length) {
    diff.mutations = mutations.slice(-5).map(m => ({
      method: m.method,
      status: m.status,
      path: m.path,
    }));
  }
  return Object.keys(diff).length ? diff : undefined;
}

module.exports = { normalized, includesIdentity, recordIds, recordFields, rowId, rowIdentity, rowTextEvidence, stateField, exactRowState, readLiveRow, buildSemanticDiff };
