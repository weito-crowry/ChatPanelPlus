import assert from 'node:assert/strict';
import test from 'node:test';
import { retryCandidateLookup } from '../src/content/codexbridge-auto-watch-retry.ts';

function virtualClock(start = 10_000) {
  let now = start;
  let nextId = 0;
  const timers = new Map<number, { when: number; callback: () => void }>();
  const setTimer = (callback: () => void, milliseconds: number) => {
    const id = ++nextId;
    timers.set(id, { when: now + milliseconds, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clearTimer = (timer: ReturnType<typeof setTimeout>) => { timers.delete(timer as unknown as number); };
  async function advance(milliseconds: number) {
    const end = now + milliseconds;
    while (true) {
      const due = [...timers.entries()].filter(([, timer]) => timer.when <= end).sort((a, b) => a[1].when - b[1].when)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].when; due[1].callback();
      await Promise.resolve();
    }
    now = end;
    await Promise.resolve();
  }
  return { now: () => now, setTimer, clearTimer, advance, pendingTimers: () => timers.size };
}

const classify = (value: unknown) => value && typeof value === 'object' && 'failed' in value
  ? { ok: false as const, reason: String(value.failed) } : { ok: true as const };

test('candidate fetch uses virtual 5/10/20 second backoff and succeeds after transient failures', async () => {
  const clock = virtualClock();
  const waits: number[] = [];
  let calls = 0;
  const result = await retryCandidateLookup(async () => {
    calls += 1;
    return calls < 4 ? { failed: calls === 1 ? 'timeout' : 'disconnected' } : { connectionId: 'connection-A' };
  }, {
    detectedAt: clock.now(), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    wait: async (milliseconds) => { waits.push(milliseconds); await clock.advance(milliseconds); },
    isCurrent: () => true, classify,
  });
  assert.equal(result.status, 'ok');
  assert.equal(calls, 4);
  assert.deepEqual(waits, [5_000, 10_000, 20_000]);
  if (result.status === 'ok') assert.equal(result.attempt, 3);
});

test('a timed out candidate message retries, while page identity loss cancels before another request', async () => {
  const clock = virtualClock();
  let calls = 0;
  const result = retryCandidateLookup(async () => {
    calls += 1;
    return calls === 1 ? await new Promise<never>(() => {}) : { ready: true };
  }, {
    detectedAt: clock.now(), now: clock.now, timeoutMs: 25, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    wait: async (milliseconds) => clock.advance(milliseconds), isCurrent: () => true, classify,
  });
  await clock.advance(25);
  const resolved = await result;
  assert.equal(resolved.status, 'ok');
  assert.equal(calls, 2);
  assert.equal(clock.now(), 15_025);

  let active = true;
  let attempts = 0;
  const cancelled = await retryCandidateLookup(async () => {
    attempts += 1; return { failed: 'timeout' };
  }, {
    detectedAt: clock.now(), now: clock.now, isCurrent: () => active, classify,
    wait: async () => { active = false; },
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(attempts, 1);
});

test('permission/config and malformed response failures are not retried', async () => {
  const clock = virtualClock();
  let calls = 0;
  const result = await retryCandidateLookup(async () => {
    calls += 1; return { failed: 'permission-required' };
  }, { detectedAt: clock.now(), now: clock.now, isCurrent: () => true, classify });
  assert.deepEqual(result, { status: 'failed', reason: 'permission-required', attempt: 0 });
  assert.equal(calls, 1);
});

test('route cleanup aborts a pending candidate request and clears its timeout timer', async () => {
  const clock = virtualClock();
  const controller = new AbortController();
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => { requestStarted = resolve; });
  let calls = 0;
  const pending = retryCandidateLookup(async () => {
    calls += 1; requestStarted(); return await new Promise<never>(() => {});
  }, { detectedAt: clock.now(), now: clock.now, timeoutMs: 25, setTimer: clock.setTimer,
    clearTimer: clock.clearTimer, signal: controller.signal, isCurrent: () => true, classify });
  await started;
  assert.equal(clock.pendingTimers(), 1);
  controller.abort();
  assert.deepEqual(await pending, { status: 'cancelled', attempt: 0 });
  assert.equal(clock.pendingTimers(), 0);
  assert.equal(calls, 1);
});
