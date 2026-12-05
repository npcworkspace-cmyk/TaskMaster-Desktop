'use strict';

const { execFile } = require('node:child_process');
const { access, readdir, readFile, stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const VERSION_PATTERN = /(\d+\.\d+\.\d+\.\d+)/;
const MAJOR_PATTERN = /^(\d+)\./;

function brandFromPath(filepath) {
  const lower = String(filepath || '').toLowerCase();
  if (lower.includes('chrome for testing') || lower.includes('chrome-for-testing')) return 'chrome-for-testing';
  if (lower.includes('msedge') || lower.includes('microsoft edge')) return 'edge';
  if (lower.includes('chromium')) return 'chromium';
  if (lower.includes('google') || lower.endsWith('chrome.exe') || lower.endsWith('google chrome')) return 'chrome';
  return 'chromium';
}

function defaultCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const list = [];
  for (const envKey of ['TASKMASTER_CHROME_PATH', 'CHROME_BIN']) {
    if (typeof env[envKey] === 'string' && env[envKey].trim()) {
      list.push({ path: env[envKey].trim(), source: `env:${envKey}` });
    }
  }
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    list.push(
      { path: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'system' },
      { path: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'system' },
      { path: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), source: 'system' },
      { path: path.join(pf, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'), source: 'system' },
      { path: path.join(local, 'Google', 'Chrome SxS', 'Application', 'chrome.exe'), source: 'system' },
      { path: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), source: 'system' },
      { path: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), source: 'system' },
    );
  } else if (platform === 'darwin') {
    list.push(
      { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', source: 'system' },
      { path: path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'), source: 'system' },
      { path: '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta', source: 'system' },
      { path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', source: 'system' },
      { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', source: 'system' },
    );
  } else {
    list.push(
      { path: '/usr/bin/google-chrome', source: 'system' },
      { path: '/usr/bin/google-chrome-stable', source: 'system' },
      { path: '/usr/bin/chromium', source: 'system' },
      { path: '/usr/bin/chromium-browser', source: 'system' },
      { path: '/usr/bin/microsoft-edge', source: 'system' },
    );
  }
  return list;
}

async function detectVersionFromFs(executablePath, platform = process.platform) {
  try {
    if (platform === 'win32') {
      // Chrome / Edge store their versioned binaries in an adjacent folder named e.g. "158.0.8127.91".
      const entries = await readdir(path.dirname(executablePath), { withFileTypes: true });
      const versions = entries
        .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => {
          const ap = a.split('.').map(Number);
          const bp = b.split('.').map(Number);
          for (let i = 0; i < 4; i++) if (ap[i] !== bp[i]) return bp[i] - ap[i];
          return 0;
        });
      if (versions.length) return versions[0];
    } else if (platform === 'darwin') {
      const plistPath = path.resolve(path.dirname(executablePath), '..', 'Info.plist');
      const raw = await readFile(plistPath, 'utf8');
      const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/i.exec(raw);
      if (match?.[1]) return match[1].trim();
    }
  } catch {
    // Fall back to CLI probe below on platforms where FS metadata isn't present.
  }
  return null;
}

async function detectVersion(executablePath, platform = process.platform) {
  const fromFs = await detectVersionFromFs(executablePath, platform);
  if (fromFs) return fromFs;
  if (platform === 'win32') return null; // Avoid spawning GUI chrome.exe --version on Windows.
  try {
    const { stdout } = await execFileAsync(executablePath, ['--version'], { timeout: 4000, windowsHide: true });
    const match = VERSION_PATTERN.exec(stdout || '');
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function parseMajorVersion(version) {
  if (typeof version !== 'string') return null;
  const match = MAJOR_PATTERN.exec(version.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(major) && major > 0 ? major : null;
}

async function validateBrowserBinary(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > 4096) {
    return { ok: false, error: '请提供有效的浏览器可执行文件绝对路径。' };
  }
  const normalized = path.resolve(rawPath.trim());
  if (!path.isAbsolute(normalized)) {
    return { ok: false, error: '浏览器路径必须是绝对路径。' };
  }
  if (platform === 'win32' && !/\.exe$/i.test(normalized)) {
    return { ok: false, error: 'Windows 浏览器可执行文件应为 .exe。' };
  }
  try {
    const info = await stat(normalized);
    if (!info.isFile()) return { ok: false, error: '所选路径不是有效文件。' };
    if (platform !== 'win32') await access(normalized);
  } catch {
    return { ok: false, error: '找不到指定的浏览器文件或无权限访问。' };
  }
  const version = await detectVersion(normalized, platform);
  const majorVersion = parseMajorVersion(version);
  return {
    ok: true,
    path: normalized,
    brand: brandFromPath(normalized),
    version,
    majorVersion,
  };
}

async function locateChrome({ customPath, platform = process.platform, env = process.env, home = homedir() } = {}) {
  const seen = new Set();
  const rawList = [];
  if (typeof customPath === 'string' && customPath.trim()) {
    rawList.push({ path: customPath.trim(), source: 'custom' });
  }
  rawList.push(...defaultCandidates({ platform, env, home }));

  const candidates = [];
  for (const item of rawList) {
    const key = platform === 'win32' ? path.resolve(item.path).toLowerCase() : path.resolve(item.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const checked = await validateBrowserBinary(item.path, { platform });
    if (checked.ok) {
      candidates.push({
        path: checked.path,
        brand: checked.brand,
        version: checked.version,
        majorVersion: checked.majorVersion,
        source: item.source,
      });
    }
  }

  return {
    available: candidates.length > 0,
    selected: candidates[0] || null,
    candidates,
  };
}

module.exports = {
  brandFromPath,
  defaultCandidates,
  detectVersion,
  locateChrome,
  parseMajorVersion,
  validateBrowserBinary,
};
