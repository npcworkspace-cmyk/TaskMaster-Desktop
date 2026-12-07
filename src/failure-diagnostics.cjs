'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { actionName } = require('./operation-diagnostics.cjs');
const { jpegDimensions } = require('./visual.cjs');

const MAX_RECORDS = 40;
const MAX_HISTORIES = 128;
const MAX_STEPS = 5;
const MAX_IMAGE_BYTES = 96 * 1024;
const IMAGE_TIMEOUT_MS = 5000;
const TTL_MS = 15 * 60 * 1000;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const privateTypes = new Set(['fill', 'type', 'paste', 'pasteImage', 'upload', 'uploadChooser', 'press']);
const imageTypes = new Set(['click', 'dblclick', 'rightClick', 'clickAt', 'hover', 'hoverAt', 'wheelAt', 'drag', 'setChecked']);

function actionStep({ type, ref, code, failed, elapsedMs }) {
  const step = { action: actionName('act', { type }), status: failed ? 'failed' : 'completed' };
  if (typeof ref === 'string' && /^e\d{1,12}$/.test(ref)) step.ref = ref;
  if (typeof code === 'string' && /^[a-z_]{2,44}$/.test(code)) step.code = code;
  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) step.elapsedMs = Math.min(86400000, Math.round(elapsedMs));
  return step;
}

function createFailureDiagnostics({ ttlMs = TTL_MS } = {}) {
  const records = new Map();
  const history = new Map();
  const byJob = new Map();
  let activeImages = 0;

  function expire(record) {
    clearTimeout(record.timer);
    records.delete(record.id);
    if (byJob.get(record.jobId) === record.id) byJob.delete(record.jobId);
  }

  function note(scope, step) {
    const recent = history.get(scope)?.steps || [];
    recent.push(actionStep(step));
    if (recent.length > MAX_STEPS) recent.shift();
    history.delete(scope);
    history.set(scope, { steps: recent });
    if (history.size > MAX_HISTORIES) history.delete(history.keys().next().value);
  }

  function summary(record) {
    return record && { id: record.id, expiresAt: record.expiresAt, screenshot: record.screenshot };
  }

  function failure(scope, { jobId, capture, kind = 'action' } = {}) {
    if (records.size >= MAX_RECORDS) expire(records.values().next().value);
    const id = randomUUID();
    const record = {
      id, jobId, kind, expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      steps: [...(history.get(scope)?.steps || [])], screenshot: 'omitted',
    };
    record.timer = setTimeout(() => expire(record), ttlMs);
    record.timer.unref();
    records.set(id, record);
    if (jobId) byJob.set(jobId, id);
    if (capture && activeImages < 2) {
      activeImages++;
      record.screenshot = 'pending';
      const stop = new AbortController();
      const work = Promise.resolve().then(capture).catch(() => undefined).finally(() => { activeImages--; });
      record.pending = Promise.race([work, delay(IMAGE_TIMEOUT_MS, undefined, { signal: stop.signal, ref: false })])
        .then(image => {
          if (!records.has(id)) return;
          if (image && image.bytes <= MAX_IMAGE_BYTES) {
            record.image = image;
            record.screenshot = 'available';
          } else record.screenshot = 'omitted';
        }).finally(() => { stop.abort(); record.pending = undefined; });
    }
    return summary(record);
  }

  async function read(id, image) {
    const record = UUID.test(id) && records.get(id);
    if (!record) {
      throw Object.assign(Error('The local failure diagnostic is no longer available.'), { code: 'diagnostic_missing' });
    }
    if (image && record.pending) await record.pending;
    if (!records.has(id)) {
      throw Object.assign(Error('The local failure diagnostic is no longer available.'), { code: 'diagnostic_missing' });
    }
    return { ...summary(record), kind: record.kind, steps: record.steps, ...(image && record.image && { image: record.image }) };
  }

  return {
    note, failure, read,
    job: id => summary(records.get(byJob.get(id))),
    clear() { for (const record of records.values()) expire(record); history.clear(); },
  };
}

function cleanDiagnosticUrl(value) {
  const url = URL.parse(value);
  return Boolean(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    !url.search && !url.hash && !/(?:\b(?:login|log-in|signin|sign-in|sign_in|oauth|auth|account|settings|preferences|billing|messages|inbox|wallet|password|captcha|verification|verify|checkout|payment)\b|\/cdn-cgi\/)/i.test(url.hostname + url.pathname));
}

