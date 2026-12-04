'use strict';

class Handoff {
  revision = 0;
  verification;
  receipt;
  waiters = new Set();
  closed = false;

  request(reason, jobId) {
    this.verification = { reason, requestedAt: this.verification?.requestedAt || new Date().toISOString(),
      jobId: jobId || this.verification?.jobId };
    return { ready: false, after: this.revision, verification: this.verification };
  }

  complete(details) {
    this.verification = undefined;
    this.receipt = { ready: true, after: ++this.revision, ...details };
    for (const settle of this.waiters) settle(this.receipt);
  }

  expireObservation() {
    if (!this.verification || this.verification.observation !== 'watching') return;
    this.verification = { ...this.verification, observation: 'expired' };
    this.receipt = { ready: false, expired: true, after: ++this.revision };
    for (const settle of this.waiters) settle(this.receipt);
  }

  wait(after, timeoutMs = 25000, signal) {
    const baseline = after ?? this.revision;
    if (!Number.isSafeInteger(baseline) || baseline < 0 || baseline > this.revision) throw Error('无效的人工交还版本。');
    if (this.closed) return Promise.resolve({ ready: false, after: this.revision, closed: true });
    if (this.revision > baseline) return Promise.resolve(this.receipt);
    if (this.verification?.observation === 'expired') return Promise.resolve(this.receipt);
    if (after === undefined && !this.verification) return Promise.resolve({ ready: true, after: this.revision });
    if (this.waiters.size >= 16) throw Error('当前窗口已有等待交还的连接。');
    const duration = Number.isFinite(timeoutMs) ? Math.max(50, Math.min(30000, timeoutMs)) : 25000;
    return new Promise((resolve, reject) => {
      const settle = (receipt, error) => {
        clearTimeout(timer);
        this.waiters.delete(settle);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(receipt);
      };
      const abort = () => settle(undefined, signal.reason);
      const timer = setTimeout(() => settle({ ready: false, after: this.revision }), duration);
      this.waiters.add(settle);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }

  close() {
    this.closed = true;
    for (const settle of this.waiters) settle({ ready: false, after: this.revision, closed: true });
  }
}

module.exports = { Handoff };
