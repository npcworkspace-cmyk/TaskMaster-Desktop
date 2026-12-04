'use strict';

const { randomUUID } = require('node:crypto');

const MAX_TEMPORARY_PROFILES = 12;
const RETIRED_TTL_MS = 120_000;

function temporaryProfileError(code, message) {
  return Object.assign(Error(message), { code });
}

function createTemporaryProfiles(sessionFor, limit = MAX_TEMPORARY_PROFILES) {
  const slots = [];
  const leases = new Map();
  const retired = new Map();
  const keyFor = ({ sessionId, taskId }) => sessionId + ':' + taskId;
  const disconnected = sessionId => (retired.get(sessionId) || 0) > Date.now();

  function acquire(scope) {
    if (!scope?.sessionId || !scope?.taskId) {
      throw temporaryProfileError('temporary_task_required', '临时 Profile 需要本机 MCP 连接和明确的 taskId。');
    }
    const now = Date.now();
    for (const [id, expires] of retired) if (expires <= now) retired.delete(id);
    if (disconnected(scope.sessionId)) throw temporaryProfileError('task_closed', '此 MCP 连接已结束。');
    const key = keyFor(scope);
    const current = leases.get(key);
    if (current) {
      if (current.closing) throw temporaryProfileError('task_closing', '此任务正在回收临时 Profile。');
      return current;
    }
    let slot = slots.find(candidate => !candidate.inUse && !candidate.quarantined);
    if (!slot && slots.length < limit) {
      const partition = `taskmaster-temporary-${slots.length + 1}`;
      slot = { partition, session: sessionFor(partition) };
      slots.push(slot);
    }
    if (!slot) throw temporaryProfileError('temporary_profile_capacity', '临时 Profile 已满，请先结束一个任务后再重试。');
    slot.inUse = true;
    const lease = { id: randomUUID(), key, scope, slot, pending: new Set() };
    leases.set(key, lease);
    return lease;
  }

  async function open(scope, createWindow) {
    const lease = acquire(scope);
    const operation = Promise.resolve().then(() => createWindow(lease));
    lease.pending.add(operation);
    try { return await operation; }
    finally { lease.pending.delete(operation); }
  }

  function prepareFinish(sessionId, taskId, disconnect) {
    if (disconnect) {
      if (retired.size >= 1024) retired.delete(retired.keys().next().value);
      retired.set(sessionId, Date.now() + RETIRED_TTL_MS);
    }
    return [...leases.values()].filter(lease => {
      if (lease.scope.sessionId !== sessionId || (!disconnect && lease.scope.taskId !== taskId)) return false;
      lease.closing = true;
      return true;
    });
  }

  function release(lease) {
    if (lease.releasing) return lease.releasing;
    const { slot } = lease;
    lease.releasing = (async () => {
      try {
        await slot.session.closeAllConnections();
        await Promise.all([slot.session.clearData(), slot.session.clearAuthCache()]);
        return true;
      } catch {
        // A slot that could not be sanitized must never be assigned to a new task.
        slot.quarantined = true;
        return false;
      } finally {
        leases.delete(lease.key);
        slot.inUse = false;
      }
    })();
    return lease.releasing;
  }

  return { open, prepareFinish, release, disconnected };
}

module.exports = { createTemporaryProfiles };
