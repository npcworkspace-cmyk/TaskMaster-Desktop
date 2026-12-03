'use strict';

function normalized(value) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase() : '';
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

function exactRowState(row, expected) {
  const text = normalized(expected);
  if (!row || !text || text === normalized(row.label)) return undefined;
  return row.fields.find(value => normalized(value) === text);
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
  const candidates = row.querySelectorAll(cellSelector + ',[role="status"],[role="alert"]');
  if (candidates.length > 48) return null;
  const fields = [], cells = [];
  for (const node of candidates) {
    if (node.closest(rowSelector) !== row || !visible(node) || node.closest(controls) || node.querySelector(controls)) continue;
    const text = clean(node.innerText);
    if (!text) continue;
    fields.push(text);
    if (node.matches(cellSelector)) cells.push({ node, text });
  }
  const label = cells.find(({ node }) => node.matches('th[scope="row"],[role="rowheader"]'))?.text ||
    clean(row.getAttribute('aria-label')) || cells[0]?.text;
  if (!label) return null;
  const dialogs = row.ownerDocument.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
  const hasDialog = dialogs.length > 24 || Array.from(dialogs).some(visible);
  return { label, fields: [...new Set(fields)].slice(0, 16), hasDialog };
}

module.exports = { normalized, recordFields, rowTextEvidence, exactRowState, readLiveRow };
