'use strict';

const MAX_VERIFICATION_WATCH_MS = 30 * 60_000;
const SAMPLE_INTERVAL_MS = 1_500;
const VERIFICATION_WORLD = 1992;
const challengeElements = [
  '#challenge-stage', '#cf-challenge-running', 'form#challenge-form',
  'iframe[src^="https://challenges.cloudflare.com/"]',
  'iframe[src*="/recaptcha/api2/bframe"]', 'iframe[src*="/recaptcha/enterprise/bframe"]',
  'iframe[src*="hcaptcha.com/"][title*="challenge" i]',
].join(',');

function validVerificationWatch(value) {
  if (value === undefined) return true;
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 2 &&
    [value.challengeSelector, value.readySelector].every(selector =>
      typeof selector === 'string' && selector.length <= 300 && Boolean(selector.trim()));
}

function readSignals({ origin, known, custom }) {
  function isVisible(element) {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (typeof element.checkVisibility === 'function') {
      try {
        if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      } catch {
        // Legacy Chromium (<122) fallback (#35).
      }
    }
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && Number.parseFloat(style.opacity || '1') > 0;
  }
  function hasVisible(selector) {
    return Array.from(document.querySelectorAll(selector)).slice(0, 40).some(isVisible);
  }
  if (location.origin !== origin || !document.body) return { challenge: false, ready: false };
  const challenge = hasVisible(known) || Boolean(custom && hasVisible(custom.challengeSelector));
  const ready = !challenge && document.readyState !== 'loading' && !hasVisible('#main-frame-error') &&
    hasVisible(custom?.readySelector || ':is(main,[role="main"],article) :is(h1,h2,button:not([disabled]),a[href])');
  return { challenge, ready };
}

async function observeVerification(entry, origin, watch) {
  const page = entry.view.webContents;
  if (!origin || !page || page.isDestroyed() || page.isLoadingMainFrame()) return undefined;
  const revision = entry.navigationVersion;
  const args = JSON.stringify({ origin, known: challengeElements, custom: watch });
  const result = await page.executeJavaScriptInIsolatedWorld(VERIFICATION_WORLD, [{ code: `(${readSignals})(${args})` }]);
  if (entry.navigationVersion !== revision || page.isDestroyed() || page.isLoadingMainFrame()) return undefined;
  return { ...result, revision };
}

function startVerificationWatch({ probe, onReady, onExpired, maxWaitMs = MAX_VERIFICATION_WATCH_MS,
  intervalMs = SAMPLE_INTERVAL_MS, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const deadline = now() + Math.min(maxWaitMs, MAX_VERIFICATION_WATCH_MS);
  let pending, expiry, active = true, observedChallenge = false, previousReady;
  function stop() {
    active = false;
    if (pending !== undefined) cancel(pending);
    if (expiry !== undefined) cancel(expiry);
  }
  function expire() {
    if (!active) return;
    stop();
    onExpired();
  }
  async function check() {
    if (!active) return;
    if (now() >= deadline) return expire();
    const sample = await Promise.resolve().then(probe).catch(() => undefined);
    if (!active) return;
    if (now() >= deadline) return expire();
    if (sample?.challenge) observedChallenge = true;
    const ready = observedChallenge && sample?.ready && !sample.challenge;
    if (ready && previousReady && previousReady.revision === sample.revision) {
      stop();
      onReady();
      return;
    }
    previousReady = ready ? sample : undefined;
    pending = schedule(check, intervalMs);
    pending?.unref?.();
  }
  expiry = schedule(expire, Math.max(0, deadline - now()));
  pending = schedule(check, 0);
  expiry?.unref?.();
  pending?.unref?.();
  return { stop };
}

module.exports = { MAX_VERIFICATION_WATCH_MS, validVerificationWatch, observeVerification, startVerificationWatch };
