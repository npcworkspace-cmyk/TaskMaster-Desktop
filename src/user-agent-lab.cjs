'use strict';

const { randomBytes } = require('node:crypto');
const { isIP } = require('node:net');
const { BrowserWindow, session } = require('electron');
const { loadWithinDeadline } = require('./navigation-admission.cjs');

const PROOF_PATH = '/.well-known/taskmaster-ua.txt';
const TEST_HEADER = 'X-TaskMaster-UA-Test';
const RECEIVED_HEADER = 'X-TaskMaster-UA-Received';
const PROOF_TTL = 30 * 60 * 1000;
const HEADER_VALUE = /^[\x20-\x7e]{1,512}$/;

function siteUrl(value) {
  const url = typeof value === 'string' && value.length <= 4096 && URL.parse(value.trim());
  const host = url && url.hostname.replace(/\.$/, '');
  if (!host || url.protocol !== 'https:' || url.username || url.password ||
      !host.includes('.') || isIP(host.replace(/^\[|\]$/g, '')) ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(host)) {
    throw Error('请输入你控制的线上 HTTPS 页面地址。');
  }
  return url;
}

function headerValue(headers, name) {
  const lower = name.toLowerCase();
  const entries = Object.entries(headers || {}).filter(([key]) => key.toLowerCase() === lower);
  if (entries.length !== 1) return null;
  const value = entries[0][1];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : null;
  return typeof value === 'string' ? value : null;
}

function replaceHeader(headers, name, value) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === lower) delete headers[key];
  headers[name] = value;
}

