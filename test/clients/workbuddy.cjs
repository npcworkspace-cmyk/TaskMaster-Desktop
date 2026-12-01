'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { defaultEndpointFile } = require('../../src/gateway.cjs');

function probeWorkBuddy({ executable, endpointFile = defaultEndpointFile(), windowId, month = 10, profile }) {
  const folder = path.resolve(__dirname, '..', '..');
  const runner = executable || path.join(process.env.LOCALAPPDATA || '',
    'Programs/WorkBuddyAI/resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs');
  const server = { command: process.execPath, args: [path.join(folder, 'tools', 'taskmaster.cjs'), 'mcp'],
    env: { TASKMASTER_ENDPOINT_FILE: endpointFile } };
  const config = JSON.stringify({ mcpServers: { taskmaster_probe: server } });
  const target = `${month} 月销售报表`;
  const prompt = `Use only the taskmaster_probe MCP tools. In window ${windowId}, observe the page, locate the unique ${target} row and click its export button with the ref and revision returned by observe. Wait for the exact visible text 已请求 ${target}. Check browser_status and report the downloaded file name. Do not click a second time if the result is unclear.`;
  const authorized = ['browser_observe', 'browser_act', 'browser_status'].map(name => `mcp__taskmaster_probe__${name}`);
  const args = [runner, '--print', '--strict-mcp-config', '--mcp-config', config, '--no-session-persistence',
    '--tools', '', '--allowedTools', ...authorized, '--output-format', 'stream-json', '--max-turns', '5',
    '--model', 'fast-model', prompt];
  const env = profile ? { ...process.env, WORKBUDDY_CONFIG_DIR: profile, CODEBUDDY_CONFIG_DIR: profile } : process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: folder, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.resume();
    const timer = setTimeout(() => child.kill(), 45_000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const events = stdout.split(/\r?\n/).flatMap(line => {
        if (!line) return [];
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const init = events.find(event => event.type === 'system' && event.subtype === 'init');
      const called = events.flatMap(event => event.message?.content || []).filter(item => item.type === 'tool_use')
        .map(item => item.name);
      const result = events.findLast(event => event.type === 'result');
      resolve({ code, signal, connection: init?.mcp_servers?.find(server => server.name === 'taskmaster_probe')?.status,
        called, error: result?.is_error ? (result.errors || ['WorkBuddy model execution failed']) : undefined,
        response: result && !result.is_error ? result.result : undefined });
    });
  });
}

if (require.main === module) {
  const [windowId, month = '10'] = process.argv.slice(2);
  if (!windowId || !/^\d{1,2}$/.test(month)) {
    console.error('Usage: node test/clients/workbuddy.cjs <windowId> [month]');
    process.exitCode = 1;
  } else {
    probeWorkBuddy({ windowId, month, profile: process.env.TASKMASTER_WORKBUDDY_PROBE_PROFILE }).then(result => {
      console.log(JSON.stringify(result));
      if (result.code || result.error || !result.called.includes('mcp__taskmaster_probe__browser_act')) {
        process.exitCode = 1;
      }
    }, error => { console.error(error.message); process.exitCode = 1; });
  }
}

module.exports = { probeWorkBuddy };
