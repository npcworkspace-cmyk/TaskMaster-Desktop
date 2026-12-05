'use strict';

const { randomUUID } = require('node:crypto');
const { chmod, mkdir, open, readFile, stat, unlink } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MAX_CSV_BYTES = 16 * 1024 * 1024;
const TEMP_TTL_MS = 10 * 60 * 1000;

// Full RFC 4180 CSV state-machine parser (handles UTF-8 BOM, quoted commas, escaped "", multiline fields).
function parseRfc4180Csv(input) {
  let text = String(input || '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter(r => r.some(cell => cell.trim() !== ''));
}

function escapeCsvCell(value) {
  const s = String(value ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function normalizeHeader(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function detectColumns(headerRow) {
  const cols = headerRow.map(normalizeHeader);
  const find = names => cols.findIndex(c => names.includes(c));
  return {
    name: find(['name', 'title', 'itemname', 'site']),
    url: find(['url', 'website', 'loginuri', 'origin', 'hostname', 'urls']),
    username: find(['username', 'loginusername', 'user', 'email', 'login']),
    password: find(['password', 'loginpassword', 'pass']),
    note: find(['note', 'notes', 'extra', 'comment', 'comments']),
  };
}

function extractDomain(rawUrl, fallbackName = '') {
  const text = String(rawUrl || '').trim();
  if (text) {
    try {
      const parsed = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      if (parsed.hostname) return parsed.hostname.toLowerCase();
    } catch {}
  }
  const clean = String(fallbackName || '').trim().toLowerCase().slice(0, 64);
  return clean || 'other';
}

// Parse Chrome / Edge / 1Password / Bitwarden password CSV in memory and group by site domain.
// Passwords are NEVER exposed in the summary returned to the UI.
function parsePasswordCsvText(csvText) {
  const rows = parseRfc4180Csv(csvText);
  if (rows.length < 2) throw new Error('CSV 文件为空或缺少密码记录。');
  const map = detectColumns(rows[0]);
  if (map.url === -1 && map.username === -1) {
    throw new Error('无法识别 CSV 列头（需要包含 Chrome/Edge/1Password 导出的 url、username、password 字段）。');
  }
  if (map.password === -1) {
    throw new Error('CSV 缺少 password 字段，请确认导出的是浏览器密码文件。');
  }

  const records = [];
  const siteMap = new Map();

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const url = map.url >= 0 ? (r[map.url] || '').trim() : '';
    const username = map.username >= 0 ? (r[map.username] || '').trim() : '';
    const password = map.password >= 0 ? (r[map.password] || '') : '';
    const name = map.name >= 0 ? (r[map.name] || '').trim() : '';
    const note = map.note >= 0 ? (r[map.note] || '') : '';
    if (!url && !username && !password) continue;

    const id = `rec-${i}`;
    const domain = extractDomain(url, name);
    const fullRecord = { id, domain, name: name || domain, url, username, password, note };
    records.push(fullRecord);

    let bucket = siteMap.get(domain);
    if (!bucket) {
      bucket = { domain, count: 0, entries: [] };
      siteMap.set(domain, bucket);
    }
    bucket.count++;
    // Never include plaintext password in UI-facing site summary!
    bucket.entries.push({ id, name: fullRecord.name, url, username, hasNote: Boolean(note.trim()) });
  }

  if (!records.length) throw new Error('CSV 中没有可导入的有效账号记录。');
  const sites = [...siteMap.values()].sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
  return { records, sites, totalCount: records.length };
}

function buildChromeImportCsv(selectedRecords) {
  const lines = ['name,url,username,password,note'];
  for (const rec of selectedRecords) {
    lines.push([
      escapeCsvCell(rec.name),
      escapeCsvCell(rec.url),
      escapeCsvCell(rec.username),
      escapeCsvCell(rec.password),
      escapeCsvCell(rec.note),
    ].join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// Securely zero-byte overwrite a temporary plaintext CSV before unlinking it (#22).
async function wipeAndUnlink(filePath) {
  if (!filePath) return false;
  try {
    const info = await stat(filePath);
    if (info.isFile() && info.size > 0) {
      const fh = await open(filePath, 'r+');
      try {
        const chunk = Buffer.alloc(Math.min(info.size, 65536), 0);
        let offset = 0;
        while (offset < info.size) {
          const len = Math.min(chunk.length, info.size - offset);
          await fh.write(chunk, 0, len, offset);
          offset += len;
        }
        await fh.sync().catch(() => {});
      } finally {
        await fh.close();
      }
    }
  } catch {}
  try {
    await unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

class PasswordCsvImportManager {
  constructor({ tempRoot = path.join(os.tmpdir(), 'taskmaster-csv-import'), ttlMs = TEMP_TTL_MS } = {}) {
    this.tempRoot = tempRoot;
    this.ttlMs = ttlMs;
    this.sessions = new Map(); // sessionId -> { records, sites, tempFiles: Set, timer }
  }

  async loadFromFile(filePath) {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('请选择有效的 CSV 文件。');
    if (info.size > MAX_CSV_BYTES) throw new Error('CSV 文件过大（上限 16MB）。');
    const text = await readFile(filePath, 'utf8');
    return this.loadFromText(text, path.basename(filePath));
  }

  loadFromText(csvText, sourceName = 'passwords.csv') {
    const parsed = parsePasswordCsvText(csvText);
    const sessionId = randomUUID();
    const timer = setTimeout(() => { void this.disposeSession(sessionId); }, this.ttlMs);
    timer.unref();
    this.sessions.set(sessionId, {
      records: parsed.records,
      sites: parsed.sites,
      tempFiles: new Set(),
      timer,
    });
    return {
      sessionId,
      sourceName,
      totalCount: parsed.totalCount,
      siteCount: parsed.sites.length,
      sites: parsed.sites,
    };
  }

  async writeSubsetCsv(sessionId, { domains = [], recordIds = [] } = {}) {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error('导入会话已过期，请重新选择 CSV 文件。');
    const domainSet = new Set(Array.isArray(domains) ? domains : []);
    const idSet = new Set(Array.isArray(recordIds) ? recordIds : []);
    const selected = sess.records.filter(rec => domainSet.has(rec.domain) || idSet.has(rec.id));
    if (!selected.length) throw new Error('请至少勾选一个网站或账号。');

    await mkdir(this.tempRoot, { recursive: true, mode: 0o700 });
    const outFile = path.join(this.tempRoot, `tm-import-${randomUUID().slice(0, 8)}.csv`);
    const csvContent = buildChromeImportCsv(selected);
    const fh = await open(outFile, 'wx', 0o600);
    try {
      await fh.writeFile(csvContent, 'utf8');
      await fh.sync().catch(() => {});
    } finally {
      await fh.close();
    }
    await chmod(outFile, 0o600).catch(() => {});
    sess.tempFiles.add(outFile);
    return {
      filePath: outFile,
      exportedCount: selected.length,
      domains: [...new Set(selected.map(r => r.domain))],
    };
  }

  async disposeSession(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return { wiped: 0 };
    this.sessions.delete(sessionId);
    clearTimeout(sess.timer);
    let wiped = 0;
    for (const filePath of sess.tempFiles) {
      if (await wipeAndUnlink(filePath)) wiped++;
    }
    sess.tempFiles.clear();
    // Overwrite password references in memory
    for (const rec of sess.records) rec.password = '';
    sess.records.length = 0;
    return { wiped };
  }

  async disposeAll() {
    const ids = [...this.sessions.keys()];
    let wiped = 0;
    for (const id of ids) {
      const r = await this.disposeSession(id);
      wiped += r.wiped;
    }
    return { wiped };
  }
}

module.exports = {
  PasswordCsvImportManager,
  buildChromeImportCsv,
  extractDomain,
  parsePasswordCsvText,
  parseRfc4180Csv,
  wipeAndUnlink,
};
