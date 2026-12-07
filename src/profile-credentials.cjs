'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { openProfileData } = require('./profile-data.cjs');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STRICT_BASE32_PADDED_RE = /^[A-Z2-7]{16,128}=*$/;

function normalizeBase32Strict(raw) {
  const compact = String(raw || '').replace(/\s+/g, '').toUpperCase();
  if (!compact || !STRICT_BASE32_PADDED_RE.test(compact)) return null;
  const unpadded = compact.replace(/=+$/, '');
  const padLen = compact.length - unpadded.length;
  // Trailing '=' padding (when present) must be RFC 4648 valid (total length multiple of 8, max 6 pads).
  if (padLen > 0 && (padLen > 6 || compact.length % 8 !== 0)) return null;
  if (unpadded.length < 16 || unpadded.length > 128) return null;
  return unpadded;
}

function decodeBase32(raw) {
  const cleaned = normalizeBase32Strict(raw);
  if (!cleaned) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes.length ? Buffer.from(bytes) : null;
}

function parseTotpSpec(raw) {
  const text = String(raw || '').trim();
  if (!text) return { secret: '', step: 30, digits: 6, algorithm: 'sha1' };
  if (/^otpauth:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const sec = (parsed.searchParams.get('secret') || '').replace(/\s+/g, '').toUpperCase();
      const rawDigits = Number.parseInt(parsed.searchParams.get('digits') || '', 10);
      const rawPeriod = Number.parseInt(parsed.searchParams.get('period') || '', 10);
      const rawAlg = String(parsed.searchParams.get('algorithm') || 'sha1').toLowerCase().replace(/[^a-z0-9]/g, '');
      const algorithm = ['sha1', 'sha256', 'sha512'].includes(rawAlg) ? rawAlg : 'sha1';
      return {
        secret: sec,
        digits: Number.isInteger(rawDigits) && rawDigits >= 6 && rawDigits <= 8 ? rawDigits : 6,
        step: Number.isInteger(rawPeriod) && rawPeriod >= 10 && rawPeriod <= 300 ? rawPeriod : 30,
        algorithm,
      };
    } catch {
      return { secret: '', step: 30, digits: 6, algorithm: 'sha1' };
    }
  }
  return { secret: text.replace(/\s+/g, '').toUpperCase(), step: 30, digits: 6, algorithm: 'sha1' };
}

function validateTotpSecret(raw) {
  const spec = parseTotpSpec(raw);
  return Boolean(spec.secret && normalizeBase32Strict(spec.secret));
}

function extractTotpSecret(raw) {
  return parseTotpSpec(raw).secret;
}

