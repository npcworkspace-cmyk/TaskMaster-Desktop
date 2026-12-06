'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function tomlString(value) {
  const s = String(value ?? '');
  if (!s.includes("'") && !s.includes('\n') && !s.includes('\r')) return `'${s}'`;
  return JSON.stringify(s);
}

function buildCodexTomlBlock(serverName, spec) {
  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${tomlString(spec.command)}`,
    `args = [${(spec.args || []).map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 300',
  ];
  const envEntries = Object.entries(spec.env || {});
  if (envEntries.length) {
    lines.push('');
    lines.push(`[mcp_servers.${serverName}.env]`);
    for (const [k, v] of envEntries) {
      lines.push(`${k} = ${JSON.stringify(String(v))}`);
    }
  }
  return lines.join('\n');
}

function upsertCodexToml(existingText, serverName, spec) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = existingText ? existingText.split(/\r?\n/) : [];
  const kept = [];
  const sectionPattern = new RegExp(`^\\s*\\[\\s*mcp_servers\\.${serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.[^\\]]+)?\\s*\\]\\s*(?:#.*)?$`);
  const anyHeaderPattern = /^\s*\[/;

  let skipping = false;
  for (const line of rawLines) {
    if (sectionPattern.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anyHeaderPattern.test(line)) {
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }

  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const blockLines = buildCodexTomlBlock(serverName, spec).split('\n');
  if (kept.length) kept.push('');
  kept.push(...blockLines, '');
  return kept.join(eol);
}

function parseTomlStringToken(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1).replace(/\\\\/g, '\\'); }
  }
  return s;
}

function parseTomlStringArray(raw) {
  const inner = String(raw || '').trim();
  if (!inner.startsWith('[') || !inner.endsWith(']')) return null;
  const body = inner.slice(1, -1);
  const items = [];
  const tokenRe = /'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g;
  let match;
  while ((match = tokenRe.exec(body)) !== null) {
    items.push(parseTomlStringToken(match[0]));
  }
  return items;
}

function sameArgValue(actual, expected) {
  if (actual === expected) return true;
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  if (/[\\/]/.test(actual) || /[\\/]/.test(expected)) {
    return path.resolve(actual).toLowerCase() === path.resolve(expected).toLowerCase();
  }
  return false;
}

function parseCodexTomlServerStatus(text, serverName, spec) {
  const esc = serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`^\\s*\\[\\s*mcp_servers\\.${esc}\\s*\\]`, 'm');
  if (!headerRe.test(text || '')) return 'not_configured';
  const lines = (text || '').split(/\r?\n/);
  let inSection = false;
  let foundCmd = '';
  let foundArgs = null;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      inSection = headerRe.test(line);
      continue;
    }
    if (!inSection) continue;
    const cmdMatch = /^\s*command\s*=\s*(.+)$/.exec(line);
    if (cmdMatch) {
      foundCmd = parseTomlStringToken(cmdMatch[1].replace(/\s+#.*$/, ''));
      continue;
    }
    const argsMatch = /^\s*args\s*=\s*(\[[^\]]*\])/.exec(line);
    if (argsMatch) {
      foundArgs = parseTomlStringArray(argsMatch[1]);
    }
  }
  if (!foundCmd) return 'outdated';
  const sameCmd = path.resolve(foundCmd).toLowerCase() === path.resolve(spec.command).toLowerCase();
  const expectedArgs = Array.isArray(spec.args) ? spec.args : [];
  const sameArgs = Array.isArray(foundArgs)
    && foundArgs.length === expectedArgs.length
    && foundArgs.every((val, idx) => sameArgValue(val, expectedArgs[idx]));
  return sameCmd && sameArgs ? 'connected' : 'outdated';
}

function parseJsonServerStatus(text, serverName, spec) {
  try {
    const parsed = JSON.parse(text);
    const entry = parsed?.mcpServers?.[serverName];
    if (!entry || typeof entry !== 'object') return 'not_configured';
    const sameCmd = typeof entry.command === 'string'
      && path.resolve(entry.command).toLowerCase() === path.resolve(spec.command).toLowerCase();
    const sameArgs = Array.isArray(entry.args)
      && JSON.stringify(entry.args) === JSON.stringify(spec.args || []);
    return sameCmd && sameArgs ? 'connected' : 'outdated';
  } catch {
    return 'not_configured';
  }
}

