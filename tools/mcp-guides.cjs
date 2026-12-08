'use strict';

const start = [
  'Get a window ID from browser_list. Filter by profile and use offset to read past the first 20 windows.',
  'Use browser_profiles to choose a Profile, or pass profile + detail:true to read full Profile metadata (platform, url, proxy, flags, notes, and bound credentials).',
  'For sign-in, re-login, 2FA/TOTP, or remembering passwords across both Chrome and BitBrowser, use browser_credentials (action: list|get|save|delete|fill|totp). Prefer action:"fill" to inject credentials (including Shadow DOM login forms and live 6-digit TOTP codes) directly without printing passwords.',
  'When browser_open, navigate, or observe returns a siteSkill object ({ domain, uri, summary }) for a site you have not read yet in this task, immediately call resources/read on siteSkill.uri once and follow its site-specific playbook (applies equally to Chrome and BitBrowser).',
  'For a temporary task, choose a unique taskId and pass it to every browser_open for that task. Reuse the tab IDs returned for this task.',
  'A persistent Profile can belong to one MCP connection at a time. If profile_busy names another Agent, keep the requested login isolated and report the idle alternatives. Switch only when the user has authorized the alternative Profile.',
  'For a task without an existing login, browser_open with ephemeral:true and taskId uses one in-memory Profile shared by that task’s ephemeral tabs. Omit profile and newProfile. Finish releases the temporary Profile after the tabs close.',
  'TaskMaster Desktop has a durable local task ledger. Call browser_jobs with recoverableOnly:true when the user asks what can be continued, or without the filter when reviewing tasks they might cancel. Start with a small limit.',
  'Before giving your final answer, call browser_finish_task with this task’s taskId. Use an empty argument object only for tabs you opened without a taskId.',
];
const realtime = [
  'For real-time control, use browser_find with the task or target and surrounding row, then browser_act once.',
  'Read the action receipt before deciding the next step. Use a new revision after navigation or a stale-ref error.',
  'For two to five known edits on one form, browser_batch accepts a fresh name/role match for each fill, selectOption or setChecked. Inspect its completed progress and blocker before continuing. Submit and navigate through separate browser_act calls.',
  'When an action opens a tab, continue from openedWindow.id and inspect its landing page. Use waitFor.openedWindow:true for a delayed popup. Keep the same taskId when working from an existing user tab.',
  'On failure, browser_diagnostic can read recent action summaries using diagnostic.id. To allow a small local screenshot on an eligible non-sensitive page, add diagnostics:true to the action and request the image when reading the diagnostic.',
  'For page troubleshooting, start browser_page_errors before the action, read with after set to next, then stop. Reloading the same URL clears old rows and keeps the stream active. Navigating away ends it. Only HTTP status and console categories with opaque source IDs are returned.',
  'A native JS dialog returns native_dialog with the message in blocker. Observe again before the next action.',
  'For a comment or post, open the editor, wait for that editable control, fill it, then check the rendered text and the submit control. An authorized publish is a separate click. Confirm the new content and its permalink or explicit success result before retrying.',
  'For a native file input (fileInput:true), use browser_act upload with its ref, current revision, and absolute local files. When a requested download completes, read download.path and download.bytes from the receipt.',
  'When observation marks a label or drop zone fileChooser:true, use uploadChooser with a current ref, revision and absolute files. Keep form submission as a separate action.',
  'When semantics do not identify a target, use browser_capture. For clickAt, hoverAt or drag, pass its captureId and pixel coordinates relative to that JPEG. Drag uses a start point and a to point. Use waitFor to verify a visible result.',
  'Use browser_set_viewport with width and height together to try a narrow layout, or reset:true to restore window size. requested echoes the override and viewport reports the usable area. Observe again after resizing. Take a separate viewport capture for pointer actions after a full-page overview.',
  'With the focusId from clickAt, dblclick, or observe with focus:true, use type to insert text at the caret. pasteImage sends one explicit local image to that editor’s paste handler. Use waitFor to verify it appears.',
  'Use wheelAt with captureId, point and a nonzero deltaY or deltaX to scroll at the image point. For a virtual surface with no DOM scroll offsets, use waitFor to verify the content change.',
  '1. Visible rows or fields in the current, possibly signed-in tab: browser_extract.',
  '   Continue with offset equal to next, keeping the selector, fields, frame and page unchanged.',
];
const onPageFeed = '2. JSON the current site already requests: browser_feed start on a same-origin path, then trigger the page, read and stop.';
const crawl = [
  '3. High-speed batch collection (Chrome & BitBrowser):',
  '   - browser_crawl (requires manual 批量采集 mode): public http/browser crawl OR authenticated:true browser crawl inside the owning Chrome/BitBrowser Profile (keeps real cookies, proxy & fingerprint). Supports resourcePolicy:"turbo" (blocks images/fonts/media/trackers + domcontentloaded early trigger), extractMode:"article"|"table"|"rows", scrollSteps, linkSelector/urlPattern, and feedPrefix.',
  '   - browser_fanout: parallel extraction via warm tab reuse — pass id+urls (up to 50 sync / 2000 background), profiles+url, group+url, or per-profile targets:[{profile,url}]. Use background:true for large resumable NDJSON jobs.',
  '   - Follow jobs with browser_wait_job, read pages or export directly to Excel CSV / JSONL with browser_crawl_rows(exportFormat:"csv"|"jsonl"), and retry ONLY failed items with browser_resume_job(retryFailed:true).',
];
const scripted = [
  '4. Standardized custom .mjs driver: browser_submit_job (requires manual 批量采集 mode), when multi-step clicks/pagination/custom logic are needed.',
  '   Read taskmaster://docs/job-contract first — follow the standard 5-step driver structure (setResourceBlocking -> restore checkpoint -> loop goto/scroll/act/extract/feed -> emit/emitBatch + checkpoint + step -> return summary).',
  '   Use api.emit(row) / api.emitBatch(rows) for streaming NDJSON output (up to 128 MiB, no 512 KiB return limit) and read/export with browser_crawl_rows.',
];
const collection = [
  'Before a background job, request 批量采集 on the chosen Profile with browser_request_collection.',
  'Pass the returned after cursor to browser_wait_collection and continue when ready.',
  'When the user asks to continue or cancel, use the ledger. If multiple tasks could match, present purpose, Profile name and progress and ask which task to continue or cancel. A single clear match can be resumed by jobId in the original Profile after restart, without a mode switch.',
  'browser_stop_job pauses at its checkpoint. Use browser_cancel_job only when the user confirms that specific task. Cancellation keeps saved results and prevents further resume.',
];
const finish = [
  'For human verification, pause input with browser_request_verification and wait with browser_wait_handoff. The app can hand back automatically once the original tab has recovered. On expired:true stop polling and wait for the user to confirm completion in chat, then call browser_resume_verification with userConfirmed:true. A resumedJobId means the job already resumed.',
  'Finish closes this connection’s temporary tabs for the task. For skipped tabs, beforeunload means the page asked to stay. close_busy means another operation is running. close_timeout means Chromium did not confirm closure in time. Refresh the tab list before retrying.',
  'Use browser_close with an exact ID for an individual finished tab. Idle time and a new chat do not finish a task.',
];

