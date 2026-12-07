'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const dialogTypes = new Set(['alert', 'confirm', 'prompt']);

function bridgeUnsupportedPrompt(bindingName) {
  const notify = globalThis[bindingName];
  const original = globalThis.prompt;
  if (typeof notify !== 'function') return;
  delete globalThis[bindingName];
  if (typeof original !== 'function' || !Function.prototype.toString.call(original).includes('[native code]')) return;
  globalThis.prompt = function (...args) {
    try {
      return Reflect.apply(original, this, args);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'prompt() is not supported.') throw error;
      try { notify(typeof args[0] === 'string' ? args[0].slice(0, 500) : ''); } catch {}
      return null;
    }
  };
}

class NativeDialogs {
  constructor(contents, { canKeepOpen, onChange, offscreen }) {
    this.contents = contents;
    this.canKeepOpen = canKeepOpen;
    this.onChange = onChange;
    this.waiters = new Set();
    this.running = 0;
    this.activeDialogPolicy = null;
    this.promptSessions = new Map();
    if (offscreen) {
      this.promptBinding = `__taskmasterPrompt_${randomUUID().replaceAll('-', '')}`;
      this.promptSource = `(${bridgeUnsupportedPrompt.toString()})(${JSON.stringify(this.promptBinding)})`;
      this.promptSessions.set(undefined, undefined);
    }

    // Electron 45.5.0's dialog bridge otherwise opens an unowned OS message
    // box for offscreen pages, even when CDP can already dismiss the renderer.
    const defaults = contents.rawListeners('-run-dialog');
    for (const listener of defaults) contents.off('-run-dialog', listener);
    contents.on('-run-dialog', (info, respond) => {
      const dialog = this.open(info.dialogType, info.messageText);
      if (!dialog) return respond(false, '');
      dialog.nativeRespond = (accepted, text) => {
        if (dialog.closed) return;
        try { respond(accepted, text); }
        finally { this.closeRecord(dialog); }
      };
      if (this.activeDialogPolicy?.accept && dialogTypes.has(info.dialogType)) {
        const promptText = info.dialogType === 'prompt' ? (this.activeDialogPolicy.promptText || '') : '';
        this.activeDialogPolicy.handled.push({
          ...dialog.info,
          state: 'accepted',
          ...(info.dialogType === 'prompt' && promptText ? { promptText } : {}),
        });
        dialog.nativeRespond(true, promptText);
      } else if (this.shouldDismiss() || !defaults.length) {
        void this.dismiss(dialog).catch(() => {});
      } else {
        dialog.forwarded = true;
        for (const listener of defaults) listener.call(contents, info, dialog.nativeRespond);
      }
    });
    contents.debugger.on('message', (_event, method, params, sessionId) => {
      if (this.promptBinding && method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
        this.promptSessions.set(params.sessionId, undefined);
        if (this.promptSessions.get(undefined)) void this.preparePromptSession(params.sessionId);
      } else if (this.promptBinding && method === 'Target.detachedFromTarget') {
        this.promptSessions.delete(params.sessionId);
      } else if (this.promptBinding && method === 'Runtime.bindingCalled' && params.name === this.promptBinding) {
        if (!this.current) {
          const dialog = this.open('prompt', params.payload);
          dialog.cancelled = true;
          this.closeRecord(dialog);
        }
      }
      if (method === 'Page.javascriptDialogOpening') {
        // Explicit navigate/reload/back/agent-close auto-accepts beforeunload inside CdpPageAdapter (#N9).
        // When idle (running === 0), beforeunload stays untouched so waitForBeforeUnload close protection works.
        // During an active agent action (e.g. clicking a link on a dirty page), intercept beforeunload too so CDP never freezes 30s!
        const allowBeforeUnloadHere = params.type === 'beforeunload' && this.running > 0 && !(this.contents?._allowBeforeUnload > 0);
        const policy = this.activeDialogPolicy;
        const explicitPolicy = Boolean(policy && (policy.action === 'accept' || policy.action === 'dismiss') && dialogTypes.has(params.type));
        const shouldAutoAccept = Boolean(explicitPolicy && policy.action === 'accept');
        const shouldAutoDismissExplicit = Boolean(explicitPolicy && policy.action === 'dismiss');
        const dialog = this.open(params.type, params.message, sessionId || undefined, allowBeforeUnloadHere, explicitPolicy);
        if (dialog && shouldAutoAccept) {
          const promptText = params.type === 'prompt' ? (policy.promptText || '') : '';
          policy.handled.push({
            ...dialog.info,
            state: 'accepted',
            ...(params.type === 'prompt' && promptText ? { promptText } : {}),
          });
          void this.accept(dialog, promptText).catch(() => {});
        } else if (dialog && shouldAutoDismissExplicit) {
          policy.handled.push({
            ...dialog.info,
            state: 'dismissed',
          });
          void this.dismiss(dialog).catch(() => {});
        } else if (dialog) {
          queueMicrotask(() => {
            if (this.current === dialog && this.shouldDismiss()) void this.dismiss(dialog).catch(() => {});
          });
        }
      } else if (method === 'Page.javascriptDialogClosed' && this.current) {
        this.closeRecord(this.current);
      }
    });
    if (this.promptBinding) contents.debugger.on('detach', () => {
      this.promptSessions.clear();
      this.promptSessions.set(undefined, undefined);
    });
    contents.on('did-start-navigation', (details, _url, sameDocument, mainFrame) => {
      if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? sameDocument)) this.clear();
    });
  }

  shouldDismiss() {
    return this.running > 0 || !this.canKeepOpen();
  }

  preparePromptSession(sessionId) {
    const existing = this.promptSessions.get(sessionId);
    if (existing) return existing;
    const debuggerSession = this.contents.debugger;
    const ready = Promise.resolve().then(async () => {
      if (!debuggerSession.isAttached()) debuggerSession.attach('1.3');
      await debuggerSession.sendCommand('Runtime.addBinding', { name: this.promptBinding }, sessionId);
      // Electron 45.5.0 rejects window.prompt() in renderer/window_setup.cc
      // before any native dialog event. Match that exact failure on offscreen pages.
      await debuggerSession.sendCommand('Page.addScriptToEvaluateOnNewDocument',
        { source: this.promptSource, runImmediately: true }, sessionId);
    }).catch(() => {
      if (this.promptSessions.get(sessionId) === ready) this.promptSessions.set(sessionId, undefined);
    });
    this.promptSessions.set(sessionId, ready);
    return ready;
  }

  open(type, message, sessionId, allowBeforeUnload = false, suppressInterrupt = false) {
    if (!dialogTypes.has(type) && !(allowBeforeUnload && type === 'beforeunload')) return undefined;
    if (this.current) return this.current;
    const dialog = {
      sessionId: sessionId || undefined,
      info: {
        kind: 'dialog',
        type,
        dialogType: type,
        message: String(message ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500),
      },
    };
    this.current = dialog;
    this.last = { ...dialog.info, state: 'open' };
    this.onChange();
    if (!suppressInterrupt) {
      for (const notify of this.waiters) notify(dialog);
    }
    return dialog;
  }

  async accept(dialog = this.current, promptText = '') {
    if (!dialog || dialog.closed) return true;
    if (dialog.dismissal) return dialog.dismissal;
    if (dialog.nativeRespond) {
      if (dialog.forwarded) this.contents.emit('-cancel-dialogs', { resetState: false });
      dialog.nativeRespond(true, dialog.info.type === 'prompt' ? String(promptText || '') : '');
      return true;
    }
    const debuggerSession = this.contents.debugger;
    const cmdParams = {
      accept: true,
      ...(dialog.info.type === 'prompt' ? { promptText: String(promptText || '') } : {}),
    };
    dialog.dismissal = Promise.race([
      Promise.resolve().then(() => debuggerSession.sendCommand('Page.handleJavaScriptDialog', cmdParams, dialog.sessionId))
        .then(() => true, () => false),
      delay(750, false, { ref: false }),
    ]).then(accepted => {
      if (accepted && this.current === dialog) this.closeRecord(dialog);
      return accepted || dialog.closed;
    });
    return dialog.dismissal;
  }

  closeRecord(dialog) {
    dialog.closed = true;
    if (this.current !== dialog) return;
    this.current = undefined;
    this.last = dialog.cancelled ? { ...dialog.info, state: 'dismissed' } : undefined;
    this.onChange();
  }

  clear() {
    if (this.current || !this.last) return;
    this.last = undefined;
    this.onChange();
  }

  async dismiss(dialog = this.current) {
    if (!dialog || dialog.closed) return Boolean(dialog?.cancelled);
    if (dialog.dismissal) return dialog.dismissal;
    dialog.cancelled = true;
    if (dialog.nativeRespond) {
      // Cancel Electron's existing native UI, then resume the page. For an
      // automatic alert the original MessageBox handler has not run at all.
      if (dialog.forwarded) this.contents.emit('-cancel-dialogs', { resetState: false });
      dialog.nativeRespond(false, '');
      return true;
    }
    const debuggerSession = this.contents.debugger;
    dialog.dismissal = Promise.race([
      Promise.resolve().then(() => debuggerSession.sendCommand('Page.handleJavaScriptDialog', { accept: false }, dialog.sessionId))
        .then(() => true, () => false),
      delay(750, false, { ref: false }),
    ]).then(dismissed => {
      if (dismissed && this.current === dialog) this.closeRecord(dialog);
      return dismissed || dialog.closed;
    });
    return dialog.dismissal;
  }

  async runAction(options, perform) {
    const started = performance.now();
    const receipt = async (dialog, dispatched) => {
      const dismissed = dialog.forwarded && dispatched === false ? false : await this.dismiss(dialog);
      return {
        ok: false, verified: false, type: options.type, code: 'native_dialog',
        feedback: dismissed ? 'A native JavaScript dialog interrupted the action and was dismissed. Observe the page before continuing.'
          : 'A native JavaScript dialog blocked the action. Close the tab or dismiss the dialog before continuing.',
        blocker: { ...dialog.info, state: dismissed ? 'dismissed' : 'open' },
        outcome: { state: dismissed ? 'dialog_dismissed' : 'awaiting_confirmation',
          ...(dispatched === false && { dispatched: false }) },
        elapsedMs: Math.round(performance.now() - started),
      };
    };
    const policy = (options?.dialogAction === 'accept' || options?.dialogAction === 'dismiss')
      ? {
          action: options.dialogAction,
          accept: options.dialogAction === 'accept',
          promptText: options.dialogAction === 'accept' && typeof options.promptText === 'string' ? options.promptText.slice(0, 500) : '',
          handled: [],
        }
      : null;
    // Never auto-accept a pre-existing dialog that predates the requested action (#DB-P1-3).
    if (this.current) return receipt(this.current, false);
    this.clear();
    this.running++;
    const prevPolicy = this.activeDialogPolicy;
    let policyArmed = false;
    const armDialogPolicy = () => {
      if (policy && !policyArmed && !interruption.signal.aborted) {
        policyArmed = true;
        this.activeDialogPolicy = policy;
      }
    };
    const interruption = new AbortController();
    let opened;
    const notice = Promise.withResolvers();
    const onDialog = dialog => {
      opened ||= dialog;
      interruption.abort(new Error('A native dialog interrupted the browser action.'));
      notice.resolve();
    };
    this.waiters.add(onDialog);
    const work = Promise.resolve().then(async () => {
      if (this.promptBinding) await Promise.all([...this.promptSessions.keys()].map(sessionId => this.preparePromptSession(sessionId)));
      return perform(interruption.signal, armDialogPolicy);
    }).finally(() => {
      this.running--;
      if (this.activeDialogPolicy === policy) this.activeDialogPolicy = prevPolicy;
    });
    try {
      const result = await Promise.race([work, notice.promise]);
      if (opened) return receipt(opened);
      if (policy?.handled.length && result && typeof result === 'object') {
        const dialogHandled = policy.handled.length === 1 ? policy.handled[0] : policy.handled;
        const autoVerified = !result.verified && result.ok === true && !options?.waitFor && !result.blocker;
        return {
          ...result,
          ...(autoVerified ? {
            verified: true,
            feedback: policy.action === 'dismiss'
              ? 'The native dialog was dismissed as requested.'
              : 'The native dialog was accepted as requested.',
            ...(result.outcome ? { outcome: { ...result.outcome, state: 'confirmed' } } : {}),
          } : {}),
          dialogHandled,
        };
      }
      return result;
    } catch (error) {
      if (opened) return receipt(opened);
      throw error;
    } finally {
      this.waiters.delete(onDialog);
    }
  }
}

module.exports = { NativeDialogs };
