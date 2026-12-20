import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCodexBridgeWatchListResponse } from '../src/content/codexbridge-watch-response.ts';
import {
  sendWatchListRequestWithTimeout,
  WatchListRequestCoordinator,
} from '../src/content/codexbridge-watch-list-coordinator.ts';

function fakeTimers() {
  let nextId = 0;
  const tasks = new Map<number, () => void>();
  return {
    timers: {
      setTimeout(callback: () => void) { const id = ++nextId; tasks.set(id, callback); return id; },
      clearTimeout(id: unknown) { tasks.delete(id as number); },
    },
    fire() { const callback = tasks.values().next().value as (() => void) | undefined; if (callback) callback(); },
    get pending() { return tasks.size; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function virtualClock() {
  let now = 0;
  let nextId = 0;
  const tasks = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => now,
    pendingTimers: () => tasks.size,
    scheduler: {
      setTimeout(callback: () => void, delayMs: number) {
        const id = ++nextId;
        tasks.set(id, { at: now + delayMs, callback });
        return id;
      },
      clearTimeout(id: unknown) { tasks.delete(id as number); },
    },
    async advance(ms: number) {
      const deadline = now + ms;
      while (true) {
        const due = [...tasks.entries()].filter(([, task]) => task.at <= deadline)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        tasks.delete(due[0]);
        now = due[1].at;
        due[1].callback();
        await Promise.resolve();
        await Promise.resolve();
      }
      now = deadline;
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test('初回LIST中のforeground/storage更新は初回要求を追い越さない', () => {
  const coordinator = new WatchListRequestCoordinator();
  coordinator.setRoute('conversation-A');
  const initial = coordinator.begin('conversation-A', 'initial');
  assert.ok(initial);
  assert.equal(coordinator.begin('conversation-A', 'foreground'), null);
  assert.equal(coordinator.begin('conversation-A', 'storage'), null);
  assert.equal(coordinator.isCurrent(initial), true);
  assert.equal(coordinator.finish(initial, true), true);
});

test('取得中に届いた複数storage変更は成功後の再取得1回へまとめる', () => {
  const coordinator = new WatchListRequestCoordinator();
  const initial = coordinator.begin('conversation-A', 'initial');
  assert.ok(initial);
  assert.equal(coordinator.begin('conversation-A', 'storage'), null);
  assert.equal(coordinator.begin('conversation-A', 'storage'), null);
  assert.equal(coordinator.finish(initial, true), true);
  assert.equal(coordinator.takePendingStorageRefresh(), true);
  assert.equal(coordinator.takePendingStorageRefresh(), false);

  const storage = coordinator.begin('conversation-A', 'storage');
  assert.ok(storage);
  assert.equal(coordinator.finish(storage, true), true);
});

test('action refresh during an existing request queues one storage-only snapshot without overlap', () => {
  const coordinator = new WatchListRequestCoordinator();
  const foreground = coordinator.begin('conversation-A', 'foreground');
  assert.ok(foreground);
  assert.equal(coordinator.begin('conversation-A', 'action'), null);
  assert.equal(coordinator.isCurrent(foreground), true);
  assert.equal(coordinator.finish(foreground, true), true);
  assert.equal(coordinator.takePendingStorageRefresh(), true);
  assert.equal(coordinator.begin('conversation-A', 'storage')?.kind, 'storage');
});

test('初回LISTと同時のforeground要求は同じin-flightへ集約する', () => {
  const coordinator = new WatchListRequestCoordinator();
  const foreground = coordinator.begin('conversation-A', 'foreground');
  assert.ok(foreground);
  const initial = coordinator.begin('conversation-A', 'initial');
  assert.equal(initial, null);
  assert.equal(coordinator.isCurrent(foreground), true);
  assert.equal(coordinator.finish(foreground, true), true);
});

test('foreground自動要求は1件だけ進行し、失敗後は停止して手動再試行の成功で再開する', () => {
  const coordinator = new WatchListRequestCoordinator();
  const foreground = coordinator.begin('conversation-A', 'foreground');
  assert.ok(foreground);
  for (let i = 0; i < 8; i += 1) assert.equal(coordinator.begin('conversation-A', 'foreground'), null);
  assert.equal(coordinator.finish(foreground, false), true);
  assert.equal(coordinator.begin('conversation-A', 'foreground'), null);

  const retry = coordinator.begin('conversation-A', 'manual');
  assert.ok(retry);
  assert.equal(coordinator.isCurrent(foreground), false);
  assert.equal(coordinator.finish(retry, true), true);
  assert.ok(coordinator.begin('conversation-A', 'foreground'));
});

test('新しい明示再試行は遅延中の旧要求を無効化し、古い失敗は状態を変更しない', () => {
  let now = 0;
  const coordinator = new WatchListRequestCoordinator(() => now);
  const first = coordinator.begin('conversation-A', 'initial');
  assert.ok(first);
  assert.equal(coordinator.begin('conversation-A', 'manual'), null);
  assert.equal(coordinator.isCurrent(first), true);
  assert.equal(coordinator.finish(first, false, 'timeout'), true);
  const retry = coordinator.begin('conversation-A', 'manual');
  assert.ok(retry);
  assert.equal(coordinator.isCurrent(first), false);
  assert.equal(retry.kind, 'manual');
  assert.equal(coordinator.isCurrent(retry), true);
  assert.equal(coordinator.finish(retry, true), true);
  assert.equal(coordinator.getRetrySnapshot().retryAttempt, 0);
  now += 5_000;
});

test('retry backoff is 5/10/20/30/60/60 seconds and resets after success', () => {
  let now = 100_000;
  const coordinator = new WatchListRequestCoordinator(() => now);
  let token = coordinator.begin('conversation-A', 'initial');
  assert.ok(token);
  for (const delay of [5_000, 10_000, 20_000, 30_000, 60_000, 60_000]) {
    assert.equal(coordinator.finish(token, false, 'timeout'), true);
    const waiting = coordinator.getRetrySnapshot();
    assert.equal(waiting.status, 'waiting_retry');
    assert.equal(waiting.nextRetryAt, now + delay);
    now = waiting.nextRetryAt!;
    token = coordinator.begin('conversation-A', 'retry');
    assert.ok(token);
    assert.equal(token.kind, 'retry');
  }
  assert.equal(coordinator.finish(token, true), true);
  assert.deepEqual(coordinator.getRetrySnapshot(), { status: 'idle', retryAttempt: 0, nextRetryAt: null,
    failureReason: null, routeId: 'conversation-A', routeGeneration: 0 });
});

test('foreground and storage requests wait for the deadline and coalesce into a LIST retry', () => {
  let now = 0;
  const coordinator = new WatchListRequestCoordinator(() => now);
  const first = coordinator.begin('conversation-A', 'initial');
  assert.ok(first);
  coordinator.finish(first, false, 'storage-error');
  assert.equal(coordinator.begin('conversation-A', 'foreground'), null);
  assert.equal(coordinator.begin('conversation-A', 'storage'), null);
  now = 5_000;
  const retry = coordinator.begin('conversation-A', 'foreground');
  assert.ok(retry);
  assert.equal(retry.kind, 'retry');
  assert.equal(coordinator.finish(retry, true), true);
  assert.equal(coordinator.takePendingStorageRefresh(), false);
});

test('sender mismatch retries while malformed, authentication, and configuration failures are terminal', () => {
  const sender = new WatchListRequestCoordinator(() => 0);
  const senderToken = sender.begin('conversation-A', 'initial');
  assert.ok(senderToken);
  sender.finish(senderToken, false, 'sender-unverified');
  assert.equal(sender.getRetrySnapshot().status, 'waiting_retry');
  assert.equal(sender.getRetrySnapshot().nextRetryAt, 5_000);
  assert.ok(sender.begin('conversation-A', 'manual'));
  for (const reason of ['invalid-request', 'permission-required', 'authentication-required', 'forbidden', 'settings-unavailable'] as const) {
    const coordinator = new WatchListRequestCoordinator();
    const token = coordinator.begin('conversation-A', 'initial');
    assert.ok(token);
    coordinator.finish(token, false, reason);
    assert.equal(coordinator.getRetrySnapshot().status, 'terminal_failure');
    assert.equal(coordinator.begin('conversation-A', 'retry'), null);
    const manual = coordinator.begin('conversation-A', 'manual');
    assert.ok(manual);
    assert.equal(manual.kind, 'manual');
  }
});

test('SPA route切替で旧会話の遅延応答は現在要求として採用されない', () => {
  const coordinator = new WatchListRequestCoordinator();
  const oldRequest = coordinator.begin('conversation-A', 'initial');
  assert.ok(oldRequest);
  coordinator.setRoute('conversation-B');
  const newRequest = coordinator.begin('conversation-B', 'initial');
  assert.ok(newRequest);
  assert.equal(coordinator.isCurrent(oldRequest), false);
  assert.equal(coordinator.isCurrent(newRequest), true);
});

test('同一会話でもrouteGenerationが変われば旧応答とretry状態を無効化する', () => {
  let now = 0;
  const coordinator = new WatchListRequestCoordinator(() => now);
  const oldRequest = coordinator.begin('conversation-A', 'initial', 3);
  assert.ok(oldRequest);
  coordinator.finish(oldRequest, false, 'timeout');
  assert.equal(coordinator.getRetrySnapshot().nextRetryAt, 5_000);
  now = 5_000;
  const delayedRetry = coordinator.begin('conversation-A', 'retry', 3);
  assert.ok(delayedRetry);
  coordinator.setRoute('conversation-A', 4);
  assert.equal(coordinator.isCurrent(delayedRetry), false);
  assert.equal(coordinator.getRetrySnapshot().status, 'idle');
  assert.equal(coordinator.getRetrySnapshot().retryAttempt, 0);
});

test('手動パネル更新はin-flight LISTの25秒timeout後に一件だけ追従し、同時要求を集約する', async () => {
  const clock = virtualClock();
  const coordinator = new WatchListRequestCoordinator(clock.now);
  const initial = coordinator.begin('conversation-A', 'initial', 7);
  assert.ok(initial);
  const stalled = deferred<unknown>();
  const firstList = sendWatchListRequestWithTimeout(() => stalled.promise, 25_000, clock.scheduler);
  await Promise.resolve();

  let followupCount = 0;
  const run = () => coordinator.runManualFollowup('conversation-A', 7, async () => {
    followupCount += 1;
    return coordinator.begin('conversation-A', 'manual', 7);
  });
  const manual = run();
  const coalesced = run();
  assert.equal(manual, coalesced);
  assert.equal(followupCount, 0);
  assert.equal(coordinator.begin('conversation-A', 'storage', 7), null);

  await clock.advance(24_999);
  assert.equal(followupCount, 0);
  await clock.advance(1);
  assert.deepEqual(await firstList, { kind: 'timeout' });
  assert.equal(coordinator.finish(initial, false, 'timeout'), true);
  const followup = await manual;
  assert.ok(followup);
  assert.equal(followup.kind, 'manual');
  assert.equal(followupCount, 1);
  assert.equal(coordinator.getRetrySnapshot().nextRetryAt, null);
  assert.equal(coordinator.finish(followup, true), true);
  assert.equal(coordinator.takePendingStorageRefresh(), false);
});

test('先行LISTのdeferred応答完了後も手動followupを一度だけ実行する', async () => {
  const clock = virtualClock();
  const coordinator = new WatchListRequestCoordinator(clock.now);
  const initial = coordinator.begin('conversation-A', 'foreground', 3);
  assert.ok(initial);
  const response = deferred<string>();
  const firstList = sendWatchListRequestWithTimeout(() => response.promise, 25_000, clock.scheduler);
  await Promise.resolve();
  let followupCount = 0;
  const followup = coordinator.runManualFollowup('conversation-A', 3, async () => {
    followupCount += 1;
    return coordinator.begin('conversation-A', 'manual', 3);
  });
  assert.equal(followupCount, 0);

  response.resolve('saved snapshot');
  assert.deepEqual(await firstList, { kind: 'response', response: 'saved snapshot' });
  assert.equal(coordinator.finish(initial, true), true);
  const token = await followup;
  assert.ok(token);
  assert.equal(token.kind, 'manual');
  assert.equal(followupCount, 1);
  assert.equal(coordinator.finish(token, true), true);
  assert.equal(clock.pendingTimers(), 0);
});

test('更新context失効中は先行LISTが完了してもmanual followupを送らない', async () => {
  const coordinator = new WatchListRequestCoordinator();
  const initial = coordinator.begin('conversation-A', 'initial', 3);
  assert.ok(initial);
  let current = true;
  let followupCount = 0;
  const followup = coordinator.runManualFollowup('conversation-A', 3, async () => {
    followupCount += 1;
    return coordinator.begin('conversation-A', 'manual', 3);
  }, () => current);
  await Promise.resolve();
  current = false;
  assert.equal(coordinator.finish(initial, true), true);
  assert.equal(await followup, null);
  assert.equal(followupCount, 0);
});

test('route切替とunmount相当のroute破棄はqueued manual followupをcancelする', async () => {
  for (const [routeId, routeGeneration] of [['conversation-B', 8], [null, 8]] as const) {
    const coordinator = new WatchListRequestCoordinator();
    const active = coordinator.begin('conversation-A', 'initial', 7);
    assert.ok(active);
    let followupCount = 0;
    const manual = coordinator.runManualFollowup('conversation-A', 7, async () => {
      followupCount += 1;
      return coordinator.begin('conversation-A', 'manual', 7);
    });
    await Promise.resolve();
    coordinator.setRoute(routeId, routeGeneration);
    assert.equal(await manual, null);
    assert.equal(followupCount, 0);
  }
});

test('action refresh waits for an in-flight storage LIST and performs one authoritative follow-up', async () => {
  const coordinator = new WatchListRequestCoordinator();
  const active = coordinator.begin('conversation-A', 'storage', 7);
  assert.ok(active);
  assert.equal(coordinator.begin('conversation-A', 'storage', 7), null);
  let followupCount = 0;
  const response = deferred<boolean>();
  const action = coordinator.runActionFollowup('conversation-A', 7, async () => {
    followupCount += 1;
    const token = coordinator.begin('conversation-A', 'action', 7);
    assert.ok(token);
    const succeeded = await response.promise;
    coordinator.finish(token, succeeded);
    return succeeded;
  });
  await Promise.resolve();
  assert.equal(followupCount, 0);

  assert.equal(coordinator.finish(active, true), true);
  assert.equal(coordinator.takePendingStorageRefresh(), false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(followupCount, 1);
  response.resolve(true);
  assert.equal(await action, true);
  assert.equal(coordinator.takePendingStorageRefresh(), false);
});

test('action follow-up cancels on route change and preserves backoff after a real in-flight failure', async () => {
  const cancelledCoordinator = new WatchListRequestCoordinator();
  const active = cancelledCoordinator.begin('conversation-A', 'initial', 7);
  assert.ok(active);
  let cancelledFollowupCount = 0;
  const cancelled = cancelledCoordinator.runActionFollowup('conversation-A', 7, async () => {
    cancelledFollowupCount += 1;
    return true;
  });
  await Promise.resolve();
  cancelledCoordinator.setRoute('conversation-B', 8);
  assert.equal(await cancelled, null);
  assert.equal(cancelledFollowupCount, 0);

  const failedCoordinator = new WatchListRequestCoordinator(() => 0);
  const failedRequest = failedCoordinator.begin('conversation-A', 'storage', 7);
  assert.ok(failedRequest);
  let retryRequestCount = 0;
  const failedAction = failedCoordinator.runActionFollowup('conversation-A', 7, async () => {
    retryRequestCount += 1;
    return failedCoordinator.begin('conversation-A', 'action', 7) !== null;
  });
  await Promise.resolve();
  assert.equal(failedCoordinator.finish(failedRequest, false, 'timeout'), true);
  assert.equal(await failedAction, false);
  assert.equal(retryRequestCount, 1);
  assert.equal(failedCoordinator.getRetrySnapshot().status, 'waiting_retry');
  assert.equal(failedCoordinator.getRetrySnapshot().nextRetryAt, 5_000);
});

test('timeoutはUI要求を解放し、遅い応答や拒否を未処理Promiseにしない', async () => {
  const timer = fakeTimers();
  const old = deferred<string>();
  const pending = sendWatchListRequestWithTimeout(() => old.promise, 25, timer.timers);
  await Promise.resolve();
  assert.equal(timer.pending, 1);
  timer.fire();
  assert.deepEqual(await pending, { kind: 'timeout' });
  assert.equal(timer.pending, 0);
  old.reject(new Error('late rejection'));
  await Promise.resolve();

  const rejected = await sendWatchListRequestWithTimeout(() => Promise.reject(new Error('send failed')), 25, timer.timers);
  assert.deepEqual(rejected, { kind: 'send-error' });
  assert.equal(timer.pending, 0);
});

test('timeout後に再試行が成功すれば正常応答へ戻り、真正な空一覧だけが0件になる', async () => {
  const coordinator = new WatchListRequestCoordinator();
  coordinator.setRoute('conversation-A');
  const timer = fakeTimers();
  const first = coordinator.begin('conversation-A', 'initial');
  assert.ok(first);
  const never = deferred<unknown>();
  const timedOut = sendWatchListRequestWithTimeout(() => never.promise, 25, timer.timers);
  await Promise.resolve(); timer.fire();
  assert.deepEqual(await timedOut, { kind: 'timeout' });
  coordinator.finish(first, false);

  const retry = coordinator.begin('conversation-A', 'manual');
  assert.ok(retry);
  const response = await sendWatchListRequestWithTimeout(() => Promise.resolve({
    ok: true, data: { ownerConversationId: 'conversation-A', items: [], events: [], currentConnectionId: 'connection-A',
      summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } },
  }), 25, timer.timers);
  assert.equal(response.kind, 'response');
  if (response.kind !== 'response') return;
  const parsed = parseCodexBridgeWatchListResponse(response.response, 'conversation-A');
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.data.summary, { watchingCount: 0, unacknowledgedThreadCount: 0 });
  coordinator.finish(retry, true);
  never.resolve({ ok: true, data: { ownerConversationId: 'conversation-A', items: [], events: [], currentConnectionId: null,
    summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } } });
});

test('sender拒否・保存失敗・不正応答は成功した空一覧と区別する', () => {
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'invalid-request' }, 'conversation-A'),
    { ok: false, reason: 'invalid-request' });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'sender-unverified' }, 'conversation-A'),
    { ok: false, reason: 'sender-unverified' });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'storage-error' }, 'conversation-A'),
    { ok: false, reason: 'storage-error' });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'permission-required' }, 'conversation-A'),
    { ok: false, reason: 'permission-required' });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'unknown-temporary-error' }, 'conversation-A'),
    { ok: false, reason: 'invalid-response' });
  assert.deepEqual(parseCodexBridgeWatchListResponse(null, 'conversation-A'), { ok: false, reason: 'invalid-response' });
});
