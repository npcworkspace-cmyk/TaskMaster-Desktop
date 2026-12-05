'use strict';

const { readdir } = require('node:fs/promises');
const { homedir } = require('node:os');
const path = require('node:path');
const { parseCoreMajor } = require('./bitbrowser-provider.cjs');

const GOLDEN_MIN_MAJOR = 130;
const COMPAT_MIN_MAJOR = 124;

function classifyKernelMajor(major) {
  if (!Number.isSafeInteger(major)) {
    return { tier: 'unknown', label: '未知版本', badge: 'warn', recommended: false };
  }
  if (major >= GOLDEN_MIN_MAJOR) {
    return { tier: 'golden', label: '黄金满血推荐', badge: 'ok', recommended: true };
  }
  if (major >= COMPAT_MIN_MAJOR) {
    return { tier: 'compatible', label: '稳定兼容', badge: 'ok', recommended: false };
  }
  return { tier: 'legacy', label: '偏旧预警（建议升级至 130+）', badge: 'warn', recommended: false };
}

function defaultBitKernelSearchDirs({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') {
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(roaming, 'BitBrowser', 'Chrome-bin'),
      path.join(roaming, 'bitbrowser', 'Chrome-bin'),
      path.join(roaming, 'BitBrowser', 'chrome'),
      path.join(local, 'BitBrowser', 'Chrome-bin'),
      'C:\\BitBrowser\\Chrome-bin',
      'D:\\BitBrowser\\Chrome-bin',
    ];
  }
  if (platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', 'BitBrowser', 'Chrome-bin'),
      path.join(home, 'Library', 'Application Support', 'bitbrowser', 'Chrome-bin'),
      path.join(home, 'Library', 'Application Support', 'BitBrowser', 'chrome'),
    ];
  }
  return [];
}

// Read-only scan of BitBrowser installed kernel directory names (never touches cookies, profiles, or secrets).
async function scanInstalledBitKernels({ customKernelDirs = [], platform = process.platform, env = process.env, home = homedir() } = {}) {
  const dirs = [...customKernelDirs.filter(d => typeof d === 'string' && d.trim()), ...defaultBitKernelSearchDirs({ platform, env, home })];
  const found = new Map();
  const scannedDirs = [];

  for (const dir of dirs) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    scannedDirs.push(dir);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const major = parseCoreMajor(entry.name);
      if (!major) continue;
      const versionMatch = /(\d+\.\d+\.\d+\.\d+)/.exec(entry.name);
      const version = versionMatch ? versionMatch[1] : String(major);
      const existing = found.get(major);
      if (!existing || version.length > existing.version.length) {
        found.set(major, { major, version, folderName: entry.name, ...classifyKernelMajor(major) });
      }
    }
  }
  return {
    scannedDirs,
    installedKernels: [...found.values()].sort((a, b) => b.major - a.major),
  };
}

