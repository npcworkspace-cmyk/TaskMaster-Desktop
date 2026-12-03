'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addressUrl, navigationFailure, webUrl } = require('../src/navigation.cjs');

test('the address bar opens explicit URLs, domains and local development hosts', () => {
  assert.equal(addressUrl('  https://example.com/a?b=c  '), 'https://example.com/a?b=c');
  assert.equal(addressUrl('example.com:8443/path'), 'https://example.com:8443/path');
  assert.equal(addressUrl('例子.中国'), 'https://xn--fsqu00a.xn--fiqs8s/');
  assert.equal(addressUrl('localhost:3000'), 'http://localhost:3000/');
  assert.equal(addressUrl('127.0.0.1:8080/docs'), 'http://127.0.0.1:8080/docs');
  assert.equal(addressUrl('[::1]:8080/docs'), 'http://[::1]:8080/docs');
  assert.equal(addressUrl('about:blank'), 'about:blank');
});

test('the address bar encodes plain, Chinese and operator queries for search', () => {
  for (const query of ['Chromium', '任务大师 浏览器 & 网络', 'site:example.org filetype:pdf', '1.2']) {
    const result = new URL(addressUrl(query));
    assert.equal(result.origin + result.pathname, 'https://www.google.com/search');
    assert.equal(result.searchParams.get('q'), query);
  }
});

test('web navigation rejects links with credentials and unsupported protocols', () => {
  for (const input of ['file:///C:/some-file', 'javascript:void(0)', 'https://a:b@example.com', 'ftp://example.com', '']) {
    assert.throws(() => addressUrl(input));
    assert.throws(() => webUrl(input));
  }
  assert.equal(webUrl('example.com'), 'https://example.com/');
  assert.match(navigationFailure('ERR_NAME_NOT_RESOLVED'), /找不到这个域名/);
  assert.match(navigationFailure({ code: 'ERR_CERT_AUTHORITY_INVALID' }), /网站证书验证失败/);
  assert.equal(navigationFailure('ERR_ABORTED'), '');
});
