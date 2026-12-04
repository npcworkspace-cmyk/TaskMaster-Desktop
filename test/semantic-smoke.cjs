'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { performance } = require('node:perf_hooks');
const { app, BrowserWindow } = require('electron');
const { BrowserEngine } = require('../src/browser.cjs');

if (process.env.TASKMASTER_DATA_DIR) app.setPath('userData', process.env.TASKMASTER_DATA_DIR);
app.commandLine.appendSwitch('site-per-process');
app.commandLine.appendSwitch('no-proxy-server');

const styles = '<style>body{margin:16px;font:16px sans-serif}section{margin-bottom:16px}td,th{padding:7px}button{min-width:100px;min-height:30px}iframe{width:420px;height:180px;border:1px solid #ccc}</style>';

function reportSection(label, id) {
  return `<section aria-label="${label}">
    <h2>${label}</h2>
    <form aria-label="Daily approvals">
      <table><tbody><tr>
        <th scope="row">Cycle 12</th><td>Pending review</td>
        <td><button type="button" data-target="${id}" aria-describedby="${id}-detail">Approve</button></td>
      </tr></tbody></table>
      <span id="${id}-detail" hidden>Approve the cycle after review</span>
      <p id="${id}-receipt" role="status">Awaiting approval</p>
    </form>
  </section>`;
}

