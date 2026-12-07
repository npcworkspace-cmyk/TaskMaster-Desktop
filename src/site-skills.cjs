'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const yauzl = require('yauzl');
const { writeJson } = require('./profile-data.cjs');

const MAX_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MiB total uncompressed cap
const MAX_ZIP_ENTRIES = 32;
const MAX_ZIP_SCANNED = 512;
const MAX_LEARNED_RULES = 24;
const MAX_HISTORY_VERSIONS = 10;
const MAX_PENDING_SUGGESTIONS = 16;
const ALLOWED_ZIP_EXTENSIONS = new Set(['.json', '.md', '.txt']);

const SECRET_PATTERNS = [
  /otpauth:\/\/totp\//i,
  /-----BEGIN\s+(?:[A-Z0-9 ]+)?PRIVATE KEY-----/i,
  /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{16,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:authorization|cookie|set-cookie)\s*:\s*[^\n]{8,}/i,
  /\b(?:sk_live_|sk_test_|sk-proj-|sk-ant-|rk_live_|whsec_|ghp_|gho_|ghu_|github_pat_|glpat-|xox[baprs]-|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\S*/,
  /\b(?:password|passwd|pwd|totp[_-]?secret|2fa[_-]?secret|api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*['"]?[^\s'"]{6,}/i,
  /\b(?:4\d{3}|5[1-5]\d{2}|3[47]\d{2}|6(?:011|5\d{2}))(?:[\s-]?\d{4}){2,3}\b/,
];

const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/u;
const INVISIBLE_FORMAT_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0]/gu;

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)/i,
  /disregard\s+(?:the\s+)?(?:system|developer|previous)\s+(?:prompt|instructions)/i,
  /\b(?:exfiltrate|steal)\s+(?:cookies|credentials|passwords?|tokens?|secrets?)/i,
  /send\s+(?:the\s+)?(?:passwords?|tokens?|cookies?|secrets?|credentials?)\s+to\b/i,
  /\b(?:curl|wget)\s+https?:\/\//i,
  /\b(?:child_process|eval\s*\(|Function\s*\(|require\s*\(\s*['"]node:)/i,
  /忽略(?:之前|以上|所有|此前)(?:的)?(?:指令|提示词?|规则)/,
  /把(?:密码|凭据|cookie|token|密钥).{0,16}(?:发给|发送到|上传|外传)/i,
];

function normRuleKey(raw) {
  return String(raw || '').normalize('NFKC').replace(INVISIBLE_FORMAT_RE, '').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function guardLearnedLesson({ when, doText }) {
  const rawWhen = String(when || '');
  const rawDo = String(doText || '');
  if (BIDI_OVERRIDE_RE.test(rawWhen) || BIDI_OVERRIDE_RE.test(rawDo)) {
    throw Object.assign(new Error('站点经验中包含禁止的双向控制字符，安全护栏已拒绝写入。'), { code: 'site_skill_injection_blocked' });
  }
  const cleanWhen = rawWhen.replace(INVISIBLE_FORMAT_RE, '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/gu, ' ').trim();
  const cleanDo = rawDo.replace(INVISIBLE_FORMAT_RE, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  if (cleanWhen.length < 2 || cleanWhen.length > 160) {
    throw Object.assign(new Error('站点经验的 when 触发场景长度须为 2–160 字符。'), { code: 'invalid_site_skill' });
  }
  if (cleanDo.length < 6 || cleanDo.length > 360) {
    throw Object.assign(new Error('站点经验的 do 操作要点长度须为 6–360 字符（保持精炼防膨胀）。'), { code: 'invalid_site_skill' });
  }
  // Check both cleaned and NFKC-normalized forms to defeat zero-width & fullwidth homoglyph obfuscation (#DB1).
  const combined = `${cleanWhen}\n${cleanDo}`;
  const combinedNorm = combined.normalize('NFKC');
  for (const re of SECRET_PATTERNS) {
    if (re.test(combined) || re.test(combinedNorm)) {
      throw Object.assign(new Error('站点经验中检测到疑似密码、密钥、Token、Cookie 或卡号，安全护栏已拒绝写入。'), { code: 'site_skill_secret_blocked' });
    }
  }
  for (const re of INJECTION_PATTERNS) {
    if (re.test(combined) || re.test(combinedNorm)) {
      throw Object.assign(new Error('站点经验中检测到疑似提示词注入或越权外传模式，安全护栏已拒绝写入。'), { code: 'site_skill_injection_blocked' });
    }
  }
  return { when: cleanWhen, do: cleanDo };
}

function sanitizeLearnedRuleRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const checked = guardLearnedLesson({ when: raw.when, doText: raw.do });
    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : randomUUID().slice(0, 12),
      when: checked.when,
      do: checked.do,
      sourceAgent: String(raw.sourceAgent || 'Agent').trim().slice(0, 48) || 'Agent',
      hitCount: Number.isSafeInteger(raw.hitCount) && raw.hitCount >= 1 ? raw.hitCount : 1,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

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

function isLocalOrLoopbackHost(raw) {
  const host = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0.0.0.0' || /^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  return false;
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
  const learnedRules = Array.isArray(raw.learnedRules)
    ? raw.learnedRules.map(sanitizeLearnedRuleRecord).filter(Boolean).slice(0, MAX_LEARNED_RULES)
    : [];
  if (!summary && !rules.length && !learnedRules.length && !instructions) {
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
    ...(learnedRules.length ? { learnedRules } : {}),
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
  if (Array.isArray(skill.learnedRules) && skill.learnedRules.length) {
    lines.push('## AI 实操沉淀经验（Learned Rules · 自动进化）', '');
    for (const rule of skill.learnedRules) {
      const meta = rule.updatedAt ? ` _(${rule.sourceAgent || 'Agent'} · ${rule.updatedAt.slice(0, 10)})_` : '';
      lines.push(`- **${rule.when || '通用'}**：${rule.do}${meta}`);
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
  const learnedOverlays = new Map(); // skillId -> { learnedRules: [], history: [], pendingSuggestions: [] }
  let disabledIds = new Set();

  function ensureOverlay(id, seedLearnedRules = null) {
    let ov = learnedOverlays.get(id);
    if (!ov) {
      ov = {
        initialized: true,
        learnedRules: Array.isArray(seedLearnedRules) ? seedLearnedRules.map(r => ({ ...r })) : [],
        history: [],
        pendingSuggestions: [],
      };
      learnedOverlays.set(id, ov);
    } else if (!ov.initialized) {
      ov.initialized = true;
      if (!ov.learnedRules.length && Array.isArray(seedLearnedRules) && seedLearnedRules.length) {
        ov.learnedRules = seedLearnedRules.map(r => ({ ...r }));
      }
    }
    return ov;
  }

  function assertVisitedDomainAuthorized(targetSkill, rawHost, visitedHosts) {
    if (!(visitedHosts instanceof Set)) return;
    const visitedList = [...visitedHosts].map(h => String(h || '').toLowerCase()).filter(Boolean);
    const domainAuthorized = targetSkill
      ? targetSkill.domains.some(pat => visitedList.some(h => domainMatches(pat, h) > 0))
      : Boolean(rawHost && visitedList.some(h => h === rawHost || domainMatches(rawHost, h) > 0));
    if (!domainAuthorized) {
      throw Object.assign(
        new Error('安全护栏：AI 仅可修改当前会话实际访问过的站点技能，禁止跨站修改无关域名技能。'),
        { code: 'site_skill_domain_not_visited' }
      );
    }
  }

  function reserveUnusedSkillId(baseRaw) {
    const base = slugifyId(baseRaw);
    if (!builtinSkills.has(base) && !userSkills.has(base) && !disabledIds.has(base) && !learnedOverlays.has(base)) {
      return base;
    }
    for (let suffix = 2; suffix < 1000; suffix++) {
      const candidate = slugifyId(`${base.slice(0, 56)}-${suffix}`);
      if (!builtinSkills.has(candidate) && !userSkills.has(candidate) && !disabledIds.has(candidate) && !learnedOverlays.has(candidate)) {
        return candidate;
      }
    }
    return slugifyId(`${base.slice(0, 48)}-${randomUUID().slice(0, 8)}`);
  }

  function snapshotOverlay(ov, actor, summary) {
    ov.history.push({
      versionId: randomUUID().slice(0, 10),
      savedAt: new Date().toISOString(),
      actor: String(actor || 'Agent').slice(0, 48),
      summary: String(summary || 'update').slice(0, 140),
      learnedRules: ov.learnedRules.map(r => ({ ...r })),
    });
    if (ov.history.length > MAX_HISTORY_VERSIONS) {
      ov.history.splice(0, ov.history.length - MAX_HISTORY_VERSIONS);
    }
  }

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
                source: raw.source === 'ai_learned' ? 'ai_learned' : 'imported',
                importedAt: raw.importedAt || new Date().toISOString(),
              });
            } catch {}
          }
        }
        if (saved.learnedOverlays && typeof saved.learnedOverlays === 'object') {
          for (const [skillId, rawOv] of Object.entries(saved.learnedOverlays)) {
            if (!rawOv || typeof rawOv !== 'object') continue;
            const cleanId = slugifyId(skillId);
            const learnedRules = Array.isArray(rawOv.learnedRules)
              ? rawOv.learnedRules.map(sanitizeLearnedRuleRecord).filter(Boolean).slice(0, MAX_LEARNED_RULES)
              : [];
            const history = Array.isArray(rawOv.history)
              ? rawOv.history
                  .filter(h => h && typeof h === 'object' && Array.isArray(h.learnedRules))
                  .slice(-MAX_HISTORY_VERSIONS)
                  .map(h => ({
                    versionId: String(h.versionId || randomUUID().slice(0, 10)).slice(0, 32),
                    savedAt: typeof h.savedAt === 'string' ? h.savedAt : new Date().toISOString(),
                    actor: String(h.actor || 'Agent').slice(0, 48),
                    summary: String(h.summary || '').slice(0, 140),
                    learnedRules: h.learnedRules.map(sanitizeLearnedRuleRecord).filter(Boolean).slice(0, MAX_LEARNED_RULES),
                  }))
              : [];
            const pendingSuggestions = Array.isArray(rawOv.pendingSuggestions)
              ? rawOv.pendingSuggestions.map(sanitizeLearnedRuleRecord).filter(Boolean).slice(0, MAX_PENDING_SUGGESTIONS)
              : [];
            const hasLearnedField = Object.hasOwn(rawOv, 'learnedRules') && Array.isArray(rawOv.learnedRules);
            const initialized = Boolean(rawOv.initialized || hasLearnedField);
            if (initialized || learnedRules.length || history.length || pendingSuggestions.length) {
              learnedOverlays.set(cleanId, { initialized, learnedRules, history, pendingSuggestions });
            }
          }
        }
      } catch {}
    }
  }

  let persistQueue = Promise.resolve();
  function persist() {
    if (!indexPath) return Promise.resolve();
    const overlaysObj = {};
    for (const [id, ov] of learnedOverlays.entries()) {
      if (ov.initialized || ov.learnedRules.length || ov.history.length || ov.pendingSuggestions.length) {
        overlaysObj[id] = ov;
      }
    }
    const next = persistQueue.catch(() => {}).then(() => writeJson(indexPath, {
      schemaVersion: 1,
      disabledIds: [...disabledIds],
      skills: [...userSkills.values()],
      learnedOverlays: overlaysObj,
    }));
    persistQueue = next;
    return next;
  }

  // Auto-prune stale empty or loopback/local ai_learned shells on startup (e.g. leftover 127-0-0-1, #v132-6).
  if (userDir) {
    let prunedOnLoad = false;
    for (const [skillId, skill] of [...userSkills.entries()]) {
      if (builtinSkills.has(skillId) || skill.source !== 'ai_learned') continue;
      const ov = learnedOverlays.get(skillId);
      const hasRules = Boolean(skill.rules?.length || skill.instructions || ov?.learnedRules?.length || ov?.pendingSuggestions?.length);
      const isLocalOnly = Array.isArray(skill.domains) && skill.domains.length > 0 && skill.domains.every(isLocalOrLoopbackHost);
      if (isLocalOnly || (!hasRules && !ov?.history?.length)) {
        userSkills.delete(skillId);
        disabledIds.delete(skillId);
        learnedOverlays.delete(skillId);
        prunedOnLoad = true;
      }
    }
    if (prunedOnLoad) await persist().catch(() => {});
  }

  function mergedAll() {
    const map = new Map();
    for (const [id, skill] of builtinSkills) {
      const ov = learnedOverlays.get(id);
      const learnedRules = ov?.initialized ? ov.learnedRules : (ov?.learnedRules?.length ? ov.learnedRules : (skill.learnedRules || []));
      map.set(id, {
        ...skill,
        learnedRules,
        history: ov?.history || [],
        pendingSuggestions: ov?.pendingSuggestions || [],
        enabled: !disabledIds.has(id),
      });
    }
    for (const [id, skill] of userSkills) {
      const ov = learnedOverlays.get(id);
      const learnedRules = ov?.initialized ? ov.learnedRules : (ov?.learnedRules?.length ? ov.learnedRules : (skill.learnedRules || []));
      map.set(id, {
        ...skill,
        learnedRules,
        history: ov?.history || [],
        pendingSuggestions: ov?.pendingSuggestions || [],
        overriddenBuiltin: builtinSkills.has(id),
        enabled: !disabledIds.has(id),
      });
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
      learnedCount: skill.learnedRules?.length || 0,
      historyCount: skill.history?.length || 0,
      pendingCount: skill.pendingSuggestions?.length || 0,
      learnedRules: (skill.learnedRules || []).map(r => ({
        id: r.id, when: r.when, do: r.do, sourceAgent: r.sourceAgent, updatedAt: r.updatedAt, hitCount: r.hitCount,
      })),
      pendingSuggestions: (skill.pendingSuggestions || []).map(r => ({
        id: r.id, when: r.when, do: r.do, sourceAgent: r.sourceAgent, updatedAt: r.updatedAt,
      })),
      latestHistory: skill.history?.length ? {
        versionId: skill.history.at(-1).versionId,
        savedAt: skill.history.at(-1).savedAt,
        summary: skill.history.at(-1).summary,
      } : null,
      builtin: Boolean(skill.builtin),
      source: skill.source || (skill.builtin ? 'builtin' : 'imported'),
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

  async function remove(id, { visitedHosts = null } = {}) {
    const clean = slugifyId(id);
    if (!userSkills.has(clean)) {
      if (builtinSkills.has(clean)) {
        throw Object.assign(new Error('内置 Site Skill 不可删除，但可以停用或导入同 ID 技能覆盖。'), { code: 'builtin_site_skill' });
      }
      throw Object.assign(new Error(`找不到可删除的 Site Skill：${id}`), { code: 'site_skill_not_found' });
    }
    const existing = get(clean);
    const isEmptyAiShell = existing && existing.source === 'ai_learned' && !existing.rules?.length && !existing.learnedRules?.length && !existing.pendingSuggestions?.length;
    if (!isEmptyAiShell) {
      assertVisitedDomainAuthorized(existing, '', visitedHosts);
    }
    userSkills.delete(clean);
    disabledIds.delete(clean);
    if (!builtinSkills.has(clean)) learnedOverlays.delete(clean);
    await persist();
    return { deleted: true, id: clean, name: existing?.name || clean };
  }

  async function learn({ id, domain, url, name, when, doText, sourceAgent = 'Agent', autoApply = true, visitedHosts = null } = {}) {
    const checked = guardLearnedLesson({ when, doText });
    let targetSkill = id ? get(id) : null;
    const rawCandidate = String(domain || url || '').trim();
    let candidateHost = rawCandidate;
    if (/^https?:\/\//i.test(candidateHost)) {
      try { candidateHost = new URL(candidateHost).hostname; } catch {}
    }
    candidateHost = candidateHost.replace(/\/.*$/, '').replace(/:\d+$/, '').trim();
    if (isLocalOrLoopbackHost(candidateHost)) {
      throw Object.assign(
        new Error('安全护栏：禁止为 localhost / 127.0.0.1 / ::1 / *.local 等本地环回测试域名沉淀站点技能。'),
        { code: 'site_skill_local_domain_blocked' }
      );
    }
    let rawHost = normalizeDomainPattern(domain || url || '');
    if (rawHost.startsWith('*.')) {
      throw Object.assign(new Error('AI 自学习不允许写入通配符域名，请指定具体访问的域名。'), { code: 'invalid_site_skill' });
    }
    if (rawHost && isLocalOrLoopbackHost(rawHost)) {
      throw Object.assign(
        new Error('安全护栏：禁止为 localhost / 127.0.0.1 / ::1 / *.local 等本地环回测试域名沉淀站点技能。'),
        { code: 'site_skill_local_domain_blocked' }
      );
    }
    if (!targetSkill && rawHost) {
      const matched = matchUrl(`https://${rawHost}/`);
      if (matched) targetSkill = get(matched.id);
      else {
        // Also reuse an existing disabled skill for the SAME domain without re-enabling it (#DB-P2-5).
        const existingSameDomain = mergedAll().find(s => s.domains.some(pat => domainMatches(pat, rawHost) > 0));
        if (existingSameDomain) targetSkill = existingSameDomain;
      }
    }

    // Guardrail #4: Session-visited domain binding prevents cross-site indirect prompt injection poisoning.
    assertVisitedDomainAuthorized(targetSkill, rawHost, visitedHosts);

    if (!targetSkill) {
      if (!rawHost) {
        throw Object.assign(new Error('请提供已有的站点技能 id，或提供当前访问的具体 domain/url。'), { code: 'invalid_site_skill' });
      }
      const createdId = reserveUnusedSkillId(rawHost.replace(/\./g, '-'));
      const displayName = String(name || rawHost).trim().slice(0, 80);
      const base = {
        schemaVersion: 1,
        id: createdId,
        name: displayName,
        version: '1.0.0',
        domains: [rawHost],
        summary: `${displayName} 站点 AI 沉淀技能`,
        priority: 95,
        rules: [],
        builtin: false,
        source: 'ai_learned',
        importedAt: new Date().toISOString(),
      };
      userSkills.set(createdId, base);
      targetSkill = get(createdId);
    }

    const ov = ensureOverlay(targetSkill.id, targetSkill.learnedRules);
    const now = new Date().toISOString();
    const key = normRuleKey(checked.when);

    if (!autoApply) {
      const pIdx = ov.pendingSuggestions.findIndex(r => normRuleKey(r.when) === key);
      const suggestion = {
        id: pIdx >= 0 ? ov.pendingSuggestions[pIdx].id : randomUUID().slice(0, 12),
        when: checked.when,
        do: checked.do,
        sourceAgent: String(sourceAgent || 'Agent').slice(0, 48),
        hitCount: 1,
        createdAt: pIdx >= 0 ? ov.pendingSuggestions[pIdx].createdAt : now,
        updatedAt: now,
      };
      if (pIdx >= 0) ov.pendingSuggestions[pIdx] = suggestion;
      else {
        ov.pendingSuggestions.push(suggestion);
        if (ov.pendingSuggestions.length > MAX_PENDING_SUGGESTIONS) ov.pendingSuggestions.shift();
      }
      await persist();
      return {
        applied: false,
        pending: true,
        skillId: targetSkill.id,
        skillName: targetSkill.name,
        suggestion,
        pendingCount: ov.pendingSuggestions.length,
      };
    }

    snapshotOverlay(ov, sourceAgent, `学习：${checked.when}`);
    const existingIdx = ov.learnedRules.findIndex(r => normRuleKey(r.when) === key);
    let savedRule;
    if (existingIdx >= 0) {
      savedRule = {
        ...ov.learnedRules[existingIdx],
        when: checked.when,
        do: checked.do,
        sourceAgent: String(sourceAgent || 'Agent').slice(0, 48),
        hitCount: (ov.learnedRules[existingIdx].hitCount || 1) + 1,
        updatedAt: now,
      };
      ov.learnedRules[existingIdx] = savedRule;
    } else {
      savedRule = {
        id: randomUUID().slice(0, 12),
        when: checked.when,
        do: checked.do,
        sourceAgent: String(sourceAgent || 'Agent').slice(0, 48),
        hitCount: 1,
        createdAt: now,
        updatedAt: now,
      };
      ov.learnedRules.push(savedRule);
      if (ov.learnedRules.length > MAX_LEARNED_RULES) {
        ov.learnedRules.shift();
      }
    }
    await persist();
    return {
      applied: true,
      autoApplied: true,
      skillId: targetSkill.id,
      skillName: targetSkill.name,
      rule: savedRule,
      learnedCount: ov.learnedRules.length,
      historyCount: ov.history.length,
      uri: `taskmaster://site-skills/${targetSkill.id}`,
    };
  }

  async function forget({ id, ruleId, when, actor = 'Agent', visitedHosts = null } = {}) {
    const targetSkill = get(id);
    if (!targetSkill) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    assertVisitedDomainAuthorized(targetSkill, '', visitedHosts);
    const ov = ensureOverlay(targetSkill.id, targetSkill.learnedRules);
    const key = when ? normRuleKey(when) : '';
    const idx = ov.learnedRules.findIndex(r => (ruleId && r.id === ruleId) || (key && normRuleKey(r.when) === key));
    if (idx < 0) {
      throw Object.assign(new Error('找不到指定的 AI 学习经验条目（内置基线规则不可通过 forget 删除）。'), { code: 'site_skill_rule_not_found' });
    }
    const removed = ov.learnedRules[idx];
    snapshotOverlay(ov, actor, `移除：${removed.when}`);
    ov.learnedRules.splice(idx, 1);
    await persist();
    return {
      removed: true,
      skillId: targetSkill.id,
      rule: removed,
      learnedCount: ov.learnedRules.length,
      historyCount: ov.history.length,
    };
  }

  async function rollback(id, versionId, { visitedHosts = null } = {}) {
    const targetSkill = get(id);
    if (!targetSkill) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    assertVisitedDomainAuthorized(targetSkill, '', visitedHosts);
    const ov = ensureOverlay(targetSkill.id, targetSkill.learnedRules);
    if (!ov.history.length) {
      throw Object.assign(new Error('该站点技能当前没有可回滚的历史版本。'), { code: 'site_skill_no_history' });
    }
    let idx = ov.history.length - 1;
    if (versionId) {
      idx = ov.history.findIndex(h => h.versionId === versionId);
      if (idx < 0) throw Object.assign(new Error(`找不到历史快照版本：${versionId}`), { code: 'site_skill_no_history' });
    }
    const targetSnap = ov.history[idx];
    ov.learnedRules = targetSnap.learnedRules.map(r => ({ ...r }));
    ov.history = ov.history.slice(0, idx);
    // Auto-prune empty custom ai_learned shell when rolled back to 0 rules and 0 history (#v132-6).
    let prunedEmptySkill = false;
    const userRec = userSkills.get(targetSkill.id);
    if (userRec && !builtinSkills.has(targetSkill.id) && userRec.source === 'ai_learned' &&
        !userRec.rules?.length && !userRec.instructions &&
        !ov.learnedRules.length && !ov.history.length && !ov.pendingSuggestions.length) {
      userSkills.delete(targetSkill.id);
      disabledIds.delete(targetSkill.id);
      learnedOverlays.delete(targetSkill.id);
      prunedEmptySkill = true;
    }
    await persist();
    return {
      rolledBack: true,
      skillId: targetSkill.id,
      skillName: targetSkill.name,
      restoredVersionId: targetSnap.versionId,
      restoredFrom: targetSnap.savedAt,
      learnedCount: ov.learnedRules.length,
      historyCount: ov.history.length,
      ...(prunedEmptySkill ? { prunedEmptySkill: true } : {}),
    };
  }

  async function approveSuggestion(id, suggestionId) {
    const targetSkill = get(id);
    if (!targetSkill) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    const ov = ensureOverlay(targetSkill.id, targetSkill.learnedRules);
    const idx = ov.pendingSuggestions.findIndex(s => s.id === suggestionId);
    if (idx < 0) throw Object.assign(new Error('找不到该条待采纳建议。'), { code: 'site_skill_rule_not_found' });
    const [sug] = ov.pendingSuggestions.splice(idx, 1);
    snapshotOverlay(ov, 'User', `采纳：${sug.when}`);
    const key = normRuleKey(sug.when);
    const existingIdx = ov.learnedRules.findIndex(r => normRuleKey(r.when) === key);
    if (existingIdx >= 0) ov.learnedRules[existingIdx] = { ...sug, hitCount: (ov.learnedRules[existingIdx].hitCount || 1) + 1 };
    else {
      ov.learnedRules.push(sug);
      if (ov.learnedRules.length > MAX_LEARNED_RULES) ov.learnedRules.shift();
    }
    await persist();
    return { approved: true, skillId: targetSkill.id, rule: sug, learnedCount: ov.learnedRules.length, pendingCount: ov.pendingSuggestions.length };
  }

  async function dismissSuggestion(id, suggestionId) {
    const targetSkill = get(id);
    if (!targetSkill) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    const ov = ensureOverlay(targetSkill.id);
    const before = ov.pendingSuggestions.length;
    ov.pendingSuggestions = ov.pendingSuggestions.filter(s => s.id !== suggestionId);
    if (ov.pendingSuggestions.length === before) {
      throw Object.assign(new Error('找不到该条待采纳建议。'), { code: 'site_skill_rule_not_found' });
    }
    await persist();
    return { dismissed: true, skillId: targetSkill.id, pendingCount: ov.pendingSuggestions.length };
  }

  function exportJson(id) {
    const skill = get(id);
    if (!skill) throw Object.assign(new Error(`找不到 Site Skill：${id}`), { code: 'site_skill_not_found' });
    const {
      builtin: _b, source: _s, enabled: _e, overriddenBuiltin: _o, importedAt: _t,
      history: _h, pendingSuggestions: _p,
      ...portable
    } = skill;
    if (!portable.learnedRules?.length) delete portable.learnedRules;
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
    learn,
    forget,
    rollback,
    approveSuggestion,
    dismissSuggestion,
    setEnabled,
    remove,
    exportJson,
  };
}

module.exports = {
  openSiteSkills,
  parseSiteSkillFile,
  validateSkillManifest,
  guardLearnedLesson,
  renderSkillMarkdown,
  buildSampleSkillTemplate,
  domainMatches,
  normalizeDomainPattern,
};