const tplPagination = `// 模板 1：分页列表高速采集（极速省流 + 流式落盘 + 断点续采）
export async function run(api) {
  await api.setResourceBlocking('turbo'); // 屏蔽图片/字体/音视频/统计脚本，速度提升 3-8 倍
  let page = api.recovered?.page ?? 1;
  let total = api.recovered?.total ?? 0;
  const maxPages = 20;

  while (page <= maxPages) {
    await api.step(\`采集第 \${page} 页\`);
    await api.goto(\`https://example.com/list?page=\${page}\`, {
      waitUntil: 'domcontentloaded',
      readySelector: '.item-card',
    });

    const res = await api.extract({
      selector: '.item-card',
      fields: {
        title: { type: 'text', selector: '.title' },
        price: { type: 'number', selector: '.price' },
        link:  { type: 'link', selector: 'a' },
      },
      limit: 100,
    });
    if (!res.rows.length) break;

    await api.emitBatch(res.rows); // 流式追加写盘（最高 128 MB，无 512 KB 限制）
    total += res.rows.length;
    page += 1;
    await api.checkpoint({ page, total }); // 每页落盘断点，暂停或重启后无缝续采
    await api.progress({ done: page - 1, total: maxPages, emittedRows: total });
  }
  return { pagesDone: page - 1, totalRows: total }; // 返回精简摘要即可
}`;

