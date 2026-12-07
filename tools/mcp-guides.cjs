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
  '3. Multiple public pages: browser_crawl. Start with http. Use browser render when JavaScript is needed.',
  '   Both crawl renderers use a separate session without the selected Profile’s login.',
  '   Give the crawl a recognizable purpose.',
  '   Default strategy auto starts fast and permits a single compatibility retry for a Chromium readiness failure associated with filtered media. Use fast only when requested or cautious for ordinary resource loading and lower concurrency.',
  '   An interactive verification in the Chromium crawler is shown to the user in its original window. Wait for the user; no collection input is sent there.',
  '   Follow the job with browser_wait_job and read its results with browser_crawl_rows.',
];
const scripted = [
  '4. Custom multi-step offline work: browser_submit_job, only when extract, feed and crawl cannot do the job.',
  '   Read taskmaster://docs/job-contract and check browser_script_versions before creating a script.',
  '   Wait with browser_wait_job and read the returned JSON with browser_job_result.',
  '   A failed job can return diagnostic.id for its recent steps. For a script’s optional failure image, set diagnostics:true on browser_submit_job and request the image separately.',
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

const jobTemplate = `export async function run({ observe, checkpoint, progress, recovered }) {
  if (recovered?.rows) return recovered.rows;
  const page = await observe({ limit: 10 });
  const rows = page.elements.map(({ role, name }) => ({ role, name }));
  await checkpoint({ rows });
  await progress({ collected: rows.length });
  return rows;
}`;

const contract = [
  '# Custom MJS jobs',
  '',
  'Use only when the task needs custom offline browser steps. Use extract, feed or crawl for ordinary collection.',
  'First select 批量采集 in the window’s Profile. Submit the absolute local path to a regular UTF-8 .mjs file, up to 256 KiB.',
  'The module must have a named run export. Prefer export async function run(api). Avoid imports and module-level work.',
  'The argument contains observe(options), act(action), extract(options), wait(options), feed(options), checkpoint(value), progress(value), and recovered.',
  'observe returns the window snapshot. act accepts one browser action, such as {type:"click",ref,revision}.',
  'Use extract({selector,fields,limit,offset}) to read repeated DOM rows, including signed-in pages in the original Profile. Its options and rows/count/next match browser_extract.',
  'Use wait({condition:{selector:"#table",state:"visible"},timeoutMs:5000}) before reading delayed content. Check verified before continuing.',
  'For JSON already requested by the current page, feed({mode:"start",prefix:"/api/rows"}) starts a bounded same-origin stream. Trigger the page action, then use feed({mode:"read",after,limit:5,maxBytes:8192}) and continue from next. The returned start.next is the first after value.',
  'An MJS feed starts on the job’s current page, does not issue requests, excludes authentication paths and hides secret fields. Use feed({mode:"stop"}) to release it. The job also releases it on exit.',
  'Await every action and use returned evidence. Keep URLs and actions within the task scope.',
  'recovered is null for a new job and contains the latest JSON checkpoint when resuming.',
  'Save the next cursor and enough state to skip work already completed. Await checkpoint before proceeding.',
  'progress records compact JSON counters. The return value becomes the job’s JSON result. Each value is limited to 512 KiB.',
  'The script has no Node/file access, Playwright page or context, output folder, direct network access or package imports.',
  '',
  '## Minimal script',
  '```js',
  jobTemplate,
  '```',
  '',
  '## Submission project',
  '```json',
  JSON.stringify({
    background: true,
    customLogic: true,
    purpose: 'Audit the controls on the current report page',
    range: 'The currently open report page in this Profile',
    stop: 'Finish after one observation, up to 10 controls',
    output: 'Return a JSON array of role and name pairs',
    recovery: 'Reuse rows in the saved checkpoint instead of observing again',
    maxDurationMs: 60000,
  }, null, 2),
  '```',
  '',
  '## Results',
  'Use browser_wait_job with jobId to wait up to 30 seconds for a terminal state.',
  'A completed job has resultFile and can be read from any client using browser_job_result. Pass next as offset until done.',
  'browser_jobs reports status, progress, hasCheckpoint, error, timestamps and resultFile when available.',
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