function clientDescriptors({ homedir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const appData = env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
  const claudeDesktopPath = platform === 'darwin'
    ? path.join(homedir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : platform === 'win32'
      ? path.join(appData, 'Claude', 'claude_desktop_config.json')
      : path.join(homedir, '.config', 'Claude', 'claude_desktop_config.json');

  return [
    {
      id: 'codex',
      name: 'Codex Desktop / CLI',
      format: 'toml',
      configPath: path.join(homedir, '.codex', 'config.toml'),
      detectDir: path.join(homedir, '.codex'),
    },
    {
      id: 'claude_code',
      name: 'Claude Code',
      format: 'json',
      configPath: path.join(homedir, '.claude.json'),
      detectDir: path.join(homedir, '.claude'),
    },
    {
      id: 'claude_desktop',
      name: 'Claude Desktop',
      format: 'json',
      configPath: claudeDesktopPath,
      detectDir: path.dirname(claudeDesktopPath),
    },
    {
      id: 'cursor',
      name: 'Cursor',
      format: 'json',
      configPath: path.join(homedir, '.cursor', 'mcp.json'),
      detectDir: path.join(homedir, '.cursor'),
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      format: 'json',
      configPath: path.join(homedir, '.gemini', 'antigravity', 'mcp_config.json'),
      detectDir: path.join(homedir, '.gemini', 'antigravity'),
    },
  ];
}

function inspectAgentClients(connection, options = {}) {
  const serverName = connection?.serverName || 'taskmaster';
  const spec = connection?.spec;
  const descriptors = clientDescriptors(options);
  return descriptors.map(desc => {
    const fileExists = fs.existsSync(desc.configPath);
    const dirExists = fs.existsSync(desc.detectDir);
    const installed = fileExists || dirExists;
    let status = 'not_configured';
    if (fileExists && spec?.command) {
      try {
        const text = fs.readFileSync(desc.configPath, 'utf8');
        status = desc.format === 'toml'
          ? parseCodexTomlServerStatus(text, serverName, spec)
          : parseJsonServerStatus(text, serverName, spec);
      } catch {
        status = 'not_configured';
      }
    }
    return {
      id: desc.id,
      name: desc.name,
      format: desc.format,
      configPath: desc.configPath,
      installed,
      status, // 'connected' | 'outdated' | 'not_configured'
    };
  });
}

async function atomicWriteWithBackup(targetPath, content) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  let backupPath = null;
  if (fs.existsSync(targetPath)) {
    backupPath = `${targetPath}.taskmaster.bak`;
    await fsp.copyFile(targetPath, backupPath);
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  await fsp.writeFile(tmpPath, content, 'utf8');
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rename(tmpPath, targetPath);
        break;
      } catch (error) {
        if (process.platform !== 'win32' || attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
          throw error;
        }
        await delay(40 * (2 ** attempt));
      }
    }
  } catch (error) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw error;
  }
  return { backupPath };
}

async function installAgentClientConfig(clientId, connection, options = {}) {
  if (!connection?.available || !connection?.spec?.command) {
    throw new Error(connection?.message || '当前不是已安装的 TaskMaster Desktop，无法自动写入客户端配置。');
  }
  const serverName = connection.serverName || 'taskmaster';
  const spec = connection.spec;
  const desc = clientDescriptors(options).find(d => d.id === clientId);
  if (!desc) throw new Error(`不支持的客户端类型：${clientId}`);

  let existingText = '';
  if (fs.existsSync(desc.configPath)) {
    existingText = await fsp.readFile(desc.configPath, 'utf8');
  }

  let nextText;
  if (desc.format === 'toml') {
    nextText = upsertCodexToml(existingText, serverName, spec);
  } else {
    let parsed = {};
    if (existingText.trim()) {
      try {
        parsed = JSON.parse(existingText);
      } catch {
        throw new Error(`${desc.name} 配置文件 JSON 格式无效，为防止覆盖已中止写入：${desc.configPath}`);
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
    if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) {
      parsed.mcpServers = {};
    }
    parsed.mcpServers[serverName] = spec;
    nextText = JSON.stringify(parsed, null, 2) + '\n';
  }

  const { backupPath } = await atomicWriteWithBackup(desc.configPath, nextText);
  return {
    ok: true,
    clientId: desc.id,
    name: desc.name,
    configPath: desc.configPath,
    backupPath,
    status: 'connected',
  };
}

module.exports = {
  buildCodexTomlBlock,
  upsertCodexToml,
  inspectAgentClients,
  installAgentClientConfig,
};
