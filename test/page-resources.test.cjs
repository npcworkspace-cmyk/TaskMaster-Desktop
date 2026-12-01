'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { classifyPageResource, RESOURCE_EVIDENCE_ATTRIBUTES } = require('../src/page-resources.cjs');

test('resource classification distinguishes browser frame evidence and publisher disclosures', () => {
  assert.deepEqual(classifyPageResource({ tag: 'iframe', adFrameStatus: { adFrameType: 'root' } }), {
    kind: 'ad-like', confidence: 'high', evidence: ['chromium_ad_frame'],
  });
  assert.deepEqual(classifyPageResource({ tag: 'iframe', adFrameStatus: { adFrameType: 'child' } }), {
    kind: 'ad-like', confidence: 'medium', evidence: ['chromium_ad_subframe'],
  });
  assert.deepEqual(classifyPageResource({ tag: 'ins', name: '廣告：', attributes: { class: 'responsive adsbygoogle' } }), {
    kind: 'ad-like', confidence: 'high', evidence: ['ad_structure_token', 'ad_disclosure'],
  });
  assert.deepEqual(classifyPageResource({ role: 'region', name: '赞助内容' }), {
    kind: 'ad-like', confidence: 'medium', evidence: ['ad_disclosure'],
  });
  assert.deepEqual(classifyPageResource({ attributes: { id: 'ad-container' } }), {
    kind: 'ad-like', confidence: 'low', evidence: ['ad_structure_token'],
  });
});

test('advertising resource evidence neither serializes tracking data nor matches unrelated containers', () => {
  const attrs = Object.freeze({ src: '//securepubads.g.doubleclick.net/slot?token=fixture-value', 'data-ad-slot': '1234' });
  const result = classifyPageResource({ tag: 'iframe', attributes: attrs });
  assert.deepEqual(result, { kind: 'ad-like', confidence: 'high', evidence: ['ad_origin', 'ad_slot_attribute'] });
  assert.doesNotMatch(JSON.stringify(result), /fixture-value|1234|doubleclick/);
  assert.equal(RESOURCE_EVIDENCE_ATTRIBUTES.includes('value'), false);

  const ordinary = [
    { tag: 'iframe', url: 'https://payments.example/checkout', adFrameStatus: { adFrameType: 'none' } },
    { tag: 'iframe', url: 'https://doubleclick.net.example/slot' },
    { tag: 'iframe', url: 'https://doubleclick.net@ordinary.example/slot' },
    { tag: 'script', attributes: attrs },
    { role: 'banner', name: 'Advertisement', attributes: { class: 'cookie-banner' } },
    { role: 'button', name: '广告' },
    { tag: 'a', name: 'Advertising', url: 'https://publisher.example/advertising' },
    { role: 'region', name: 'Sponsored by the employee research committee' },
    { attributes: { class: 'download-header ad-container-guide' } },
    { name: 'Sponsored' + ' '.repeat(220) + 'report' },
  ];
  for (const resource of ordinary) assert.equal(classifyPageResource(resource), null, JSON.stringify(resource));
});
