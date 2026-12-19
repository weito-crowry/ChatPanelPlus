import assert from 'node:assert/strict';
import test from 'node:test';
import { WatchListRequestCoordinator, sendWatchListRequestWithTimeout } from '../src/content/codexbridge-watch-list-coordinator.ts';
import { scheduleWatchListRetry, watchListRetryRemainingSeconds } from '../src/content/codexbridge-watch-list-retry.ts';

function fakeClock(startAt = 0) {
  let now = startAt;
  let nextId = 0;
  const tasks = new Map<number, Readonly<{ at: number; callback: () => void }>>();
  const scheduler = {
    setTimeout(callback: () => void, delayMs: number) {
      const id = ++nextId;
      tasks.set(id, { at: now + Math.max(0, delayMs), callback });
      return id;
    },
    clearTimeout(id: unknown) { tasks.delete(id as number); },
  };
  return {
    scheduler,
    now: () => now,
    setNow(value: number) { now = value; },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...tasks.entries()].filter(([, task]) => task.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) return;
        tasks.delete(due[0]);
        due[1].callback();
      }
    },
    fireNext() {
      const first = [...tasks.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first) return false;
      tasks.delete(first[0]);
      first[1].callback();
      return true;
    },
    get pending() { return tasks.size; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

test('25秒timeoutの確定から5秒後にLIST retryが一度だけ開始される', async () => {
  const clock = fakeClock();
  const coordinator = new WatchListRequestCoordinator(clock.now);
  const initial = coordinator.begin('conversation-A', 'initial', 1);
  assert.ok(initial);
  const response = deferred<unknown>();
  const timedOut = sendWatchListRequestWithTimeout(() => response.promise, 25_000, clock.scheduler);
  await Promise.resolve();
  clock.advance(25_000);
  assert.deepEqual(await timedOut, { kind: 'timeout' });
  coordinator.finish(initial, false, 'timeout');
  assert.equal(coordinator.getRetrySnapshot().nextRetryAt, 30_000);
  assert.equal(watchListRetryRemainingSeconds(30_000, clock.now()), 5);
  let retries = 0;
  let retryKind: string | null = null;
  scheduleWatchListRetry(30_000, clock.now, clock.scheduler,
    () => coordinator.isRouteCurrent('conversation-A', 1) && coordinator.getRetrySnapshot().status === 'waiting_retry'
      && coordinator.isRetryDue(),
    () => { retries += 1; retryKind = coordinator.begin('conversation-A', 'retry', 1)?.kind ?? null; });
  clock.advance(4_999);
  assert.equal(retries, 0);
  clock.advance(1);
  assert.equal(retries, 1);
  assert.equal(retryKind, 'retry');
  assert.equal(clock.pending, 0);
});

test('早く発火したretry timerは期限まで再設定し、遅延中のtimerは復帰時に即時実行する', () => {
  const clock = fakeClock();
  let calls = 0;
  scheduleWatchListRetry(5_000, clock.now, clock.scheduler, () => true, () => { calls += 1; });
  assert.equal(clock.fireNext(), true);
  assert.equal(calls, 0);
  assert.equal(clock.pending, 1);
  clock.advance(4_999);
  assert.equal(calls, 0);
  clock.advance(1);
  assert.equal(calls, 1);

  const lateClock = fakeClock();
  let resumedCalls = 0;
  scheduleWatchListRetry(5_000, lateClock.now, lateClock.scheduler, () => true, () => { resumedCalls += 1; });
  lateClock.setNow(12_000);
  assert.equal(lateClock.fireNext(), true);
  assert.equal(resumedCalls, 1);
});

test('route generation change or unmount cancellation prevents a delayed retry callback', () => {
  const clock = fakeClock();
  let routeGeneration = 1;
  let calls = 0;
  const cancel = scheduleWatchListRetry(5_000, clock.now, clock.scheduler,
    () => routeGeneration === 1, () => { calls += 1; });
  routeGeneration = 2;
  clock.advance(5_000);
  assert.equal(calls, 0);
  cancel();
  assert.equal(clock.pending, 0);

  scheduleWatchListRetry(10_000, clock.now, clock.scheduler, () => true, () => { calls += 1; })();
  assert.equal(clock.pending, 0);
  clock.advance(5_000);
  assert.equal(calls, 0);
});
