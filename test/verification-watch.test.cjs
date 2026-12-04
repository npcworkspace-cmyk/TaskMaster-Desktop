'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Handoff } = require('../src/handoff.cjs');
const { MAX_VERIFICATION_WATCH_MS, startVerificationWatch, validVerificationWatch } = require('../src/verification-watch.cjs');

function clock() {
  let now = 0, sequence = 0;
  const timers = new Map();
  return {
    now: () => now,
    schedule(callback, delay) {
      const id = ++sequence;
      timers.set(id, { time: now + delay, callback });
      return id;
    },
    cancel: id => timers.delete(id),
    async advance(duration) {
      const target = now + duration;
      while (timers.size) {
        const [id, next] = [...timers].sort((a, b) => a[1].time - b[1].time)[0];
        if (next.time > target) break;
        now = next.time;
        timers.delete(id);
        await next.callback();
      }
      now = target;
    },
    timers,
  };
}

test('verification watch requires a seen challenge and two ready samples on the same committed page', async () => {
  const time = clock();
  let ready = 0, expired = 0;
  const signals = [
    { ready: true, revision: 1 }, { ready: true, revision: 1 }, { challenge: true, revision: 2 },
    { ready: true, revision: 3 }, { ready: true, revision: 4 }, { ready: true, revision: 4 },
  ];
  startVerificationWatch({ ...time, intervalMs: 10,
    probe: () => signals.shift(), onReady: () => ready++, onExpired: () => expired++,
  });
  await time.advance(49);
  assert.equal(ready, 0);
  await time.advance(1);
  assert.equal(ready, 1);
  assert.equal(expired, 0);
  assert.equal(time.timers.size, 0);
});

test('the 30 minute cutoff publishes one expiry, stops sampling and requires a separate handback', async () => {
  const time = clock();
  const handoff = new Handoff();
  const request = handoff.request('Test challenge');
  request.verification.observation = 'watching';
  let samples = 0;
  startVerificationWatch({ ...time, maxWaitMs: 2 * MAX_VERIFICATION_WATCH_MS, intervalMs: 60_000,
    probe: () => ({ challenge: ++samples > 0 }),
    onReady: () => assert.fail('must remain paused'),
    onExpired: () => handoff.expireObservation(),
  });
  const waiting = handoff.wait(request.after);
  await time.advance(MAX_VERIFICATION_WATCH_MS - 1);
  assert.equal(handoff.verification.observation, 'watching');
  await time.advance(1);
  assert.deepEqual(await waiting, { ready: false, expired: true, after: 1 });
  assert.equal(handoff.verification.observation, 'expired');
  assert.deepEqual(await handoff.wait(1), { ready: false, expired: true, after: 1 });
  const atCutoff = samples;
  await time.advance(MAX_VERIFICATION_WATCH_MS);
  assert.equal(samples, atCutoff);
  handoff.complete();
  assert.deepEqual(await handoff.wait(1), { ready: true, after: 2 });
});

test('explicit confirmation or tab closure can cancel an in-flight observation', async () => {
  const time = clock();
  const sample = Promise.withResolvers();
  const watch = startVerificationWatch({ ...time, probe: () => sample.promise,
    onReady: () => assert.fail('already handed back'), onExpired: () => assert.fail('tab closed'),
  });
  const running = time.advance(0);
  watch.stop();
  sample.resolve({ challenge: true });
  await running;
  assert.equal(time.timers.size, 0);
});

test('verification selectors must describe both the challenge and the ready state', () => {
  assert.equal(validVerificationWatch(undefined), true);
  assert.equal(validVerificationWatch({ challengeSelector: '#challenge', readySelector: '#ready' }), true);
  for (const value of [null, [], { challengeSelector: '#challenge' },
    { challengeSelector: '#challenge', readySelector: ' ' }, { challengeSelector: '#challenge', readySelector: 'a'.repeat(301) }]) {
    assert.equal(validVerificationWatch(value), false);
  }
});