async function readProof(response) {
  if (!response.ok || !response.body) throw Error('没有找到网站验证文件，请检查文件地址后重试。');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 256) throw Error('网站验证文件应只包含当前校验码。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function createUserAgentLab({ fetchProof = fetch } = {}) {
  let proof, testSession, active, previousOrigin, opening;
  const approvedOrigins = new Set();
  let previewVersion = 0;
  const inScope = (url, origin) => {
    const target = typeof url === 'string' && URL.parse(url);
    return target?.protocol === 'https:' && target.origin === origin;
  };
  const newToken = () => randomBytes(24).toString('hex');

  function prepare({ url } = {}) {
    const { origin } = siteUrl(url);
    if (approvedOrigins.has(origin)) return { origin, approved: true };
    if (proof?.origin !== origin || Date.now() >= proof.expiresAt) {
      proof = { origin, token: newToken(), expiresAt: Date.now() + PROOF_TTL };
    }
    return { origin, approved: false, proofUrl: origin + PROOF_PATH, proofText: proof.token };
  }

  async function verify({ url } = {}) {
    const { origin } = siteUrl(url);
    if (approvedOrigins.has(origin)) return { origin, approved: true };
    const attempt = proof;
    if (attempt?.origin !== origin || Date.now() >= attempt.expiresAt) {
      throw Error('验证文件校验码已过期或地址已更改，请重新生成。');
    }
    let contents;
    try {
      contents = await readProof(await fetchProof(origin + PROOF_PATH, {
        redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(8000),
      }));
    } catch {
      throw Error('无法读取本站的验证文件。请确认它可直接通过 HTTPS 访问。');
    }
    if (attempt !== proof || Date.now() >= attempt.expiresAt || contents !== attempt.token) {
      throw Error('网站验证文件里的校验码与本次不一致，请确认后重试。');
    }
    approvedOrigins.add(origin);
    return { origin, approved: true };
  }

  function getSession() {
    if (testSession) return testSession;
    testSession = session.fromPartition('taskmaster-site-ua-lab', { cache: false });
    testSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    testSession.setPermissionCheckHandler(() => false);
    testSession.on('will-download', event => event.preventDefault());
    testSession.webRequest.onBeforeRequest((details, done) => {
      const navigation = ['mainFrame', 'subFrame'].includes(details.resourceType);
      done({ cancel: !active || (navigation && !inScope(details.url, active.origin)) });
    });
    testSession.webRequest.onBeforeSendHeaders((details, done) => {
      const run = active;
      if (!run) return done({ cancel: true });
      const headers = details.requestHeaders;
      const scoped = inScope(details.url, run.origin);
      // The preview's navigator setting must not carry its chosen identity onto other origins.
      if (run.custom) replaceHeader(headers, 'User-Agent', scoped ? run.selected : run.baseline);
      if (scoped && details.resourceType === 'mainFrame' && details.webContentsId === run.contentsId) {
        const nonce = newToken();
        replaceHeader(headers, TEST_HEADER, nonce);
        replaceHeader(headers, 'Cache-Control', 'no-cache');
        run.sample = {
          id: details.id, url: details.url, nonce, requestUserAgent: headerValue(headers, 'User-Agent'),
          clientHints: Object.fromEntries(['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']
            .map(name => [name, headerValue(headers, name)]).filter(([, value]) => value !== null)),
          serverUserAgent: null,
        };
      }
      done({ requestHeaders: headers });
    });
    testSession.webRequest.onHeadersReceived((details, done) => {
      const sample = active?.sample;
      if (sample && details.id === sample.id && details.url === sample.url && details.resourceType === 'mainFrame' &&
          headerValue(details.responseHeaders, TEST_HEADER) === sample.nonce) {
        const received = headerValue(details.responseHeaders, RECEIVED_HEADER);
        if (received !== null && HEADER_VALUE.test(received)) sample.serverUserAgent = received;
      }
      done({});
    });
    return testSession;
  }

  function close() {
    previewVersion++;
    const run = active;
    active = undefined;
    if (run && !run.window.isDestroyed()) run.window.destroy();
  }

  async function open({ url, userAgent = '', preset } = {}) {
    const target = siteUrl(url);
    if (!approvedOrigins.has(target.origin)) throw Error('请先完成这个网站的归属验证。');
    if (typeof userAgent !== 'string' || (userAgent !== '' && (!HEADER_VALUE.test(userAgent) || userAgent.trim() !== userAgent))) {
      throw Error('请输入 1 至 512 个可打印字符的 UA，去掉首尾空格。');
    }
    if (opening) throw Error('正在打开测试页面，请稍候。');
    opening = true;
    let run;
    try {
      close();
      const version = previewVersion;
      const isolated = getSession();
      if (previousOrigin && previousOrigin !== target.origin) {
        await isolated.clearStorageData();
        await isolated.clearAuthCache();
        await isolated.closeAllConnections();
      }
      if (version !== previewVersion) throw Error('UA 调试预览已关闭。');
      previousOrigin = target.origin;
      const window = new BrowserWindow({
        title: 'UA 调试预览', width: 1100, height: 800, show: false,
        webPreferences: { session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      window.setMenuBarVisibility(false);
      const page = window.webContents;
      const baseline = page.getUserAgent();
      const selected = preset === 'chromium'
        ? baseline.replace(/ (?:Electron|TaskMaster-?Desktop)\/[^ ]+/gi, '') : userAgent || baseline;
      run = { window, origin: target.origin, contentsId: page.id, baseline, custom: selected !== baseline, selected };
      active = run;
      window.once('closed', () => { if (active === run) active = undefined; });
      page.setWindowOpenHandler(() => ({ action: 'deny' }));
      const blockOutside = (event, legacyUrl) => {
        const targetUrl = event.url ?? legacyUrl;
        if (!inScope(targetUrl, run.origin)) event.preventDefault();
      };
      page.on('will-frame-navigate', blockOutside);
      page.on('will-redirect', blockOutside);
      page.on('will-attach-webview', event => event.preventDefault());
      if (run.custom) page.setUserAgent(run.selected);
      await loadWithinDeadline(page, target.href);
      const sample = run.sample;
      const pageUserAgent = await page.executeJavaScriptInIsolatedWorld(1997, [{ code: 'navigator.userAgent' }]);
      if (active !== run || sample !== run.sample || !inScope(page.getURL(), run.origin)) {
        throw Error('页面已切换，请重新打开以获取本次 UA 结果。');
      }
      const serverUserAgent = sample?.serverUserAgent ?? null;
      window.show();
      return {
        origin: run.origin, url: sample?.url ?? page.getURL(), selectedUserAgent: run.selected,
        requestUserAgent: sample?.requestUserAgent ?? null, pageUserAgent, clientHints: sample?.clientHints ?? {},
        serverUserAgent, serverStatus: serverUserAgent === null ? 'unavailable' :
          serverUserAgent === run.selected ? 'match' : 'mismatch',
      };
    } catch (error) {
      if (run && active === run) close();
      throw error;
    } finally {
      opening = false;
    }
  }

  return { prepare, verify, open, close };
}

module.exports = { createUserAgentLab };
