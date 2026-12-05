'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { openProfileData } = require('./profile-data.cjs');
const { keyInput } = require('./realtime-input.cjs');

const MAX_MACROS = 100;
const MAX_STEPS = 200;

const SENSITIVE_FIELD_RE = /pass(?:word|wd)?|otp|one[-_]?time|2fa|totp|mfa|cvv|cvc|cc[-_]?(?:number|csc|exp)|secret|pin|token/i;

function validMacroStore(data) {
  return data && typeof data === 'object' && Array.isArray(data.macros);
}

function isSensitiveAnchor(anchor = {}) {
  if (anchor.inputType === 'password') return true;
  const fields = [anchor.autocomplete, anchor.nameAttr, anchor.idAttr, anchor.ariaLabel, anchor.placeholder];
  return fields.some(f => typeof f === 'string' && SENSITIVE_FIELD_RE.test(f));
}

// Script injected ONLY into one explicitly chosen window during active manual recording.
// Completely removed when recording stops (zero hooks at rest, #23).
const RECORDER_INSTALL_SCRIPT = `(() => {
  if (window.__tmMacroStop) window.__tmMacroStop();
  const SENSITIVE = /pass(?:word|wd)?|otp|one[-_]?time|2fa|totp|mfa|cvv|cvc|cc[-_]?(?:number|csc|exp)|secret|pin|token/i;

  function isSensitive(el) {
    if (!el) return false;
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') return true;
    const checks = [
      el.getAttribute?.('autocomplete'),
      el.getAttribute?.('name'),
      el.id,
      el.getAttribute?.('aria-label'),
      el.getAttribute?.('placeholder'),
    ];
    return checks.some(v => typeof v === 'string' && SENSITIVE.test(v));
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.getAttribute('data-testid')) return '[data-testid="' + CSS.escape(el.getAttribute('data-testid')) + '"]';
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      const nameAttr = cur.getAttribute('name');
      if (nameAttr) part += '[name="' + CSS.escape(nameAttr) + '"]';
      else if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(c => c.tagName === cur.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function buildAnchor(el) {
    return {
      tag: el.tagName.toLowerCase(),
      inputType: el.tagName === 'INPUT' ? (el.type || 'text').toLowerCase() : '',
      role: el.getAttribute?.('role') || '',
      testId: el.getAttribute?.('data-testid') || '',
      idAttr: el.id || '',
      nameAttr: el.getAttribute?.('name') || '',
      ariaLabel: (el.getAttribute?.('aria-label') || '').trim().slice(0, 120),
      placeholder: (el.getAttribute?.('placeholder') || '').trim().slice(0, 120),
      autocomplete: (el.getAttribute?.('autocomplete') || '').trim().slice(0, 64),
      text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      selector: buildSelector(el),
    };
  }

  function emit(payload) {
    try {
      if (typeof window.__tmMacroEmit === 'function') {
        window.__tmMacroEmit(JSON.stringify(payload));
      }
    } catch {}
  }

  const onClick = e => {
    const target = e.target?.closest?.('button,a,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="switch"],label') || e.target;
    if (!target || target.nodeType !== 1) return;
    if (target.tagName === 'INPUT' && ['text', 'email', 'search', 'url', 'tel', 'number', 'password'].includes((target.type || '').toLowerCase())) return;
    if (target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return;
    if (target.tagName === 'INPUT' && ['checkbox', 'radio'].includes((target.type || '').toLowerCase())) return;
    emit({ type: 'click', anchor: buildAnchor(target) });
  };

  const onChange = e => {
    const target = e.target;
    if (!target || target.nodeType !== 1) return;
    const anchor = buildAnchor(target);
    if (isSensitive(target)) {
      emit({ type: 'skipped_sensitive', reason: 'password_or_otp_protected', anchor: { tag: anchor.tag, idAttr: anchor.idAttr } });
      return;
    }
    if (target.tagName === 'SELECT') {
      emit({ type: 'select', value: String(target.value || ''), anchor });
      return;
    }
    if (target.tagName === 'INPUT' && ['checkbox', 'radio'].includes((target.type || '').toLowerCase())) {
      emit({ type: 'check', checked: Boolean(target.checked), anchor });
      return;
    }
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
      emit({ type: 'fill', value: String(target.value || '').slice(0, 4000), anchor });
    }
  };

  const onKeyDown = e => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    const target = e.target;
    if (!target || target.nodeType !== 1) return;
    emit({ type: 'press', key: e.key, anchor: buildAnchor(target) });
  };

  document.addEventListener('click', onClick, true);
  document.addEventListener('change', onChange, true);
  document.addEventListener('keydown', onKeyDown, true);

  window.__tmMacroStop = () => {
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('change', onChange, true);
    document.removeEventListener('keydown', onKeyDown, true);
    delete window.__tmMacroStop;
    delete window.__tmMacroEmit;
  };
  return { installed: true };
})()`;

