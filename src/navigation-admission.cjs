'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

function createNavigationAdmission(limit = 6) {
  const lanes = new Map();
  const keyFor = (profileId, url) => {
    const page = URL.parse(url);
    return page && ['https:', 'http:'].includes(page.protocol) ? profileId + '\0' + page.origin : null;
  };

  function grant(key, lane) {
    if (lane.timer) return;
    const delay = lane.until - performance.now();
    if (delay > 0) {
      if (!lane.waiters.length && lane.active) return;
      lane.timer = sleep(Math.ceil(delay), undefined, { ref: false }).then(() => {
        lane.timer = undefined;
        grant(key, lane);
      });
      return;
    }
    while (lane.waiters.length && lane.active < limit) {
      const waiter = lane.waiters.shift();
      clearTimeout(waiter.timer);
      lane.active++;
      waiter.resolve();
    }
    if (lane.active === 0 && !lane.waiters.length) lanes.delete(key);
  }

  return {
    async run(profileId, url, work) {
      const key = keyFor(profileId, url);
      if (!key) return work();
      let lane = lanes.get(key);
      if (!lane) {
        lane = { active: 0, until: 0, waiters: [] };
        lanes.set(key, lane);
      }
      if (lane.waiters.length >= 32) throw Object.assign(Error('此 Profile 的站点导航队列已满。'), { code: 'origin_busy' });
      await new Promise((resolve, reject) => {
        const waiter = { resolve };
        waiter.timer = setTimeout(() => {
          lane.waiters.splice(lane.waiters.indexOf(waiter), 1);
          reject(Object.assign(Error('此 Profile 的站点导航仍在排队，请稍后重试。'), { code: 'origin_busy' }));
          grant(key, lane);
        }, 12_000);
        lane.waiters.push(waiter);
        grant(key, lane);
      });
      try { return await work(); }
      finally {
        lane.active--;
        grant(key, lane);
      }
    },
    backOff(profileId, url) {
      const key = keyFor(profileId, url);
      const lane = lanes.get(key);
      if (lane) lane.until = Math.max(lane.until, performance.now() + 1500);
    },
  };
}

async function loadWithinDeadline(page, destination, timeoutMs = 24_000) {
  const limit = Number.isFinite(timeoutMs) ? Math.max(3_000, Math.min(60_000, Math.floor(timeoutMs))) : 24_000;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(Error(`页面加载超时（${Math.round(limit / 1000)}s）。`), { code: 'navigation_timeout', timeoutMs: limit }));
      try {
        if (!page.isDestroyed?.()) page.stop?.();
      } catch {}
    }, limit);
  });
  try { return await Promise.race([page.loadURL(destination, { timeoutMs: limit }), deadline]); }
  finally { clearTimeout(timer); }
}

module.exports = { createNavigationAdmission, loadWithinDeadline };
