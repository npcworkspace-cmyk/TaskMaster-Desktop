'use strict';

// Clean UTF-8 BOM CSV, JSONL, and JSON exporter for batch collection jobs (crawl / fanout / MJS).
// Automatically flattens extracted row arrays & tables so Excel opens Chinese output cleanly.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

function csvEscape(val) {
  if (val === null || val === undefined) return '';
  const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
  if (/[",\r\n]/.test(str)) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function flattenRecordForCsv(record) {
  if (!record || typeof record !== 'object') return [{ value: record }];
  const base = {};
  if (record.profileName) base._profile = record.profileName;
  else if (record.profileId) base._profile = record.profileId;
  if (record.url || record.finalUrl || record.requestedUrl) {
    base._url = record.finalUrl || record.url || record.requestedUrl;
  }
  if (record.title) base._title = record.title;

  // 1. Structured `rows` array from extract(selector + fields)
  if (Array.isArray(record.rows) && record.rows.length) {
    return record.rows.map(item => (
      item && typeof item === 'object' && !Array.isArray(item)
        ? { ...base, ...item }
        : { ...base, value: item }
    ));
  }

  // 2. Structured `tables` array from extract(mode: 'table')
  if (Array.isArray(record.tables) && record.tables.length) {
    const out = [];
    for (let ti = 0; ti < record.tables.length; ti++) {
      const tbl = record.tables[ti];
      const headers = Array.isArray(tbl?.headers) ? tbl.headers : [];
      const rows = Array.isArray(tbl?.rows) ? tbl.rows : [];
      for (const r of rows) {
        const flat = { ...base, _tableIndex: ti };
        if (Array.isArray(r)) {
          r.forEach((cell, ci) => {
            const col = headers[ci] ? String(headers[ci]).trim() : `col_${ci + 1}`;
            flat[col || `col_${ci + 1}`] = cell;
          });
        } else if (r && typeof r === 'object') {
          Object.assign(flat, r);
        }
        out.push(flat);
      }
    }
    if (out.length) return out;
  }

  // 3. Direct flat record (crawl raw/article, error row, HTTP JSON, or MJS emitted row)
  const flat = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === 'links' && Array.isArray(v)) {
      flat.linksCount = v.length;
      continue;
    }
    if (k === 'markdown' && record.text === v) continue;
    flat[k] = v;
  }
  return [flat];
}

async function readRecordsFromFile(inputFile) {
  const raw = await fsp.readFile(inputFile, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (inputFile.toLowerCase().endsWith('.ndjson') || inputFile.toLowerCase().endsWith('.jsonl')) {
    const out = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean) continue;
      try { out.push(JSON.parse(clean)); } catch {}
    }
    return out;
  }
  const parsed = JSON.parse(trimmed);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.results)) return parsed.results;
  if (parsed && Array.isArray(parsed.rows)) return parsed.rows;
  return [parsed];
}

async function exportJobResults({ inputFile, format = 'csv', outputPath }) {
  if (!inputFile || !fs.existsSync(inputFile)) {
    throw Object.assign(new Error('找不到该任务的采集结果文件。'), { code: 'result_not_found' });
  }
  const fmt = ['csv', 'jsonl', 'json'].includes(String(format).toLowerCase())
    ? String(format).toLowerCase()
    : 'csv';
  const records = await readRecordsFromFile(inputFile);
  const ext = fmt === 'csv' ? '.csv' : fmt === 'jsonl' ? '.jsonl' : '.json';
  const target = outputPath
    ? path.resolve(outputPath)
    : path.join(path.dirname(inputFile), `export-${Date.now()}${ext}`);
  await fsp.mkdir(path.dirname(target), { recursive: true });

  let content = '';
  let rowCount = records.length;

  if (fmt === 'jsonl') {
    content = records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  } else if (fmt === 'json') {
    content = JSON.stringify(records, null, 2) + '\n';
  } else {
    const flatRows = [];
    for (const rec of records) {
      flatRows.push(...flattenRecordForCsv(rec));
    }
    rowCount = flatRows.length;
    const colOrder = [];
    const colSet = new Set();
    for (const r of flatRows) {
      for (const k of Object.keys(r || {})) {
        if (!colSet.has(k)) {
          colSet.add(k);
          colOrder.push(k);
        }
      }
    }
    const lines = [];
    if (colOrder.length) {
      lines.push(colOrder.map(csvEscape).join(','));
      for (const r of flatRows) {
        lines.push(colOrder.map(c => csvEscape(r?.[c])).join(','));
      }
    }
    // Prepend UTF-8 BOM so Microsoft Excel on Windows opens Chinese columns cleanly without mojibake.
    content = '\uFEFF' + lines.join('\r\n') + (lines.length ? '\r\n' : '');
  }

  const tmp = `${target}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, target);
  const bytes = Buffer.byteLength(content, 'utf8');
  return {
    ok: true,
    format: fmt,
    outputPath: target,
    rowCount,
    sourceRecords: records.length,
    bytes,
  };
}

module.exports = {
  csvEscape,
  flattenRecordForCsv,
  readRecordsFromFile,
  exportJobResults,
};