// Evaluated in an isolated renderer world, returning only an eligibility flag.
function pageCanBeCaptured() {
  const sensitive = /\b(?:sign[ -]?in|log[ -]?in|password|passcode|verification|captcha|security code|two-factor|payment details)\b|登录|验证(?:码)?|口令|密码|支付密码/u;
  if (sensitive.test(document.title.toLowerCase())) return false;
  const sensitiveInputRe = /(?:pass|pwd|secret|token|otp|2fa|totp|card|cvv|cvc|ssn|pin|auth|login)/i;
  const checkRoot = (root, depth = 0) => {
    if (!root || depth > 6) return true;
    const nodes = root.querySelectorAll('*');
    if (nodes.length > 5000) return false;
    for (const element of nodes) {
      if (element.matches('iframe,frame,object,embed,portal,dialog[open],[role=dialog],input[type=password],input[type=email],input[autocomplete*=cc-],input[autocomplete=one-time-code],input[autocomplete*=password]')) {
        return false;
      }
      if (element.matches('input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]):not([type=search]):not([type=hidden]),textarea,[contenteditable=true],[contenteditable=""]')) {
        const meta = `${element.name || ''} ${element.id || ''} ${element.placeholder || ''} ${element.getAttribute('aria-label') || ''}`;
        if (sensitiveInputRe.test(meta)) return false;
      }
      if (element.shadowRoot && !checkRoot(element.shadowRoot, depth + 1)) return false;
    }
    return true;
  };
  if (!checkRoot(document)) return false;
  if (!document.body) return false;
  const text = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let body = '';
  for (let node = text.nextNode(); node && body.length < 12000; node = text.nextNode()) {
    if (!node.parentElement?.closest('script,style,template')) body += ' ' + node.data.slice(0, 12000 - body.length);
  }
  if (sensitive.test(body.toLowerCase())) return false;
  return true;
}

async function fallbackScreenshot(engine) {
  let hasNativeImage = false;
  try { hasNativeImage = Boolean(require('electron')?.nativeImage?.createFromBuffer); } catch {}
  // Capture viewport without clip.scale < 1 so Chromium 158 RenderWidgetHostView is never poisoned (#R1 / #F9).
  const { data } = await engine.command('Page.captureScreenshot', {
    format: 'jpeg',
    quality: hasNativeImage ? 55 : 45,
    fromSurface: true,
    optimizeForSpeed: true,
  });
  if (typeof data !== 'string' || !data || data.length > MAX_IMAGE_BYTES * 16) return null;
  const buf = Buffer.from(data, 'base64');
  if (hasNativeImage) {
    try {
      const img = require('electron').nativeImage.createFromBuffer(buf);
      if (img && !img.isEmpty()) return { native: img };
    } catch {}
  }
  const dims = jpegDimensions(buf);
  if (!dims) return null;
  return { rawBuffer: buf, width: dims.width, height: dims.height };
}

function captureFailureImage(entry, type, options = {}) {
  if (!entry || !imageTypes.has(type) || options.privateInput?.() || entry.handoff?.verification ||
      entry.engine.nativeDialogs?.current) return undefined;
  const contents = entry.view.webContents;
  if (!contents || contents.isDestroyed()) return undefined;
  const url = contents.getURL();
  const signals = entry.engine.signals;
  const version = signals.visualVersion;
  const frame = contents.mainFrame;
  if (!cleanDiagnosticUrl(url)) return undefined;
  const stillPage = () => !contents.isDestroyed() &&
    (typeof contents.isLoadingMainFrame !== 'function' || !contents.isLoadingMainFrame()) &&
    contents.getURL() === url &&
    contents.mainFrame === frame && !options.privateInput?.() && !entry.handoff?.verification && !entry.engine.nativeDialogs?.current;
  const stillCurrent = () => stillPage() && signals.visualVersion === version;
  return async () => {
    if (!stillCurrent()) return undefined;
    const script = { code: `(${pageCanBeCaptured.toString()})()` };
    if (await contents.executeJavaScriptInIsolatedWorld(1017, [script]).catch(() => false) !== true || !stillCurrent()) return undefined;
    let nativeImg = typeof contents.capturePage === 'function'
      ? await contents.capturePage({ x: 0, y: 0, width: 0, height: 0 }, { stayHidden: true }).catch(() => null)
      : null;
    let rawFallback = null;
    if ((!nativeImg || nativeImg.isEmpty?.()) && stillCurrent()) {
      const fb = await fallbackScreenshot(entry.engine).catch(() => null);
      if (fb?.native) nativeImg = fb.native;
      else if (fb?.rawBuffer) rawFallback = fb;
    }
    if (!stillCurrent() ||
        await contents.executeJavaScriptInIsolatedWorld(1017, [script]).catch(() => false) !== true || !stillCurrent()) {
      return undefined;
    }
    if (nativeImg && !nativeImg.isEmpty?.()) {
      const size = nativeImg.getSize();
      const scale = Math.min(1, 560 / size.width, 360 / size.height);
      const small = scale < 1 ? nativeImg.resize({
        width: Math.max(1, Math.floor(size.width * scale)), height: Math.max(1, Math.floor(size.height * scale)),
      }) : nativeImg;
      const jpeg = small.toJPEG(55);
      if (!jpeg.length || jpeg.length > MAX_IMAGE_BYTES) return undefined;
      return { type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64'), bytes: jpeg.length, ...small.getSize() };
    }
    if (rawFallback && rawFallback.rawBuffer.length > 0 && rawFallback.rawBuffer.length <= MAX_IMAGE_BYTES) {
      return {
        type: 'image',
        mimeType: 'image/jpeg',
        data: rawFallback.rawBuffer.toString('base64'),
        bytes: rawFallback.rawBuffer.length,
        width: rawFallback.width,
        height: rawFallback.height,
      };
    }
    return undefined;
  };
}

module.exports = { createFailureDiagnostics, captureFailureImage, privateDiagnosticAction: type => privateTypes.has(type) };