const tplInfiniteScroll = `// 模板 2：无限滚动列表采集（自动滚屏 + 去重 + 流式写入）
export async function run(api) {
  await api.setResourceBlocking('turbo');
  const seen = new Set(api.recovered?.seen || []);
  let round = api.recovered?.round ?? 0;

  while (round < 15) {
    round += 1;
    await api.step(\`滚动采集第 \${round} 批\`);
    const res = await api.extract({
      selector: '[data-item-id]',
      fields: {
        id:    { type: 'attribute', attribute: 'data-item-id' },
        title: { type: 'text', selector: 'h3' },
        url:   { type: 'link', selector: 'a' },
      },
      limit: 200,
    });
    const fresh = res.rows.filter(r => r.id && !seen.has(r.id));
    if (fresh.length) {
      fresh.forEach(r => seen.add(r.id));
      await api.emitBatch(fresh);
    }
    await api.checkpoint({ round, seen: [...seen].slice(-2000) });
    await api.progress({ done: round, total: 15, emittedRows: seen.size });

    const sc = await api.scroll({ steps: 2, delayMs: 250 });
    if (!sc.scrolled && !fresh.length) break;
  }
  return { rounds: round, totalUnique: seen.size };
}`;

const tplApiFeed = `// 模板 3：XHR / GraphQL 接口直采（零 DOM 噪音 + 精准字段投影）
export async function run(api) {
  await api.setResourceBlocking('turbo');
  const started = await api.feed({
    mode: 'start',
    prefix: '/api/v1/items',
    allowSubdomains: true,
    pick: ['data.items[].id', 'data.items[].name', 'data.items[].amount'],
  });
  let cursor = started.next;
  let total = api.recovered?.total ?? 0;

  try {
    for (let page = (api.recovered?.page ?? 1); page <= 10; page += 1) {
      await api.step(\`触发第 \${page} 页接口\`);
      await api.goto(\`https://example.com/dashboard?page=\${page}\`, { waitUntil: 'domcontentloaded' });
      await api.sleep(400);
      const batch = await api.feed({ mode: 'read', after: cursor, limit: 20, maxBytes: 131072 });
      cursor = batch.next;
      if (batch.rows.length) {
        await api.emitBatch(batch.rows.map(r => r.data));
        total += batch.rows.length;
      }
      await api.checkpoint({ page: page + 1, total });
      await api.progress({ done: page, total: 10, emittedRows: total });
    }
  } finally {
    await api.feed({ mode: 'stop' });
  }
  return { totalCaptured: total };
}`;

