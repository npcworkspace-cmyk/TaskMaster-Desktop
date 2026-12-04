'use strict';

const { isIP } = require('node:net');

const WEB_SCHEME = /^https?:/i;
const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const NON_WEB_ADDRESS = /^(?:[a-z][a-z\d+.-]*:\/\/|about:|blob:|chrome:|data:|file:|ftp:|javascript:|mailto:|view-source:)/i;

function webUrl(raw) {
  const input = String(raw ?? '').trim();
  if (input === 'about:blank') return input;
  const url = URL.parse(SCHEME.test(input) ? input : 'https://' + input);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw Error('请输入有效的 HTTP 或 HTTPS 地址。');
  }
  return url.href;
}

function systemWebLink(raw) {
  if (typeof raw !== 'string' || raw.length > 65536 || !/^https?:\/\//i.test(raw)) return;
  try { return webUrl(raw); } catch { return undefined; }
}

function addressUrl(raw) {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) throw Error('请输入网址或搜索词。');
  if (input === 'about:blank' || WEB_SCHEME.test(input)) return webUrl(input);
  if (input.startsWith('//')) return webUrl('https:' + input);
  if (NON_WEB_ADDRESS.test(input)) throw Error('请输入有效的 HTTP 或 HTTPS 地址。');

  const authority = input.split(/[/?#]/, 1)[0];
  const candidate = !/[\s\\]/u.test(authority) && URL.parse('https://' + input);
  if (candidate) {
    const host = candidate.hostname.replace(/\.$/, '');
    const literal = authority.startsWith('[') ? authority.slice(1, authority.indexOf(']')) : authority.split(':', 1)[0];
    const local = host === 'localhost' || host.endsWith('.localhost') || isIP(literal);
    if (local || (host.includes('.') && !isIP(host) && !host.includes('..'))) {
      return webUrl((local ? 'http://' : 'https://') + input);
    }
  }

  const search = new URL('https://www.google.com/search');
  search.searchParams.set('q', input);
  return search.href;
}

const failureMessages = {
  ERR_NAME_NOT_RESOLVED: '找不到这个域名，请检查网址',
  ERR_INTERNET_DISCONNECTED: '当前电脑未连接网络',
  ERR_ADDRESS_UNREACHABLE: '无法访问这个网络地址',
  ERR_CONNECTION_REFUSED: '网站拒绝连接',
  ERR_CONNECTION_RESET: '网站连接意外中断',
  ERR_EMPTY_RESPONSE: '网站没有返回数据',
  ERR_CONNECTION_TIMED_OUT: '连接网站超时',
  ERR_TIMED_OUT: '加载网页超时',
  ERR_PROXY_CONNECTION_FAILED: '无法连接当前系统代理',
  ERR_TUNNEL_CONNECTION_FAILED: '当前系统代理无法连接该网站',
  ERR_SSL_PROTOCOL_ERROR: '无法建立 HTTPS 连接',
  ERR_TOO_MANY_REDIRECTS: '网站跳转次数过多'
};

function navigationFailure(cause) {
  const reason = typeof cause === 'string' ? cause : cause?.code || cause?.message;
  const code = String(reason || '').match(/\bERR_[A-Z0-9_]+\b/)?.[0] || 'ERR_FAILED';
  if (code === 'ERR_ABORTED') return '';
  const message = failureMessages[code] || (code.startsWith('ERR_CERT_') ? '网站证书验证失败' : '网页加载失败');
  return message + '（' + code + '）';
}

module.exports = { addressUrl, navigationFailure, systemWebLink, webUrl };
