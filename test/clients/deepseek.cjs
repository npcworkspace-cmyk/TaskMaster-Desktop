'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { defaultEndpointFile } = require('../../src/gateway.cjs');

async function probeDeepSeek({ executable, endpointFile = defaultEndpointFile(), windowId, month = 12 }) {
  const folder = path.resolve(__dirname, '..', '..');
  const app = executable || path.join(process.env.LOCALAPPDATA || '',
    'Programs/DeepSeek Harness/DeepSeek Harness.exe');
  const command = path.join(path.dirname(app), 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-deepseek-probe-'));
  const patchFile = path.join(scratch, 'taskmaster.json');
  const patch = [{ insert: [{ id: 'taskmaster-mcp-probe', name: '@deepseek-ai/dsh-mcp-client', config: {
    serverName: 'taskmaster_probe', transport: 'stdio', command: process.execPath,
    args: [path.join(folder, 'tools', 'taskmaster.cjs'), 'mcp'],
    env: { TASKMASTER_ENDPOINT_FILE: endpointFile }, failOnStartupError: true,
  } }] }];
  const target = `${month} 月销售报表`;
  const prompt = `Use only the taskmaster_probe MCP tools. In window ${windowId}, observe the page, locate the unique ${target} row and click its download button with the ref and revision returned by observe. Wait for the exact visible text 已请求 ${target}. Check browser_status and report the downloaded file name. Do not click a second time if the result is unclear.`;
  try {
    await fs.writeFile(patchFile, JSON.stringify(patch), { flag: 'wx' });
    const args = ['--expose-internals', command, '--profile', 'headless', '--patch', patchFile, '--json',
      '--permission-mode', 'read-only', '--approval-policy', 'never', prompt];
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    return await new Promise((resolve, reject) => {
      const child = spawn(app, args, { cwd: folder, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill(), 45_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const events = stdout.split(/\r?\n/).flatMap(line => {
          if (!line) return [];
          try { return [JSON.parse(line)]; } catch { return []; }
        });
        const called = events.flatMap(event => Array.from(JSON.stringify(event).matchAll(
          /mcp__taskmaster_probe__browser_[a-z_]+/g), match => match[0]));
        const errors = (stderr + '\n' + stdout).split(/\r?\n/).filter(line => /error|authenticat|mcp-client|not found/i.test(line))
          .map(line => line.replace(/\b(?:sk-[A-Za-z0-9_-]+|Bearer [A-Za-z0-9_-]+)\b/g, '[REDACTED]').slice(0, 350))
          .slice(-10);
        resolve({ code, signal, called: [...new Set(called)], reportNamed: stdout.includes(`sales-${month}.csv`), errors });
      });
    });
  } finally {
    await fs.rm(patchFile, { force: true });
    await fs.rmdir(scratch);
  }
}

if (require.main === module) {
  const [windowId, month = '12'] = process.argv.slice(2);
  if (!windowId || !/^\d{1,2}$/.test(month)) {
    console.error('Usage: node test/clients/deepseek.cjs <windowId> [month]');
    process.exitCode = 1;
  } else {
    probeDeepSeek({ windowId, month }).then(result => {
      console.log(JSON.stringify(result));
      if (result.code || !result.reportNamed || !result.called.includes('mcp__taskmaster_probe__browser_act')) {
        process.exitCode = 1;
      }
    }, error => { console.error(error.message); process.exitCode = 1; });
  }
}

module.exports = { probeDeepSeek };