// RFC 6238 / RFC 4226 TOTP generator (honors otpauth:// digits/period/algorithm; SHA-1 / 30s / 6-digit defaults).
function generateTotp(rawSecret, { timeMs = Date.now(), step, digits, algorithm } = {}) {
  const spec = parseTotpSpec(rawSecret);
  const key = decodeBase32(spec.secret);
  if (!key || !key.length) return null;
  const period = Number.isInteger(step) && step > 0 ? step : spec.step;
  const length = Number.isInteger(digits) && digits >= 6 && digits <= 8 ? digits : spec.digits;
  const alg = ['sha1', 'sha256', 'sha512'].includes(String(algorithm || '').toLowerCase())
    ? String(algorithm).toLowerCase()
    : spec.algorithm;
  const epochSec = Math.floor(timeMs / 1000);
  const counter = Math.floor(epochSec / period);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac(alg, key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  const code = String(binary % (10 ** length)).padStart(length, '0');
  const remainingSeconds = period - (epochSec % period);
  return { code, remainingSeconds, period, digits: length, algorithm: alg };
}

function normalizeOrigin(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  // Safely unwrap percent-encoded URLs (e.g. BitBrowser redirect/login URLs like "https%3A%2F%2Fold.reddit.com%2F...")
  // without altering query parameters of already-valid http(s):// URLs.
  for (let pass = 0; pass < 2; pass++) {
    if (/^https?:\/\//i.test(text) || !/%[0-9a-f]{2}/i.test(text)) break;
    try {
      const decoded = decodeURIComponent(text);
      if (!decoded || decoded === text) break;
      text = decoded.trim();
    } catch {
      break;
    }
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(withScheme);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    if (!u.hostname || u.hostname.includes('%') ||
        (u.hostname !== 'localhost' && !u.hostname.startsWith('[') && !u.hostname.includes('.'))) {
      return '';
    }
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
    const hasPasswordInput = typeof input.password === 'string' && input.password.length > 0;
    const rawTotpStr = typeof input.totpSecret === 'string' ? input.totpSecret.trim() : '';
    const hasTotpInput = rawTotpStr.length > 0;
    const totpClean = hasTotpInput ? extractTotpSecret(rawTotpStr) : undefined;
    if (hasTotpInput && (!totpClean || !decodeBase32(totpClean))) {
      throw Object.assign(new Error('totpSecret 必须是有效的 Base32 密钥或 otpauth:// URI。'), { code: 'invalid_totp_secret' });
    }
    // Preserve full otpauth:// URI (with custom digits/period/algorithm) when provided.
    const storedTotp = hasTotpInput ? (/^otpauth:\/\//i.test(rawTotpStr) ? rawTotpStr : totpClean) : '';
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
        if (input.platform !== undefined && platform) existing.platform = platform;
        if (input.username !== undefined && username) existing.username = username;
        if (input.email !== undefined) existing.email = email;
        if (input.phone !== undefined) existing.phone = phone;
        if (input.recoveryNotes !== undefined) existing.recoveryNotes = recoveryNotes;
        if (hasPasswordInput) existing.encryptedPassword = encryptField(input.password, safeStorage);
        if (hasTotpInput) existing.encryptedTotpSecret = encryptField(storedTotp, safeStorage);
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
        encryptedTotpSecret: hasTotpInput ? encryptField(storedTotp, safeStorage) : '',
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

  function findProfileIdByCredentialId(credentialId) {
    if (!credentialId) return null;
    const item = store.get().items.find(row => row.credentialId === credentialId);
    return item?.profileId || null;
  }

  return {
    list,
    get,
    save,
    remove,
    removeForProfile,
    findProfileIdByCredentialId,
  };
}

// Serialized into Chromium isolated/main world to locate & fill login fields across document + open Shadow DOM.
// Never echoes plaintext passwords back in its return payload.
function fillLoginFieldsInDocument(payload) {
  const { username, email, password, totpCode } = payload || {};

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

  function setInputValue(el, value, shouldBlur = true) {
    el.focus({ preventScroll: false });
    try {
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, inputType: 'insertReplacementText', data: '' }));
    } catch {}
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      || Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc?.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: '' }));
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    if (shouldBlur) {
      try {
        el.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('blur', { bubbles: false, composed: true }));
        el.blur?.();
      } catch {}
    }
    return el.value === value;
  }

  function fieldHints(el) {
    const parts = [
      el.type, el.name, el.id, el.autocomplete, el.placeholder,
      el.getAttribute('aria-label'), el.getAttribute('data-testid'),
    ];
    // Walk up Shadow DOM hosts (e.g. Reddit <faceplate-text-input name="username" label="...">, Shoelace <sl-input>)
    let root = el.getRootNode?.();
    for (let depth = 0; root && root.host && depth < 6; depth++) {
      const host = root.host;
      parts.push(
        host.getAttribute?.('name'),
        host.id,
        host.getAttribute?.('label'),
        host.getAttribute?.('placeholder'),
        host.getAttribute?.('aria-label'),
        host.getAttribute?.('autocomplete'),
        host.getAttribute?.('data-testid'),
      );
      root = host.getRootNode?.();
    }
    try {
      if (el.labels?.length) {
        for (const lbl of el.labels) parts.push(lbl.textContent);
      }
      const rootNode = el.getRootNode?.();
      if (el.id && rootNode?.querySelector) {
        const lbl = rootNode.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) parts.push(lbl.textContent);
      }
    } catch {}
    return parts.filter(Boolean).join(' ').toLowerCase();
  }

  const allInputs = collectInputs(document).filter(isVisible);
  const filled = [];
  const skipped = [];

  const passwordInput = allInputs.find(el => (el.type || '').toLowerCase() === 'password') || null;
  // Detect segmented single-char OTP boxes (e.g. 6 consecutive maxlength="1" inputs).
  const singleCharInputs = allInputs.filter(el => el !== passwordInput && el.maxLength === 1 && ['text', 'tel', 'number', ''].includes((el.type || 'text').toLowerCase()));
  const segmentedOtpBoxes = (totpCode && singleCharInputs.length >= totpCode.length && singleCharInputs.length <= 8)
    ? singleCharInputs.slice(0, totpCode.length)
    : null;
  const isPaymentCardInput = el => {
    const ac = String(el.autocomplete || el.getAttribute?.('autocomplete') || '').trim().toLowerCase();
    if (/\bcc-(?:number|csc|cvv|cvc|exp|exp-month|exp-year|name|type)\b/.test(ac)) return true;
    const h = fieldHints(el);
    return /\b(cvv|cvc|csc|cvn|cc-csc|cc-cvv|cc-cvc|cc-number|cc-exp|card.?security|card.?code|card.?number|credit.?card|debit.?card|expir(?:y|ation)\s*(?:date|month|year)?)\b/i.test(h);
  };
  const inPaymentCardContext = el => {
    const scope = el.form || el.closest?.('form,fieldset,section,[role="form"]') || null;
    const siblings = scope ? collectInputs(scope).filter(isVisible) : allInputs;
    return siblings.some(sib => sib !== el && isPaymentCardInput(sib));
  };
  const totpInput = segmentedOtpBoxes ? null : (allInputs.find(el => {
    if (el === passwordInput) return false;
    if (isPaymentCardInput(el)) return false;
    const ac = String(el.autocomplete || el.getAttribute?.('autocomplete') || '').trim().toLowerCase();
    if (ac === 'one-time-code') return true;
    const h = fieldHints(el);
    if (/\b(zip|postal|country|area|promo|coupon|referral|invite|currency|language|color|code.?editor|billing)\b/i.test(h)) return false;
    // Strong explicit OTP / 2FA hints (never confused with card CVV).
    if (/\b(one-time-code|otp|totp|2fa|mfa|two.?factor|multi.?factor|verification.?code|auth(?:entication|enticator)?.?code|passcode|sms.?code|authenticator)\b/i.test(h)) {
      return true;
    }
    // Ambiguous hints (e.g. "Security code", "Verification", "PIN", "Code") must NOT match inside a payment card form (#DB-P2-8).
    if (inPaymentCardContext(el)) return false;
    if (/\b(security.?code|pin.?code|verification)\b/i.test(h)) {
      return true;
    }
    if (/\b(pin|code|token)\b/i.test(h) && !/\b(user|email|account|name|phone|card)\b/i.test(h)) {
      const t = (el.type || '').toLowerCase();
      return (el.maxLength > 0 && el.maxLength <= 10) || el.inputMode === 'numeric' || t === 'tel' || t === 'number';
    }
    return false;
  }) || null);
  const otpSet = new Set(segmentedOtpBoxes || (totpInput ? [totpInput] : []));
  const userInput = allInputs.find(el => {
    if (el === passwordInput || otpSet.has(el)) return false;
    const t = (el.type || 'text').toLowerCase();
    if (!['text', 'email', 'tel', ''].includes(t)) return false;
    const h = fieldHints(el);
    if (/\b(search|query|filter|captcha)\b/i.test(h)) return false;
    return t === 'email' || /\b(user|login|email|account|identifier|phone|mobile|name)\b/i.test(h);
  }) || (passwordInput ? allInputs.find(el => el !== passwordInput && !otpSet.has(el) && ['text', 'email', 'tel', ''].includes((el.type || 'text').toLowerCase())) : null);

  const isEmailField = el => {
    if (!el) return false;
    const t = (el.type || '').toLowerCase();
    const ac = String(el.autocomplete || el.getAttribute?.('autocomplete') || '').trim().toLowerCase();
    if (t === 'email' || ac === 'email') return true;
    const h = fieldHints(el);
    const hasEmailHint = /\b(?:e-?mail)\b|邮箱|电子邮件/i.test(h);
    const hasUsernameHint = /\b(?:user\s*name|login\s*id|handle|nick)\b|用户名|账号/i.test(h);
    return hasEmailHint && !hasUsernameHint;
  };
  const preferredLogin = (userInput && isEmailField(userInput) && email) ? email : (username || email || '');
  const usedEmail = Boolean(userInput && isEmailField(userInput) && email && preferredLogin === email);
  if (preferredLogin) {
    if (userInput && setInputValue(userInput, preferredLogin)) filled.push('username');
    else skipped.push('username');
  }
  if (password) {
    if (passwordInput && setInputValue(passwordInput, password)) filled.push('password');
    else skipped.push('password');
  }
  if (totpCode) {
    if (segmentedOtpBoxes) {
      const okAll = segmentedOtpBoxes.every((box, i) => setInputValue(box, totpCode[i] || '', i === segmentedOtpBoxes.length - 1));
      if (okAll) filled.push('totp');
      else skipped.push('totp');
    } else if (totpInput && setInputValue(totpInput, totpCode)) {
      filled.push('totp');
    } else {
      skipped.push('totp');
    }
  }

  return {
    ok: filled.length > 0,
    filled,
    skipped,
    ...(usedEmail ? { usedEmail: true } : {}),
    detectedFields: {
      username: Boolean(userInput),
      password: Boolean(passwordInput),
      totp: Boolean(totpInput || segmentedOtpBoxes),
    },
    protected: true,
  };
}

module.exports = {
  decodeBase32,
  validateTotpSecret,
  extractTotpSecret,
  generateTotp,
  normalizeOrigin,
  originMatchScore,
  loadProfileCredentials,
  fillLoginFieldsInDocument,
};
