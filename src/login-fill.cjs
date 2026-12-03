'use strict';

const { passwordOrigin } = require('./password-vault.cjs');

function fillPageLogin(origin, username, password) {
  if (window !== window.top || location.origin !== origin) return { ok: false, code: 'site_changed' };
  const eligible = field => field.isConnected && !field.matches(':disabled,[readonly],[aria-disabled="true"]') &&
    !field.closest('[inert]') && field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    Array.from(field.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  const tokens = field => field.autocomplete.toLowerCase().split(/\s+/);
  const passwords = Array.from(document.querySelectorAll('input[type="password"]')).filter(eligible);
  const secret = passwords.length === 1 ? passwords[0] : null;
  const form = secret?.form;
  const readForm = (property) => Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, property).get.call(form);
  if (!form || tokens(secret).includes('new-password') || new URL(readForm('action'), location.href).origin !== origin) {
    return { ok: false, code: 'form_unavailable' };
  }
  let user;
  if (username) {
    const editable = Array.from(readForm('elements')).filter(field => field instanceof HTMLInputElement &&
      ['text', 'email', 'tel'].includes(field.type) && eligible(field) && !tokens(field).includes('one-time-code'));
    const labelled = editable.filter(field => tokens(field).includes('username'));
    const candidates = labelled.length ? labelled : editable;
    if (candidates.length !== 1) return { ok: false, code: 'form_unavailable' };
    [user] = candidates;
  }
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const originalUsername = user?.value;
  const originalPassword = secret.value;
  if (user) setValue.call(user, username);
  setValue.call(secret, password);
  if (secret.value !== password || (user && user.value !== username)) {
    if (user) setValue.call(user, originalUsername);
    setValue.call(secret, originalPassword);
    return { ok: false, code: 'form_unavailable' };
  }
  for (const field of [user, secret]) {
    if (field?.isConnected) field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return { ok: true };
}

async function fillSavedLogin(contents, { origin, username, password }) {
  const site = passwordOrigin(origin);
  if (typeof username !== 'string' || typeof password !== 'string' || !password) {
    return { ok: false, code: 'form_unavailable' };
  }
  try {
    if (contents.isDestroyed() || passwordOrigin(contents.getURL()) !== site) return { ok: false, code: 'site_changed' };
  } catch {
    return { ok: false, code: 'site_changed' };
  }
  try {
    const args = [site, username, password].map(value => JSON.stringify(value)).join(', ');
    const code = `(${fillPageLogin.toString()})(${args})`;
    const result = await contents.executeJavaScriptInIsolatedWorld(721, [{ code }], false);
    if (result?.ok === true) return { ok: true };
    return { ok: false, code: result?.code === 'site_changed' ? 'site_changed' : 'form_unavailable' };
  } catch {
    return { ok: false, code: 'form_unavailable' };
  }
}

module.exports = { fillSavedLogin };