const contract = [
  '# TaskMaster Desktop — 标准 MJS 采集驱动编写规范',
  '',
  '本规范面向所有 AI Agent：结构固定、动作清晰、接口统一，按下方 6 条规则 + 3 个极简模板即可一次写出高速、可断点续采的采集驱动（原生 Chrome 与比特浏览器完全通用）。',
  '',
  '## 一、6 条铁律（必须遵守）',
  '1. **前提**：先由用户在桌面端将目标 Profile 切换为「批量采集」模式；提交本机 UTF-8 `.mjs` 文件绝对路径（≤ 256 KiB）。',
  '2. **纯沙箱零导入**：必须命名导出 `export async function run(api)`；**禁止**任何 `import`、`require()`、Node `fs`/`fetch` 或外部包。',
  '3. **首行开极速**：优先在脚本开头调用 `await api.setResourceBlocking("turbo")`，省去图片/字体/音视频/统计脚本加载（任务结束自动恢复）。',
  '4. **数据流式写盘**：不要把几百条数据堆在数组里最后 `return`（`return` 上限 512 KiB）；每批数据直接调用 `await api.emit(row)` 或 `await api.emitBatch(rows)` 写入 `rows.ndjson`（上限 128 MiB），`return` 只返回精简统计摘要。',
  '5. **每轮留痕 + 断点**：每轮循环调用 `await api.step("说明")` 更新界面实时状态，调用 `await api.checkpoint({ ... })` 保存续采游标，重启/暂停后直接从 `api.recovered` 恢复。',
  '6. **所有动作必须 `await`**：切勿用裸 `setTimeout`，延时请用可随时响应暂停的 `await api.sleep(ms)`。',
  '',
  '## 二、标准驱动接口速查（`run(api)`）',
  '| 方法 | 用途 | 关键参数与返回值 |',
  '| --- | --- | --- |',
  '| `api.setResourceBlocking(policy)` | 资源省流开关 | `"turbo"`（极速省图/字体/视频/埋点）\| `"media"` \| `"none"` |',
  '| `api.goto(url, opts?)` | 快速跳转并等就绪 | `{ waitUntil?: "domcontentloaded"\|"load", readySelector?, timeoutMs? }` → `{ ok, ready, url, title, elapsedMs }` |',
  '| `api.scroll(opts?)` | 智能滚屏（见底早停） | `{ steps?: 1..20, delayMs?: 80..2000 }` → `{ scrolled }` |',
  '| `api.sleep(ms)` | 可中断安全等待 | `10..30000` 毫秒（点停止立即唤醒） |',
  '| `api.extract(opts)` | 穿透 Shadow DOM 抽取 | `{ mode?: "article"\|"table", selector?, fields?, limit?, offset? }` → `{ rows, count, next }` / `{ markdown }` / `{ tables }` |',
  '| `api.feed(opts)` | 拦截同站 JSON/GraphQL | `{ mode: "start"\|"read"\|"stop", prefix, allowSubdomains?, pick?, graphqlOperation?, after?, limit? }` |',
  '| `api.observe(opts?)` | 读取页面语义快照 | 同 `browser_observe` |',
  '| `api.act(action)` | 执行点击/填表/按键 | 同 `browser_act`（禁止 `pasteImage`） |',
  '| `api.wait(opts)` | 等待文本/选择器/消失 | `{ condition, timeoutMs }` → `{ verified }` |',
  '| `api.emit(row)` / `api.emitBatch(rows)` | 流式追加写入 NDJSON | 单条 ≤ 128 KB，总计 ≤ 128 MB，可直接导出 Excel CSV |',
  '| `api.step(label, detail?)` | 上报当前清晰步骤 | 实时显示在桌面端「执行动作」与任务进度条 |',
  '| `api.checkpoint(state)` | 持久化断点 | 可 JSON 序列化对象（≤ 256 KB），续跑时出现在 `api.recovered` |',
  '| `api.progress(counters)` | 上报进度数字 | 如 `{ done, total, emittedRows }` |',
  '| `api.recovered` | 断点数据（只读） | 首次运行为 `null`，断点续采时为上次 `checkpoint` 内容 |',
  '',
  '## 三、3 个开箱即用标准模板',
  '',
  '```js',
  tplPagination,
  '```',
  '',
  '```js',
  tplInfiniteScroll,
  '```',
  '',
  '```js',
  tplApiFeed,
  '```',
  '',
  '## 四、提交参数（`project`）与结果读取/导出',
  '```json',
  JSON.stringify({
    background: true,
    customLogic: true,
    purpose: '分页采集列表数据',
    range: '仅采集当前站点列表前 20 页',
    stop: '到达第 20 页或列表为空时停止',
    output: '通过 api.emitBatch 流式输出 { title, price, link }',
    recovery: '通过 checkpoint({ page, total }) 记录下一页页码续采',
    maxDurationMs: 600000,
  }, null, 2),
  '```',
  '- 等待结束：`browser_wait_job({ jobId })`',
  '- 分页采样流式行：`browser_crawl_rows({ jobId, after: 0, limit: 20 })`',
  '- 一键导出 Excel CSV / JSONL：`browser_crawl_rows({ jobId, exportFormat: "csv" })`',
  '- 读取 `return` 摘要：`browser_job_result({ jobId })`',
].join('\n');

function mcpGuides(toolset) {
  const instructions = start.concat(toolset === 'crawl' ? [] : realtime, onPageFeed,
    toolset === 'interactive' ? [] : crawl, toolset === 'full' ? scripted : [],
    toolset === 'interactive' ? [] : collection, finish).join('\n');
  const resources = new Map([
    ['taskmaster://docs/routing', { name: 'TaskMaster Desktop workflow routing', text: instructions }],
    ...(toolset === 'full' ? [['taskmaster://docs/job-contract', { name: 'MJS job contract and runnable template', text: contract }]] : []),
  ]);
  return { instructions, resources };
}

module.exports = { mcpGuides };
