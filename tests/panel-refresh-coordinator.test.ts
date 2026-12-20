import assert from 'node:assert/strict';
import test from 'node:test';
import { PanelRefreshCoordinator, type PanelRefreshReadResult } from '../src/content/panel-refresh-coordinator.ts';

class VirtualClock {
  now = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  readonly scheduler = {
    setTimeout: (callback: () => void, delayMs: number) => {
      const id = this.nextId++;
      this.timers.set(id, { at: this.now + delayMs, callback });
      return id;
    },
    clearTimeout: (handle: unknown) => { this.timers.delete(handle as number); },
  };

  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    while (true) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.now = end;
    await Promise.resolve();
    await Promise.resolve();
  }

  get timerCount(): number { return this.timers.size; }
}

function retryable(reason = 'runtime-unavailable'): PanelRefreshReadResult {
  return { ok: false, retryable: true, reason };
}

test('retryable read failures use 5/10/20/30/60 second delays and reset on success', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  const attempts: number[] = [];
  coordinator.register('mute', async () => {
    attempts.push(clock.now);
    return attempts.length < 6 ? retryable() : { ok: true };
  });

  coordinator.report('mute', retryable());
  assert.equal(coordinator.getSnapshot().nextRetryAt, 5_000);
  for (const delay of [5_000, 10_000, 20_000, 30_000, 60_000, 60_000]) {
    await clock.advance(delay);
  }
  assert.deepEqual(attempts, [5_000, 15_000, 35_000, 65_000, 125_000, 185_000]);
  assert.equal(coordinator.getSnapshot().status, 'success');
  assert.equal(coordinator.getSnapshot().nextRetryAt, null);
  assert.equal(clock.timerCount, 0);
  coordinator.invalidate();
});

test('manual refresh coalesces repeated calls and a route change rejects a late response', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  let release!: (result: PanelRefreshReadResult) => void;
  let calls = 0;
  coordinator.register('settings', () => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  });

  const first = coordinator.refresh();
  const second = coordinator.refresh();
  assert.equal(first, second);
  assert.equal(calls, 1);
  const previousEpoch = coordinator.getSnapshot().epoch;
  coordinator.setRoute('conversation-b');
  release({ ok: true });
  await first;
  assert.equal(coordinator.getSnapshot().routeIdentity, 'conversation-b');
  assert.equal(coordinator.getSnapshot().status, 'idle');
  assert.ok(coordinator.getSnapshot().epoch > previousEpoch);
  coordinator.invalidate();
});

test('manual retry runs immediately and preserves one in-flight reader', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  let calls = 0;
  coordinator.register('watch', async () => { calls += 1; return calls === 1 ? retryable() : { ok: true }; });

  const initial = coordinator.refresh();
  await initial;
  assert.equal(coordinator.getSnapshot().nextRetryAt, 5_000);
  await coordinator.refresh();
  assert.equal(calls, 2);
  assert.equal(coordinator.getSnapshot().status, 'success');
  assert.equal(coordinator.getSnapshot().nextRetryAt, null);
  assert.equal(clock.timerCount, 0);
  coordinator.invalidate();
});

test('手動更新は進行中の自動再試行を待ち、完了後にcoalesce済みの全reader再取得を実行する', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  const modes: string[] = [];
  let releaseRetry!: (result: PanelRefreshReadResult) => void;
  let calls = 0;
  coordinator.register('watch-list', (context) => {
    calls += 1;
    modes.push(context.mode);
    if (calls === 1) return retryable();
    if (calls === 2) return new Promise((resolve) => { releaseRetry = resolve; });
    return { ok: true };
  });

  await coordinator.refresh();
  await clock.advance(5_000);
  assert.equal(calls, 2);
  const manual = coordinator.refresh();
  assert.equal(manual, coordinator.refresh());
  assert.equal(calls, 2, '先行retryが終わるまではLISTを増やさない');
  releaseRetry({ ok: true });
  await manual;
  assert.equal(calls, 3);
  assert.deepEqual(modes, ['manual', 'retry', 'manual']);
  assert.equal(coordinator.getSnapshot().status, 'success');
  coordinator.invalidate();
});

test('route変更はqueued manual followupを取り消し、遅延retry応答から再取得しない', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  let calls = 0;
  let releaseRetry!: (result: PanelRefreshReadResult) => void;
  coordinator.register('watch-list', () => {
    calls += 1;
    if (calls === 1) return retryable();
    return new Promise((resolve) => { releaseRetry = resolve; });
  });
  await coordinator.refresh();
  await clock.advance(5_000);
  const manual = coordinator.refresh();
  coordinator.setRoute('conversation-b');
  const cancelled = await manual;
  assert.equal(cancelled.routeIdentity, 'conversation-b');
  releaseRetry({ ok: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(coordinator.getSnapshot().status, 'idle');
  coordinator.invalidate();
});

test('最後のreader cleanupはqueued manual followupをcancelする', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  let calls = 0;
  let releaseRetry!: (result: PanelRefreshReadResult) => void;
  const cleanup = coordinator.register('watch-list', () => {
    calls += 1;
    if (calls === 1) return retryable();
    return new Promise((resolve) => { releaseRetry = resolve; });
  });
  await coordinator.refresh();
  await clock.advance(5_000);
  const manual = coordinator.refresh();
  cleanup();
  const cancelled = await manual;
  assert.equal(cancelled.status, 'idle');
  releaseRetry({ ok: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(coordinator.getSnapshot().status, 'success');
  coordinator.invalidate();
});

test('an obsolete StrictMode reader cleanup cannot remove its replacement', async () => {
  const coordinator = new PanelRefreshCoordinator();
  coordinator.setRoute('conversation-a');
  let oldCalls = 0;
  let currentCalls = 0;
  const cleanupOld = coordinator.register('settings', async () => { oldCalls += 1; return { ok: true }; });
  const cleanupCurrent = coordinator.register('settings', async () => { currentCalls += 1; return { ok: true }; });
  cleanupOld();
  await coordinator.refresh();
  assert.equal(oldCalls, 0);
  assert.equal(currentCalls, 1);
  cleanupCurrent();
  coordinator.invalidate();
});

test('retry timer runs only failed readers and terminal failures do not loop', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  let failingCalls = 0;
  let stableCalls = 0;
  coordinator.register('transient', async () => { failingCalls += 1; return failingCalls === 1 ? retryable() : { ok: true }; });
  coordinator.register('stable', async () => { stableCalls += 1; return { ok: true }; });
  coordinator.register('permanent', async () => ({ ok: false, retryable: false, reason: 'permission-required' }));

  await coordinator.refresh();
  assert.equal(coordinator.getSnapshot().status, 'partial');
  await clock.advance(5_000);
  assert.equal(failingCalls, 2);
  assert.equal(stableCalls, 1);
  assert.equal(coordinator.getSnapshot().status, 'failed');
  assert.equal(coordinator.getSnapshot().nextRetryAt, null);
  assert.equal(clock.timerCount, 0);
  coordinator.invalidate();
});

test('a delayed inactive-tab timer runs due readers immediately on wake', async () => {
  const clock = new VirtualClock();
  const coordinator = new PanelRefreshCoordinator({ now: () => clock.now, scheduler: clock.scheduler });
  coordinator.setRoute('conversation-a');
  let calls = 0;
  coordinator.register('settings', async () => { calls += 1; return calls === 1 ? retryable() : { ok: true }; });
  await coordinator.refresh();
  clock.now = 5_000;
  assert.equal(calls, 1);
  coordinator.wake();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);
  assert.equal(coordinator.getSnapshot().status, 'success');
  coordinator.invalidate();
});
