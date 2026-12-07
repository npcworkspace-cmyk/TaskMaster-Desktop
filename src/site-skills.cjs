'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const yauzl = require('yauzl');
const { writeJson } = require('./profile-data.cjs');

const MAX_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MiB total uncompressed cap
const MAX_ZIP_ENTRIES = 32;
const MAX_ZIP_SCANNED = 512;
const ALLOWED_ZIP_EXTENSIONS = new Set(['.json', '.md', '.txt']);

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function slugifyId(raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return clean || 'site-skill';
}

function normalizeDomainPattern(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return '';
  let host = text;
  if (/^https?:\/\//i.test(host)) {
    try { host = new URL(host).hostname.toLowerCase(); } catch { return ''; }
  }
  host = host.replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!/^(\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host)) {
    return '';
  }
  return host;
}

function domainMatches(pattern, hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!pattern || !host) return 0;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    if (host === suffix) return 80;
    if (host.endsWith('.' + suffix)) return 90 + suffix.length;
    return 0;
  }
  if (host === pattern) return 100 + pattern.length;
  if (host.endsWith('.' + pattern)) return 75 + pattern.length;
  return 0;
}

function validateSkillManifest(raw, { fallbackName = '', extraDocs = [] } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(new Error('Site Skill 说明文件必须是 JSON 对象。'), { code: 'invalid_site_skill' });
  }
  const rawDomains = Array.isArray(raw.domains) ? raw.domains : (typeof raw.domain === 'string' ? [raw.domain] : []);
  const domains = [...new Set(rawDomains.map(normalizeDomainPattern).filter(Boolean))];
  if (!domains.length || domains.length > 32) {
    throw Object.assign(new Error('Site Skill 必须提供 1–32 个有效域名（例如 ["reddit.com", "*.reddit.com"]）。'), { code: 'invalid_site_skill' });
  }
  const name = String(raw.name || fallbackName || domains[0]).trim().slice(0, 100);
  const id = slugifyId(raw.id || domains[0].replace(/^\*\./, '').replace(/\./g, '-'));
  const version = String(raw.version || '1.0.0').trim().slice(0, 32);
  const summary = String(raw.summary || raw.description || '').trim().slice(0, 240);
  const priority = Number.isInteger(raw.priority) ? Math.max(0, Math.min(1000, raw.priority)) : 100;
  const rules = Array.isArray(raw.rules)
    ? raw.rules
        .filter(r => r && typeof r === 'object' && (typeof r.when === 'string' || typeof r.do === 'string'))
        .slice(0, 64)
        .map(r => ({
          when: String(r.when || '').trim().slice(0, 200),
          do: String(r.do || '').trim().slice(0, 1200),
        }))
        .filter(r => r.when || r.do)
    : [];
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map(n => String(n || '').trim().slice(0, 500)).filter(Boolean).slice(0, 32)
    : [];
  let instructions = typeof raw.instructions === 'string' ? raw.instructions.trim() : '';
  if (Array.isArray(extraDocs) && extraDocs.length) {
    const appended = extraDocs
      .map(d => (d.title ? `## ${d.title}\n\n${d.content}` : d.content))
      .join('\n\n')
      .trim();
    instructions = [instructions, appended].filter(Boolean).join('\n\n');
  }
  if (instructions.length > 100_000) instructions = instructions.slice(0, 100_000);
  if (!summary && !rules.length && !instructions) {
    throw Object.assign(new Error('Site Skill 至少需要包含 summary、rules 或 instructions 说明内容。'), { code: 'invalid_site_skill' });
  }
  return {
    schemaVersion: 1,
    id,
    name,
    version,
    domains,
    summary: summary || `${name} 站点操作技能`,
    priority,
    rules,
    ...(notes.length ? { notes } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

function renderSkillMarkdown(skill) {
  const lines = [
    `# ${skill.name}`,
    '',
    `- **Skill ID**: \`${skill.id}\` (v${skill.version})`,
    `- **Matched Domains**: ${skill.domains.map(d => `\`${d}\``).join(', ')}`,
    `- **Summary**: ${skill.summary}`,
    `- **Engine Scope**: 通用（Chrome / BitBrowser 及所有 Chromium 引擎自动生效）`,
    '',
  ];
  if (Array.isArray(skill.rules) && skill.rules.length) {
    lines.push('## 核心操作规程（Rules）', '');
    for (const rule of skill.rules) {
      lines.push(`- **${rule.when || '通用'}**：${rule.do}`);
    }
    lines.push('');
  }
  if (Array.isArray(skill.notes) && skill.notes.length) {
    lines.push('## 平台特性与限制', '');
    for (const note of skill.notes) lines.push(`- ${note}`);
    lines.push('');
  }
  if (skill.instructions) {
    lines.push('## 详细操作说明', '', skill.instructions, '');
  }
  return lines.join('\n');
}

function readZipArchive(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        return reject(Object.assign(new Error('无法读取 ZIP 压缩包：' + (openErr?.message || '格式无效')), { code: 'invalid_site_skill' }));
      }
      const files = new Map();
      let entryCount = 0;
      let scannedEntries = 0;
      let totalBytes = 0;
      let failed = false;

      const abort = err => {
        if (failed) return;
        failed = true;
        try { zipfile.close(); } catch {}
        reject(err);
      };

      zipfile.on('error', err => {
        const unsafe = /invalid relative path|absolute path|\.\./i.test(String(err?.message || ''));
        abort(Object.assign(
          new Error(unsafe ? `压缩包包含不安全路径，已拒绝导入：${err.message}` : ('ZIP 解压失败：' + err.message)),
          { code: unsafe ? 'unsafe_zip_path' : 'invalid_site_skill' }
        ));
      });
      zipfile.on('end', () => {
        if (!failed) resolve(files);
      });
      zipfile.on('entry', entry => {
        if (failed) return;
        scannedEntries++;
        if (scannedEntries > MAX_ZIP_SCANNED) {
          return abort(Object.assign(new Error(`Site Skill 压缩包条目数超过安全上限（${MAX_ZIP_SCANNED}）。`), { code: 'site_skill_too_large' }));
        }
        const rawName = String(entry.fileName || '');
        if (/\/$/.test(rawName)) {
          zipfile.readEntry();
          return;
        }
        // Strict Zip-Slip & path traversal protection
        const normalized = rawName.replace(/\\/g, '/');
        if (normalized.startsWith('/') || normalized.includes('..') || /^[a-z]:/i.test(normalized) || normalized.includes('\0')) {
          return abort(Object.assign(new Error(`压缩包包含不安全路径，已拒绝导入：${rawName}`), { code: 'unsafe_zip_path' }));
        }
        // Ignore macOS AppleDouble junk
        if (normalized.startsWith('__MACOSX/') || path.posix.basename(normalized).startsWith('._')) {
          zipfile.readEntry();
          return;
        }
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          return abort(Object.assign(new Error(`Site Skill 压缩包最多包含 ${MAX_ZIP_ENTRIES} 个文件。`), { code: 'site_skill_too_large' }));
        }
        const ext = path.posix.extname(normalized).toLowerCase();
        if (!ALLOWED_ZIP_EXTENSIONS.has(ext)) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) return abort(Object.assign(new Error('读取压缩包文件流失败。'), { code: 'invalid_site_skill' }));
          const chunks = [];
          stream.on('data', chunk => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_IMPORT_BYTES) {
              stream.destroy();
              abort(Object.assign(new Error('Site Skill 压缩包解压体积超过 2 MiB 上限。'), { code: 'site_skill_too_large' }));
              return;
            }
            chunks.push(chunk);
          });
          stream.on('error', err => abort(err));
          stream.on('end', () => {
            if (failed) return;
            files.set(normalized, Buffer.concat(chunks).toString('utf8'));
            zipfile.readEntry();
          });
        });
      });
      zipfile.readEntry();
    });
  });
}

async function parseSiteSkillFile(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  const stat = await fsp.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw Object.assign(new Error('找不到指定的 Site Skill 文件。'), { code: 'site_skill_not_found' });
  }
  if (stat.size > MAX_IMPORT_BYTES) {
    throw Object.assign(new Error('Site Skill 文件超过 2 MiB 上限。'), { code: 'site_skill_too_large' });
  }
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.json') {
    let parsed;
    try { parsed = JSON.parse(stripBom(await fsp.readFile(resolved, 'utf8'))); }
    catch { throw Object.assign(new Error('Site Skill JSON 解析失败，请检查 JSON 语法。'), { code: 'invalid_site_skill' }); }
    return validateSkillManifest(parsed, { fallbackName: path.basename(resolved, '.json') });
  }
  if (ext === '.zip') {
    const entries = await readZipArchive(resolved);
    const jsonNames = [...entries.keys()].filter(name => name.toLowerCase().endsWith('.json'));
    const preferredManifest = jsonNames.find(name => /^(?:[^/]+\/)?(?:site-skill|skill|manifest)\.json$/i.test(name))
      || (jsonNames.length === 1 ? jsonNames[0] : null);
    if (!preferredManifest) {
      throw Object.assign(new Error('ZIP 压缩包内必须包含 site-skill.json（或单个 JSON 说明文件）。'), { code: 'invalid_site_skill' });
    }
    let parsed;
    try { parsed = JSON.parse(stripBom(entries.get(preferredManifest))); }
    catch { throw Object.assign(new Error(`压缩包中的 ${preferredManifest} 不是合法 JSON。`), { code: 'invalid_site_skill' }); }

    const extraDocs = [...entries.entries()]
      .filter(([name]) => /\.(?:md|txt)$/i.test(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, content]) => ({
        title: path.posix.basename(name).replace(/\.(?:md|txt)$/i, ''),
        content: content.trim(),
      }))
      .filter(d => d.content);
    return validateSkillManifest(parsed, { fallbackName: path.basename(resolved, '.zip'), extraDocs });
  }
  throw Object.assign(new Error('仅支持导入 .json 说明文件或 .zip 压缩包。'), { code: 'invalid_site_skill' });
}

function buildSampleSkillTemplate() {
  return {
    schemaVersion: 1,
    id: 'example-site',
    name: '示例站点操作规程',
    version: '1.0.0',
    domains: ['example.com', '*.example.com'],
    summary: '一句话概括该站点的避坑要点与推荐组合路径',
    priority: 100,
    rules: [
      {
        when: '登录 / 掉线重登',
        do: '直接打开独立登录页并使用 browser_credentials(action: "fill") 一键回填账密与 2FA。',
      },
      {
        when: '高频操作防风控',
        do: '发帖或评论后先等待回执确认成功，再进行下一步。',
      },
    ],
    notes: [
      '说明该平台本身的已知限制（例如网页端不支持某功能）。',
    ],
    instructions: '可在此补充更详细的 Markdown 操作流程，或随 ZIP 包附带 SKILL.md 文件。',
  };
}

async function openSiteSkills({ builtinDir, userDir }) {
  const builtinSkills = new Map();
  const userSkills = new Map();
  let disabledIds = new Set();

  if (builtinDir && fs.existsSync(builtinDir)) {
    const entries = await fsp.readdir(builtinDir).catch(() => []);
    for (const file of entries) {
      if (!file.toLowerCase().endsWith('.json')) continue;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(builtinDir, file), 'utf8'));
        const validated = validateSkillManifest(raw, { fallbackName: path.basename(file, '.json') });
        builtinSkills.set(validated.id, { ...validated, builtin: true, source: 'builtin' });
      } catch {}
    }
  }

  const indexPath = userDir ? path.join(userDir, 'index.json') : null;
  if (userDir) {
    await fsp.mkdir(userDir, { recursive: true });
    if (indexPath && fs.existsSync(indexPath)) {
      try {
        const saved = JSON.parse(await fsp.readFile(indexPath, 'utf8'));
        if (Array.isArray(saved.disabledIds)) {
          disabledIds = new Set(saved.disabledIds.filter(v => typeof v === 'string'));
        }
        if (Array.isArray(saved.skills)) {
          for (const raw of saved.skills) {
            try {
              const validated = validateSkillManifest(raw);
              userSkills.set(validated.id, {
                ...validated,
                builtin: false,
                source: 'imported',
                importedAt: raw.importedAt || new Date().toISOString(),
              });
            } catch {}
          }
        }
      } catch {}
    }
  }

  let persistQueue = Promise.resolve();
  function persist() {
    if (!indexPath) return Promise.resolve();
    const next = persistQueue.catch(() => {}).then(() => writeJson(indexPath, {
      schemaVersion: 1,
      disabledIds: [...disabledIds],
      skills: [...userSkills.values()],
    }));
    persistQueue = next;
    return next;
  }

  function mergedAll() {
    const map = new Map();
    for (const [id, skill] of builtinSkills) {
      map.set(id, { ...skill, enabled: !disabledIds.has(id) });
    }
    for (const [id, skill] of userSkills) {
      map.set(id, { ...skill, overriddenBuiltin: builtinSkills.has(id), enabled: !disabledIds.has(id) });
    }
    return [...map.values()].sort((a, b) => (b.priority - a.priority) || a.name.localeCompare(b.name, 'zh-CN'));
  }

  function list() {
    return mergedAll().map(skill => ({
      id: skill.id,
      name: skill.name,
      version: skill.version,
      domains: skill.domains,
      summary: skill.summary,
      priority: skill.priority,
      rulesCount: skill.rules?.length || 0,
      builtin: Boolean(skill.builtin),
      enabled: Boolean(skill.enabled),
      uri: `taskmaster://site-skills/${skill.id}`,
      ...(skill.importedAt && { importedAt: skill.importedAt }),
    }));
  }

  function get(id) {
    const clean = slugifyId(id);
    return mergedAll().find(s => s.id === clean) || null;
  }

  function matchUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) return null;
    let hostname = '';
    try { hostname = new URL(rawUrl).hostname.toLowerCase(); } catch { return null; }
    if (!hostname) return null;

    let best = null;
    let bestScore = 0;
    for (const skill of mergedAll()) {
      if (!skill.enabled) continue;
      for (const pat of skill.domains) {
        const matchScore = domainMatches(pat, hostname);
        if (matchScore <= 0) continue;
        const totalScore = matchScore * 1000 + skill.priority;
        if (totalScore > bestScore) {
          bestScore = totalScore;
          best = {
            id: skill.id,
            name: skill.name,
            domain: pat,
            uri: `taskmaster://site-skills/${skill.id}`,
            summary: skill.summary,
          };
        }
      }
    }
    return best;
  }

  async function importFromFile(filePath) {
    const skill = await parseSiteSkillFile(filePath);
    const saved = {
      ...skill,
      builtin: false,
      source: 'imported',
      importedAt: new Date().toISOString(),
    };
    userSkills.set(saved.id, saved);
    disabledIds.delete(saved.id);
    await persist();
    return {
      ...saved,
      enabled: true,
      uri: `taskmaster://site-skills/${saved.id}`,
    };
  }

  async function importFromJson(rawObject) {
    const skill = validateSkillManifest(rawObject);
    const saved = {
      ...skill,
      builtin: false,
      source: 'imported',
      importedAt: new Date().toISOString(),
    };
    userSkills.set(saved.id, saved);
    disabledIds.delete(saved.id);
    await persist();
    return {
      ...saved,
      enabled: true,
      uri: `taskmaster://site-skills/${saved.id}`,
    };
  }

  async function setEnabled(id, enabled) {
    const target = get(id);
    if (!target) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    if (enabled) disabledIds.delete(target.id);
    else disabledIds.add(target.id);
    await persist();
    return { id: target.id, enabled: Boolean(enabled) };
  }

  async function remove(id) {
    const clean = slugifyId(id);
    if (!userSkills.has(clean)) {
      if (builtinSkills.has(clean)) {
        throw Object.assign(new Error('内置 Site Skill 不可删除，但可以停用或导入同 ID 技能覆盖。'), { code: 'builtin_site_skill' });
      }
      throw Object.assign(new Error(`找不到可删除的 Site Skill：${id}`), { code: 'site_skill_not_found' });
    }
    userSkills.delete(clean);
    disabledIds.delete(clean);
    await persist();
    return { deleted: true, id: clean };
  }

  function exportJson(id) {
    const skill = get(id);
    if (!skill) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    const { builtin: _b, source: _s, enabled: _e, overriddenBuiltin: _o, importedAt: _t, ...portable } = skill;
    return JSON.stringify(portable, null, 2) + '\n';
  }

  return {
    list,
    get,
    matchUrl,
    renderMarkdown: id => {
      const skill = get(id);
      return skill ? renderSkillMarkdown(skill) : null;
    },
    importFromFile,
    importFromJson,
    setEnabled,
    remove,
    exportJson,
  };
}

module.exports = {
  openSiteSkills,
  parseSiteSkillFile,
  validateSkillManifest,
  renderSkillMarkdown,
  buildSampleSkillTemplate,
  domainMatches,
  normalizeDomainPattern,
};
