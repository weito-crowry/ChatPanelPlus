import assert from 'node:assert/strict';
import test from 'node:test';
import { CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH } from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { CodexBridgeThreadMonitor } from '../src/background/thread-monitor.ts';
import { createCodexBridgeThreadMonitorMessageHandler } from '../src/background/codexbridge-thread-monitor.ts';

test('foreground handler replies while the real monitor status request remains deferred', async () => {
  const values: Record<string, unknown> = {};
  const storage = {
    async get(keys: string[]) { return Object.fromEntries(keys.filter((key) => key in values).map((key) => [key, structuredClone(values[key])])); },
    async set(items: Record<string, unknown>) { Object.assign(values, structuredClone(items)); },
  };
  const alarms = { async get() { return undefined; }, create() {}, async clear() { return false; } };
  const status = {
    targetId: 'target-1', threadId: 'thread-1', state: null, currentExecution: null, needsAttention: false,
    lastTurn: { turnId: 'turn-1', status: 'completed' as const, category: null, evidence: 'live', reason: null,
      observedAt: null, needsAttention: false },
  };
  let now = 0;
  let holdStatus = false;
  let statusFinished = false;
  let releaseStatus!: () => void;
  let markStatusStarted!: () => void;
  const statusStarted = new Promise<void>((resolve) => { markStatusStarted = resolve; });
  const monitor = new CodexBridgeThreadMonitor(storage, alarms, async () => ({
    connectionId: 'connection-A', isCurrent: () => true,
    async readStatus() {
      if (!holdStatus) return status;
      markStatusStarted();
      return new Promise((resolve) => { releaseStatus = () => { statusFinished = true; resolve(status); }; });
    },
  }), { now: () => now });
  const registered = await monitor.startWatch('target-1', 'thread-1', {
    ownerTabId: 4, ownerConversationId: 'test', ownerMuted: false, ownerMuteRevision: 0,
  });
  assert.equal(registered.ok, true);
  now = 31_000;
  holdStatus = true;
  const handle = createCodexBridgeThreadMonitorMessageHandler({
    extensionId: 'test-extension', monitor,
    async resolveAccess() { return { connectionId: 'connection-A', isCurrent: () => true }; },
    async loadOwnerMute() { return { ok: true, muted: false, revision: 0 }; },
  });
  const responsePromise = handle({ type: CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, conversationId: 'test' }, {
    id: 'test-extension', origin: 'https://chatgpt.com', url: 'https://chatgpt.com/c/test', frameId: 0,
    tab: { id: 4, url: 'https://chatgpt.com/c/test' },
  });
  await statusStarted;
  const response = await responsePromise;
  assert.equal(statusFinished, false);
  assert.ok(response?.ok && response.data !== null && response.data !== undefined && 'items' in response.data);
  if (response?.ok && response.data && 'items' in response.data) {
    assert.equal(response.data.ownerConversationId, 'test');
    assert.equal(response.data.items.length, 1);
    assert.equal(response.data.events.length, 0);
    assert.equal(response.data.currentConnectionId, 'connection-A');
  }
  const completionBarrier = monitor.refreshForeground();
  releaseStatus();
  await completionBarrier;
});
