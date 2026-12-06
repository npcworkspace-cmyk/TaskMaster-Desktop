'use strict';

(() => {
  const api = window.taskMaster;
  const $ = id => document.getElementById(id);

  const state = {
    data: null,
    agents: [],
    activeTab: 'profiles',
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
    activeRecordingWindowId: null,
  };

  let toastTimer;
  function showToast(message, isError = false) {
    const el = $('toast');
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

  async function req(action, args = {}) {
    try {
      return await api.request(action, args);
    } catch (error) {
      showToast(error?.message || String(error), true);
      throw error;
    }
  }

  const TAB_TITLES = {
    profiles: '环境列表',
    bitbrowser: '比特浏览器',
    proxies: '网络代理',
    extensions: '扩展插件',
    passwords: '密码迁移',
    jobs: '任务与宏',
    settings: '设置与日志',
  };

  // --- Robot 3-state indicator & clean workspace status ---
  function updateRobotAndHeader() {
    const d = state.data;
    if (!d) return;
    const wins = d.windows || [];
    const profiles = d.profiles || [];
    const verifying = wins.filter(w => Boolean(w.verification));
    const collecting = profiles.some(p => p.mode === 'collection' && p.open);
    const runningProfiles = profiles.filter(p => p.open).length;
    const robot = $('robotBadge');
    robot.classList.remove('state-realtime', 'state-collection', 'state-verification');
    if (verifying.length) {
      robot.classList.add('state-verification');
      robot.title = `有 ${verifying.length} 个窗口正在等待人工验证`;
    } else if (collecting) {
      robot.classList.add('state-collection');
      robot.title = '批量采集模式运行中';
    } else {
      robot.classList.add('state-realtime');
      robot.title = '智能模式就绪';
    }

    const ch = d.chrome || {};
    const chromeChip = $('chromeChip');
    const shortVer = String(ch.selected?.version || '').split('.')[0];
    if (ch.available && ch.selected) {
      chromeChip.textContent = shortVer ? `Chrome ${shortVer}` : 'Chrome 就绪';
      chromeChip.className = 'metric-chip is-ok';
      $('engineSummary').textContent = shortVer ? `Chrome ${shortVer} · 就绪` : '本机引擎就绪';
    } else {
      chromeChip.textContent = '未装 Chrome';
      chromeChip.className = 'metric-chip is-warn';
      $('engineSummary').textContent = '纯比特模式';
    }

    const bit = d.bitbrowser || {};
    const bitChip = $('bitChip');
    if (bit.enabled) {
      bitChip.textContent = `比特 ${bit.syncedCount || 0}`;
      bitChip.className = 'metric-chip is-purple';
    } else {
      bitChip.textContent = '比特未启用';
      bitChip.className = 'metric-chip';
    }

    if (d.memory) {
      $('memChip').textContent = `内存 ${Math.round(d.memory.freeMB / 1024 * 10) / 10}G`;
    }

    // Topbar running summary badge
    const runPill = $('runningSummaryPill');
    if (runningProfiles > 0) {
      runPill.textContent = `运行中 ${runningProfiles}`;
      runPill.hidden = false;
    } else {
      runPill.hidden = true;
    }

    // Nav counts
    $('navProfileCount').textContent = String(profiles.length);
    const bitCount = profiles.filter(p => p.provider === 'bitbrowser').length;
    $('navBitCount').textContent = String(bitCount);
    $('navBitCount').hidden = bitCount === 0;
    const activeJobs = (d.jobs || []).filter(j => ['queued', 'running', 'stopping'].includes(j.status)).length;
    $('navJobCount').textContent = String(activeJobs);
    $('navJobCount').hidden = activeJobs === 0;

    // Multi-Window Verification Queue (#13)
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
        <button class="btn btn-xs btn-secondary" data-vfocus="${escapeHtml(win.id)}" type="button">置顶查看</button>
        <button class="btn btn-xs btn-primary" data-vdone="${escapeHtml(win.id)}" type="button">已完成验证</button>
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
    feed.innerHTML = state.agents.slice(0, 5).map(a => `
      <div class="agent-row">
        <strong>${escapeHtml(a.name || 'Agent')}</strong>
        <span>${escapeHtml(a.action || '空闲')} ${a.profileName ? '· ' + escapeHtml(a.profileName) : ''}</span>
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

  function buildMoreMenuHtml(p, { isBit, firstWin, occupied }) {
    const items = [];
    if (!isBit) {
      items.push(`<button class="more-menu-item" data-pedit="${escapeHtml(p.id)}" type="button">编辑环境</button>`);
    }
    items.push(
      `<button class="more-menu-item" data-pmode="${escapeHtml(p.id)}" data-nextmode="${p.mode === 'collection' ? 'realtime' : 'collection'}" type="button">${p.mode === 'collection' ? '切换为实时模式' : '切换为采集模式'}</button>`
    );
    if (firstWin) {
      items.push(`<button class="more-menu-item" data-plock="${escapeHtml(firstWin.id)}" type="button">${firstWin.humanLock ? '解除人工接管锁' : '开启人工接管锁'}</button>`);
    }
    if (p.open) {
      items.push(`<button class="more-menu-item" data-psitetools="${escapeHtml(p.id)}" type="button">登录态巡检与清站</button>`);
    }
    if (!isBit) {
      items.push(`<button class="more-menu-item" data-protate="${escapeHtml(p.id)}" type="button">热换动态 IP</button>`);
      items.push(`<button class="more-menu-item" data-pclone="${escapeHtml(p.id)}" type="button">纯净克隆环境</button>`);
    }
    if (isBit) {
      items.push(`<button class="more-menu-item" data-bkeep="${escapeHtml(p.id)}" data-keepval="${p.keepOpenAfterTask ? '0' : '1'}" type="button">${p.keepOpenAfterTask ? '取消任务后常驻' : '设为任务后常驻'}</button>`);
      items.push(`<button class="more-menu-item" data-battach="${escapeHtml(p.id)}" type="button">热挂载已有标签页</button>`);
    }
    if (occupied) {
      items.push('<div class="more-menu-sep"></div>');
      items.push(`<button class="more-menu-item is-danger" data-prelease="${escapeHtml(p.id)}" type="button">释放 Agent 占用</button>`);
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

    // Batch bar
    $('batchBar').hidden = !hasSelection;
    $('batchCount').textContent = String(state.selectedIds.size);

    if (!list.length) {
      container.className = '';
      container.innerHTML = `
        <div class="empty-state">
          <strong>暂无匹配的浏览器环境</strong>
          <span>点击右上角「+ 新建环境」，或在左侧「比特浏览器」一键同步已有窗口</span>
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
              const verifying = pWins.some(w => Boolean(w.verification));
              const isBit = p.provider === 'bitbrowser';
              const occupied = p.occupancy?.state === 'occupied';
              const dotColor = p.color || (isBit ? '#7c3aed' : '#2563eb');
              const checked = state.selectedIds.has(p.id) ? 'checked' : '';
              const statusBadge = verifying
                ? '<span class="card-status is-verify">待验证</span>'
                : p.open
                  ? `<span class="card-status is-live">运行中${(p.tabCount || pWins.length || 1) > 1 ? ' · ' + (p.tabCount || pWins.length) + '页' : ''}</span>`
                  : '<span class="muted-text" style="margin:0">未启动</span>';
              return `
                <tr>
                  <td><input class="card-checkbox" style="opacity:1" type="checkbox" data-select-pid="${escapeHtml(p.id)}" ${checked}></td>
                  <td>
                    <div class="table-name-cell">
                      <span class="card-dot" style="background:${escapeHtml(dotColor)}"></span>
                      <strong>${escapeHtml(p.name)}</strong>
                      ${p.group ? `<span class="pill pill-muted">${escapeHtml(p.group)}</span>` : ''}
                    </div>
                  </td>
                  <td>${isBit ? `<span class="card-status is-bit">比特 ${escapeHtml(p.coreVersion || '')}</span>` : '<span class="card-status is-idle">Chrome</span>'}</td>
                  <td>
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                      ${statusBadge}
                      ${p.proxyExit?.ip ? `<span class="pill pill-blue">${escapeHtml(p.proxyExit.ip)}</span>` : ''}
                      ${p.mode === 'collection' ? '<span class="pill pill-amber">采集</span>' : ''}
                      ${isBit && p.keepOpenAfterTask ? '<span class="pill pill-amber">常驻</span>' : ''}
                      ${occupied ? `<span class="pill pill-red">占用：${escapeHtml(p.occupancy.agentName)}</span>` : ''}
                      ${firstWin?.humanLock ? '<span class="pill pill-red">人工锁</span>' : ''}
                    </div>
                  </td>
                  <td class="table-notes-cell" title="${escapeHtml(p.notes || '')}">${escapeHtml(p.notes || '—')}</td>
                  <td class="col-right">
                    <div class="table-actions-cell">
                      ${p.open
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
      const verifying = pWins.some(w => Boolean(w.verification));
      const isBit = p.provider === 'bitbrowser';
      const dotColor = p.color || (isBit ? '#7c3aed' : '#2563eb');
      const isSelected = state.selectedIds.has(p.id);
      const checked = isSelected ? 'checked' : '';
      const occupied = p.occupancy?.state === 'occupied';
      const tabCount = p.tabCount || pWins.length || 1;

      const rightStatus = verifying
        ? '<span class="card-status is-verify">待验证</span>'
        : p.open
          ? `<span class="card-status is-live">运行中${tabCount > 1 ? ' · ' + tabCount + '页' : ''}</span>`
          : isBit
            ? `<span class="card-status is-bit">比特 ${escapeHtml(p.coreVersion || '')}</span>`
            : '<span class="card-status is-idle">Chrome</span>';

      const metaPills = [];
      if (p.open && isBit) metaPills.push(`<span class="pill pill-purple">比特 ${escapeHtml(p.coreVersion || '')}</span>`);
      if (p.group) metaPills.push(`<span class="pill pill-muted">${escapeHtml(p.group)}</span>`);
      if (p.proxyExit?.ip) {
        metaPills.push(`<span class="pill pill-blue" title="已验证出口 IP">${escapeHtml(p.proxyExit.ip)}${p.proxyExit.countryCode ? ' ' + escapeHtml(p.proxyExit.countryCode) : ''}</span>`);
      }
      if (p.mode === 'collection') metaPills.push('<span class="pill pill-amber">采集模式</span>');
      if (isBit && p.keepOpenAfterTask) metaPills.push('<span class="pill pill-amber">常驻</span>');
      if (occupied) metaPills.push(`<span class="pill pill-red">占用：${escapeHtml(p.occupancy.agentName)}</span>`);
      if (firstWin?.humanLock) metaPills.push('<span class="pill pill-red">人工锁</span>');

      const notesText = (p.notes || '').trim();

      return `
        <article class="profile-card ${p.open ? 'is-running' : ''} ${verifying ? 'is-verifying' : ''} ${isSelected ? 'is-selected' : ''}">
          <div class="card-top">
            <div class="card-title-wrap">
              <input class="card-checkbox" type="checkbox" data-select-pid="${escapeHtml(p.id)}" ${checked}>
              <span class="card-dot" style="background:${escapeHtml(dotColor)}"></span>
              <span class="card-title" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
            </div>
            ${rightStatus}
          </div>

          ${metaPills.length ? `<div class="card-meta">${metaPills.join('')}</div>` : ''}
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

  // --- Proxy Center ---
  function localChromeProfiles() {
    return (state.data?.profiles || []).filter(p => p.provider === 'chrome');
  }

  function populateProfileSelects() {
    const locals = localChromeProfiles();
    const opts = locals.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.group ? ' [' + escapeHtml(p.group) + ']' : ''}</option>`).join('');
    for (const selId of ['proxyProfileSelect', 'csvTargetProfile']) {
      const sel = $(selId);
      const prev = sel.value;
      sel.innerHTML = opts || '<option value="">无可用本机 Profile</option>';
      if (locals.some(p => p.id === prev)) sel.value = prev;
    }

    const mSel = $('macroWindowSelect');
    const runningWins = state.data?.windows || [];
    const prevW = mSel.value;
    mSel.innerHTML = runningWins.length
      ? runningWins.map(w => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.profileName || '')} - ${escapeHtml((w.title || w.url || '').slice(0, 32))}</option>`).join('')
      : '<option value="">请先启动一个窗口</option>';
    if (runningWins.some(w => w.id === prevW)) mSel.value = prevW;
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
      const restartNote = st.restartRequired ? ' · 需重启 Profile 生效' : '';
      $('proxyStatusOut').textContent = st.egress?.ip
        ? `当前已验证出口 IP：${st.egress.ip} ${st.egress.country || ''}${restartNote}`
        : `当前模式：${st.mode} (${st.egressStatus || '未检测'})${restartNote}`;
    } catch {}
  }

  function renderBulkProxyTable() {
    const wrap = $('bulkProxyTableWrap');
    if (!state.bulkProxyRows.length) { wrap.innerHTML = ''; return; }
    const locals = localChromeProfiles();
    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr><th>#</th><th>代理节点</th><th>状态</th><th>目标 Profile</th></tr>
        </thead>
        <tbody>
          ${state.bulkProxyRows.map((row, idx) => `
            <tr>
              <td>${idx + 1}</td>
              <td><code>${escapeHtml(row.valid ? `${row.protocol}://${row.username ? row.username + ':***@' : ''}${row.source}` : row.raw)}</code></td>
              <td>${row.valid ? '<span class="pill pill-green">有效</span>' : `<span class="pill pill-red">${escapeHtml(row.error || '格式错误')}</span>`}</td>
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

  // --- BitBrowser Config & Kernel Diagnosis ---
  function syncBitForm() {
    const b = state.data?.bitbrowser;
    if (!b) return;
    $('bitEnabledCheck').checked = Boolean(b.enabled);
    $('bitUrlInput').value = b.baseUrl || 'http://127.0.0.1:54345';
    $('bitMaxConcurrentInput').value = String(b.maxConcurrentWindows || 8);
    $('bitKeepOpenGroupsInput').value = (b.keepOpenGroups || []).join(', ');
    $('bitTokenInput').placeholder = b.hasToken ? '已安全加密保存（留空保持不变）' : '请输入比特 Local API x-api-key';
  }

  function renderKernelDiagnosis(report) {
    const box = $('bitDiagnosisOut');
    const recs = (report.recommendations || []).map(r => `<li>${escapeHtml(r)}</li>`).join('');
    const distRows = (report.distribution || []).map(g => `
      <tr>
        <td><strong>${escapeHtml(g.versionLabel)}</strong></td>
        <td><span class="pill ${g.tier === 'golden' ? 'pill-green' : g.tier === 'compatible' ? 'pill-amber' : 'pill-red'}">${escapeHtml(g.label || g.tier)}</span></td>
        <td>${g.count} 个窗口</td>
        <td class="muted-text">${escapeHtml(g.sampleProfileName || '')}</td>
      </tr>
    `).join('');
    const installed = (report.installedKernels || []).map(k => `<span class="pill ${k.tier === 'golden' ? 'pill-green' : k.tier === 'compatible' ? 'pill-amber' : 'pill-red'}">${escapeHtml(k.version)}</span>`).join(' ');
    box.innerHTML = `
      <div><strong>扫描结果：</strong>发现本机已安装 <strong>${(report.installedKernels || []).length}</strong> 个比特内核 · 同步到 <strong>${report.totalProfiles || 0}</strong> 个比特窗口</div>
      <div style="margin:6px 0">${installed || '<span class="muted-text">未在默认目录扫描到比特内核</span>'}</div>
      ${distRows ? `<table class="data-table" style="margin:8px 0"><thead><tr><th>内核版本</th><th>兼容级别</th><th>使用窗口数</th><th>代表窗口</th></tr></thead><tbody>${distRows}</tbody></table>` : ''}
      ${recs ? `<ul style="margin:6px 0 0 18px;padding:0">${recs}</ul>` : ''}
    `;
  }

  // --- Extensions ---
  async function renderExtensions() {
    try {
      const lib = await api.request('library');
      const locals = localChromeProfiles();
      const wrap = $('extensionsList');
      const exts = lib.extensions || [];
      if (!exts.length) {
        wrap.innerHTML = '<div class="muted-text">尚未安装扩展。可点击上方按钮安装本地文件夹、CRX/ZIP 或商店扩展。</div>';
        return;
      }
      wrap.innerHTML = exts.map(ext => `
        <div class="list-row">
          <div>
            <strong>${escapeHtml(ext.name)}</strong> <span class="pill pill-muted">v${escapeHtml(ext.version || '')}</span>
            <div class="muted-text">已分配到 ${(ext.profiles || []).length} 个本机 Profile</div>
          </div>
          <div class="btn-row" style="margin:0">
            <button class="btn btn-xs btn-secondary" data-ext-all="${escapeHtml(ext.id)}" type="button">分配全部本机 Profile (${locals.length})</button>
            <button class="btn btn-xs btn-danger" data-ext-del="${escapeHtml(ext.id)}" type="button">全局卸载</button>
          </div>
        </div>
      `).join('');
    } catch {}
  }

  // --- Password CSV Sites ---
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
    $('csvMetaBar').textContent = `已解析「${sess.sourceName}」：共 ${sess.siteCount} 个网站 / ${sess.totalCount} 条账号 · 当前勾选 ${state.csvSelectedDomains.size} 个网站`;
    $('csvExportBtn').disabled = state.csvSelectedDomains.size === 0;
    const q = $('csvSiteSearch').value.trim().toLowerCase();
    const visible = sess.sites.filter(s => !q || s.domain.toLowerCase().includes(q));
    grid.innerHTML = visible.map(site => `
      <label class="csv-site-item">
        <input type="checkbox" data-csv-domain="${escapeHtml(site.domain)}" ${state.csvSelectedDomains.has(site.domain) ? 'checked' : ''}>
        <div style="min-width:0">
          <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis">${escapeHtml(site.domain)}</div>
          <div class="muted-text" style="margin:0">${site.count} 个账号</div>
        </div>
      </label>
    `).join('');
  }

  // --- Jobs & Macros ---
  function renderJobs() {
    const jobs = state.data?.jobs || [];
    const wrap = $('jobsList');
    if (!jobs.length) {
      wrap.innerHTML = '<div class="muted-text">暂无后台任务或采集记录。</div>';
      return;
    }
    wrap.innerHTML = jobs.slice(0, 30).map(j => `
      <div class="list-row">
        <div>
          <strong>${escapeHtml(j.purpose || j.kind || '后台任务')}</strong>
          <span class="pill ${j.status === 'completed' ? 'pill-green' : j.status === 'running' ? 'pill-blue' : 'pill-amber'}">${escapeHtml(j.status)}</span>
          <div class="muted-text">进度：${j.progress?.done ?? 0}/${j.progress?.total ?? 0} · ${escapeHtml(j.updatedAt || '')}</div>
        </div>
        <div class="btn-row" style="margin:0">
          ${['queued', 'running'].includes(j.status) ? `<button class="btn btn-xs btn-danger" data-job-stop="${escapeHtml(j.id)}" type="button">停止</button>` : ''}
        </div>
      </div>
    `).join('');
  }

  async function renderMacros() {
    try {
      const res = await api.request('macroList');
      state.macros = res?.macros || [];
      state.activeRecordingWindowId = res?.recordingWindowId || null;
      $('macroStartBtn').hidden = Boolean(state.activeRecordingWindowId);
      $('macroStopBtn').hidden = !state.activeRecordingWindowId;
      const wrap = $('macrosList');
      if (!state.macros.length) {
        wrap.innerHTML = '<div class="muted-text">尚未录制宏。选择一个运行中的窗口点击「开始录制」即可记录操作（自动忽略密码框）。</div>';
        return;
      }
      wrap.innerHTML = state.macros.map(m => `
        <div class="list-row">
          <div>
            <strong>${escapeHtml(m.name)}</strong>
            <span class="pill pill-muted">${m.steps?.length || 0} 步</span>
            <div class="muted-text">${escapeHtml(m.startUrl || '')}</div>
          </div>
          <div class="btn-row" style="margin:0">
            <button class="btn btn-xs btn-primary" data-macro-play="${escapeHtml(m.id)}" type="button">在所选窗口回放</button>
            <button class="btn btn-xs btn-danger" data-macro-del="${escapeHtml(m.id)}" type="button">删除</button>
          </div>
        </div>
      `).join('');
    } catch {
      $('macrosList').innerHTML = '<div class="muted-text">宏录制引擎加载中...</div>';
    }
  }

  // --- Settings & Logs ---
  function syncSettingsForm() {
    const s = state.data?.settings || {};
    $('chromePathInput').value = s.customChromePath || '';
    $('defaultLaunchModeSelect').value = s.defaultLaunchMode || 'behind';
    $('copilotOverlayCheck').checked = Boolean(s.copilotOverlay);
  }

  async function loadLogs() {
    try {
      const res = await api.request('activityLogRecent', { limit: 80 });
      const entries = res?.entries || [];
      $('activityLogsList').innerHTML = entries.length
        ? entries.map(e => `<div class="log-entry">[${escapeHtml((e.at || '').slice(11, 19))}] <strong>${escapeHtml(e.source)}</strong> ${escapeHtml(e.action)} (${escapeHtml(e.status || e.phase || '')}) ${escapeHtml(e.detail || e.message || '')}</div>`).join('')
        : '<div class="muted-text">暂无日志记录</div>';
    } catch {}
  }

  function renderAll() {
    if (!state.data) return;
    updateRobotAndHeader();
    populateProfileSelects();
    renderProfiles();
    renderJobs();
    syncBitForm();
    syncSettingsForm();
  }

  // --- Event Listeners ---
  $('navMenu').addEventListener('click', e => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    state.activeTab = btn.dataset.tab;
    $('pageTitle').textContent = TAB_TITLES[state.activeTab] || 'TaskMaster';
    document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el === btn));
    document.querySelectorAll('.tab-panel').forEach(p => { p.hidden = p.id !== `tab-${state.activeTab}`; });
    if (state.activeTab === 'proxies') void loadSelectedProxy();
    if (state.activeTab === 'extensions') void renderExtensions();
    if (state.activeTab === 'jobs') void renderMacros();
    if (state.activeTab === 'settings') void loadLogs();
  });

  // Popover menu single-open, smart flip direction & outside-click dismissal
  function closeAllMoreMenus(except = null) {
    document.querySelectorAll('details.card-more[open]').forEach(d => {
      if (d !== except) {
        d.removeAttribute('open');
        d.closest('.profile-card')?.classList.remove('has-open-menu');
      }
    });
  }
  document.addEventListener('click', e => {
    const currentMenu = e.target.closest('details.card-more');
    if (!currentMenu) closeAllMoreMenus();
  });
  $('profilesContainer').addEventListener('toggle', e => {
    const details = e.target;
    if (!(details instanceof HTMLDetailsElement) || !details.classList.contains('card-more')) return;
    const card = details.closest('.profile-card');
    if (details.open) {
      closeAllMoreMenus(details);
      const rect = details.getBoundingClientRect();
      const menuEl = details.querySelector('.more-menu');
      const menuHeight = (menuEl && menuEl.offsetHeight) || 210;
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const spaceAbove = rect.top - 72;
      details.classList.toggle('is-up', spaceBelow < menuHeight && spaceAbove > spaceBelow);
      card?.classList.add('has-open-menu');
    } else {
      card?.classList.remove('has-open-menu');
    }
  }, true);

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

  $('tileWindowsBtn').addEventListener('click', async () => {
    const r = await req('tileRunningWindows', { bringToFront: true });
    showToast(r.tiled ? `已将 ${r.tiled} 个运行中的 Chrome 窗口等比例铺排并拉到前台` : '当前没有运行中的可见 Chrome 窗口');
  });
  $('minimizeWindowsBtn').addEventListener('click', async () => {
    const r = await req('minimizeRunningWindows');
    showToast(`已收拢 ${r.minimized || 0} 个运行窗口`);
  });
  $('copyAgentBtn').addEventListener('click', async () => {
    await req('copyAgentConnection', { format: 'setup' });
    showToast('已复制 MCP 一键接入配置到剪贴板');
  });

  // Verification banner actions
  $('verificationList').addEventListener('click', async e => {
    const focusBtn = e.target.closest('[data-vfocus]');
    if (focusBtn) return void req('focusRunningWindow', { windowId: focusBtn.dataset.vfocus });
    const doneBtn = e.target.closest('[data-vdone]');
    if (doneBtn) {
      await req('manual', { id: doneBtn.dataset.vdone });
      showToast('已交还验证结果给 Agent');
    }
  });

  // Profile card & table actions
  $('profilesContainer').addEventListener('change', e => {
    const cb = e.target.closest('[data-select-pid]');
    if (!cb) return;
    if (cb.checked) state.selectedIds.add(cb.dataset.selectPid);
    else state.selectedIds.delete(cb.dataset.selectPid);
    cb.closest('.profile-card')?.classList.toggle('is-selected', cb.checked);
    $('profilesContainer').classList.toggle('has-selection', state.selectedIds.size > 0);
    $('batchBar').hidden = state.selectedIds.size === 0;
    $('batchCount').textContent = String(state.selectedIds.size);
  });

  $('profilesContainer').addEventListener('click', async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const menu = btn.closest('details.card-more');
    if (menu) {
      menu.removeAttribute('open');
      menu.closest('.profile-card')?.classList.remove('has-open-menu');
    }
    if (btn.dataset.popen) {
      await req('profileOpen', { id: btn.dataset.popen });
      showToast('已启动窗口');
    } else if (btn.dataset.pfocus) {
      await req('focusRunningWindow', { profileId: btn.dataset.pfocus });
    } else if (btn.dataset.pclose) {
      await req('profileClose', { id: btn.dataset.pclose });
      showToast('已安全关闭窗口');
    } else if (btn.dataset.pmode) {
      await req('profileMode', { id: btn.dataset.pmode, mode: btn.dataset.nextmode });
    } else if (btn.dataset.plock) {
      const r = await req('toggleHumanLock', { id: btn.dataset.plock });
      showToast(r.humanLock ? '已开启人工接管锁（Agent 写入已暂停）' : '已解除人工接管锁');
    } else if (btn.dataset.prelease) {
      await req('releaseProfileLease', { profileId: btn.dataset.prelease });
      showToast('已释放 Profile 占用锁');
    } else if (btn.dataset.protate) {
      const r = await req('profileProxyRotate', { id: btn.dataset.protate });
      showToast(r.exit?.ip ? `热换 IP 成功：${r.exit.ip}` : '已触发动态 IP 轮换');
    } else if (btn.dataset.pclone) {
      await req('profileCloneClean', { sourceId: btn.dataset.pclone });
      showToast('已纯净克隆 Profile（不含 Cookie）');
    } else if (btn.dataset.pedit) {
      openProfileModal(btn.dataset.pedit);
    } else if (btn.dataset.psitetools) {
      $('stProfileId').value = btn.dataset.psitetools;
      $('stResultOut').textContent = '';
      $('siteToolsModal').showModal();
    } else if (btn.dataset.bkeep) {
      await req('bitbrowserSetKeepOpen', { bitId: btn.dataset.bkeep, keepOpen: btn.dataset.keepval === '1' });
      showToast('已更新比特常驻白名单');
    } else if (btn.dataset.battach) {
      const r = await req('bitbrowserAttachExisting', { id: btn.dataset.battach });
      showToast(`已热挂载 ${r.attached?.length || 0} 个已有业务标签`);
    }
  });

  // Batch toolbar
  $('batchOpenBtn').addEventListener('click', async () => {
    const r = await req('profileBatchAction', { op: 'open', ids: [...state.selectedIds] });
    showToast(`批量启动完成：成功 ${r.results.filter(x => x.ok).length}/${r.results.length}`);
  });
  $('batchCloseBtn').addEventListener('click', async () => {
    const r = await req('profileBatchAction', { op: 'close', ids: [...state.selectedIds] });
    showToast(`批量关闭完成：成功 ${r.results.filter(x => x.ok).length}/${r.results.length}`);
  });
  $('batchGroupBtn').addEventListener('click', async () => {
    const group = window.prompt('输入目标分组名（留空清除分组）：');
    if (group === null) return;
    await req('profileBatchAction', { op: 'group', ids: [...state.selectedIds], group });
    showToast('批量分组已更新');
  });
  $('batchDeleteBtn').addEventListener('click', async () => {
    if (!window.confirm(`确定删除选中的 ${state.selectedIds.size} 个本机 Profile 吗？（比特窗口不会被删除）`)) return;
    const r = await req('profileBatchAction', { op: 'delete', ids: [...state.selectedIds] });
    state.selectedIds.clear();
    showToast(`已删除 ${r.results.filter(x => x.ok).length} 个 Profile`);
  });
  $('batchClearBtn').addEventListener('click', () => { state.selectedIds.clear(); renderProfiles(); });

  // Create / Edit Profile Modal
  function openProfileModal(profileId = '') {
    const p = profileId ? (state.data?.profiles || []).find(x => x.id === profileId) : null;
    $('profileModalTitle').textContent = p ? '编辑环境' : '新建环境';
    $('pmId').value = p?.id || '';
    $('pmName').value = p?.name || '';
    $('pmGroup').value = p?.group || '';
    $('pmColor').value = p?.color || '#2563eb';
    $('pmNotes').value = p?.notes || '';
    $('pmLaunchMode').value = p?.launchMode || '';
    $('pmLang').value = p?.lang || '';
    $('pmTimezone').value = p?.timezone || '';
    $('pmMuted').checked = Boolean(p?.muted);
    $('pmAssetDiet').checked = Boolean(p?.assetDiet);
    $('pmStartupUrl').value = p?.startupUrls?.[0] || '';
    const advBox = $('profileModal').querySelector('details.collapse-box');
    if (advBox) {
      advBox.open = Boolean(p && (p.launchMode || p.lang || p.timezone || p.muted || p.assetDiet || (p.startupUrls && p.startupUrls.length)));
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
      launchMode: $('pmLaunchMode').value || undefined,
      lang: $('pmLang').value.trim(),
      timezone: $('pmTimezone').value.trim(),
      muted: $('pmMuted').checked,
      assetDiet: $('pmAssetDiet').checked,
      startupUrls: startupUrl ? [startupUrl] : [],
    };
    if (id) {
      await req('profileRename', { id, name });
      await req('profileMetaUpdate', { id, patch });
      showToast('已更新 Profile 设置');
    } else {
      await req('profileCreate', { name, patch });
      showToast('已创建新 Profile');
    }
    $('profileModal').close();
  });

  // Site Tools Modal
  $('stCloseBtn').addEventListener('click', () => $('siteToolsModal').close());
  $('stClearBtn').addEventListener('click', async () => {
    const r = await req('clearSiteData', { profileId: $('stProfileId').value, origin: $('stClearOrigin').value });
    $('stResultOut').textContent = `已精准清理 ${r.origin} 的 Cookie 与站点存储`;
  });
  $('stCheckBtn').addEventListener('click', async () => {
    const urls = $('stCheckUrls').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const list = await req('sessionWatchdogCheck', { profileId: $('stProfileId').value, urls });
    $('stResultOut').innerHTML = list.map(x => `<div><strong>${escapeHtml(x.host)}</strong>：${escapeHtml(x.status)} (${x.cookieCount} cookies)</div>`).join('');
  });

  // Proxy Center handlers
  $('proxyProfileSelect').addEventListener('change', () => void loadSelectedProxy());
  $('saveProxyBtn').addEventListener('click', async () => {
    const id = $('proxyProfileSelect').value;
    const saved = await req('profileProxySave', {
      id,
      mode: $('proxyModeSelect').value,
      protocol: $('proxyProtoSelect').value,
      source: $('proxySourceInput').value.trim(),
      username: $('proxyUserInput').value.trim(),
      password: $('proxyPassInput').value,
    });
    showToast(saved?.restartRequired ? '代理模式已切换，请重启该 Profile 使其生效' : '代理配置已保存');
    void loadSelectedProxy();
  });
  $('rotateProxyBtn').addEventListener('click', async () => {
    const id = $('proxyProfileSelect').value;
    const r = await req('profileProxyRotate', { id });
    $('proxyStatusOut').textContent = r.exit?.ip
      ? `热换成功 · 新出口 IP：${r.exit.ip} ${r.exit.country || ''}`
      : '已轮换动态代理（将在启动或下次请求生效）';
    showToast('动态 IP 热换完成');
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
    if (!sel) return;
    state.bulkProxyRows[Number(sel.dataset.bulkTarget)].targetProfileId = sel.value;
  });
  $('saveBulkProxyBtn').addEventListener('click', async () => {
    const entries = state.bulkProxyRows
      .filter(r => r.valid && r.targetProfileId)
      .map(r => ({ profileId: r.targetProfileId, protocol: r.protocol, source: r.source, username: r.username, password: r.password }));
    if (!entries.length) return showToast('请先解析并为至少一行选择目标 Profile', true);
    const r = await req('proxyBatchSave', { entries });
    const count = Number.isInteger(r?.count) ? r.count : entries.length;
    const restartCount = Array.isArray(r?.restartRequiredIds) ? r.restartRequiredIds.length : 0;
    showToast(restartCount
      ? `批量保存成功：${count} 个 Profile 代理已更新（其中 ${restartCount} 个运行中 Profile 需重启生效）`
      : `批量保存成功：${count} 个 Profile 代理已更新`);
  });

  // BitBrowser handlers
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
    showToast('比特桥接配置已加密保存');
  });
  $('bitTestBtn').addEventListener('click', async () => {
    const h = await req('bitbrowserHealth');
    $('bitDiagnosisOut').textContent = h.ok
      ? `连通成功！延迟 ${h.latencyMs}ms · 检测到比特窗口总数：${h.totalProfiles}`
      : `连接失败：${h.error}`;
  });
  $('bitSyncBtn').addEventListener('click', async () => {
    const r = await req('bitbrowserSync');
    showToast(`已同步 ${r.count} 个比特窗口（只读模式）`);
  });
  $('bitScanBtn').addEventListener('click', async () => {
    const r = await req('bitbrowserScanKernels');
    renderKernelDiagnosis(r);
  });
  $('bitProbeBtn').addEventListener('click', async () => {
    $('bitDiagnosisOut').textContent = '正在按唯一内核去重执行 10 项真机 CDP 兼容探针，请稍候...';
    const r = await req('bitbrowserProbeKernels');
    $('bitDiagnosisOut').innerHTML = `<strong>10 项真机兼容探针完成（实测 ${r.probedCores} 个唯一内核）：</strong>` +
      (r.results || []).map(item => `
        <div style="margin-top:6px">
          <strong>Chromium ${escapeHtml(item.core)}</strong>（代表窗口：${escapeHtml(item.sampleProfileName)}）：
          <span class="pill ${item.ok ? 'pill-green' : 'pill-red'}">${item.ok ? `${item.passed}/${item.total} 通过` : (item.error || '部分异常')}</span>
        </div>
      `).join('');
  });

  // Extensions handlers
  $('extAddFolderBtn').addEventListener('click', async () => {
    const r = await req('chooseLibraryFile', { folder: true });
    if (r) { showToast('扩展已导入'); void renderExtensions(); }
  });
  $('extAddFileBtn').addEventListener('click', async () => {
    const r = await req('chooseLibraryFile', { folder: false });
    if (r) { showToast('扩展包已导入'); void renderExtensions(); }
  });
  $('extStoreInstallBtn').addEventListener('click', async () => {
    const val = $('extStoreInput').value.trim();
    if (!val) return;
    await req('libraryStoreInstall', { input: val });
    $('extStoreInput').value = '';
    showToast('已从商店安装扩展');
    void renderExtensions();
  });
  $('extensionsList').addEventListener('click', async e => {
    const allBtn = e.target.closest('[data-ext-all]');
    if (allBtn) {
      const ids = localChromeProfiles().map(p => p.id);
      await req('libraryBatchAssign', { extensionIds: [allBtn.dataset.extAll], profileIds: ids });
      showToast(`已批量分配并热装至 ${ids.length} 个本机 Chrome Profile`);
      return void renderExtensions();
    }
    const delBtn = e.target.closest('[data-ext-del]');
    if (delBtn) {
      await req('libraryRemoveExtension', { id: delBtn.dataset.extDel });
      showToast('已全局卸载扩展');
      return void renderExtensions();
    }
  });

  // Password CSV handlers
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
    showToast(`已生成 ${r.exportedCount} 条精简 CSV 并打开 Chrome 密码导入页，导入后请点「立即擦除」`);
  });
  $('csvWipeBtn').addEventListener('click', async () => {
    if (!state.csvSession) return;
    const r = await req('passwordCsvDispose', { sessionId: state.csvSession.sessionId });
    state.csvSession = null;
    state.csvSelectedDomains.clear();
    renderCsvSites();
    showToast(`已零字节覆写擦除 ${r.wiped} 个临时 CSV 文件`);
  });

  // Jobs & Macros handlers
  $('cleanupJobsBtn').addEventListener('click', async () => {
    const r = await req('cleanup', { includeResults: false });
    showToast(`已清理 ${r.temporary} 个临时文件`);
  });
  $('jobsList').addEventListener('click', async e => {
    const stopBtn = e.target.closest('[data-job-stop]');
    if (stopBtn) {
      await req('stopJob', { jobId: stopBtn.dataset.jobStop });
      showToast('已请求停止任务');
    }
  });
  $('macroStartBtn').addEventListener('click', async () => {
    const winId = $('macroWindowSelect').value;
    if (!winId) return showToast('请先选择一个运行中的窗口', true);
    await req('macroStart', { windowId: winId });
    showToast('已开始录制该窗口操作（自动跳过密码框）');
    void renderMacros();
  });
  $('macroStopBtn').addEventListener('click', async () => {
    const name = window.prompt('为录制的宏起个名字：', `运营宏 ${new Date().toLocaleTimeString()}`);
    await req('macroStop', { name: name || undefined });
    showToast('宏已保存并卸载全部录制钩子');
    void renderMacros();
  });
  $('macrosList').addEventListener('click', async e => {
    const playBtn = e.target.closest('[data-macro-play]');
    if (playBtn) {
      const winId = $('macroWindowSelect').value;
      if (!winId) return showToast('请先选择一个运行中的目标窗口', true);
      const r = await req('macroReplay', { id: playBtn.dataset.macroPlay, windowId: winId });
      showToast(r.ok ? `宏回放成功（完成 ${r.completed}/${r.total} 步）` : `宏在第 ${r.completed + 1} 步中止：${r.error}`, !r.ok);
    }
    const delBtn = e.target.closest('[data-macro-del]');
    if (delBtn) {
      await req('macroDelete', { id: delBtn.dataset.macroDel });
      showToast('已删除宏');
      void renderMacros();
    }
  });

  // Settings & Logs handlers
  $('chooseChromeBtn').addEventListener('click', async () => {
    const r = await req('chooseChromeExecutable');
    if (r) showToast('已更新自定义 Chrome 路径');
  });
  $('saveSettingsBtn').addEventListener('click', async () => {
    await req('settingsSave', {
      customChromePath: $('chromePathInput').value.trim(),
      defaultLaunchMode: $('defaultLaunchModeSelect').value,
      copilotOverlay: $('copilotOverlayCheck').checked,
    });
    showToast('设置已保存');
  });
  $('exportConfigBtn').addEventListener('click', async () => {
    const r = await req('exportConfig');
    if (r?.saved) showToast(`已导出 ${r.profileCount} 个 Profile 非敏感配置`);
  });
  $('importConfigBtn').addEventListener('click', async () => {
    const r = await req('importConfig');
    if (r) showToast(`已导入 ${r.importedProfiles} 个 Profile 配置`);
  });
  $('copyMcpPromptBtn').addEventListener('click', async () => {
    await req('copyAgentConnection', { format: 'setup' });
    showToast('已复制一键接入提示词');
  });
  $('copyMcpJsonBtn').addEventListener('click', async () => {
    await req('copyAgentConnection', { format: 'json' });
    showToast('已复制 MCP JSON 配置');
  });
  $('openGuideBtn').addEventListener('click', () => void req('openAgentGuide'));
  $('refreshLogsBtn').addEventListener('click', () => void loadLogs());
  $('openLogsFolderBtn').addEventListener('click', () => void req('activityLogFolder'));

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
    } else if (topic === 'error') {
      showToast(data, true);
    }
  });

  // Bootstrap
  (async () => {
    try {
      const [initState, agents] = await Promise.all([api.request('init'), api.request('agentConnections')]);
      state.data = initState;
      state.agents = Array.isArray(agents) ? agents : [];
      renderAll();
      renderAgents();
    } catch (error) {
      showToast(error?.message || '初始化失败', true);
    }
  })();
})();
