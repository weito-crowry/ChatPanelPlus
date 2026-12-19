import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexBridgeForegroundRefreshQueue } from '../src/background/thread-monitor-foreground-refresh.ts';

test('foreground requests share a flight, extend the window, and schedule at most one follow-up', async () => {
  let calls = 0;
  let extensions = 0;
  const releases: Array<() => void> = [];
  const startWaiters = new Map<number, () => void>();
  const queue = new CodexBridgeForegroundRefreshQueue(() => { extensions += 1; }, () => {
    calls += 1;
    startWaiters.get(calls)?.();
    return new Promise<void>((resolve) => releases.push(resolve));
  });
  const waitForCall = (count: number) => calls >= count ? Promise.resolve()
    : new Promise<void>((resolve) => startWaiters.set(count, resolve));

  queue.request();
  await waitForCall(1);
  for (let index = 0; index < 10; index += 1) queue.request();
  assert.equal(calls, 1);
  assert.equal(extensions, 11);
  releases[0]!();
  await waitForCall(2);
  for (let index = 0; index < 5; index += 1) queue.request();
  assert.equal(calls, 2);
  assert.equal(extensions, 16);
  releases[1]!();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);
});

test('a rejected foreground refresh is caught and a queued follow-up can recover', async () => {
  let calls = 0;
  let markRetryStarted!: () => void;
  const retryStarted = new Promise<void>((resolve) => { markRetryStarted = resolve; });
  const queue = new CodexBridgeForegroundRefreshQueue(() => {}, async () => {
    calls += 1;
    if (calls === 1) throw new Error('simulated storage failure');
    markRetryStarted();
  });
  queue.request();
  queue.request();
  await retryStarted;
  assert.equal(calls, 2);
  await Promise.resolve();
  await Promise.resolve();
});