const REPLAY_STEP_FN = function replayStep(step) {
  function findTarget(anchor) {
    if (!anchor) return null;
    if (anchor.testId) {
      const el = document.querySelector(`[data-testid="${CSS.escape(anchor.testId)}"]`);
      if (el) return el;
    }
    if (anchor.idAttr) {
      const el = document.getElementById(anchor.idAttr);
      if (el) return el;
    }
    if (anchor.ariaLabel) {
      const el = document.querySelector(`[aria-label="${CSS.escape(anchor.ariaLabel)}"]`);
      if (el) return el;
    }
    if (anchor.selector) {
      try {
        const el = document.querySelector(anchor.selector);
        if (el) return el;
      } catch {}
    }
    if (anchor.text) {
      const candidates = Array.from(document.querySelectorAll(anchor.tag || 'button,a,[role="button"]'));
      const matched = candidates.find(el => (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() === anchor.text);
      if (matched) return matched;
    }
    return null;
  }

  const el = findTarget(step.anchor);
  if (!el) return { ok: false, error: '找不到匹配的目标元素（多锚点均未命中）。' };
  el.scrollIntoView?.({ block: 'center', inline: 'nearest' });

  if (step.type === 'click') {
    el.click();
    return { ok: true };
  }
  if (step.type === 'check') {
    if (Boolean(el.checked) !== Boolean(step.checked)) {
      el.checked = Boolean(step.checked);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { ok: true };
  }
  if (step.type === 'select') {
    el.value = step.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: el.value === step.value };
  }
  if (step.type === 'fill') {
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') {
      return { ok: false, error: '安全策略禁止宏向密码框写入明文。' };
    }
    el.focus?.();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, step.value);
    else el.value = step.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: el.value === step.value };
  }
  if (step.type === 'press') {
    el.focus?.();
    return { ok: true, focused: true };
  }
  return { ok: false, error: '未知宏步骤类型。' };
};

class MacroRecorderManager {
  constructor(store) {
    this.store = store;
    this.active = null; // { windowId, page, steps, startUrl, onBinding, onDestroyed, onNavigate, prevLock, releaseLock }
  }

  static async open(filename) {
    const store = await openProfileData(filename, () => ({ macros: [] }), validMacroStore);
    return new MacroRecorderManager(store);
  }

  list() {
    return {
      recordingWindowId: this.active?.windowId || null,
      recordingStepsCount: this.active?.steps.length || 0,
      macros: structuredClone(this.store.get().macros),
    };
  }

  async startRecording({ windowId, page, setLock }) {
    if (this.active) throw new Error('已有另一个窗口正在录制宏，请先停止当前录制。');
    if (!page || page.isDestroyed()) throw new Error('目标窗口未就绪。');

    const steps = [];
    const startUrl = page.getURL() || 'about:blank';
    let lastRecordedUrl = startUrl;
    const releaseLock = setLock?.(true);

    const onBinding = (_ev, method, params) => {
      if (method !== 'Runtime.bindingCalled' || params?.name !== '__tmMacroEmit') return;
      if (steps.length >= MAX_STEPS) return;
      let parsed;
      try { parsed = JSON.parse(params.payload); } catch { return; }
      if (!parsed || typeof parsed.type !== 'string') return;
      if (parsed.type === 'skipped_sensitive' || isSensitiveAnchor(parsed.anchor)) {
        // Record only a redacted notice, NEVER plaintext password/OTP (#23).
        steps.push({ type: 'skipped_sensitive', reason: 'password_or_otp_protected', at: Date.now() });
        return;
      }
      // Deduplicate consecutive identical fill steps on same element
      const prev = steps.at(-1);
      if (parsed.type === 'fill' && prev?.type === 'fill' && prev.anchor?.selector === parsed.anchor?.selector) {
        prev.value = parsed.value;
        prev.at = Date.now();
        return;
      }
      steps.push({ ...parsed, at: Date.now() });
    };

    const onNavigate = () => {
      if (!this.active || this.active.page !== page) return;
      const committedUrl = page.getURL();
      if (typeof committedUrl === 'string' && /^https?:\/\//i.test(committedUrl)
          && committedUrl !== lastRecordedUrl && steps.length < MAX_STEPS) {
        lastRecordedUrl = committedUrl;
        steps.push({ type: 'navigate', url: committedUrl, at: Date.now() });
      }
      // Reinstall recorder hook cleanly on the newly loaded document while recording is active
      void page.sendCommand('Runtime.evaluate', { expression: RECORDER_INSTALL_SCRIPT }).catch(() => {});
    };

    const onDestroyed = () => {
      void this.abortRecording();
    };

    try {
      await page.sendCommand('Runtime.addBinding', { name: '__tmMacroEmit' });
      await page.sendCommand('Runtime.evaluate', { expression: RECORDER_INSTALL_SCRIPT, returnByValue: true });
      page.debugger.on('message', onBinding);
      page.on('did-finish-load', onNavigate);
      page.once('destroyed', onDestroyed);
      this.active = { windowId, page, steps, startUrl, onBinding, onNavigate, onDestroyed, releaseLock };
      return { recording: true, windowId, startUrl };
    } catch (error) {
      releaseLock?.();
      throw error;
    }
  }

