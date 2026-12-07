'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { openProfileData } = require('./profile-data.cjs');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(raw) {
  const cleaned = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, '');
  if (!cleaned) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes.length ? Buffer.from(bytes) : null;
}

function extractTotpSecret(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (/^otpauth:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const sec = parsed.searchParams.get('secret') || '';
      return sec.replace(/\s+/g, '').toUpperCase();
    } catch {
      return '';
    }
  }
  return text.replace(/[\s-]+/g, '').toUpperCase();
}

// RFC 6238 / RFC 4226 TOTP generator (SHA-1 default, 30s period, 6 digits).
function generateTotp(rawSecret, { timeMs = Date.now(), step = 30, digits = 6, algorithm = 'sha1' } = {}) {
  const secret = extractTotpSecret(rawSecret);
  const key = decodeBase32(secret);
  if (!key || !key.length) return null;
  const period = Number.isInteger(step) && step > 0 ? step : 30;
  const length = Number.isInteger(digits) && digits >= 6 && digits <= 8 ? digits : 6;
  const epochSec = Math.floor(timeMs / 1000);
  const counter = Math.floor(epochSec / period);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac(algorithm, key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  const code = String(binary % (10 ** length)).padStart(length, '0');
  const remainingSeconds = period - (epochSec % period);
  return { code, remainingSeconds, period, digits: length };
}

function normalizeOrigin(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(withScheme);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    return u.origin.toLowerCase();
  } catch {
    return '';
  }
}

function registrableHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;
  const multiPartTlds = new Set(['co.uk', 'org.uk', 'ac.uk', 'com.cn', 'net.cn', 'org.cn', 'com.au', 'co.jp', 'com.br', 'com.hk', 'com.tw', 'com.sg']);
  const lastTwo = parts.slice(-2).join('.');
  if (multiPartTlds.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join('.');
  return lastTwo;
}

function originMatchScore(entryOrigin, targetUrlOrOrigin) {
  const targetOrigin = normalizeOrigin(targetUrlOrOrigin);
  if (!targetOrigin) return 0;
  const storedOrigin = normalizeOrigin(entryOrigin);
  if (!storedOrigin) return 0;
  if (storedOrigin === targetOrigin) return 100;
  try {
    const a = new URL(storedOrigin);
    const b = new URL(targetOrigin);
    if (a.hostname.toLowerCase() === b.hostname.toLowerCase()) return 90;
    const ra = registrableHost(a.hostname);
    const rb = registrableHost(b.hostname);
    if (ra && ra === rb) return 70;
  } catch {}
  return 0;
}

function encryptField(plain, safeStorage) {
  if (typeof plain !== 'string' || !plain) return '';
  try {
    if (safeStorage?.isEncryptionAvailable?.()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64');
    }
  } catch {}
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64');
}

function decryptField(stored, safeStorage) {
  if (typeof stored !== 'string' || !stored) return '';
  try {
    if (stored.startsWith('enc:') && safeStorage?.isEncryptionAvailable?.()) {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
    }
    if (stored.startsWith('b64:')) {
      return Buffer.from(stored.slice(4), 'base64').toString('utf8');
    }
  } catch {}
  return '';
}

function validStore(data) {
  return Boolean(data && typeof data === 'object' && Array.isArray(data.items));
}