function handleRequest(request, response, server) {
  response.setHeader('content-type', 'text/html; charset=utf-8');
  if (request.url === '/slot-select') {
    response.end(`<!doctype html><title>Slotted options</title>${styles}
      <fixture-select>
        <fixture-option slot="options" role="option" aria-selected="false">Option 1</fixture-option>
        <fixture-option slot="options" role="option" aria-selected="false" closed>Option 2</fixture-option>
      </fixture-select>
      <button id="cover" style="position:fixed;z-index:5" hidden>Independent overlay</button>
      <p id="selection" role="status">No selection</p>
      <script>
        customElements.define('fixture-select', class extends HTMLElement {
          connectedCallback() {
            this.attachShadow({ mode: 'open' }).innerHTML = '<div role="listbox" aria-label="Examples"><slot name="options"></slot></div>';
          }
        });
        customElements.define('fixture-option', class extends HTMLElement {
          connectedCallback() {
            this.style.cssText = 'display:block;width:300px';
            this.attachShadow({ mode: this.hasAttribute('closed') ? 'closed' : 'open' }).innerHTML =
              '<span style="display:flex;height:45px;align-items:center"><slot></slot></span>';
            this.addEventListener('click', event => {
              this.setAttribute('aria-selected', 'true');
              document.getElementById('selection').textContent =
                this.textContent.trim() + (event.isTrusted ? ' selected by trusted pointer' : ' synthetic selection');
            });
          }
        });
        document.getElementById('cover').addEventListener('click', () => { document.body.dataset.overlayClicked = 'true'; });
      </script>`);
    return;
  }
  if (request.url === '/renaming-checkbox') {
    response.end(`<!doctype html><title>Renaming checkbox</title>${styles}
      <div role="grid" aria-label="Example records">
        <div role="row" aria-label="Jon Snow"><div role="gridcell"><input type="checkbox" aria-label="Select row"></div>
          <div role="gridcell">Jon Snow</div></div>
        <div role="row" aria-label="Arya Stark"><div role="gridcell"><input type="checkbox" aria-label="Select row"></div>
          <div role="gridcell">Arya Stark</div></div>
      </div>
      <script>
        document.querySelector('[aria-label="Jon Snow"] input').addEventListener('change', event => {
          const input = event.currentTarget;
          input.setAttribute('aria-label', input.checked ? 'Unselect row' : 'Select row');
        });
        document.querySelector('[aria-label="Arya Stark"] input').addEventListener('change', event => {
          const input = event.currentTarget;
          input.replaceWith(input.cloneNode(true));
        });
      </script>`);
    return;
  }
  if (request.url === '/feed') {
    response.end(`<!doctype html><title>Engineering discussions</title>${styles}
      <div role="feed" aria-label="Engineering feed">
        <article aria-label="Post"><header><a href="/author-one">Author one</a>
          <h2 id="first-discussion"><a href="/first-discussion">Planning a reliable backup</a></h2></header>
          <p>This full post body is irrelevant to the vote button.</p>
          <article><h3>Nested recommendation</h3><button>See suggestion</button></article>
          <feed-controls data-post="first"></feed-controls><p id="first-receipt" role="status">Not voted</p>
        </article>
        <article><header><a href="/author-two">Author two</a>
          <h2 id="second-discussion"><a href="/second-discussion">REST API migration</a></h2></header>
          <h3>Background notes</h3><feed-controls data-post="second"></feed-controls>
          <p id="second-receipt" role="status">Not voted</p>
        </article>
        <article aria-labelledby="named-discussion"><p id="named-discussion">Named discussion</p><h3>Named article notes</h3>
          <button>Upvote</button><button>Open user</button></article>
      </div>
      <ul><li><a href="/linked-discussion">Linked discussion</a><button>Upvote</button><button>Open user</button></li></ul>
      <button id="outside-feed">Open user</button>
      <script>
        customElements.define('feed-controls', class extends HTMLElement {
          connectedCallback() {
            if (this.initialized) return;
            this.initialized = true;
            const root = this.attachShadow({ mode: 'closed' });
            for (const label of ['Upvote', 'Open user']) {
              const button = document.createElement('button');
              button.textContent = label;
              button.addEventListener('click', event => {
                const receipt = document.getElementById(this.dataset.post + '-receipt');
                receipt.dataset.clicks = String(Number(receipt.dataset.clicks || 0) + 1);
                receipt.dataset.trust = event.isTrusted ? 'trusted' : 'synthetic';
                const result = label === 'Upvote' ? 'Vote recorded for ' : 'User opened for ';
                receipt.textContent = result + this.dataset.post + ' (' + receipt.dataset.clicks + ')';
              });
              root.append(button);
            }
          }
        });
      </script>`);
    return;
  }
  if (request.url === '/checklist') {
    response.end(`<!doctype html><title>Checklist</title>${styles}
      <ul>
        <li><div><input id="first-check" type="checkbox" aria-label="Toggle Todo"><label id="first-caption">Buy <span>oat milk</span></label></div></li>
        <li><div><input id="target-check" type="checkbox" aria-label="Toggle Todo"><label for="target-check"><strong>Check</strong> invoices</label><button aria-label="Delete Todo"></button></div></li>
        <li><div><input id="last-check" type="checkbox" aria-label="Toggle Todo"><label>Review estimates</label><label hidden>Private note</label></div></li>
      </ul>`);
    return;
  }
  if (request.url === '/frame') {
    response.end(`<!doctype html><title>Identical validation frame</title>${styles}
      <form aria-label="Cycle checks">
      <table><tbody><tr>
        <th scope="row">Cycle 12</th><td>Pending review</td>
        <td><button type="button" id="validate" aria-describedby="frame-detail">Validate</button></td>
      </tr></tbody></table>
      <span id="frame-detail" hidden>Validate the cycle after review</span>
      <p id="frame-receipt" role="status">Awaiting validation</p>
      </form>
      <script>
        document.querySelector('#validate').addEventListener('click', event => {
          const receipt = document.querySelector('#frame-receipt');
          receipt.dataset.clicks = String(Number(receipt.dataset.clicks || 0) + 1);
          receipt.dataset.trust = event.isTrusted ? 'trusted' : 'synthetic';
          receipt.textContent = event.isTrusted ? 'Trusted workspace validation' : 'Synthetic workspace validation';
        });
      </script>`);
    return;
  }
  if (request.url === '/frames') {
    const child = `http://localhost:${server.address().port}/frame`;
    response.end(`<!doctype html><title>Identical workspaces</title>${styles}
      <h1>Workspace validation</h1>
      <iframe name="Audit Workspace" title="Cycle validation" src="${child}"></iframe>
      <iframe name="Settlement Workspace" title="Cycle validation" src="${child}"></iframe>`);
    return;
  }
  response.end(`<!doctype html><title>Cycle approval</title>${styles}
    <h1>Cycle approval</h1>
    ${reportSection('Archive accounts', 'archive')}
    ${reportSection('Treasury accounts', 'treasury')}
    <button type="button" data-target="hidden" hidden>Approve</button>
    <p id="hidden-receipt" role="status">Awaiting approval</p>
    <script>
      for (const button of document.querySelectorAll('button[data-target]')) {
        button.addEventListener('click', event => {
          const target = button.dataset.target;
          const receipt = document.getElementById(target + '-receipt');
          receipt.dataset.clicks = String(Number(receipt.dataset.clicks || 0) + 1);
          receipt.dataset.trust = event.isTrusted ? 'trusted' : 'synthetic';
          receipt.textContent = (event.isTrusted ? 'Trusted ' : 'Synthetic ') + target + ' approval';
        });
      }
    </script>`);
}

