'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { makeClient } = require('../tools/taskmaster.cjs');

async function checkFormBatch({ gateway, windows }) {
  const fixture = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (request.url === '/next') return response.end('<title>New document</title><h1>New document</h1>');
    return response.end(`<!doctype html><title>Form batch fixture</title>
      <main><label>Account <input id="account"></label>
      <label>City <select id="city"><option value="a">Old</option><option value="b">New</option></select></label>
      <label>Approved <input id="approved" type="checkbox"></label>
      <label>Duplicate <input></label><label>Duplicate <input></label>
      <label>Changes page <input id="changesPage"></label></main>
      <script>document.getElementById('changesPage').addEventListener('input', () => location.assign('/next'));</script>`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${fixture.address().port}/`;
  const client = name => makeClient(gateway.endpointFile, { identity: { id: 'mcp-' + randomUUID(), name } });
  const first = client('Form Batch A');
  const second = client('Form Batch B');
  const fill = (name, text) => ({ type: 'fill', match: { role: 'textbox', name }, text });
  const approve = checked => ({ type: 'setChecked', match: { role: 'checkbox', name: 'Approved' }, checked });
  const taskId = 'form-batch-fixture';
  try {
    const tab = await first.send('open', { url: endpoint, taskId });
    const page = windows.get(tab.id).view.webContents;
    const receipt = await first.send('batch', { id: tab.id, taskId, steps: [
      fill('Account', 'fixture account'),
      { type: 'selectOption', match: { role: 'combobox', name: 'City' }, option: { value: 'b' } },
      approve(true),
    ] });
    assert.equal(receipt.verified, true, JSON.stringify(receipt).slice(0, 1200));
    assert.equal(receipt.completed, 3);
    assert.deepEqual(await page.executeJavaScript(
      "[document.getElementById('account').value, document.getElementById('city').value, document.getElementById('approved').checked]"),
    ['fixture account', 'b', true]);
    await assert.rejects(second.send('batch', { id: tab.id, steps: [fill('Account', 'other'), approve(false)] }),
      error => error.code === 'busy_by_agent');
    const stopped = await first.send('batch', { id: tab.id, taskId, steps: [
      fill('Account', 'updated'), fill('Duplicate', 'ambiguous'), approve(false),
    ] });
    assert.equal(stopped.completed, 1);
    assert.equal(stopped.code, 'ambiguous_target');
    assert.equal(stopped.results.length, 2, JSON.stringify(stopped).slice(0, 1400));
    assert.equal(await page.executeJavaScript("document.getElementById('approved').checked"), true);

    const navigated = await first.send('batch', { id: tab.id, taskId, steps: [fill('Changes page', 'navigate'), approve(false)] });
    assert.equal(navigated.results.length, 1);
    assert.equal(navigated.verified, false);
    await first.send('finishTask', { taskId });
    return { threeVerifiedSteps: true, competingAgentBlocked: true, ambiguousStops: true, navigationStops: true };
  } finally {
    first.close();
    second.close();
    fixture.closeAllConnections();
    await new Promise(resolve => fixture.close(resolve));
  }
}

module.exports = { checkFormBatch };
