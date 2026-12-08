'use strict';

(() => {
  const api = window.taskMaster;
  const $ = id => document.getElementById(id);

  const TAB_TITLES = {
    profiles: '环境列表',
    bitbrowser: '比特浏览器',
    live: '执行动作',
    tools: '工具箱',
    settings: '设置与日志',
  };

  const state = {
    data: null,
    agents: [],
    agentClientsInfo: null,
    activeTab: 'profiles',
    activeSubtab: 'proxies',
    providerFilter: 'all',
    groupFilter: '',
    statusFilter: 'all',
    viewMode: 'cards',
    search: '',
    selectedIds: new Set(),
    bulkProxyRows: [],
    csvSession: null,
    csvSelectedDomains: new Set(),
    macros: [],
    liveEvents: [],
    liveFilter: 'all',
    liveSearch: '',
    liveProfile: '',
    liveAutoScroll: true,
    theme: 'light',
  };

  let toastTimer;
  function showToast(message, isError = false) {
    const el = $('toast');
    if (!el) return;
    el.textContent = String(message || '');
    el.className = 'toast' + (isError ? ' is-error' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 5000 : 2800);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms)) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  async function req(action, args = {}) {
    try {
      return await api.request(action, args);
    } catch (error) {
      showToast(error?.message || String(error), true);
      throw error;
    }
  }

  // --- Pure White Light / Dark Theme ---
  function applyTheme(next, persist = true) {
    state.theme = next === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    $('themeIconSun').hidden = state.theme === 'dark';
    $('themeIconMoon').hidden = state.theme !== 'dark';
    if (persist) {
      try { localStorage.setItem('tm_theme', state.theme); } catch {}
    }
    void api.request('themeSet', { theme: state.theme }).catch(() => {});
  }

  // --- Robot 3-state & Clean Workspace Header ---
  function updateRobotAndHeader() {
    const d = state.data;
    if (!d) return;
    if (d.platform) {
      document.body.classList.toggle('platform-win32', d.platform === 'win32');
      document.body.classList.toggle('platform-darwin', d.platform === 'darwin');
    }

    const wins = d.windows || [];
    const profiles = d.profiles || [];
    const verifying = wins.filter(w => Boolean(w.verification));
    const collecting = profiles.some(p => p.mode === 'collection' && p.open);
    const runningProfiles = profiles.filter(p => p.open).length;

    const robot = $('robotBadge');
    robot.classList.remove('state-realtime', 'state-collection', 'state-verification');
    if (verifying.length) {
      robot.classList.add('state-verification');
      robot.title = `有 ${verifying.length} 个窗口等待人工验证`;
    } else if (collecting) {
      robot.classList.add('state-collection');
      robot.title = '批量采集模式运行中';
    } else {
      robot.classList.add('state-realtime');
      robot.title = '就绪';
    }

    const ch = d.chrome || {};
    const shortVer = String(ch.selected?.version || '').split('.')[0];
    $('engineSummary').textContent = ch.available && ch.selected
      ? (shortVer ? `Chrome ${shortVer} · 就绪` : 'Chrome 就绪')
      : '纯比特模式';

    const runPill = $('runningSummaryPill');
    if (runningProfiles > 0) {
      runPill.textContent = `运行中 ${runningProfiles}`;
      runPill.hidden = false;
    } else {
      runPill.hidden = true;
    }

    // 4-item Nav Badges
    $('navProfileCount').textContent = String(profiles.length);
    const bitCount = profiles.filter(p => p.provider === 'bitbrowser').length;
    $('navBitCount').textContent = String(bitCount);
    $('navBitCount').hidden = bitCount === 0;
    const activeJobs = (d.jobs || []).filter(j => ['queued', 'running', 'stopping'].includes(j.status)).length;
    $('navJobCount').textContent = String(activeJobs);
    $('navJobCount').hidden = activeJobs === 0;

    // Global Multi-Window Verification Banner
    const banner = $('verificationBanner');
    banner.hidden = verifying.length === 0;
    $('verificationCount').textContent = String(verifying.length);
    const vList = $('verificationList');
    vList.innerHTML = '';
    for (const win of verifying) {
      const item = document.createElement('div');
      item.className = 'verify-item';
      item.innerHTML = `
        <span><strong>${escapeHtml(win.profileName || win.title)}</strong> · ${escapeHtml(win.verification?.reason || '需要人工验证')}</span>
        <button class="btn btn-xs btn-amber" data-vfocus="${escapeHtml(win.id)}" type="button">拉到前台验证</button>
        <button class="btn btn-xs btn-secondary" data-vdone="${escapeHtml(win.id)}" type="button">已完成</button>
      `;
      vList.appendChild(item);
    }
  }

  function renderAgents() {
    const feed = $('agentFeed');
    if (!state.agents.length) {
      feed.innerHTML = '<div class="agent-empty">等待本机 Agent 接入</div>';
      return;
    }
    feed.innerHTML = state.agents.slice(0, 4).map(a => `
      <div class="agent-row">
        <strong>${escapeHtml(a.name || 'Agent')}</strong>
        <span>${escapeHtml(a.action || '空闲')}${a.profileName ? ' · ' + escapeHtml(a.profileName) : ''}</span>
      </div>
    `).join('');
  }

  // --- Profiles Workbench ---
  function filteredProfiles() {
    const d = state.data;
    if (!d) return [];
    const wins = d.windows || [];
    const verifyingPids = new Set(wins.filter(w => w.verification).map(w => w.profileId));
    const q = state.search.trim().toLowerCase();

    return (d.profiles || [])
      .filter(p => {
        if (state.providerFilter !== 'all' && p.provider !== state.providerFilter) return false;
        if (state.groupFilter && (p.group || '') !== state.groupFilter) return false;
        if (state.statusFilter === 'running' && !p.open) return false;
        if (state.statusFilter === 'verification' && !verifyingPids.has(p.id)) return false;
        if (q) {
          const hay = `${p.name} ${p.group || ''} ${p.notes || ''} ${p.id} ${p.seq ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const av = verifyingPids.has(a.id) ? 2 : a.open ? 1 : 0;
        const bv = verifyingPids.has(b.id) ? 2 : b.open ? 1 : 0;
        if (av !== bv) return bv - av;
        return (a.name || '').localeCompare(b.name || '', 'zh-CN');
      });
  }

  function refreshGroupFilterOptions() {
    const sel = $('groupFilter');
    const prev = sel.value;
    const groups = [...new Set((state.data?.profiles || []).map(p => p.group).filter(Boolean))].sort();
    sel.innerHTML = '<option value="">全部分组</option>' +
      groups.map(g => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');
    sel.value = groups.includes(prev) ? prev : '';
  }

  function syncBatchBar() {
    const hasSelection = state.selectedIds.size > 0;
    $('batchBar').hidden = !hasSelection;
    $('batchCount').textContent = String(state.selectedIds.size);
    if (!hasSelection) return;
    const allProfiles = state.data?.profiles || [];
    const hasLocal = [...state.selectedIds].some(id => allProfiles.find(p => p.id === id)?.provider !== 'bitbrowser');
    $('batchGroupBtn').hidden = !hasLocal;
    $('batchDeleteBtn').hidden = !hasLocal;
  }

  function buildMoreMenuHtml(p, { isBit, firstWin, occupied }) {
    const items = [];
    if (!isBit) {
      items.push(`<button class="more-menu-item" data-pedit="${escapeHtml(p.id)}" type="button">编辑环境</button>`);
    }
    if (p.open && firstWin) {
      items.push(`<button class="more-menu-item" data-phud="${escapeHtml(firstWin.id)}" type="button">悬浮宏助手</button>`);
    }
    if (isBit) {
      items.push(`<button class="more-menu-item" data-bkeep="${escapeHtml(p.id)}" data-keepval="${p.keepOpenAfterTask ? '0' : '1'}" type="button">${p.keepOpenAfterTask ? '取消任务后常驻' : '任务后保持打开'}</button>`);
      if (p.open) {
        items.push(`<button class="more-menu-item" data-battach="${escapeHtml(p.id)}" type="button">接管已有标签</button>`);
      }
    }
    if (!isBit && p.proxyMode === 'extract') {
      items.push(`<button class="more-menu-item" data-protate="${escapeHtml(p.id)}" type="button">热换动态 IP</button>`);
    }
    if (firstWin) {
      items.push(`<button class="more-menu-item" data-plock="${escapeHtml(firstWin.id)}" type="button">${firstWin.humanLock ? '解除人工锁定' : '开启人工接管锁'}</button>`);
    }
    items.push(
      `<button class="more-menu-item" data-pmode="${escapeHtml(p.id)}" data-nextmode="${p.mode === 'collection' ? 'realtime' : 'collection'}" type="button">${p.mode === 'collection' ? '退出批量采集模式' : '允许后台批量采集'}</button>`
    );

    const dangerItems = [];
    if (occupied) {
      dangerItems.push(`<button class="more-menu-item is-danger" data-prelease="${escapeHtml(p.id)}" type="button">释放 Agent 占用</button>`);
    }
    if (isBit && p.open) {
      dangerItems.push(`<button class="more-menu-item is-danger" data-pclose="${escapeHtml(p.id)}" type="button">强制关闭窗口</button>`);
    }
    if (!isBit) {
      dangerItems.push(`<button class="more-menu-item is-danger" data-pdelete="${escapeHtml(p.id)}" type="button">删除环境</button>`);
    }
    if (dangerItems.length) {
      items.push('<div class="more-menu-sep"></div>', ...dangerItems);
    }

    return `
      <details class="card-more">
        <summary title="更多操作" aria-label="更多操作">···</summary>
        <div class="more-menu">${items.join('')}</div>
      </details>`;
  }

  function renderProfiles() {
    refreshGroupFilterOptions();
    const list = filteredProfiles();
    const wins = state.data?.windows || [];
    const container = $('profilesContainer');
    const hasSelection = state.selectedIds.size > 0;
    syncBatchBar();

    if (!list.length) {
      container.className = '';
      container.innerHTML = `
        <div class="empty-state">
          <strong>暂无匹配的浏览器环境</strong>
          <span>点击右上角「+ 新建环境」，或在左侧「比特浏览器」一键自动连接</span>
        </div>`;
      return;
    }

    if (state.viewMode === 'table') {
      container.className = 'profiles-table-wrap' + (hasSelection ? ' has-selection' : '');
      container.innerHTML = `
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:36px"></th>
              <th>环境名称</th>
              <th>引擎</th>
              <th>状态</th>
              <th>备注</th>
              <th class="col-right">操作</th>
            </tr>
          </thead>
          <tbody>
            ${list.map(p => {
              const pWins = wins.filter(w => w.profileId === p.id);
              const firstWin = pWins[0];
              const verifyWin = pWins.find(w => Boolean(w.verification));
              const isBit = p.provider === 'bitbrowser';
              const occupied = p.occupancy?.state === 'occupied';
              const dotColor = p.color || (isBit ? '#af52de' : '#0071e3');
              const checked = state.selectedIds.has(p.id) ? 'checked' : '';
              const statusText = verifyWin
                ? `<span class="meta-tag-amber">待验证 · ${escapeHtml((verifyWin.verification?.reason || '人机验证').slice(0, 22))}</span>`
                : p.open
                  ? `<span class="card-status is-live">运行中${(p.tabCount || pWins.length || 1) > 1 ? ' · ' + (p.tabCount || pWins.length) + '页' : ''}</span>`
                  : '<span class="card-status">未启动</span>';
              const extraMeta = [
                p.proxyExit?.ip ? `${p.proxyExit.ip}` : '',
                isBit && p.keepOpenAfterTask ? '常驻' : '',
                p.mode === 'collection' ? '采集' : '',
              ].filter(Boolean).join(' · ');

              return `
                <tr class="${verifyWin ? 'row-verifying' : ''}">
                  <td><input class="card-checkbox" style="opacity:1" type="checkbox" data-select-pid="${escapeHtml(p.id)}" ${checked}></td>
                  <td>
                    <div class="table-name-cell">
                      <span class="card-dot" style="background:${escapeHtml(dotColor)}"></span>
                      <strong>${escapeHtml(p.name)}</strong>
                      ${p.group ? `<span class="table-group-sub">${escapeHtml(p.group)}</span>` : ''}
                    </div>
                  </td>
                  <td><span class="card-status is-engine">${isBit ? `比特 ${escapeHtml(p.coreVersion || '')}` : 'Chrome'}</span></td>
                  <td>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                      ${statusText}
                      ${extraMeta ? `<span class="table-group-sub">${escapeHtml(extraMeta)}</span>` : ''}
                      ${occupied ? `<span class="meta-alert">占用：${escapeHtml(p.occupancy.agentName)}</span>` : ''}
                      ${firstWin?.humanLock ? '<span class="meta-alert">人工锁</span>' : ''}
                    </div>
                  </td>
                  <td class="table-notes-cell" title="${escapeHtml(p.notes || '')}">${escapeHtml(p.notes || '—')}</td>
                  <td class="col-right">
                    <div class="table-actions-cell">
                      ${verifyWin
                        ? `<button class="btn btn-xs btn-amber" data-vfocus="${escapeHtml(verifyWin.id)}" type="button">去验证</button>
                           <button class="btn btn-xs btn-secondary" data-vdone="${escapeHtml(verifyWin.id)}" type="button">已完成</button>`
                        : p.open
                          ? `<button class="btn btn-xs btn-secondary" data-pfocus="${escapeHtml(p.id)}" type="button">置顶</button>
                             <button class="btn btn-xs btn-ghost" data-pclose="${escapeHtml(p.id)}" type="button">关闭</button>`
                          : `<button class="btn btn-xs btn-primary" data-popen="${escapeHtml(p.id)}" type="button">启动</button>`}
                      ${buildMoreMenuHtml(p, { isBit, firstWin, occupied })}
                    </div>
                  </td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>`;
      return;
    }

    container.className = 'profiles-grid' + (hasSelection ? ' has-selection' : '');
    container.innerHTML = list.map(p => {
      const pWins = wins.filter(w => w.profileId === p.id);
      const firstWin = pWins[0];
      const verifyWin = pWins.find(w => Boolean(w.verification));
      const isBit = p.provider === 'bitbrowser';
      const dotColor = p.color || (isBit ? '#af52de' : '#0071e3');
      const isSelected = state.selectedIds.has(p.id);
      const checked = isSelected ? 'checked' : '';
      const occupied = p.occupancy?.state === 'occupied';
      const tabCount = p.tabCount || pWins.length || 1;

      const rightStatus = p.open
        ? `<span class="card-status is-live">运行中${tabCount > 1 ? ' · ' + tabCount + '页' : ''}</span>`
        : `<span class="card-status is-engine">${isBit ? `比特 ${escapeHtml(p.coreVersion || '')}` : 'Chrome'}</span>`;

      // Calm monochrome middot metadata line (no rainbow pill clutter!)
      const subtleBits = [];
      if (p.open && isBit) subtleBits.push(`比特 ${p.coreVersion || ''}`.trim());
      if (p.group) subtleBits.push(p.group);
      if (p.proxyExit?.ip) subtleBits.push(`${p.proxyExit.ip}${p.proxyExit.countryCode ? ' ' + p.proxyExit.countryCode : ''}`);
      if (isBit && p.keepOpenAfterTask) subtleBits.push('常驻');
      if (p.mode === 'collection') subtleBits.push('批量采集');

      const notesText = (p.notes || '').trim();
      const verifyOverlayHtml = verifyWin ? `
        <div class="card-verify-overlay">
          <div>
            <div class="verify-overlay-head">
              <span class="verify-dot"></span>
              <span>需要人工验证 · ${escapeHtml(p.name)}</span>
            </div>
            <div class="verify-overlay-reason">${escapeHtml(verifyWin.verification?.reason || '网页触发了验证码，请点开窗口完成验证')}</div>
          </div>
          <div class="verify-overlay-actions">
            <button class="btn btn-xs btn-amber" data-vfocus="${escapeHtml(verifyWin.id)}" type="button">拉到前台验证</button>
            <button class="btn btn-xs btn-secondary" data-vdone="${escapeHtml(verifyWin.id)}" type="button">已完成</button>
          </div>
        </div>` : '';

      return `
        <article class="profile-card ${p.open ? 'is-running' : ''} ${verifyWin ? 'is-verifying' : ''} ${isSelected ? 'is-selected' : ''}">
          ${verifyOverlayHtml}
          <div class="card-top">
            <div class="card-title-wrap">
              <input class="card-checkbox" type="checkbox" data-select-pid="${escapeHtml(p.id)}" ${checked}>
              <span class="card-dot" style="background:${escapeHtml(dotColor)}"></span>
              <span class="card-title" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
            </div>
            ${rightStatus}
          </div>

          ${(subtleBits.length || occupied || firstWin?.humanLock) ? `
            <div class="card-meta-line">
              ${subtleBits.length ? `<span>${escapeHtml(subtleBits.join(' · '))}</span>` : ''}
              ${occupied ? `<span class="meta-alert">占用：${escapeHtml(p.occupancy.agentName)}</span>` : ''}
              ${firstWin?.humanLock ? '<span class="meta-alert">人工锁</span>' : ''}
            </div>` : ''}

          ${notesText ? `<div class="card-notes" title="${escapeHtml(notesText)}">${escapeHtml(notesText)}</div>` : ''}

          <div class="card-footer">
            <div class="card-primary-actions">
              ${p.open
                ? `<button class="btn btn-xs btn-secondary" data-pfocus="${escapeHtml(p.id)}" type="button">置顶</button>
                   <button class="btn btn-xs btn-ghost" data-pclose="${escapeHtml(p.id)}" type="button">关闭</button>`
                : `<button class="btn btn-xs btn-primary" data-popen="${escapeHtml(p.id)}" type="button">启动</button>`}
            </div>
            ${buildMoreMenuHtml(p, { isBit, firstWin, occupied })}
          </div>
        </article>`;
    }).join('');
  }

  // --- Minimalist 1-Card BitBrowser Status ---
  function syncBitForm() {
    const b = state.data?.bitbrowser;
    if (!b) return;
    $('bitEnabledCheck').checked = Boolean(b.enabled);
    $('bitUrlInput').value = b.baseUrl || 'http://127.0.0.1:54345';
    $('bitMaxConcurrentInput').value = String(b.maxConcurrentWindows || 8);
    $('bitKeepOpenGroupsInput').value = (b.keepOpenGroups || []).join(', ');
    $('bitTokenInput').placeholder = b.hasToken ? '已安全加密保存（留空不变）' : '留空或由一键识别自动读取';

    const bitRunning = (state.data?.profiles || []).filter(p => p.provider === 'bitbrowser' && p.open).length;
    const connected = Boolean(b.enabled && (b.reachable || b.syncedCount > 0 || b.connectedCount > 0));
    $('bitStatusDot').className = 'hero-dot' + (connected ? ' is-connected' : '');
    $('bitStatusHeading').textContent = connected ? '比特浏览器已连接' : b.enabled ? '比特浏览器离线' : '比特浏览器未连接';
    $('bitStatusSub').textContent = connected
      ? `已同步 ${b.syncedCount || 0} 个环境 · 运行中 ${bitRunning} 个（只读托管，不改代理与指纹）`
      : b.enabled
        ? '暂未连通本机比特 Local API，请确认比特客户端已启动后点击下方一键重连'
        : '点击下方按钮自动读取本机比特端口与 Token，一键接入';

    $('bitAutoDetectBtn').hidden = connected;
    $('bitSyncBtn').hidden = !connected;
    $('bitCleanupIdleBtn').hidden = !connected;
  }

  function renderKernelDiagnosis(report) {
    const box = $('bitDiagnosisOut');
    const recs = (report.recommendations || []).map(r => `<li>${escapeHtml(r)}</li>`).join('');
    const distRows = (report.distribution || []).map(g => `
      <tr>
        <td><strong>${escapeHtml(g.versionLabel)}</strong></td>
        <td>${escapeHtml(g.label || g.tier)}</td>
        <td>${g.count} 个窗口</td>
        <td class="muted-text">${escapeHtml(g.sampleProfileName || '')}</td>
      </tr>
    `).join('');
    box.innerHTML = `
      <div><strong>扫描完成：</strong>已安装 <strong>${(report.installedKernels || []).length}</strong> 个内核 · 同步 <strong>${report.totalProfiles || 0}</strong> 个窗口</div>
      ${distRows ? `<table class="data-table" style="margin:8px 0"><thead><tr><th>内核</th><th>级别</th><th>数量</th><th>代表窗口</th></tr></thead><tbody>${distRows}</tbody></table>` : ''}
      ${recs ? `<ul style="margin:6px 0 0 18px;padding:0">${recs}</ul>` : ''}
    `;
  }

  // --- Toolbox: Proxies / Extensions / Passwords / Jobs & Macros ---
  function localChromeProfiles() {
    return (state.data?.profiles || []).filter(p => p.provider === 'chrome');
  }

  function populateProfileSelects() {
    const locals = localChromeProfiles();
    const opts = locals.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.group ? ' [' + escapeHtml(p.group) + ']' : ''}</option>`).join('');
    for (const selId of ['proxyProfileSelect', 'csvTargetProfile']) {
      const sel = $(selId);
      if (!sel) continue;
      const prev = sel.value;
      sel.innerHTML = opts || '<option value="">无本机 Chrome 环境</option>';
      if (locals.some(p => p.id === prev)) sel.value = prev;
    }
  }

  async function loadSelectedProxy() {
    const id = $('proxyProfileSelect').value;
    if (!id) return;
    try {
      const st = await api.request('profileProxy', { id });
      $('proxyModeSelect').value = st.mode || 'system';
      $('proxyProtoSelect').value = st.protocol || 'http';
      $('proxySourceInput').value = st.source || '';
      $('proxyUserInput').value = st.username || '';
      $('proxyPassInput').value = '';
      const restartNote = st.restartRequired ? ' · 需重启生效' : '';
      $('proxyStatusOut').textContent = st.egress?.ip
        ? `当前出口 IP：${st.egress.ip} ${st.egress.country || ''}${restartNote}`
        : `当前模式：${st.mode}${restartNote}`;
    } catch {}
  }

  function renderBulkProxyTable() {
    const wrap = $('bulkProxyTableWrap');
    if (!state.bulkProxyRows.length) { wrap.innerHTML = ''; return; }
    const locals = localChromeProfiles();
    wrap.innerHTML = `
      <table class="data-table">
        <thead><tr><th>#</th><th>代理节点</th><th>状态</th><th>目标环境</th></tr></thead>
        <tbody>
          ${state.bulkProxyRows.map((row, idx) => `
            <tr>
              <td>${idx + 1}</td>
              <td><code>${escapeHtml(row.valid ? `${row.protocol}://${row.username ? row.username + ':***@' : ''}${row.source}` : row.raw)}</code></td>
              <td>${row.valid ? '<span style="color:var(--green);font-weight:600">有效</span>' : `<span style="color:var(--red)">${escapeHtml(row.error || '格式错误')}</span>`}</td>
              <td>
                <select class="select" data-bulk-target="${idx}" ${row.valid ? '' : 'disabled'}>
                  <option value="">-- 不分配 --</option>
                  ${locals.map(p => `<option value="${escapeHtml(p.id)}" ${row.targetProfileId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
                </select>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>`;
  }

  async function renderExtensions() {
    try {
      const lib = await api.request('library');
      const locals = localChromeProfiles();
      const wrap = $('extensionsList');
      const exts = lib.extensions || [];
      if (!exts.length) {
        wrap.innerHTML = '<div class="muted-text" style="margin:8px 0 0">尚未安装本机 Chrome 扩展。</div>';
        return;
      }
      wrap.innerHTML = exts.map(ext => `
        <div class="list-row">
          <div>
            <strong>${escapeHtml(ext.name)}</strong> <span class="muted-text">v${escapeHtml(ext.version || '')}</span>
            <div class="muted-text" style="margin:2px 0 0">已分配到 ${(ext.profiles || []).length} 个本机环境</div>
          </div>
          <div class="btn-row" style="margin:0">
            <button class="btn btn-xs btn-secondary" data-ext-all="${escapeHtml(ext.id)}" type="button">分配全部 (${locals.length})</button>
            <button class="btn btn-xs btn-danger" data-ext-del="${escapeHtml(ext.id)}" type="button">卸载</button>
          </div>
        </div>
      `).join('');
    } catch {}
  }

  function renderCsvSites() {
    const sess = state.csvSession;
    const grid = $('csvSitesList');
    if (!sess) {
      $('csvFilterBar').hidden = true;
      $('csvMetaBar').textContent = '';
      $('csvExportBtn').disabled = true;
      $('csvWipeBtn').disabled = true;
      grid.innerHTML = '';
      return;
    }
    $('csvFilterBar').hidden = false;
    $('csvMetaBar').textContent = `已解析「${sess.sourceName}」：${sess.siteCount} 个网站 / ${sess.totalCount} 条 · 已勾选 ${state.csvSelectedDomains.size} 个网站`;
    $('csvExportBtn').disabled = state.csvSelectedDomains.size === 0;
    const q = $('csvSiteSearch').value.trim().toLowerCase();
    const visible = sess.sites.filter(s => !q || s.domain.toLowerCase().includes(q));
    grid.innerHTML = visible.map(site => `
      <label class="csv-site-item">
        <input class="card-checkbox" type="checkbox" data-csv-domain="${escapeHtml(site.domain)}" ${state.csvSelectedDomains.has(site.domain) ? 'checked' : ''}>
        <div style="min-width:0">
          <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis">${escapeHtml(site.domain)}</div>
          <div class="muted-text" style="margin:0">${site.count} 个账号</div>
        </div>
      </label>
    `).join('');
  }

  function renderJobs() {
    const jobs = state.data?.jobs || [];
    const wrap = $('jobsList');
    if (!jobs.length) {
      wrap.innerHTML = '<div class="muted-text" style="margin:0">暂无批量采集任务。</div>';
      return;
    }
    const statusMap = {
      queued: ['排队中', 'is-run'],
      running: ['采集中', 'is-run'],
      stopping: ['暂停中', 'is-warn'],
      stopped: ['已暂停', 'is-warn'],
      interrupted: ['中断可续', 'is-warn'],
      completed: ['已完成', 'is-ok'],
      failed: ['失败', 'is-err'],
      cancelled: ['已取消', 'is-muted'],
    };
    const kindLabel = j => {
      if (j.kind === 'crawl') return j.project?.authenticated ? '登录态采集' : '批量抓取';
      if (j.kind === 'fanout_profiles') return '多环境巡检';
      if (j.kind === 'fanout') return '并行提取';
      return 'MJS 驱动';
    };
    wrap.innerHTML = jobs.slice(0, 30).map(j => {
      const p = j.progress || {};
      const done = Number.isFinite(p.done) ? p.done : (Number.isFinite(j.emittedRows) ? j.emittedRows : 0);
      const total = Number.isFinite(p.total) ? p.total : 0;
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : (j.status === 'completed' ? 100 : 0);
      const [stText, stCls] = j.verification?.state === 'waiting'
        ? ['等待人工验证', 'is-warn']
        : (statusMap[j.status] || [j.status || '未知', 'is-muted']);
      const isActive = ['queued', 'running', 'stopping'].includes(j.status);
      const providerTag = j.provider === 'bitbrowser'
        ? '<span class="job-chip is-bit">比特</span>'
        : (j.provider === 'chrome' ? '<span class="job-chip">Chrome</span>' : '');
      const metrics = [
        total > 0 ? `${done}/${total}` : (Number.isFinite(j.emittedRows) ? `已产出 ${j.emittedRows} 条` : `已完成 ${done}`),
        Number.isFinite(p.succeeded) ? `成功 ${p.succeeded}` : '',
        (p.failed || 0) > 0 ? `失败 ${p.failed}` : '',
        Number.isFinite(p.rowsPerSecond) && p.rowsPerSecond > 0 ? `${p.rowsPerSecond}/秒` : '',
        j.profileName ? j.profileName : '',
      ].filter(Boolean).join(' · ');
      const stepNote = p.step || p.activeLabel || p.activeUrl || (j.error ? `错误：${j.error}` : '');
      return `
        <div class="job-card">
          <div class="job-card-head">
            <div class="job-card-title">
              <strong>${escapeHtml(j.purpose || kindLabel(j))}</strong>
              <span class="job-chip">${escapeHtml(kindLabel(j))}</span>
              ${providerTag}
              <span class="job-status ${stCls}">${escapeHtml(stText)}</span>
            </div>
            <div class="job-card-actions">
              ${isActive ? `<button class="btn btn-xs btn-danger" data-job-stop="${escapeHtml(j.id)}" type="button">暂停</button>` : ''}
              ${!isActive && j.canResume ? `<button class="btn btn-xs btn-primary" data-job-resume="${escapeHtml(j.id)}" type="button">断点续采</button>` : ''}
              ${!isActive && j.canRetryFailed ? `<button class="btn btn-xs btn-secondary" data-job-retry="${escapeHtml(j.id)}" type="button">重试失败 (${p.failed})</button>` : ''}
              ${j.canExport ? `<button class="btn btn-xs btn-secondary" data-job-export="${escapeHtml(j.id)}" data-fmt="csv" type="button">导出 CSV</button>` : ''}
              ${j.canExport ? `<button class="btn btn-xs btn-ghost" data-job-export="${escapeHtml(j.id)}" data-fmt="jsonl" type="button">JSONL</button>` : ''}
              ${j.canExport ? `<button class="btn btn-xs btn-ghost" data-job-open="${escapeHtml(j.id)}" type="button">目录</button>` : ''}
            </div>
          </div>
          ${total > 0 || isActive ? `<div class="job-bar"><div class="job-bar-fill ${stCls}" style="width:${pct}%"></div></div>` : ''}
          <div class="job-card-meta">
            <span>${escapeHtml(metrics)}</span>
            ${stepNote ? `<span class="job-step-note">${escapeHtml(String(stepNote).slice(0, 110))}</span>` : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  async function renderMacros() {
    try {
      const res = await api.request('macroList');
      state.macros = res?.macros || [];
      const wrap = $('macrosList');
      if (!state.macros.length) {
        wrap.innerHTML = '<div class="muted-text" style="margin:0">暂无已录制的快捷宏。</div>';
        return;
      }
      wrap.innerHTML = state.macros.map(m => `
        <div class="list-row">
          <div>
            <strong>${escapeHtml(m.name)}</strong>
            <span class="table-group-sub" style="margin-left:8px">${m.steps?.length || 0} 步 · ${escapeHtml(m.startUrl || '')}</span>
          </div>
          <button class="btn btn-xs btn-danger" data-macro-del="${escapeHtml(m.id)}" type="button">删除</button>
        </div>
      `).join('');
    } catch {}
  }

  // --- AI Agent One-Click Client Installer (Settings + Connect Modal) ---
  function renderAgentClientList(targetEl, info) {
    if (!targetEl) return;
    if (!info || !Array.isArray(info.clients)) {
      targetEl.innerHTML = '<div class="muted-text">正在检测本机客户端…</div>';
      return;
    }
    const sorted = [...info.clients].sort((a, b) => Number(b.installed) - Number(a.installed));
    targetEl.innerHTML = sorted.map(c => {
      const badgeCls = c.status === 'connected' ? 'is-ok' : c.status === 'outdated' ? 'is-outdated' : 'is-none';
      const badgeText = c.status === 'connected' ? '已连接' : c.status === 'outdated' ? '需更新' : c.installed ? '未配置' : '未检测到';
      const btnText = c.status === 'connected' ? '重新写入' : '一键写入';
      const btnCls = c.status === 'connected' ? 'btn-ghost' : c.installed ? 'btn-primary' : 'btn-secondary';
      return `
        <div class="client-row">
          <div class="client-meta">
            <div class="client-name">
              <span>${escapeHtml(c.name)}</span>
              <span class="client-badge ${badgeCls}">${badgeText}</span>
            </div>
            <div class="client-path" title="${escapeHtml(c.configPath)}">${escapeHtml(c.configPath)}</div>
          </div>
          <button class="btn btn-xs ${btnCls}" data-install-client="${escapeHtml(c.id)}" ${info.available ? '' : 'disabled'} type="button">${btnText}</button>
        </div>`;
    }).join('');
  }

  async function refreshAgentClients() {
    try {
      const info = await api.request('agentClients');
      state.agentClientsInfo = info;
      renderAgentClientList($('settingsAgentClients'), info);
      renderAgentClientList($('modalAgentClients'), info);
      if ($('modalConfigPreview')) {
        $('modalConfigPreview').textContent = info.available
          ? `# Codex (~/.codex/config.toml)\n${info.toml}\n\n# Claude / Cursor / Antigravity (JSON)\n${info.json}`
          : (info.message || '请从已安装的桌面版打开以自动生成路径');
      }
    } catch {}
  }

  function renderSiteSkills() {
    const skills = state.data?.siteSkills || [];
    const wrap = $('siteSkillsList');
    if (!wrap) return;
    if (!skills.length) {
      wrap.innerHTML = '<div class="muted-text" style="margin:0">暂无站点技能，点击右上角「+ 导入技能」导入 .json 或 .zip。</div>';
      return;
    }
    wrap.innerHTML = skills.map(s => {
      const domains = (s.domains || []).slice(0, 3).join(', ');
      const tag = s.builtin ? '内置' : (s.source === 'ai_learned' ? 'AI 新建' : '已导入');
      const learnedCount = s.learnedCount || 0;
      const pendingCount = s.pendingCount || 0;
      const historyCount = s.historyCount || 0;
      const learnedPill = learnedCount > 0 ? `<span class="skill-pill is-learned">AI 已学 ${learnedCount} 条</span>` : '';
      const pendingPill = pendingCount > 0 ? `<span class="skill-pill is-pending">待采纳 ${pendingCount} 条</span>` : '';
      const learnedItems = (s.learnedRules || []).map(r => `
        <div class="skill-learned-item">
          <div style="min-width:0"><strong>${escapeHtml(r.when)}</strong>：${escapeHtml(r.do)}</div>
          <button class="btn btn-xs btn-ghost" data-skill-forget="${escapeHtml(s.id)}" data-rule-id="${escapeHtml(r.id)}" type="button" title="移除此条">×</button>
        </div>`).join('');
      const pendingItems = (s.pendingSuggestions || []).map(p => `
        <div class="skill-learned-item">
          <div style="min-width:0"><span class="skill-pill is-pending" style="margin:0 6px 0 0">待采纳</span><strong>${escapeHtml(p.when)}</strong>：${escapeHtml(p.do)}</div>
          <div class="btn-row" style="margin:0;flex-shrink:0">
            <button class="btn btn-xs btn-apple-blue" data-skill-approve="${escapeHtml(s.id)}" data-sug-id="${escapeHtml(p.id)}" type="button">采纳</button>
            <button class="btn btn-xs btn-ghost" data-skill-dismiss="${escapeHtml(s.id)}" data-sug-id="${escapeHtml(p.id)}" type="button">忽略</button>
          </div>
        </div>`).join('');
      const detailsBlock = (learnedCount > 0 || pendingCount > 0) ? `
        <details class="skill-learned-box" ${pendingCount > 0 ? 'open' : ''}>
          <summary>查看 AI 沉淀经验（${learnedCount} 条已生效${pendingCount > 0 ? ` · ${pendingCount} 条待采纳` : ''}）</summary>
          <div class="skill-learned-list">${pendingItems}${learnedItems}</div>
        </details>` : '';
      return `
        <div class="list-row skill-card-row">
          <div class="skill-card-head">
            <div style="min-width:0">
              <div>
                <strong>${escapeHtml(s.name)}</strong>${learnedPill}${pendingPill}
                <span class="table-group-sub" style="margin-left:8px">${escapeHtml(tag)} · v${escapeHtml(s.version || '1.0.0')} · ${escapeHtml(domains)}</span>
              </div>
              <div class="muted-text" style="margin:2px 0 0">${escapeHtml(s.summary || '')}</div>
            </div>
            <div class="btn-row" style="margin:0;flex-shrink:0">
              ${historyCount > 0 ? `<button class="btn btn-xs btn-secondary" data-skill-rollback="${escapeHtml(s.id)}" type="button" title="回滚上一次 AI 变更">回滚 (${historyCount})</button>` : ''}
              <button class="btn btn-xs btn-ghost" data-skill-toggle="${escapeHtml(s.id)}" data-skill-next="${s.enabled ? '0' : '1'}" type="button">${s.enabled ? '已启用' : '已停用'}</button>
              <button class="btn btn-xs btn-secondary" data-skill-export="${escapeHtml(s.id)}" type="button">导出共享</button>
              ${s.builtin ? '' : `<button class="btn btn-xs btn-danger" data-skill-del="${escapeHtml(s.id)}" type="button">删除</button>`}
            </div>
          </div>
          ${detailsBlock}
        </div>`;
    }).join('');
  }

  // --- Settings & Clean Deduplicated Logs ---
  function syncSettingsForm() {
    const s = state.data?.settings || {};
    if ($('chromePathInput')) $('chromePathInput').value = s.customChromePath || '';
    if ($('allowAgentSecretsCheck')) $('allowAgentSecretsCheck').checked = s.allowAgentReadSecrets !== false;
    if ($('siteSkillAutoApplyCheck')) $('siteSkillAutoApplyCheck').checked = s.siteSkillAutoApply !== false;
  }

  async function loadLogs() {
    try {
      const res = await api.request('activityLogRecent', { limit: 120 });
      // Filter out noisy duplicate 'started' rows — show only completed/failed/event outcomes!
      const entries = (res?.entries || []).filter(e => e.phase !== 'started' && e.status !== 'started').slice(0, 60);
      $('activityLogsList').innerHTML = entries.length
        ? entries.map(e => {
            const isErr = e.status === 'failed' || e.status === 'error';
            const statusMark = isErr ? '<span class="log-err">失败</span>' : '<span class="log-ok">完成</span>';
            const target = e.profile ? `[${escapeHtml(e.profile)}] ` : '';
            const detail = escapeHtml(e.message || e.detail || '');
            return `<div class="log-entry"><span class="log-time">${escapeHtml((e.at || '').slice(11, 19))}</span>${statusMark}<span><strong>${escapeHtml(e.agent || e.source)}</strong> ${target}${escapeHtml(e.action)} ${detail}</span></div>`;
          }).join('')
        : '<div class="muted-text" style="margin:8px 0">暂无操作记录</div>';
    } catch {}
  }

  // --- Dedicated Full-Height Live Action Console Tab ---
  function statusBadgeForLive(ev) {
    const dur = ev.elapsedMs !== undefined ? ` ${formatDuration(ev.elapsedMs)}` : '';
    if (ev.status === 'running') return { cls: 'is-running', text: '◌ 进行中' };
    if (ev.status === 'error') return { cls: 'is-error', text: `✕ 失败${dur}` };
    if (ev.status === 'warn') return { cls: 'is-warn', text: `⚠ 待处理${dur}` };
    return { cls: 'is-ok', text: `✓ 成功${dur}` };
  }

  function getFilteredLiveRows() {
    const q = state.liveSearch.trim().toLowerCase();
    return state.liveEvents.filter(ev => {
      if (state.liveFilter === 'issues' && ev.status !== 'error' && ev.status !== 'warn') return false;
      if (state.liveFilter === 'running' && ev.status !== 'running') return false;
      if (state.liveProfile && (ev.profileId || '') !== state.liveProfile) return false;
      if (q) {
        const hay = `${ev.agent || ''} ${ev.profileName || ''} ${ev.verb || ''} ${ev.detail || ''} ${ev.outcome || ''} ${ev.action || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function syncLiveProfileFilterOptions() {
    const sel = $('liveProfileFilter');
    if (!sel) return;
    const seen = new Map();
    for (const ev of state.liveEvents) {
      if (ev.profileId && ev.profileName && !seen.has(ev.profileId)) {
        seen.set(ev.profileId, ev.profileName);
      }
    }
    const prev = state.liveProfile;
    const entries = [...seen.entries()];
    sel.innerHTML = '<option value="">全部环境</option>' + entries
      .map(([id, name]) => `<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`)
      .join('');
    if (prev && seen.has(prev)) sel.value = prev;
    else if (prev && !seen.has(prev)) {
      state.liveProfile = '';
      sel.value = '';
    }
  }

  function renderLivePanel() {
    const total = state.liveEvents.length;
    const latest = state.liveEvents.at(-1);
    const running = state.liveEvents.filter(e => e.status === 'running');
    const issues = state.liveEvents.filter(e => e.status === 'error' || e.status === 'warn');

    // Update sidebar indicator dot & count badge even when user is viewing another tab
    const navDot = $('navLiveDot');
    const navCount = $('navLiveCount');
    if (navDot) {
      if (running.length > 0) {
        navDot.className = 'nav-live-dot is-running';
        navDot.hidden = false;
      } else if (latest?.status === 'error') {
        navDot.className = 'nav-live-dot is-error';
        navDot.hidden = false;
      } else if (latest?.status === 'warn') {
        navDot.className = 'nav-live-dot is-warn';
        navDot.hidden = false;
      } else {
        navDot.hidden = true;
      }
    }
    if (navCount) {
      navCount.hidden = total === 0;
      navCount.textContent = issues.length > 0 ? `${issues.length} 异常` : String(total);
      navCount.classList.toggle('is-error', issues.length > 0);
    }

    syncLiveProfileFilterOptions();

    const dot = $('livePulseDot');
    const headline = $('liveHeadline');
    const statsSub = $('liveStatsSub');
    const progPill = $('liveProgressPill');
    const errBadge = $('liveErrorCount');

    if (!latest) {
      dot.className = 'live-dot is-idle';
      headline.textContent = '实时播报就绪 · 等待 Agent 操作';
      progPill.hidden = true;
    } else {
      dot.className = `live-dot is-${latest.status || 'ok'}`;
      const who = latest.agent ? `[${escapeHtml(latest.agent)}] ` : '';
      const prof = latest.profileName ? `${escapeHtml(latest.profileName)}` : '';
      const detailPart = latest.detail && latest.detail !== latest.profileName ? escapeHtml(latest.detail) : '';
      const mid = [prof, detailPart].filter(Boolean).join(' · ');
      const out = latest.outcome ? ` — ${escapeHtml(latest.outcome)}` : '';
      headline.innerHTML = `${who}<strong>${escapeHtml(latest.verb)}</strong>${mid ? ' · ' + mid : ''}${out}`;
      if (latest.progress?.total) {
        progPill.textContent = `${latest.progress.done}/${latest.progress.total}`;
        progPill.hidden = false;
      } else {
        progPill.hidden = true;
      }
    }

    if (statsSub) {
      statsSub.textContent = `共 ${total} 条动作 · ${running.length} 进行中 · ${issues.length} 异常`;
    }
    errBadge.hidden = issues.length === 0;
    errBadge.textContent = `${issues.length} 异常`;

    const listEl = $('liveStreamList');
    const rows = getFilteredLiveRows();
    if (!rows.length) {
      listEl.innerHTML = state.liveEvents.length > 0
        ? '<div class="live-empty">当前筛选条件下没有匹配的动作记录</div>'
        : '<div class="live-empty">Agent 开始操控浏览器后，这里会以全屏列表实时打印每一步动作、目标环境与执行结果</div>';
      return;
    }

    const wasNearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 48;
    listEl.innerHTML = rows.map(ev => {
      const badge = statusBadgeForLive(ev);
      const timeStr = (ev.updatedAt || ev.at || '').slice(11, 19);
      const profCell = ev.profileName
        ? `<button class="live-profile-btn" data-live-focus="${escapeHtml(ev.profileId || '')}" title="置顶此窗口" type="button">${escapeHtml(ev.profileName)}</button>`
        : '<span class="live-profile-muted">—</span>';
      return `
        <div class="live-row is-${escapeHtml(ev.status || 'ok')}">
          <span class="live-time">${escapeHtml(timeStr)}</span>
          <span class="live-agent" title="${escapeHtml(ev.agent)}">${escapeHtml(ev.agent || ev.source || 'Agent')}</span>
          ${profCell}
          <div class="live-action-cell">
            <span class="live-verb">${escapeHtml(ev.verb)}</span>
            <span>${escapeHtml(ev.detail)}</span>
            ${ev.outcome ? `<span class="live-outcome-sub">· ${escapeHtml(ev.outcome)}</span>` : ''}
          </div>
          <span class="live-result-pill ${badge.cls}">${escapeHtml(badge.text)}</span>
        </div>`;
    }).join('');

    if (state.liveAutoScroll && wasNearBottom) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  function upsertLiveEvent(ev) {
    if (!ev) return;
    const idx = ev.opId ? state.liveEvents.findIndex(item => item.opId === ev.opId) : -1;
    if (idx >= 0) state.liveEvents[idx] = { ...state.liveEvents[idx], ...ev };
    else {
      state.liveEvents.push(ev);
      if (state.liveEvents.length > 500) state.liveEvents.splice(0, state.liveEvents.length - 500);
    }
    renderLivePanel();
  }

  function renderAll() {
    if (!state.data) return;
    updateRobotAndHeader();
    populateProfileSelects();
    renderProfiles();
    renderJobs();
    renderSiteSkills();
    syncBitForm();
    syncSettingsForm();
  }

  // --- Navigation & Global Events ---
  $('navMenu').addEventListener('click', e => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    state.activeTab = btn.dataset.tab;
    $('pageTitle').textContent = TAB_TITLES[state.activeTab] || 'TaskMaster';
    document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el === btn));
    document.querySelectorAll('.tab-panel').forEach(p => { p.hidden = p.id !== `tab-${state.activeTab}`; });
    document.querySelector('.main-panel')?.classList.toggle('is-full-height', state.activeTab === 'live');
    if (state.activeTab === 'live') {
      renderLivePanel();
      if (state.liveAutoScroll) {
        const listEl = $('liveStreamList');
        if (listEl) requestAnimationFrame(() => { listEl.scrollTop = listEl.scrollHeight; });
      }
    }
    if (state.activeTab === 'tools') {
      if (state.activeSubtab === 'proxies') void loadSelectedProxy();
      if (state.activeSubtab === 'extensions') void renderExtensions();
      if (state.activeSubtab === 'jobs') void renderMacros();
    }
    if (state.activeTab === 'settings') {
      void refreshAgentClients();
      void loadLogs();
    }
  });

  $('toolSubtabs').addEventListener('click', e => {
    const btn = e.target.closest('[data-subtab]');
    if (!btn) return;
    state.activeSubtab = btn.dataset.subtab;
    $('toolSubtabs').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.subtab-panel').forEach(p => { p.hidden = p.id !== `tab-${state.activeSubtab}`; });
    if (state.activeSubtab === 'proxies') void loadSelectedProxy();
    if (state.activeSubtab === 'extensions') void renderExtensions();
    if (state.activeSubtab === 'jobs') void renderMacros();
  });

  $('themeToggleBtn').addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  });

  // Connect Agent Modal & backdrop dismiss
  $('connectAgentBtn').addEventListener('click', () => {
    void refreshAgentClients();
    $('agentModal').showModal();
  });
  $('agentModalCloseBtn').addEventListener('click', () => $('agentModal').close());
  $('agentModal').addEventListener('click', e => { if (e.target === $('agentModal')) $('agentModal').close(); });
  $('profileModal').addEventListener('click', e => { if (e.target === $('profileModal')) $('profileModal').close(); });
  $('refreshClientsBtn').addEventListener('click', () => void refreshAgentClients());

  async function handleClientInstallClick(e) {
    const btn = e.target.closest('[data-install-client]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const r = await req('agentClientInstall', { clientId: btn.dataset.installClient });
      showToast(`已写入 ${r.name} 配置（已自动备份原文件），重启或新开会话即生效`);
      await refreshAgentClients();
    } finally {
      btn.disabled = false;
    }
  }
  $('settingsAgentClients').addEventListener('click', handleClientInstallClick);
  $('modalAgentClients').addEventListener('click', handleClientInstallClick);

  $('modalCopyTomlBtn').addEventListener('click', async () => { await req('copyAgentConnection', { format: 'toml' }); showToast('已复制 Codex TOML 配置'); });
  $('modalCopyJsonBtn').addEventListener('click', async () => { await req('copyAgentConnection', { format: 'json' }); showToast('已复制标准 JSON 配置'); });
  $('modalCopyPromptBtn').addEventListener('click', async () => { await req('copyAgentConnection', { format: 'setup' }); showToast('已复制一键接入提示词'); });
  $('copyMcpTomlBtn').addEventListener('click', async () => { await req('copyAgentConnection', { format: 'toml' }); showToast('已复制 Codex TOML 配置'); });
  $('copyMcpJsonBtn').addEventListener('click', async () => { await req('copyAgentConnection', { format: 'json' }); showToast('已复制标准 JSON 配置'); });
  $('openGuideBtn').addEventListener('click', () => void req('openAgentGuide'));

  // Popover single-open & smart direction
  function closeAllMoreMenus(except = null) {
    document.querySelectorAll('details.card-more[open]').forEach(d => {
      if (d !== except) {
        d.removeAttribute('open');
        d.closest('.profile-card')?.classList.remove('has-open-menu');
      }
    });
  }
  document.addEventListener('click', e => {
    if (!e.target.closest('details.card-more')) closeAllMoreMenus();
  });
  $('profilesContainer').addEventListener('toggle', e => {
    const details = e.target;
    if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('card-more')) return;
    const card = details.closest('.profile-card');
    if (details.open) {
      closeAllMoreMenus(details);
      const rect = details.getBoundingClientRect();
      const menuEl = details.querySelector('.more-menu');
      const menuHeight = (menuEl && menuEl.offsetHeight) || 190;
      const drawerHeight = state.liveExpanded ? 252 : 38;
      const spaceBelow = window.innerHeight - drawerHeight - rect.bottom - 10;
      const spaceAbove = rect.top - 64;
      details.classList.toggle('is-up', spaceBelow < menuHeight && spaceAbove > spaceBelow);
      card?.classList.add('has-open-menu');
    } else {
      card?.classList.remove('has-open-menu');
    }
  }, true);

  // Filters & View toggle
  $('providerFilter').addEventListener('click', e => {
    const btn = e.target.closest('[data-provider]');
    if (!btn) return;
    state.providerFilter = btn.dataset.provider;
    $('providerFilter').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderProfiles();
  });
  $('viewToggle').addEventListener('click', e => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    state.viewMode = btn.dataset.view;
    $('viewToggle').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderProfiles();
  });
  $('profileSearch').addEventListener('input', e => { state.search = e.target.value; renderProfiles(); });
  $('groupFilter').addEventListener('change', e => { state.groupFilter = e.target.value; renderProfiles(); });
  $('statusFilter').addEventListener('change', e => { state.statusFilter = e.target.value; renderProfiles(); });

  // Global Verification Banner actions
  $('verificationList').addEventListener('click', async e => {
    const focusBtn = e.target.closest('[data-vfocus]');
    if (focusBtn) return void req('focusRunningWindow', { windowId: focusBtn.dataset.vfocus });
    const doneBtn = e.target.closest('[data-vdone]');
    if (doneBtn) {
      await req('manual', { id: doneBtn.dataset.vdone });
      showToast('已交还验证结果给 Agent');
    }
  });

  // Profile Card & Table Actions (including inline verification overlay buttons)
  $('profilesContainer').addEventListener('change', e => {
    const cb = e.target.closest('[data-select-pid]');
    if (!cb) return;
    if (cb.checked) state.selectedIds.add(cb.dataset.selectPid);
    else state.selectedIds.delete(cb.dataset.selectPid);
    cb.closest('.profile-card')?.classList.toggle('is-selected', cb.checked);
    $('profilesContainer').classList.toggle('has-selection', state.selectedIds.size > 0);
    syncBatchBar();
  });

  $('profilesContainer').addEventListener('click', async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const menu = btn.closest('details.card-more');
    if (menu) {
      menu.removeAttribute('open');
      menu.closest('.profile-card')?.classList.remove('has-open-menu');
    }

    if (btn.dataset.vfocus) {
      await req('focusRunningWindow', { windowId: btn.dataset.vfocus });
    } else if (btn.dataset.vdone) {
      await req('manual', { id: btn.dataset.vdone });
      showToast('已交还验证结果给 Agent');
    } else if (btn.dataset.popen) {
      await req('profileOpen', { id: btn.dataset.popen });
      showToast('已启动窗口');
    } else if (btn.dataset.pfocus) {
      await req('focusRunningWindow', { profileId: btn.dataset.pfocus });
    } else if (btn.dataset.pclose) {
      await req('profileClose', { id: btn.dataset.pclose });
      showToast('已关闭窗口');
    } else if (btn.dataset.phud) {
      await req('hudAttach', { windowId: btn.dataset.phud });
      showToast('已在该浏览器窗口角落开启悬浮宏助手');
    } else if (btn.dataset.pmode) {
      await req('profileMode', { id: btn.dataset.pmode, mode: btn.dataset.nextmode });
    } else if (btn.dataset.plock) {
      const r = await req('toggleHumanLock', { id: btn.dataset.plock });
      showToast(r.humanLock ? '已开启人工接管锁' : '已解除人工接管锁');
    } else if (btn.dataset.prelease) {
      await req('releaseProfileLease', { profileId: btn.dataset.prelease });
      showToast('已释放 Agent 占用');
    } else if (btn.dataset.protate) {
      const r = await req('profileProxyRotate', { id: btn.dataset.protate });
      showToast(r.exit?.ip ? `换 IP 成功：${r.exit.ip}` : '已触发动态 IP 轮换');
    } else if (btn.dataset.pedit) {
      openProfileModal(btn.dataset.pedit);
    } else if (btn.dataset.pdelete) {
      if (!window.confirm('确定删除这个本机 Chrome 环境吗？')) return;
      await req('profileDelete', { id: btn.dataset.pdelete });
      state.selectedIds.delete(btn.dataset.pdelete);
      showToast('已删除环境');
    } else if (btn.dataset.bkeep) {
      await req('bitbrowserSetKeepOpen', { bitId: btn.dataset.bkeep, keepOpen: btn.dataset.keepval === '1' });
      showToast('已更新比特常驻设置');
    } else if (btn.dataset.battach) {
      const r = await req('bitbrowserAttachExisting', { id: btn.dataset.battach });
      showToast(`已接管 ${r.attached?.length || 0} 个已有标签`);
    }
  });

  // Batch toolbar
  $('batchOpenBtn').addEventListener('click', async () => {
    const r = await req('profileBatchAction', { op: 'open', ids: [...state.selectedIds] });
    showToast(`批量启动：成功 ${r.results.filter(x => x.ok).length}/${r.results.length}`);
  });
  $('batchCloseBtn').addEventListener('click', async () => {
    const r = await req('profileBatchAction', { op: 'close', ids: [...state.selectedIds] });
    showToast(`批量关闭：成功 ${r.results.filter(x => x.ok).length}/${r.results.length}`);
  });
  $('batchGroupBtn').addEventListener('click', async () => {
    const group = window.prompt('输入目标分组名（留空清除分组）：');
    if (group === null) return;
    await req('profileBatchAction', { op: 'group', ids: [...state.selectedIds], group });
    showToast('批量分组已更新');
  });
  $('batchDeleteBtn').addEventListener('click', async () => {
    if (!window.confirm(`确定删除选中的本机环境吗？（比特环境不会被删除）`)) return;
    const r = await req('profileBatchAction', { op: 'delete', ids: [...state.selectedIds] });
    state.selectedIds.clear();
    showToast(`已删除 ${r.results.filter(x => x.ok).length} 个环境`);
  });
  $('batchClearBtn').addEventListener('click', () => { state.selectedIds.clear(); renderProfiles(); });

  // Create / Edit Profile Modal with 6 Soft Apple Swatches
  function setSwatchColor(hex) {
    const normalized = String(hex || '#0071e3').toLowerCase();
    $('pmColor').value = normalized;
    const swatches = [...$('pmColorSwatches').querySelectorAll('.swatch')];
    let matched = false;
    for (const sw of swatches) {
      const isMatch = sw.dataset.color.toLowerCase() === normalized;
      sw.classList.toggle('active', isMatch);
      if (isMatch) matched = true;
    }
    if (!matched && swatches[0]) {
      swatches[0].classList.add('active');
      $('pmColor').value = swatches[0].dataset.color;
    }
  }
  $('pmColorSwatches').addEventListener('click', e => {
    const sw = e.target.closest('.swatch');
    if (!sw) return;
    setSwatchColor(sw.dataset.color);
  });

  function openProfileModal(profileId = '') {
    const p = profileId ? (state.data?.profiles || []).find(x => x.id === profileId) : null;
    $('profileModalTitle').textContent = p ? '编辑环境' : '新建环境';
    $('pmId').value = p?.id || '';
    $('pmName').value = p?.name || '';
    $('pmGroup').value = p?.group || '';
    setSwatchColor(p?.color || '#0071e3');
    $('pmNotes').value = p?.notes || '';
    $('pmLang').value = p?.lang || '';
    $('pmTimezone').value = p?.timezone || '';
    $('pmMuted').checked = Boolean(p?.muted);
    $('pmAssetDiet').checked = Boolean(p?.assetDiet);
    $('pmStartupUrl').value = p?.startupUrls?.[0] || '';
    const advBox = $('profileModal').querySelector('details.disclosure');
    if (advBox) {
      advBox.open = Boolean(p && (p.lang || p.timezone || p.muted || p.assetDiet || (p.startupUrls && p.startupUrls.length)));
    }
    $('profileModal').showModal();
  }
  $('newProfileBtn').addEventListener('click', () => openProfileModal());
  $('pmCancelBtn').addEventListener('click', () => $('profileModal').close());
  $('profileForm').addEventListener('submit', async e => {
    e.preventDefault();
    const id = $('pmId').value;
    const name = $('pmName').value.trim();
    const startupUrl = $('pmStartupUrl').value.trim();
    const patch = {
      group: $('pmGroup').value.trim(),
      color: $('pmColor').value,
      notes: $('pmNotes').value.trim(),
      lang: $('pmLang').value.trim(),
      timezone: $('pmTimezone').value.trim(),
      muted: $('pmMuted').checked,
      assetDiet: $('pmAssetDiet').checked,
      startupUrls: startupUrl ? [startupUrl] : [],
    };
    if (id) {
      await req('profileRename', { id, name });
      await req('profileMetaUpdate', { id, patch });
      showToast('已更新环境');
    } else {
      await req('profileCreate', { name, patch });
      showToast('已新建环境');
    }
    $('profileModal').close();
  });

  // BitBrowser 1-Card Handlers
  async function runBitAutoDetect() {
    const r = await req('bitbrowserAutoDetect');
    showToast(r.health?.ok ? `已自动连接并同步 ${r.syncedCount} 个比特环境` : `已读取配置（${r.baseUrl}），请确认比特客户端已启动`);
  }
  $('bitAutoDetectBtn').addEventListener('click', runBitAutoDetect);
  $('bitAutoDetectSubBtn').addEventListener('click', runBitAutoDetect);
  $('bitEnabledCheck').addEventListener('change', async e => {
    await req('bitbrowserSaveConfig', { enabled: e.target.checked });
    showToast(e.target.checked ? '已启用比特桥接' : '已停用比特桥接');
  });
  $('bitSyncBtn').addEventListener('click', async () => {
    const r = await req('bitbrowserSync');
    showToast(`已同步 ${r.count} 个比特环境`);
  });
  $('bitCleanupIdleBtn').addEventListener('click', async () => {
    const r = await req('bitbrowserCleanupIdle');
    showToast(r.closedIds.length ? `已清理 ${r.closedIds.length} 个残留比特窗口` : '当前没有残留空闲窗口');
  });
  $('bitSaveBtn').addEventListener('click', async () => {
    const groups = $('bitKeepOpenGroupsInput').value.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const payload = {
      enabled: $('bitEnabledCheck').checked,
      baseUrl: $('bitUrlInput').value.trim(),
      maxConcurrentWindows: Number.parseInt($('bitMaxConcurrentInput').value, 10) || 8,
      keepOpenGroups: groups,
    };
    const tok = $('bitTokenInput').value.trim();
    if (tok) payload.apiToken = tok;
    await req('bitbrowserSaveConfig', payload);
    $('bitTokenInput').value = '';
    showToast('比特配置已加密保存');
  });
  $('bitTestBtn').addEventListener('click', async () => {
    const h = await req('bitbrowserHealth');
    $('bitDiagnosisOut').textContent = h.ok ? `连通成功（${h.latencyMs}ms · 共 ${h.totalProfiles} 个窗口）` : `连接失败：${h.error}`;
  });
  $('bitScanBtn').addEventListener('click', async () => {
    const r = await req('bitbrowserScanKernels');
    renderKernelDiagnosis(r);
  });
  $('bitProbeBtn').addEventListener('click', async () => {
    $('bitDiagnosisOut').textContent = '正在执行按唯一内核去重的 10 项真机探针，请稍候…';
    const r = await req('bitbrowserProbeKernels');
    $('bitDiagnosisOut').innerHTML = `<strong>真机探针完成（${r.probedCores} 个内核）：</strong>` +
      (r.results || []).map(item => `
        <div style="margin-top:5px">
          <strong>Chromium ${escapeHtml(item.core)}</strong>（${escapeHtml(item.sampleProfileName)}）：
          <span style="color:${item.ok ? 'var(--green)' : 'var(--red)'};font-weight:600">${item.ok ? `${item.passed}/${item.total} 通过` : (item.error || '异常')}</span>
        </div>
      `).join('');
  });

  // Toolbox Handlers
  $('proxyProfileSelect').addEventListener('change', () => void loadSelectedProxy());
  $('saveProxyBtn').addEventListener('click', async () => {
    const saved = await req('profileProxySave', {
      id: $('proxyProfileSelect').value,
      mode: $('proxyModeSelect').value,
      protocol: $('proxyProtoSelect').value,
      source: $('proxySourceInput').value.trim(),
      username: $('proxyUserInput').value.trim(),
      password: $('proxyPassInput').value,
    });
    showToast(saved?.restartRequired ? '代理已保存，请重启该环境生效' : '代理已保存');
    void loadSelectedProxy();
  });
  $('rotateProxyBtn').addEventListener('click', async () => {
    const r = await req('profileProxyRotate', { id: $('proxyProfileSelect').value });
    $('proxyStatusOut').textContent = r.exit?.ip ? `换 IP 成功：${r.exit.ip} ${r.exit.country || ''}` : '已触发动态 IP 轮换';
    showToast('动态 IP 轮换完成');
  });
  $('parseBulkProxyBtn').addEventListener('click', async () => {
    const parsed = await req('proxyParseLines', { text: $('bulkProxyText').value });
    const items = Array.isArray(parsed) ? parsed : [
      ...(parsed?.items || []).map(item => ({ ...item, valid: true })),
      ...(parsed?.errors || []).map(err => ({ ...err, valid: false })),
    ];
    state.bulkProxyRows = items.map(r => ({ ...r, targetProfileId: '' }));
    renderBulkProxyTable();
  });
  $('autoMapBulkProxyBtn').addEventListener('click', () => {
    const locals = localChromeProfiles();
    let idx = 0;
    for (const row of state.bulkProxyRows) {
      if (row.valid && locals[idx]) row.targetProfileId = locals[idx++].id;
    }
    renderBulkProxyTable();
  });
  $('bulkProxyTableWrap').addEventListener('change', e => {
    const sel = e.target.closest('[data-bulk-target]');
    if (sel) state.bulkProxyRows[Number(sel.dataset.bulkTarget)].targetProfileId = sel.value;
  });
  $('saveBulkProxyBtn').addEventListener('click', async () => {
    const entries = state.bulkProxyRows
      .filter(r => r.valid && r.targetProfileId)
      .map(r => ({ profileId: r.targetProfileId, protocol: r.protocol, source: r.source, username: r.username, password: r.password }));
    if (!entries.length) return showToast('请先解析并分配目标环境', true);
    const r = await req('proxyBatchSave', { entries });
    showToast(`已写入 ${Number.isInteger(r?.count) ? r.count : entries.length} 个环境代理`);
  });

  $('extAddFolderBtn').addEventListener('click', async () => { const r = await req('chooseLibraryFile', { folder: true }); if (r) { showToast('扩展已导入'); void renderExtensions(); } });
  $('extAddFileBtn').addEventListener('click', async () => { const r = await req('chooseLibraryFile', { folder: false }); if (r) { showToast('扩展包已导入'); void renderExtensions(); } });
  $('extStoreInstallBtn').addEventListener('click', async () => {
    const val = $('extStoreInput').value.trim();
    if (!val) return;
    await req('libraryStoreInstall', { input: val });
    $('extStoreInput').value = '';
    showToast('已从商店安装');
    void renderExtensions();
  });
  $('extensionsList').addEventListener('click', async e => {
    const allBtn = e.target.closest('[data-ext-all]');
    if (allBtn) {
      const ids = localChromeProfiles().map(p => p.id);
      await req('libraryBatchAssign', { extensionIds: [allBtn.dataset.extAll], profileIds: ids });
      showToast(`已分配到 ${ids.length} 个本机环境`);
      return void renderExtensions();
    }
    const delBtn = e.target.closest('[data-ext-del]');
    if (delBtn) {
      await req('libraryRemoveExtension', { id: delBtn.dataset.extDel });
      showToast('已卸载扩展');
      return void renderExtensions();
    }
  });

  $('csvChooseBtn').addEventListener('click', async () => {
    const res = await req('passwordCsvChoose');
    if (!res) return;
    state.csvSession = res;
    state.csvSelectedDomains = new Set();
    renderCsvSites();
    $('csvWipeBtn').disabled = false;
  });
  $('csvSiteSearch').addEventListener('input', () => renderCsvSites());
  $('csvSitesList').addEventListener('change', e => {
    const cb = e.target.closest('[data-csv-domain]');
    if (!cb) return;
    if (cb.checked) state.csvSelectedDomains.add(cb.dataset.csvDomain);
    else state.csvSelectedDomains.delete(cb.dataset.csvDomain);
    renderCsvSites();
  });
  $('csvSelectAllBtn').addEventListener('click', () => {
    const q = $('csvSiteSearch').value.trim().toLowerCase();
    for (const s of (state.csvSession?.sites || [])) {
      if (!q || s.domain.toLowerCase().includes(q)) state.csvSelectedDomains.add(s.domain);
    }
    renderCsvSites();
  });
  $('csvClearAllBtn').addEventListener('click', () => { state.csvSelectedDomains.clear(); renderCsvSites(); });
  $('csvExportBtn').addEventListener('click', async () => {
    const r = await req('passwordCsvExportToProfile', {
      sessionId: state.csvSession.sessionId,
      profileId: $('csvTargetProfile').value,
      domains: [...state.csvSelectedDomains],
    });
    showToast(`已导出 ${r.exportedCount} 条并打开 Chrome 导入页，完成后请点「立即擦除」`);
  });
  $('csvWipeBtn').addEventListener('click', async () => {
    if (!state.csvSession) return;
    const r = await req('passwordCsvDispose', { sessionId: state.csvSession.sessionId });
    state.csvSession = null;
    state.csvSelectedDomains.clear();
    renderCsvSites();
    showToast(`已零字节擦除 ${r.wiped} 个临时文件`);
  });

  $('cleanupJobsBtn').addEventListener('click', async () => {
    const r = await req('cleanup', { includeResults: false });
    showToast(`已清理 ${r.temporary} 个临时文件`);
  });
  $('jobsList').addEventListener('click', async e => {
    const stopBtn = e.target.closest('[data-job-stop]');
    if (stopBtn) { await req('stopJob', { jobId: stopBtn.dataset.jobStop }); showToast('已暂停任务并保存断点'); return; }
    const resumeBtn = e.target.closest('[data-job-resume]');
    if (resumeBtn) { await req('resumeJob', { jobId: resumeBtn.dataset.jobResume }); showToast('已从断点继续采集'); return; }
    const retryBtn = e.target.closest('[data-job-retry]');
    if (retryBtn) { await req('retryFailedJob', { jobId: retryBtn.dataset.jobRetry }); showToast('已启动仅失败项重试'); return; }
    const exportBtn = e.target.closest('[data-job-export]');
    if (exportBtn) {
      const r = await req('exportJob', { jobId: exportBtn.dataset.jobExport, format: exportBtn.dataset.fmt || 'csv' });
      if (r && !r.canceled) showToast(`已导出 ${r.rowCount} 行至 ${(r.format || 'csv').toUpperCase()}`);
      return;
    }
    const openBtn = e.target.closest('[data-job-open]');
    if (openBtn) { await req('openJobFolder', { jobId: openBtn.dataset.jobOpen }); }
  });
  $('macrosList').addEventListener('click', async e => {
    const delBtn = e.target.closest('[data-macro-del]');
    if (delBtn) { await req('macroDelete', { id: delBtn.dataset.macroDel }); showToast('已删除宏'); void renderMacros(); }
  });

  // Site Skills import / export / toggle / delete
  $('siteSkillImportBtn')?.addEventListener('click', async () => {
    const r = await req('siteSkillImportDialog');
    if (r) showToast(`已导入站点技能「${r.name}」(${(r.domains || []).join(', ')})`);
  });
  $('siteSkillTemplateBtn')?.addEventListener('click', async () => {
    await req('siteSkillExportTemplate', { copy: true });
    showToast('已复制 Site Skill JSON 模板到剪贴板');
  });
  $('siteSkillsList')?.addEventListener('click', async e => {
    const toggleBtn = e.target.closest('[data-skill-toggle]');
    if (toggleBtn) {
      const enabled = toggleBtn.dataset.skillNext === '1';
      await req('siteSkillToggle', { id: toggleBtn.dataset.skillToggle, enabled });
      showToast(enabled ? '已启用该站点技能' : '已停用该站点技能');
      return;
    }
    const exportBtn = e.target.closest('[data-skill-export]');
    if (exportBtn) {
      const r = await req('siteSkillExport', { id: exportBtn.dataset.skillExport });
      if (r?.exported) showToast('已导出 Site Skill JSON，可直接发给他人导入');
      return;
    }
    const rollbackBtn = e.target.closest('[data-skill-rollback]');
    if (rollbackBtn) {
      const r = await req('siteSkillRollback', { id: rollbackBtn.dataset.skillRollback });
      if (r?.rolledBack) showToast(`已回滚「${r.skillName}」至版本 ${r.restoredVersionId}`);
      return;
    }
    const approveBtn = e.target.closest('[data-skill-approve]');
    if (approveBtn) {
      await req('siteSkillApproveSuggestion', { id: approveBtn.dataset.skillApprove, suggestionId: approveBtn.dataset.sugId });
      showToast('已采纳 AI 站点经验并立即生效');
      return;
    }
    const dismissBtn = e.target.closest('[data-skill-dismiss]');
    if (dismissBtn) {
      await req('siteSkillDismissSuggestion', { id: dismissBtn.dataset.skillDismiss, suggestionId: dismissBtn.dataset.sugId });
      showToast('已忽略该条建议');
      return;
    }
    const forgetBtn = e.target.closest('[data-skill-forget]');
    if (forgetBtn) {
      await req('siteSkillForgetRule', { id: forgetBtn.dataset.skillForget, ruleId: forgetBtn.dataset.ruleId });
      showToast('已移除该条 AI 经验（仍可一键回滚）');
      return;
    }
    const delBtn = e.target.closest('[data-skill-del]');
    if (delBtn) {
      await req('siteSkillDelete', { id: delBtn.dataset.skillDel });
      showToast('已删除站点技能');
    }
  });

  // Settings & Backup Handlers
  $('allowAgentSecretsCheck')?.addEventListener('change', async e => {
    await req('settingsSave', { allowAgentReadSecrets: e.target.checked });
    showToast(e.target.checked ? '已允许 Agent 读取凭据明文' : '已关闭明文读取（仅允许免明文自动回填）');
  });
  $('siteSkillAutoApplyCheck')?.addEventListener('change', async e => {
    await req('settingsSave', { siteSkillAutoApply: e.target.checked });
    showToast(e.target.checked ? '已开启 AI 站点经验自动生效（支持一键回滚）' : '已切换为人工待采纳审核模式');
  });
  $('chooseChromeBtn').addEventListener('click', async () => {
    const r = await req('chooseChromeExecutable');
    if (r) showToast('已更新 Chrome 路径');
  });
  $('saveChromePathBtn').addEventListener('click', async () => {
    await req('settingsSave', { customChromePath: $('chromePathInput').value.trim() });
    showToast('已更新 Chrome 路径');
  });
  $('exportConfigBtn').addEventListener('click', async () => {
    const r = await req('exportConfig');
    if (r?.saved) showToast(`已导出 ${r.profileCount} 个环境配置`);
  });
  $('importConfigBtn').addEventListener('click', async () => {
    const r = await req('importConfig');
    if (r) showToast(`已导入 ${r.importedProfiles} 个环境配置`);
  });
  $('refreshLogsBtn').addEventListener('click', () => void loadLogs());
  $('openLogsFolderBtn').addEventListener('click', () => void req('activityLogFolder'));

  // Dedicated Live Action Tab Handlers
  $('liveSearchInput').addEventListener('input', e => {
    state.liveSearch = e.target.value;
    renderLivePanel();
  });
  $('liveProfileFilter').addEventListener('change', e => {
    state.liveProfile = e.target.value;
    renderLivePanel();
  });
  $('liveFilterGroup').addEventListener('click', e => {
    const btn = e.target.closest('[data-lfilter]');
    if (!btn) return;
    state.liveFilter = btn.dataset.lfilter;
    $('liveFilterGroup').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderLivePanel();
  });
  $('liveAutoScrollCheck').addEventListener('change', e => {
    state.liveAutoScroll = e.target.checked;
    if (state.liveAutoScroll) {
      const listEl = $('liveStreamList');
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    }
  });
  $('liveCopyBtn').addEventListener('click', async () => {
    const rows = getFilteredLiveRows();
    if (!rows.length) { showToast('当前没有可复制的执行动作'); return; }
    const text = rows.map(ev => {
      const timeStr = (ev.updatedAt || ev.at || '').slice(11, 19);
      const badge = statusBadgeForLive(ev).text;
      const parts = [
        `[${timeStr}]`,
        `[${ev.agent || ev.source || 'Agent'}]`,
        ev.profileName ? `[${ev.profileName}]` : '',
        ev.verb || '',
        ev.detail || '',
        ev.outcome ? `· ${ev.outcome}` : '',
        `(${badge})`,
      ].filter(Boolean);
      return parts.join(' ');
    }).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制 ${rows.length} 条执行动作`);
    } catch {
      showToast('复制失败，请重试', true);
    }
  });
  $('liveClearBtn').addEventListener('click', async () => {
    state.liveEvents = [];
    renderLivePanel();
    await api.request('liveFeedClear').catch(() => {});
  });
  $('liveStreamList').addEventListener('click', async e => {
    const btn = e.target.closest('[data-live-focus]');
    if (btn && btn.dataset.liveFocus) {
      const r = await req('focusRunningWindow', { profileId: btn.dataset.liveFocus }).catch(() => null);
      if (r && r.focused === false) showToast('该环境当前未运行');
    }
  });

  // Live IPC subscription
  api.subscribe(({ topic, data }) => {
    if (topic === 'state') {
      state.data = data;
      renderAll();
    } else if (topic === 'profiles' && state.data) {
      state.data.profiles = data.profiles;
      state.data.defaultProfileId = data.defaultId;
      renderAll();
    } else if (topic === 'window' && state.data) {
      const idx = state.data.windows.findIndex(w => w.id === data.id);
      if (idx >= 0) state.data.windows[idx] = data;
      else state.data.windows.push(data);
      renderAll();
    } else if (topic === 'jobs' && state.data) {
      state.data.jobs = data;
      renderJobs();
      updateRobotAndHeader();
    } else if (topic === 'agents') {
      state.agents = Array.isArray(data) ? data : [];
      renderAgents();
    } else if (topic === 'liveEvent') {
      upsertLiveEvent(data);
    } else if (topic === 'error') {
      showToast(data, true);
    }
  });

  // Bootstrap
  (async () => {
    try {
      let savedTheme = 'light';
      try { savedTheme = localStorage.getItem('tm_theme') || 'light'; } catch {}
      applyTheme(savedTheme, false);

      const [initState, agents, feedRes] = await Promise.all([
        api.request('init'),
        api.request('agentConnections'),
        api.request('liveFeedRecent', { limit: 300 }).catch(() => ({ entries: [] })),
      ]);
      state.data = initState;
      state.agents = Array.isArray(agents) ? agents : [];
      state.liveEvents = Array.isArray(feedRes?.entries) ? feedRes.entries : [];
      renderAll();
      renderAgents();
      renderLivePanel();
    } catch (error) {
      showToast(error?.message || '初始化失败', true);
    }
  })();
})();