function containsContext(entry, text) {
  return Array.isArray(entry?.contextPath) && entry.contextPath.some(value =>
    String(typeof value === 'string' ? value : value?.name).toLowerCase().includes(text.toLowerCase()));
}

function matchedEvidence(entry, source) {
  assert.ok(Array.isArray(entry.matchedOn) && entry.matchedOn.includes('name')
    && entry.matchedOn.includes(source), JSON.stringify(entry));
}

function span(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2));
  return { p50: percentile(0.50), p95: percentile(0.95) };
}

async function measureFind(browser, specification, validate, samples = 20) {
  const elapsed = [];
  const internal = [];
  const bytes = [];
  const candidates = [];
  for (let sample = 0; sample < samples; sample += 1) {
    const start = performance.now();
    const result = await browser.find(specification);
    elapsed.push(performance.now() - start);
    assert.ok(Number.isFinite(result.elapsedMs), JSON.stringify(result));
    internal.push(result.elapsedMs);
    bytes.push(Buffer.byteLength(JSON.stringify(result)));
    candidates.push(result.matching);
    validate(result);
  }
  return { samples, elapsedMs: span(elapsed), engineMs: span(internal), bytes: span(bytes), matching: span(candidates) };
}

function sameLabel(result) {
  assert.equal(result.matching, 2, JSON.stringify(result));
  assert.equal(result.elements.length, 1);
  assert.equal(result.ambiguous, true, JSON.stringify(result));
}

function qualified(result) {
  assert.equal(result.elements.length, 1, JSON.stringify(result));
  assert.notEqual(result.ambiguous, true, JSON.stringify(result));
  return result.elements[0];
}

const receiptFields = {
  clicks: { type: 'attribute', attribute: 'data-clicks' },
  trust: { type: 'attribute', attribute: 'data-trust' },
};

