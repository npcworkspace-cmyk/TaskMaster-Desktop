'use strict';

const PROFILE_LEASE_ACTIONS = new Set(['act', 'batch', 'setViewport', 'requestVerification', 'resumeVerification',
  'requestCollection', 'submitJob', 'resumeJob', 'rerunScript', 'crawl', 'fanout']);

function createAgentProfileLeases() {
  const profiles = new Map();

  function drop(profileId, owner, taskId, task) {
    if (profiles.get(profileId) !== owner || owner.tasks.get(taskId) !== task) return;
    owner.tasks.delete(taskId);
    if (!owner.tasks.size) profiles.delete(profileId);
  }

  function ownerFor(profileId) {
    const owner = profiles.get(profileId);
    if (owner) for (const [taskId, task] of owner.tasks) {
      if (task.retained && !task.retained()) drop(profileId, owner, taskId, task);
    }
    return profiles.get(profileId);
  }

  return {
    owner: ownerFor,
    async run(profileId, { sessionId, name, taskId }, work) {
      let owner = ownerFor(profileId);
      if (owner && owner.sessionId !== sessionId) throw Object.assign(Error('此 Profile 正被另一位 Agent 使用。'), { code: 'profile_busy' });
      if (!owner) {
        owner = { sessionId, name, tasks: new Map() };
        profiles.set(profileId, owner);
      }
      let task = owner.tasks.get(taskId);
      if (!task) {
        task = { pending: new Set() };
        owner.tasks.set(taskId, task);
      }
      if (task.finishing) throw Object.assign(Error('此任务正在释放 Profile。'), { code: 'task_closing' });
      task.retained = undefined;
      const operation = Promise.resolve().then(work);
      task.pending.add(operation);
      try {
        const result = await operation;
        task.confirmed = true;
        return result;
      } finally {
        task.pending.delete(operation);
        if (!task.pending.size && !task.confirmed && !task.finishing) drop(profileId, owner, taskId, task);
      }
    },
    prepareFinish(sessionId, taskId, disconnect) {
      const closing = [];
      for (const [profileId, owner] of profiles) {
        if (owner.sessionId !== sessionId) continue;
        for (const [id, task] of owner.tasks) {
          if (!disconnect && id !== taskId) continue;
          task.finishing = true;
          closing.push({ profileId, pending: [...task.pending], release(retained) {
            if (retained()) {
              task.finishing = false;
              task.retained = retained;
            } else drop(profileId, owner, id, task);
          } });
        }
      }
      return closing;
    },
    forceRelease(profileId) {
      return profiles.delete(profileId);
    },
  };
}

module.exports = { createAgentProfileLeases, PROFILE_LEASE_ACTIONS };