// One-click static scan & diagnosis across all BitBrowser profiles + installed kernels (zero window launches).
function buildKernelDiagnosisReport({ profiles = [], installedKernels = [], verifiedCache = {} } = {}) {
  const groups = new Map();
  const firefoxProfiles = [];
  for (const profile of profiles) {
    if (String(profile.coreProduct || '').toLowerCase() === 'firefox') {
      firefoxProfiles.push(profile.id);
      continue;
    }
    const major = profile.coreMajor ?? parseCoreMajor(profile.coreVersion);
    const key = major ? String(major) : 'unknown';
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = {
        major,
        versionLabel: major ? `Chromium ${major}` : '未知内核',
        ...classifyKernelMajor(major),
        count: 0,
        sampleProfileId: profile.id,
        sampleProfileName: profile.name,
        profileIds: [],
        probeResult: major ? (verifiedCache[String(major)] || null) : null,
      };
      groups.set(key, bucket);
    }
    bucket.count++;
    bucket.profileIds.push(profile.id);
  }

  const distribution = [...groups.values()].sort((a, b) => (b.major || 0) - (a.major || 0));
  const goldenInstalled = installedKernels.filter(k => k.major >= GOLDEN_MIN_MAJOR).sort((a, b) => b.major - a.major);
  const goldenInUse = distribution.filter(g => g.major && g.major >= GOLDEN_MIN_MAJOR).sort((a, b) => b.major - a.major);
  const recommendedTarget = goldenInUse[0]?.major || goldenInstalled[0]?.major || GOLDEN_MIN_MAJOR;

  const legacyCount = distribution.filter(g => g.tier === 'legacy').reduce((sum, g) => sum + g.count, 0);
  const unknownCount = distribution.filter(g => g.tier === 'unknown').reduce((sum, g) => sum + g.count, 0);
  const distinctKnown = distribution.filter(g => g.major !== null).length;

  const recommendations = [];
  if (firefoxProfiles.length > 0) {
    recommendations.push(`检测到 ${firefoxProfiles.length} 个 Firefox 内核窗口（不支持 CDP 自动化控制），如需由 Agent 操作请改用 Chromium ${recommendedTarget} 内核。`);
  }
  if (legacyCount > 0) {
    recommendations.push(`检测到 ${legacyCount} 个窗口使用偏旧内核（< 124），建议在比特浏览器中统一升级至 Chromium ${recommendedTarget} 以获得最佳执行稳定性。`);
  }
  if (distinctKnown > 1) {
    recommendations.push(`当前窗口分散在 ${distinctKnown} 个不同内核版本；建议将高频核心业务窗口统一对齐至同一稳定版本（推荐 Chromium ${recommendedTarget}），减少行为差异。`);
  }
  if (unknownCount > 0) {
    recommendations.push(`有 ${unknownCount} 个窗口未返回明确内核版本号，建议通过「10 项真机兼容体检」验证其实际 CDP 能力。`);
  }
  if (!recommendations.length && profiles.length > 0) {
    recommendations.push(`全部 ${profiles.length} 个比特窗口均运行在推荐稳定内核（Chromium ${recommendedTarget}），状态优秀。`);
  }
  if (!profiles.length) {
    recommendations.push('暂未读取到比特浏览器窗口，请先在比特中创建至少一个窗口后再扫描。');
  }

  const overallStatus = (legacyCount > 0 || firefoxProfiles.length > 0) ? 'warn' : (profiles.length > 0 && distinctKnown <= 1 ? 'optimal' : 'ok');

  return {
    scannedAt: new Date().toISOString(),
    totalProfiles: profiles.length,
    distinctKernels: distinctKnown,
    firefoxCount: firefoxProfiles.length,
    overallStatus,
    recommendedTargetMajor: recommendedTarget,
    installedKernels,
    distribution,
    recommendations,
  };
}