async function acceptance() {
  const server = createServer((request, response) => handleRequest(request, response, server));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const view = new BrowserWindow({ show: false, width: 980, height: 720, webPreferences: {
    offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  const page = view.webContents;
  const browser = new BrowserEngine({ view: { webContents: page, getVisible: () => true }, id: 'semantic-stock' });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.loadURL(`${base}/main`);
    let snapshot = await browser.observe({ scope: 'all' });
    assert.equal(snapshot.source, 'chromium-standard');
    const approvals = snapshot.elements.filter(item => item.role === 'button' && item.name === 'Approve');
    assert.equal(approvals.length, 2, JSON.stringify(snapshot));
    const [archive, treasury] = approvals;
    assert.ok(containsContext(archive, 'Archive accounts') && containsContext(treasury, 'Treasury accounts'),
      JSON.stringify(approvals));
    assert.ok(containsContext(archive, 'Daily approvals') && containsContext(treasury, 'Daily approvals'), JSON.stringify(approvals));
    assert.equal(archive.context, treasury.context);
    assert.match(archive.context, /Cycle 12/);
    assert.equal(containsContext(treasury, treasury.context), false);
    assert.equal(treasury.description, 'Approve the cycle after review', JSON.stringify(treasury));
    const genericApproval = { query: 'Approve', role: 'button', scope: 'all', limit: 1 };
    const scopedApproval = { ...genericApproval, query: 'Treasury accounts Approve' };
    sameLabel(await browser.find(genericApproval));
    const descriptionOnly = await browser.find({ ...genericApproval, query: 'after' });
    sameLabel(descriptionOnly);
    assert.deepEqual(descriptionOnly.elements[0].matchedOn, ['description']);
    const approval = await browser.find(scopedApproval);
    assert.equal(qualified(approval).ref, treasury.ref, JSON.stringify(approval));
    matchedEvidence(approval.elements[0], 'context');
    const accepted = await browser.act({ type: 'click', ref: approval.elements[0].ref, revision: approval.revision,
      waitFor: { text: 'Trusted treasury approval', timeoutMs: 1000 } });
    assert.equal(accepted.verified, true, JSON.stringify(accepted));
    const approvalReceipts = await browser.extract({ selector: '#archive-receipt,#treasury-receipt,#hidden-receipt', fields: receiptFields });
    assert.deepEqual(approvalReceipts.rows, [
      { clicks: null, trust: null }, { clicks: '1', trust: 'trusted' }, { clicks: null, trust: null },
    ]);
    const approvalStats = await measureFind(browser, scopedApproval, result => {
      assert.equal(qualified(result).ref, treasury.ref);
      matchedEvidence(result.elements[0], 'context');
    });
    const ambiguousApprovalStats = await measureFind(browser, genericApproval, sameLabel);

    await page.loadURL(`${base}/frames`);
    snapshot = await browser.observe({ scope: 'all' });
    const frames = snapshot.frames?.filter(frame => frame.crossProcess) || [];
    const audit = frames.find(frame => frame.name === 'Audit Workspace');
    const settlement = frames.find(frame => frame.name === 'Settlement Workspace');
    assert.ok(audit && settlement && audit.frameId !== settlement.frameId, JSON.stringify(snapshot.frames));
    assert.equal(audit.origin, `http://localhost:${server.address().port}`);
    assert.equal(audit.origin, settlement.origin);
    const validators = snapshot.elements.filter(item => item.role === 'button' && item.name === 'Validate');
    assert.equal(validators.length, 2, JSON.stringify(validators));
    assert.equal(validators[0].context, validators[1].context);
    assert.equal(validators[0].description, validators[1].description);
    const settlementControl = validators.find(item => item.frameId === settlement.frameId);
    assert.ok(settlementControl, JSON.stringify(validators));

    const genericFrame = { query: 'Validate', role: 'button', scope: 'all', limit: 1 };
    const scopedFrame = { ...genericFrame, query: 'Settlement Workspace Validate' };
    sameLabel(await browser.find(genericFrame));
    const validation = await browser.find(scopedFrame);
    assert.equal(qualified(validation).ref, settlementControl.ref, JSON.stringify(validation));
    matchedEvidence(validation.elements[0], 'frame');
    const validated = await browser.act({ type: 'click', ref: validation.elements[0].ref, revision: validation.revision,
      waitFor: { text: 'Trusted workspace validation', timeoutMs: 1000 } });
    assert.equal(validated.verified, true, JSON.stringify(validated));
    const auditReceipt = await browser.extract({ frameId: audit.frameId, selector: '#frame-receipt', fields: receiptFields });
    const settlementReceipt = await browser.extract({ frameId: settlement.frameId, selector: '#frame-receipt', fields: receiptFields });
    assert.deepEqual(auditReceipt.rows, [{ clicks: null, trust: null }]);
    assert.deepEqual(settlementReceipt.rows, [{ clicks: '1', trust: 'trusted' }]);
    const frameStats = await measureFind(browser, scopedFrame, result => {
      assert.equal(qualified(result).ref, settlementControl.ref);
      matchedEvidence(result.elements[0], 'frame');
    });
    const ambiguousFrameStats = await measureFind(browser, genericFrame, sameLabel);

    await page.loadURL(`${base}/checklist`);
    snapshot = await browser.observe({ scope: 'all' });
    const checks = snapshot.elements.filter(item => item.role === 'checkbox');
    assert.deepEqual(checks.map(({ name, context }) => [name, context]), [
      ['Toggle Todo', 'Buy oat milk'], ['Toggle Todo', 'Check invoices'], ['Toggle Todo', 'Review estimates'],
    ]);
    const checkMatch = { name: 'Toggle Todo', role: 'checkbox' };
    const foundCheck = await browser.find({ query: checkMatch.name, role: checkMatch.role, exact: true, context: 'Check invoices' });
    assert.equal(qualified(foundCheck).ref, checks[1].ref, JSON.stringify(foundCheck));
    const ambiguousCheck = await browser.act({ type: 'setChecked', match: checkMatch, checked: true });
    assert.equal(ambiguousCheck.code, 'ambiguous_target', JSON.stringify(ambiguousCheck));
    const setCheck = await browser.act({ type: 'setChecked', match: { ...checkMatch, context: 'Check invoices' }, checked: true });
    assert.equal(setCheck.verified, true, JSON.stringify(setCheck));
    assert.equal(setCheck.target.context, 'Check invoices');
    assert.deepEqual(await page.executeJavaScript(`Array.from(document.querySelectorAll('input')).map(node => node.checked)`), [false, true, false]);

    const originalCommand = browser.command.bind(browser);
    browser.command = async (...args) => {
      const result = await originalCommand(...args);
      if (args[0] === 'DOM.scrollIntoViewIfNeeded') {
        await page.executeJavaScript(`document.getElementById('first-caption').textContent = 'Recycled to another item';`);
      }
      return result;
    };
    try {
      const staleCheck = await browser.act({ type: 'setChecked', match: { ...checkMatch, context: 'Buy oat milk' }, checked: true });
      assert.equal(staleCheck.code, 'stale_ref', JSON.stringify(staleCheck));
      assert.deepEqual(await page.executeJavaScript(`Array.from(document.querySelectorAll('input')).map(node => node.checked)`), [false, true, false]);
    } finally {
      browser.command = originalCommand;
    }

    await page.loadURL(`${base}/renaming-checkbox`);
    await page.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const jon = { role: 'checkbox', context: 'Jon Snow' };
    const selectedJon = await browser.act({ type: 'setChecked', match: { ...jon, name: 'Select row' }, checked: true });
    assert.deepEqual(await page.executeJavaScript("Array.from(document.querySelectorAll('input')).map(node => [node.checked,node.getAttribute('aria-label')])"),
      [[true, 'Unselect row'], [false, 'Select row']]);
    assert.equal(selectedJon.verified, true, JSON.stringify(selectedJon));
    assert.equal(selectedJon.checked, true);
    const clearedJon = await browser.act({ type: 'setChecked', match: { ...jon, name: 'Unselect row' }, checked: false });
    assert.equal(clearedJon.verified, true, JSON.stringify(clearedJon));
    const replacedCheckbox = await browser.act({ type: 'setChecked',
      match: { role: 'checkbox', name: 'Select row', context: 'Arya Stark' }, checked: true });
    assert.equal(replacedCheckbox.verified, false, 'a replacement checkbox is a different object');

    await page.loadURL(`${base}/slot-select`);
    await page.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const clickOption = async name => {
      const current = await browser.observe({ scope: 'all' });
      const option = current.elements.find(item => item.role === 'option' && item.name === name);
      assert.ok(option, JSON.stringify(current));
      return browser.act({ type: 'click', ref: option.ref, revision: current.revision,
        waitFor: { text: name + ' selected by trusted pointer', timeoutMs: 1000 } });
    };
    const openSlot = await clickOption('Option 1');
    assert.equal(openSlot.verified, true, JSON.stringify(openSlot));
    await page.executeJavaScript(`(() => {
      const rect = document.querySelector('fixture-option[closed]').getBoundingClientRect();
      const cover = document.getElementById('cover');
      Object.assign(cover.style, { left: rect.left + 'px', top: rect.top + 'px',
        width: rect.width + 'px', height: rect.height + 'px' });
      cover.hidden = false;
    })()`);
    const coveredSlot = await clickOption('Option 2');
    assert.equal(coveredSlot.verified, false, JSON.stringify(coveredSlot));
    assert.equal(coveredSlot.code, 'not_actionable');
    assert.equal(coveredSlot.blocker?.name, 'Independent overlay');
    assert.equal(await page.executeJavaScript('document.body.dataset.overlayClicked'), undefined);
    await page.executeJavaScript("document.getElementById('cover').hidden = true");
    const closedSlot = await clickOption('Option 2');
    assert.equal(closedSlot.verified, true, JSON.stringify(closedSlot));

    await page.loadURL(`${base}/feed`);
    // Offscreen native input needs the new document's first composited frame.
    await page.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    snapshot = await browser.observe({ scope: 'all' });
    const feedTitles = ['Planning a reliable backup', 'REST API migration', 'Named discussion', 'Linked discussion'];
    const votes = snapshot.elements.filter(item => item.role === 'button' && item.name === 'Upvote');
    assert.deepEqual(votes.map(item => item.context), feedTitles);
    assert.ok(votes.every(item => !JSON.stringify(item).includes('full post body')));
    const users = snapshot.elements.filter(item => item.role === 'button' && item.name === 'Open user');
    assert.equal(users.length, 5);
    assert.deepEqual(users.map(item => item.context).filter(Boolean), feedTitles);
    assert.equal(snapshot.elements.find(item => item.name === 'See suggestion').context, 'Nested recommendation');
    const voteQuery = { query: 'Upvote', role: 'button', exact: true, focused: true, limit: 1 };
    const ambiguousVote = await browser.find(voteQuery);
    assert.equal(ambiguousVote.matching, 4, JSON.stringify(ambiguousVote));
    assert.equal(ambiguousVote.ambiguous, true, JSON.stringify(ambiguousVote));
    const vote = await browser.find({ ...voteQuery, context: feedTitles[1] });
    assert.equal(qualified(vote).ref, votes[1].ref);
    assert.match(vote.revision, /^focus_/);
    const voted = await browser.act({ type: 'click', ref: votes[1].ref, revision: vote.revision,
      waitFor: { text: 'Vote recorded for second (1)', timeoutMs: 1000 } });
    assert.equal(voted.verified, true, JSON.stringify(voted));
    const readVotes = () => browser.extract({ selector: 'p[role="status"]', fields: receiptFields });
    assert.deepEqual((await readVotes()).rows, [{ clicks: null, trust: null }, { clicks: '1', trust: 'trusted' }]);

    const firstPost = await browser.find({ ...voteQuery, context: feedTitles[0] });
    await page.executeJavaScript(`document.querySelector('#first-discussion a').textContent = 'A newly recycled first article';`);
    const staleVote = await browser.act({ type: 'click', ref: qualified(firstPost).ref, revision: firstPost.revision,
      waitFor: { text: 'Vote recorded for first', timeoutMs: 1000 } });
    assert.equal(staleVote.code, 'stale_ref', JSON.stringify(staleVote));
    const firstRecycled = await browser.find({ ...voteQuery, context: 'A newly recycled first article' });
    await page.executeJavaScript(`(() => {
      const old = document.querySelector('#first-discussion').closest('article');
      const replacement = old.cloneNode(false);
      replacement.append(...old.childNodes);
      old.replaceWith(replacement);
    })()`);
    const sameTitle = await browser.find({ ...voteQuery, context: 'A newly recycled first article' });
    assert.deepEqual(qualified(sameTitle), qualified(firstRecycled));
    const movedVote = await browser.act({ type: 'click', ref: qualified(firstRecycled).ref, revision: firstRecycled.revision,
      waitFor: { text: 'Vote recorded for first (1)', timeoutMs: 1000 } });
    assert.equal(movedVote.code, 'stale_ref', JSON.stringify(movedVote));
    browser.command = async (...args) => {
      const result = await originalCommand(...args);
      if (args[0] === 'DOM.scrollIntoViewIfNeeded') {
        await page.executeJavaScript(`document.querySelector('#second-discussion a').textContent = 'A newly recycled second article';`);
      }
      return result;
    };
    try {
      const recycledVote = await browser.act({ type: 'click', match: { name: 'Upvote', role: 'button', context: feedTitles[1] },
        waitFor: { text: 'Vote recorded for second (2)', timeoutMs: 1000 } });
      assert.equal(recycledVote.code, 'stale_ref', JSON.stringify(recycledVote));
      assert.deepEqual((await readVotes()).rows, [{ clicks: null, trust: null }, { clicks: '1', trust: 'trusted' }]);
    } finally {
      browser.command = originalCommand;
    }
    console.log(JSON.stringify({
      source: snapshot.source, ambiguousDespiteLimitOne: true, businessContextScoped: true, namedCrossSiteFrameScoped: true,
      checkboxSiblingLabelScoped: true, recycledCheckboxRejected: true, renamedCheckboxVerified: true,
      slottedOptionsSelected: true, shadowOverlayRejected: true,
      feedCardTitles: true, focusedShadowCardVote: true, replacedCardRejected: true, recycledCardRejected: true,
      trustedClicks: { treasury: 1, settlement: 1, archiveDecoy: 0, hiddenDecoy: 0, auditDecoy: 0 },
      clickMs: { treasury: accepted.elapsedMs, settlement: validated.elapsedMs },
      repeatedFind: { approvalStats, ambiguousApprovalStats, frameStats, ambiguousFrameStats },
    }));
  } finally {
    view.destroy();
    server.close();
  }
}

app.whenReady().then(acceptance).then(() => app.exit(0), error => {
  console.error(error.stack || error);
  app.exit(1);
});
