'use strict';

// Session Watchdog: checks cookie/session presence for target marketing/work domains
// and provides single-site precision cache/storage clearing via CDP Storage.clearDataForOrigin.

function normalizeOrigin(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('请输入有效的网站地址（例如 https://ads.google.com）。');
  let parsed;
  try {
    parsed = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error('网站地址格式无效。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('仅支持 http/https 站点。');
  }
  return parsed.origin;
}

function cookieMatchesDomain(cookieDomain, targetHost) {
  const cd = String(cookieDomain || '').toLowerCase().replace(/^\./, '');
  const th = String(targetHost || '').toLowerCase();
  return th === cd || th.endsWith('.' + cd);
}

async function checkProfileSessions(conn, urls = []) {
  if (!conn || !conn.isOpen()) throw new Error('该 Profile 当前未运行。');
  const origins = [...new Set(urls.map(normalizeOrigin))];
  const page = [...conn.pages.values()].find(p => !p.isDestroyed())
    || await conn.createPage({ url: 'about:blank', background: true });

  let cookies = [];
  try {
    const res = await page.sendCommand('Network.getCookies', { urls: origins });
    cookies = Array.isArray(res?.cookies) ? res.cookies : [];
  } catch {
    try {
      const res = await conn.send('Storage.getCookies');
      cookies = Array.isArray(res?.cookies) ? res.cookies : [];
    } catch {
      cookies = [];
    }
  }

  const nowSec = Date.now() / 1000;
  return origins.map(origin => {
    const host = new URL(origin).hostname;
    const matched = cookies.filter(c => cookieMatchesDomain(c.domain, host));
    const active = matched.filter(c => !c.expires || c.expires < 0 || c.expires > nowSec);
    const authLikely = active.some(c => c.httpOnly || /session|sid|auth|token|logged|xs|c_user|li_at|reddit/i.test(c.name));
    const soonExpiring = active.some(c => c.expires > 0 && c.expires - nowSec < 24 * 3600);
    return {
      origin,
      host,
      cookieCount: active.length,
      status: active.length === 0 ? 'logged_out' : authLikely ? (soonExpiring ? 'expiring_soon' : 'healthy') : 'cookies_present',
      checkedAt: new Date().toISOString(),
    };
  });
}

async function clearSingleSiteData(conn, rawOrigin, storageTypes = 'cookies,local_storage,cache_storage,indexeddb,service_workers') {
  if (!conn || !conn.isOpen()) throw new Error('该 Profile 当前未运行，请先启动后再清理单站缓存。');
  const origin = normalizeOrigin(rawOrigin);
  await conn.clearSiteData(origin, storageTypes);
  return { cleared: true, origin, storageTypes };
}

module.exports = {
  checkProfileSessions,
  clearSingleSiteData,
  normalizeOrigin,
};