async function loadProfileCredentials(filename, safeStorage) {
  const store = await openProfileData(filename, () => ({ schemaVersion: 1, items: [] }), validStore);

  function project(record, { includeSecrets = false } = {}) {
    const password = decryptField(record.encryptedPassword, safeStorage);
    const totpSecret = decryptField(record.encryptedTotpSecret, safeStorage);
    const totp = totpSecret ? generateTotp(totpSecret) : null;
    const base = {
      credentialId: record.credentialId,
      profileId: record.profileId,
      origin: record.origin || '',
      platform: record.platform || '',
      username: record.username || '',
      ...(record.email && { email: record.email }),
      ...(record.phone && { phone: record.phone }),
      ...(record.recoveryNotes && { recoveryNotes: record.recoveryNotes }),
      hasPassword: Boolean(password),
      hasTotp: Boolean(totpSecret),
      source: record.source || 'tmd_vault',
      updatedAt: record.updatedAt,
    };
    if (includeSecrets) {
      if (password) base.password = password;
      if (totpSecret) base.totpSecret = totpSecret;
      if (totp) {
        base.totpCode = totp.code;
        base.totpRemainingSeconds = totp.remainingSeconds;
      }
    }
    return base;
  }

  function list(profileId, { origin, includeSecrets = false } = {}) {
    const items = store.get().items.filter(item => !profileId || item.profileId === profileId);
    const filtered = origin
      ? items
          .map(item => ({ item, score: originMatchScore(item.origin || item.platform, origin) }))
          .filter(x => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .map(x => x.item)
      : items;
    return filtered.map(item => project(item, { includeSecrets }));
  }

  function get(profileId, { credentialId, origin, includeSecrets = false } = {}) {
    const items = store.get().items.filter(item => item.profileId === profileId);
    let found = null;
    if (credentialId) {
      found = items.find(item => item.credentialId === credentialId) || null;
    } else if (origin) {
      const scored = items
        .map(item => ({ item, score: originMatchScore(item.origin || item.platform, origin) }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score);
      found = scored[0]?.item || null;
    } else if (items.length === 1) {
      found = items[0];
    }
    return found ? project(found, { includeSecrets }) : null;
  }

  async function save(profileId, input = {}) {
    if (!profileId || typeof profileId !== 'string') throw new Error('profileId is required.');
    const normOrigin = input.origin ? normalizeOrigin(input.origin) || String(input.origin).trim().slice(0, 200) : '';
    const platform = String(input.platform || '').trim().slice(0, 120);
    const username = String(input.username || '').trim().slice(0, 200);
    const email = String(input.email || '').trim().slice(0, 200);
    const phone = String(input.phone || '').trim().slice(0, 64);
    const recoveryNotes = String(input.recoveryNotes || '').trim().slice(0, 500);
    const hasPasswordInput = typeof input.password === 'string';
    const hasTotpInput = typeof input.totpSecret === 'string';
    const totpClean = hasTotpInput ? extractTotpSecret(input.totpSecret) : undefined;
    if (hasTotpInput && input.totpSecret.trim() && (!totpClean || !decodeBase32(totpClean))) {
      throw Object.assign(new Error('totpSecret 必须是有效的 Base32 密钥或 otpauth:// URI。'), { code: 'invalid_totp_secret' });
    }
    if (!username && !email && !hasPasswordInput && !hasTotpInput) {
      throw Object.assign(new Error('请至少提供 username、email、password 或 totpSecret 之一。'), { code: 'invalid_credential' });
    }

    const updatedRecord = await store.update(state => {
      let existing = null;
      if (input.credentialId) {
        existing = state.items.find(item => item.profileId === profileId && item.credentialId === input.credentialId);
      }
      if (!existing && normOrigin) {
        existing = state.items.find(item =>
          item.profileId === profileId &&
          item.origin === normOrigin &&
          (!username || !item.username || item.username.toLowerCase() === username.toLowerCase()));
      }
      const now = new Date().toISOString();
      if (existing) {
        if (normOrigin) existing.origin = normOrigin;
        if (input.platform !== undefined) existing.platform = platform;
        if (input.username !== undefined) existing.username = username;
        if (input.email !== undefined) existing.email = email;
        if (input.phone !== undefined) existing.phone = phone;
        if (input.recoveryNotes !== undefined) existing.recoveryNotes = recoveryNotes;
        if (hasPasswordInput) existing.encryptedPassword = encryptField(input.password, safeStorage);
        if (hasTotpInput) existing.encryptedTotpSecret = encryptField(totpClean, safeStorage);
        if (input.source) existing.source = String(input.source).slice(0, 40);
        existing.updatedAt = now;
        return { ...existing };
      }
      const record = {
        credentialId: randomUUID(),
        profileId,
        origin: normOrigin,
        platform,
        username,
        ...(email && { email }),
        ...(phone && { phone }),
        ...(recoveryNotes && { recoveryNotes }),
        encryptedPassword: hasPasswordInput ? encryptField(input.password, safeStorage) : '',
        encryptedTotpSecret: hasTotpInput ? encryptField(totpClean, safeStorage) : '',
        source: String(input.source || 'tmd_vault').slice(0, 40),
        updatedAt: now,
      };
      state.items.push(record);
      return { ...record };
    });

    return project(updatedRecord, { includeSecrets: false });
  }

  async function remove(profileId, credentialId) {
    if (!profileId || !credentialId) throw new Error('profileId and credentialId are required.');
    const removed = await store.update(state => {
      const before = state.items.length;
      state.items = state.items.filter(item => !(item.profileId === profileId && item.credentialId === credentialId));
      return state.items.length < before;
    });
    return { deleted: Boolean(removed), credentialId };
  }

  async function removeForProfile(profileId) {
    if (!profileId) return;
    await store.update(state => {
      state.items = state.items.filter(item => item.profileId !== profileId);
    });
  }

  return {
    list,
    get,
    save,
    remove,
    removeForProfile,
  };
}

// Serialized into Chromium isolated/main world to locate & fill login fields across document + open Shadow DOM.
// Never echoes plaintext passwords back in its return payload.
function fillLoginFieldsInDocument(payload) {
  const { username, password, totpCode } = payload || {};

  function collectInputs(root, out = [], depth = 0) {
    if (!root || depth > 12) return out;
    const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of nodes) {
      if (el.tagName === 'INPUT') out.push(el);
      if (el.shadowRoot) collectInputs(el.shadowRoot, out, depth + 1);
    }
    return out;
  }

  function isVisible(el) {
    if (!el || !el.isConnected || el.disabled || el.readOnly) return false;
    if (el.type === 'hidden') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
  }

  function setInputValue(el, value) {
    el.focus({ preventScroll: false });
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      || Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: '' }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return el.value === value;
  }

  function fieldHints(el) {
    return [
      el.type, el.name, el.id, el.autocomplete, el.placeholder,
      el.getAttribute('aria-label'), el.getAttribute('data-testid'),
    ].filter(Boolean).join(' ').toLowerCase();
  }

  const allInputs = collectInputs(document).filter(isVisible);
  const filled = [];
  const skipped = [];

  const passwordInput = allInputs.find(el => (el.type || '').toLowerCase() === 'password') || null;
  const totpInput = allInputs.find(el => {
    if (el === passwordInput) return false;
    const h = fieldHints(el);
    return /\b(one-time-code|otp|totp|2fa|mfa|verification|auth.?code|passcode|token)\b/i.test(h);
  }) || null;
  const userInput = allInputs.find(el => {
    if (el === passwordInput || el === totpInput) return false;
    const t = (el.type || 'text').toLowerCase();
    if (!['text', 'email', 'tel', ''].includes(t)) return false;
    const h = fieldHints(el);
    if (/\b(search|query|filter|captcha)\b/i.test(h)) return false;
    return t === 'email' || /\b(user|login|email|account|identifier|phone|mobile|name)\b/i.test(h);
  }) || (passwordInput ? allInputs.find(el => el !== passwordInput && el !== totpInput && ['text', 'email', 'tel', ''].includes((el.type || 'text').toLowerCase())) : null);

  if (username) {
    if (userInput && setInputValue(userInput, username)) filled.push('username');
    else skipped.push('username');
  }
  if (password) {
    if (passwordInput && setInputValue(passwordInput, password)) filled.push('password');
    else skipped.push('password');
  }
  if (totpCode) {
    if (totpInput && setInputValue(totpInput, totpCode)) filled.push('totp');
    else skipped.push('totp');
  }

  return {
    ok: filled.length > 0,
    filled,
    skipped,
    detectedFields: {
      username: Boolean(userInput),
      password: Boolean(passwordInput),
      totp: Boolean(totpInput),
    },
    protected: true,
  };
}

module.exports = {
  decodeBase32,
  extractTotpSecret,
  generateTotp,
  normalizeOrigin,
  originMatchScore,
  loadProfileCredentials,
  fillLoginFieldsInDocument,
};
