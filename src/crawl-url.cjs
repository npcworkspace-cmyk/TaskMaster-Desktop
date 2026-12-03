'use strict';

const SECRET = /^(?:password|passwd|authorization|cookie|set-cookie|(?:access|refresh|id|auth)[_-]?token|api[_-]?key|client[_-]?secret)$/i;

function cleanUrl(raw, base) {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 2048) return null;
  try {
    const url = new URL(raw, base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    for (const key of url.searchParams.keys()) if (SECRET.test(key)) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function withinScope(url, scope) {
  const { origin, pathname } = new URL(url);
  return scope.some((prefix) => prefix.origin === origin && (pathname === prefix.pathname
    || pathname.startsWith(prefix.pathname.endsWith('/') ? prefix.pathname : prefix.pathname + '/')));
}

module.exports = { cleanUrl, withinScope, SECRET };