// 10-Probe Live Read-Only CDP Compatibility Suite on an isolated about:blank/data: page.
// Never visits external sites and never reads or mutates IP/fingerprint/cookies.
async function runTenPointCdpProbe(browserConnection) {
  const startedAt = Date.now();
  const checks = [];
  const record = (id, name, ok, detail = '') => checks.push({ id, name, ok: Boolean(ok), detail: String(detail || '') });

  let versionInfo = null;
  try {
    versionInfo = await browserConnection.send('Browser.getVersion');
    const major = parseCoreMajor(versionInfo?.product || versionInfo?.userAgent);
    record('version', '内核版本与 CDP 协议', Boolean(versionInfo?.product), `${versionInfo?.product || 'unknown'} (CDP ${versionInfo?.protocolVersion || '?'})`);
    versionInfo.major = major;
  } catch (error) {
    record('version', '内核版本与 CDP 协议', false, error.message);
  }

  const page = await browserConnection.createPage({ url: 'about:blank', background: true });
  try {
    const fixtureHtml = encodeURIComponent(
      '<!doctype html><meta charset="utf-8"><title>TM Probe</title>' +
      '<main><h1>Probe</h1><button id="btn">Click</button><input id="inp" type="text"><input id="file" type="file"></main>' +
      '<div id="host"></div><script>const s=document.getElementById("host").attachShadow({mode:"closed"});' +
      'const b=document.createElement("button");b.textContent="ShadowBtn";s.appendChild(b);</script>'
    );
    await page.loadURL(`data:text/html;charset=utf-8,${fixtureHtml}`);

    // 2. OOPIF auto-attach filter
    try {
      await page.sendCommand('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
        filter: [{ type: 'iframe' }, { exclude: true }],
      });
      record('oopif', '跨站 OOPIF iframe 追踪', true, 'Target.setAutoAttach(flatten+filter) 支持');
    } catch (error) {
      record('oopif', '跨站 OOPIF iframe 追踪', false, error.message);
    }

    // 3. AXTree + Closed Shadow DOM pierce
    try {
      const ax = await page.sendCommand('Accessibility.getFullAXTree');
      const dom = await page.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
      const hasShadow = JSON.stringify(dom).includes('ShadowBtn');
      record('ax_shadow', '无障碍树与 Closed Shadow DOM 穿透', Array.isArray(ax?.nodes) && ax.nodes.length > 0 && hasShadow,
        `AX nodes=${ax?.nodes?.length ?? 0}, closedShadow=${hasShadow}`);
    } catch (error) {
      record('ax_shadow', '无障碍树与 Closed Shadow DOM 穿透', false, error.message);
    }

    // 4. PageSignals isolated world + binding
    try {
      await page.sendCommand('Runtime.addBinding', { name: '__tmProbeBind', executionContextName: 'TM.probe' });
      await page.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: 'globalThis.__tmProbeInit = true;', worldName: 'TM.probe', runImmediately: true,
      });
      record('signals', '毫秒级 DOM 变动绑定', true, 'addBinding + addScriptToEvaluateOnNewDocument 支持');
    } catch (error) {
      record('signals', '毫秒级 DOM 变动绑定', false, error.message);
    }

    // 5. Real keyboard & mouse input
    try {
      await page.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
      await page.sendCommand('Input.insertText', { text: '' });
      record('input', '原生键鼠与文本输入', true, 'Input.dispatchMouseEvent + insertText 支持');
    } catch (error) {
      record('input', '原生键鼠与文本输入', false, error.message);
    }

    // 6. Screenshot & viewport override (bringToFront ensures legacy Chrome 104/105 creates a compositor frame)
    try {
      await page.bringToFront().catch(() => {});
      let shot;
      try {
        shot = await page.transport.send('Page.captureScreenshot', { format: 'jpeg', quality: 50, fromSurface: true }, page.sessionId, 6000);
      } catch {
        shot = await page.transport.send('Page.captureScreenshot', { format: 'jpeg', quality: 50 }, page.sessionId, 6000);
      }
      await page.sendCommand('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
      await page.sendCommand('Emulation.clearDeviceMetricsOverride');
      record('visual', '视觉截图与视口模拟', typeof shot?.data === 'string' && shot.data.length > 100, `jpegBase64=${shot?.data?.length ?? 0}`);
    } catch (error) {
      record('visual', '视觉截图与视口模拟', false, error.message);
    }

    // 7. Native dialog interception
    try {
      const dialogSeen = new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 1500);
        timer.unref();
        const onMsg = (_ev, method, params) => {
          if (method === 'Page.javascriptDialogOpening') {
            clearTimeout(timer);
            page.debugger.off('message', onMsg);
            void page.sendCommand('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
            resolve(params?.type === 'alert');
          }
        };
        page.debugger.on('message', onMsg);
      });
      void page.sendCommand('Runtime.evaluate', { expression: 'setTimeout(() => alert("tm"), 10)' }).catch(() => {});
      const ok = await dialogSeen;
      record('dialogs', '原生弹窗防死锁拦截', ok, ok ? 'alert 捕获并自动关闭' : '未捕获弹窗事件');
    } catch (error) {
      record('dialogs', '原生弹窗防死锁拦截', false, error.message);
    }

    // 8. File upload + download behavior API
    try {
      const doc = await page.sendCommand('DOM.getDocument', { depth: 2 });
      const fileNode = await page.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file' });
      await page.sendCommand('DOM.setFileInputFiles', { nodeId: fileNode.nodeId, files: [] });
      record('upload_download', '文件上传与下载控制', fileNode.nodeId > 0, 'DOM.setFileInputFiles 支持');
    } catch (error) {
      record('upload_download', '文件上传与下载控制', false, error.message);
    }

    // 9. Network interception (feed & page errors)
    try {
      await page.sendCommand('Network.enable', { maxTotalBufferSize: 65536, maxResourceBufferSize: 16384 });
      await page.sendCommand('Network.disable');
      record('network', 'JSON 数据流与错误监控', true, 'Network.enable/disable 支持');
    } catch (error) {
      record('network', 'JSON 数据流与错误监控', false, error.message);
    }

    // 10. Isolated world + checkVisibility (verification watch)
    try {
      const vis = await page.executeJavaScriptInIsolatedWorld(1992, [{
        code: `(() => {
          const btn = document.getElementById('btn');
          return {
            hasCheckVisibility: typeof btn?.checkVisibility === 'function',
            visible: typeof btn?.checkVisibility === 'function' ? btn.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : Boolean(btn),
          };
        })()`,
      }]);
      record('verification_watch', '人工验证隔离观测探针', Boolean(vis?.visible),
        `isolatedWorld=ok, checkVisibility=${Boolean(vis?.hasCheckVisibility)}`);
    } catch (error) {
      record('verification_watch', '人工验证隔离观测探针', false, error.message);
    }
  } finally {
    await browserConnection.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  }

  const passed = checks.filter(c => c.ok).length;
  return {
    ok: passed === checks.length,
    passed,
    total: checks.length,
    product: versionInfo?.product || null,
    major: versionInfo?.major || null,
    elapsedMs: Date.now() - startedAt,
    checkedAt: new Date().toISOString(),
    checks,
  };
}

module.exports = {
  COMPAT_MIN_MAJOR,
  GOLDEN_MIN_MAJOR,
  buildKernelDiagnosisReport,
  classifyKernelMajor,
  defaultBitKernelSearchDirs,
  runTenPointCdpProbe,
  scanInstalledBitKernels,
};