  async teardownActive() {
    const rec = this.active;
    if (!rec) return null;
    this.active = null;
    rec.page.debugger.off('message', rec.onBinding);
    rec.page.off('did-finish-load', rec.onNavigate);
    rec.page.off('destroyed', rec.onDestroyed);
    if (!rec.page.isDestroyed()) {
      await rec.page.sendCommand('Runtime.evaluate', { expression: 'window.__tmMacroStop?.(); void 0;' }).catch(() => {});
      await rec.page.sendCommand('Runtime.removeBinding', { name: '__tmMacroEmit' }).catch(() => {});
    }
    rec.releaseLock?.();
    return rec;
  }

  async abortRecording() {
    await this.teardownActive();
  }

  async stopAndSave({ name } = {}) {
    const rec = await this.teardownActive();
    if (!rec) throw new Error('当前没有进行中的宏录制。');
    const cleanSteps = rec.steps.filter(s => s.type !== 'skipped_sensitive');
    const skippedSensitiveCount = rec.steps.length - cleanSteps.length;
    if (!cleanSteps.length) {
      return { saved: false, skippedSensitiveCount, message: '未捕获到有效非敏感步骤。' };
    }
    const macro = {
      id: randomUUID(),
      name: (typeof name === 'string' && name.trim() ? name.trim() : `宏 ${new Date().toLocaleTimeString()}`).slice(0, 80),
      startUrl: rec.startUrl,
      steps: cleanSteps,
      skippedSensitiveCount,
      createdAt: new Date().toISOString(),
    };
    await this.store.update(data => {
      data.macros.unshift(macro);
      if (data.macros.length > MAX_MACROS) data.macros.length = MAX_MACROS;
    });
    return { saved: true, macro, skippedSensitiveCount };
  }

  async deleteMacro(id) {
    let removed = false;
    await this.store.update(data => {
      const before = data.macros.length;
      data.macros = data.macros.filter(m => m.id !== id);
      removed = data.macros.length !== before;
    });
    return { removed };
  }

  async replay({ id, page, setLock, stepDelayMs = 120, navigateToStart = false } = {}) {
    if (this.active) throw new Error('正在录制宏期间无法回放，请先停止录制。');
    const macro = this.store.get().macros.find(m => m.id === id);
    if (!macro) throw new Error('找不到指定的宏。');
    if (!page || page.isDestroyed()) throw new Error('目标窗口未就绪。');

    // Verify target page matches the recorded starting page origin/document before dispatching any step.
    if (macro.startUrl && /^https?:\/\//i.test(macro.startUrl) && macro.steps[0]?.type !== 'navigate') {
      const expected = URL.parse(macro.startUrl);
      let current = URL.parse(page.getURL() || '');
      if (expected && (!current || current.origin !== expected.origin || current.pathname !== expected.pathname)) {
        if (navigateToStart === true) {
          await page.loadURL(macro.startUrl, { timeoutMs: 25_000 });
          current = URL.parse(page.getURL() || '');
        }
        if (!current || current.origin !== expected.origin || current.pathname !== expected.pathname) {
          return {
            ok: false,
            completed: 0,
            total: macro.steps.length,
            code: 'macro_origin_mismatch',
            error: `当前页面与宏录制起始页不一致（预期 ${expected.origin}${expected.pathname}），已中止回放以防误操作。`,
          };
        }
      }
    }

    const releaseLock = setLock?.(true);
    let completed = 0;
    try {
      for (const step of macro.steps) {
        if (step.type === 'navigate') {
          if (page.getURL() !== step.url) {
            await page.loadURL(step.url, { timeoutMs: 25_000 });
          }
          completed++;
          continue;
        }
        const expr = `(${REPLAY_STEP_FN.toString()})(${JSON.stringify(step)})`;
        const evalRes = await page.sendCommand('Runtime.evaluate', { expression: expr, returnByValue: true });
        const out = evalRes?.result?.value;
        if (!out?.ok) {
          return { ok: false, completed, total: macro.steps.length, error: out?.error || '步骤回放失败' };
        }
        if (step.type === 'press') {
          const spec = keyInput(step.key);
          if (!spec) {
            return { ok: false, completed, total: macro.steps.length, error: `不支持的按键：${step.key}` };
          }
          const { commands, ...input } = spec;
          await page.sendCommand('Input.dispatchKeyEvent', {
            ...input,
            type: 'keyDown',
            ...(step.key === 'Enter' ? { text: '\r' } : {}),
            ...(commands ? { commands } : {}),
          });
          await page.sendCommand('Input.dispatchKeyEvent', {
            ...input,
            type: 'keyUp',
          });
        }
        completed++;
        if (stepDelayMs > 0) await delay(stepDelayMs);
      }
      return { ok: true, completed, total: macro.steps.length };
    } catch (error) {
      return { ok: false, completed, total: macro.steps.length, error: error?.message || String(error) };
    } finally {
      releaseLock?.();
    }
  }
}

module.exports = { MacroRecorderManager, isSensitiveAnchor };
