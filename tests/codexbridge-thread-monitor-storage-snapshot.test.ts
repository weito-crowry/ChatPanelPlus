import assert from 'node:assert/strict';
import test from 'node:test';
import { CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY } from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { CodexBridgeThreadMonitorStorage } from '../src/background/thread-monitor-storage.ts';

test('listSnapshot uses one storage read and filters both collections by owner conversation', async () => {
  const item = (watchId: string, conversationId: string) => ({
    watchId, connectionId: 'connection-A', targetId: 'target-1', threadId: `thread-${watchId}`, enabled: true,
    baselineCaptured: true, baselineTurnKind: 'none', baselineTurnId: null, baselineTurnStatus: null,
    lastObservedTurnId: null, statusState: 'idle', lastTurnStatus: null, lastTurnEvidence: null,
    currentExecutionState: null, currentExecutionEvidence: null, currentExecutionReason: null, currentExecutionTurnId: null,
    workflowTerminal: null, terminalHoldReason: null, needsAttention: false, turnChange: 'baseline', observedAt: null,
    lastSuccessAt: null, fetchOutcome: 'ok', nextPollAt: 0, failureCount: 0,
    ownerTabId: 1, ownerConversationId: conversationId, ownerMuted: false, ownerMuteRevision: 0,
  });
  const event = (eventId: string, watchId: string, conversationId: string) => ({
    eventId, watchId, connectionId: 'connection-A', targetId: 'target-1', threadId: `thread-${watchId}`,
    turnId: `turn-${watchId}`, status: 'completed', detectedAt: '2026-12-19T00:00:00.000Z',
    notificationState: 'pending', notificationReason: null,
    ownerTabId: 1, ownerConversationId: conversationId, ownerMuted: false, ownerMuteRevision: 0,
  });
  const state = { version: 2, items: [item('watch-a', 'conversation-a'), item('watch-b', 'conversation-b')],
    events: [event('event-a', 'watch-a', 'conversation-a'), event('event-b', 'watch-b', 'conversation-b')] };
  let reads = 0;
  const area = {
    async get(keys: string[]) {
      reads += 1;
      assert.deepEqual(keys, [CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY]);
      return { [CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY]: structuredClone(state) };
    },
    async set() {},
  };
  const snapshot = await new CodexBridgeThreadMonitorStorage(area).listSnapshot('conversation-a');
  assert.equal(reads, 1);
  assert.deepEqual(snapshot.items.map(({ watchId }) => watchId), ['watch-a']);
  assert.deepEqual(snapshot.events.map(({ eventId }) => eventId), ['event-a']);
});
