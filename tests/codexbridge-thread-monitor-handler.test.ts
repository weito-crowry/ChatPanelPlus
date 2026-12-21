import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_AUTO_WATCH_COMPLETED,
  CODEX_BRIDGE_AUTO_WATCH_GET,
  CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES,
  CODEX_BRIDGE_AUTO_WATCH_SET,
  CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH,
  CODEX_BRIDGE_WATCH_ACK_EVENTS,
  CODEX_BRIDGE_WATCH_CLEAR_EVENTS,
  CODEX_BRIDGE_WATCH_LIST,
  CODEX_BRIDGE_WATCH_READ,
  CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER,
  CODEX_BRIDGE_WATCH_START,
  CODEX_BRIDGE_WATCH_STOP,
  type CodexBridgeWatchSnapshot,
  type CodexBridgeTerminalEvent,
  type CodexBridgeWatchOwnerMute,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { createCodexBridgeThreadMonitorMessageHandler } from '../src/background/codexbridge-thread-monitor.ts';
import { createSenderVerificationDiagnostics, type SenderVerificationDiagnosticEvent } from '../src/background/sender-verification-diagnostics.ts';

const item: CodexBridgeWatchSnapshot = {
  watchId: 'watch-1', connectionId: 'sha256:abc', targetId: 'target-1', threadId: 'thread-1', enabled: true,
  baselineCaptured: true, baselineTurnKind: 'turn', baselineTurnId: 'turn-1', baselineTurnStatus: 'completed',
  lastObservedTurnId: 'turn-1', statusState: 'not_loaded', lastTurnStatus: 'completed', lastTurnEvidence: 'live',
  currentExecutionState: null, currentExecutionEvidence: null, currentExecutionTurnId: null,
  needsAttention: false, turnChange: 'baseline', observedAt: '2026-11-20T00:00:00.000Z',
  lastSuccessAt: '2026-11-20T00:00:00.000Z', fetchOutcome: 'ok', nextPollAt: 0, failureCount: 0,
  ownerTabId: 4, ownerConversationId: 'test', ownerMuted: false, ownerMuteRevision: 0,
};
const event: CodexBridgeTerminalEvent = {
  eventId: 'event-1', watchId: item.watchId, connectionId: item.connectionId, targetId: item.targetId,
  threadId: item.threadId, turnId: 'turn-2', status: 'completed', detectedAt: item.observedAt ?? '2026-11-20T00:00:00.000Z',
  notificationState: 'played', notificationReason: null,
  ownerTabId: 4, ownerConversationId: 'test', ownerMuted: false, ownerMuteRevision: 0,
};
function handlerFixture(connectionId = item.connectionId, sourceItems: readonly CodexBridgeWatchSnapshot[] = [item],
  sourceEvents: readonly CodexBridgeTerminalEvent[] = [event], startTransferred = false, includeAuto = false,
  changeConnectionAfterRead = false, removeEventAfterRead = false,
  ownerClaim: 'current' | 'other-tab' | 'recovering' | 'storage-error' | 'connection-unavailable' = 'current',
  includeDetailedRegistration = false,
  senderVerificationDiagnostics?: ReturnType<typeof createSenderVerificationDiagnostics>) {
  const calls: string[] = [];
  const requestedOwners: CodexBridgeWatchOwnerMute[] = [];
  let finalAnswerRead = false;
  let accessIsCurrent = true;
  const monitor = {
    async startWatch(targetId: string, threadId: string, owner: CodexBridgeWatchOwnerMute, registration?: { expectedConnectionId?: string }) {
      calls.push(`start:${targetId}:${threadId}${registration?.expectedConnectionId ? `:${registration.expectedConnectionId}` : ''}`);
      requestedOwners.push(owner);
      return { ok: true as const, item: startTransferred ? { ...item, ...owner } : item,
        created: !startTransferred, transferred: startTransferred };
    },
    async stopWatch(connectionId: string, targetId: string, threadId: string, ownerConversationId: string) {
      calls.push(`stop:${connectionId}:${targetId}:${threadId}`);
      return ownerConversationId === item.ownerConversationId;
    },
    async list() {
      calls.push('list');
      return sourceItems;
    },
    async listEvents() { return sourceEvents; },
    async listSnapshot(ownerConversationId: string) {
      calls.push(`snapshot:${ownerConversationId}`);
      return { items: sourceItems.filter((candidate) => candidate.ownerConversationId === ownerConversationId),
        events: sourceEvents.filter((candidate) => candidate.ownerConversationId === ownerConversationId) };
    },
    async readEvent(eventId: string) {
      calls.push(`read-event:${eventId}`);
      return eventId === event.eventId && !(removeEventAfterRead && finalAnswerRead) ? event : null;
    },
    async read(connectionId: string, targetId: string, threadId: string) {
      calls.push(`read:${connectionId}:${targetId}:${threadId}`);
      return item;
    },
    requestForegroundRefresh() { calls.push('foreground-request'); },
    async acknowledgeEvents(ownerConversationId: string, eventIds: readonly string[]) {
      calls.push(`ack:${ownerConversationId}:${eventIds.join(',')}`);
      return ownerConversationId === event.ownerConversationId && eventIds.every((id) => id === event.eventId);
    },
    async clearEvents(ownerConversationId: string, eventIds: readonly string[]) {
      calls.push(`clear:${ownerConversationId}:${eventIds.join(',')}`);
      return ownerConversationId === event.ownerConversationId && eventIds.every((id) => id === event.eventId);
    },
  };
  async function getAutoStatus(targetId: string, conversationId: string, tabId: number) {
    calls.push(`auto:get:${targetId}:${conversationId}:${tabId}`);
    return { targetId, connectionId, enabled: false, ownerConversationId: conversationId, state: 'off' as const,
      failure: null, watchingThreadCount: 0 };
  }
  const autoRegistration = {
    getStatus: getAutoStatus,
    async claimOwner(targetId: string, conversationId: string, tabId: number) {
      calls.push(`auto:claim:${targetId}:${conversationId}:${tabId}`);
      return ownerClaim;
    },
    async setEnabled(targetId: string, tabId: number, conversationId: string, enabled: boolean) {
      calls.push(`auto:set:${targetId}:${tabId}:${conversationId}:${enabled}`);
      return { ok: true as const, status: await getAutoStatus(targetId, conversationId, tabId) };
    },
    async getRunningCandidates(targetId: string, tabId: number, conversationId: string, turnKey: string,
      assistantMessageId: string) {
      calls.push(`auto:candidates:${targetId}:${tabId}:${conversationId}:${turnKey}:${assistantMessageId}`);
      return { ok: true as const, data: { connectionId, generation: 1, threads: [{ threadId: 'thread-1', turnId: 'turn-1' }] } };
    },
    async registerCompletedAnswer(targetId: string, candidateConnectionId: string, tabId: number, conversationId: string, turnKey: string,
      assistantMessageId: string, threadIds: readonly string[], expectedTurns?: readonly { threadId: string; turnId: string }[]) {
      calls.push(`auto:completed:${targetId}:${candidateConnectionId}:${tabId}:${conversationId}:${turnKey}:${assistantMessageId}:${threadIds.join(',')}`);
      if (expectedTurns?.length) calls.push(`auto:expected-turns:${expectedTurns.map(({ threadId, turnId }) => `${threadId}=${turnId}`).join(',')}`);
      return threadIds.length;
    },
    ...(includeDetailedRegistration ? { async registerCompletedAnswerWithDiagnostics() {
      return { registeredCount: 0, outcomes: [{ reason: 'already-watching-same-owner' as const, count: 1 }] };
    } } : {}),
    async stopWatch(connection: string, targetId: string, threadId: string, conversationId: string) {
      calls.push(`auto:stop:${connection}:${targetId}:${threadId}:${conversationId}`);
      return true;
    },
  };
  const handle = createCodexBridgeThreadMonitorMessageHandler({
    extensionId: 'test-extension',
    monitor,
    async resolveAccess() {
      return {
        connectionId: changeConnectionAfterRead && finalAnswerRead ? 'sha256:changed' : connectionId,
        generation: 1,
        isCurrent: () => accessIsCurrent,
        failure: 'permission-required' as const,
        async readFinalAnswer(targetId: string, threadId: string, turnId: string) {
          calls.push(`final:${targetId}:${threadId}:${turnId}`);
          finalAnswerRead = true;
          return { status: 'retrieved', text: 'final', completeness: 'unconfirmed' };
        },
      };
    },
    async loadOwnerMute() { return { ok: true as const, muted: false, revision: 0 }; },
    ...(senderVerificationDiagnostics ? { senderVerificationDiagnostics } : {}),
    async verifyCurrentDocument(tabId, conversationId, documentId) {
      return tabId === 4 && conversationId.length > 0 && documentId === 'document-A';
    },
    ...(includeAuto ? { autoRegistration } : {}),
  });
  return { handle, calls, requestedOwners, monitor, set accessIsCurrent(value: boolean) { accessIsCurrent = value; } };
}

const trustedSender = {
  id: 'test-extension',
  origin: 'https://chatgpt.com',
  url: 'https://chatgpt.com/c/test',
  frameId: 0,
  tab: { id: 4, url: 'https://chatgpt.com/c/test' },
};

test('only top-level ChatGPT senders can use the typed watch messages', async () => {
  const { handle, calls } = handlerFixture();
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'test' }, { ...trustedSender, frameId: 2 }), {
    ok: false, reason: 'sender-unverified',
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'test' }, { ...trustedSender, tab: { id: 4, url: 'https://example.com/' } }), {
    ok: false, reason: 'sender-unverified',
  });
  assert.deepEqual(await handle({ type: 'ARBITRARY_FETCH', url: 'https://bridge.example' }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_LIST, endpoint: 'https://bridge.example' }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({
    type: CODEX_BRIDGE_WATCH_START, targetId: 'target-1', threadId: 'target-2::thread-1',
  }, trustedSender), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_START, targetId: 'target-1', threadId: 'thread-1', conversationId: 'test', connectionId: ' ' }, trustedSender), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_START, targetId: 'target-1', threadId: 'thread-1', conversationId: 'test', extra: true }, trustedSender), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(calls, []);
});
test('manual watch claims the verified conversation owner and distinguishes active owner from recovery', async () => {
  const current = handlerFixture(item.connectionId, [item], [event], false, true);
  assert.deepEqual(await current.handle({ type: CODEX_BRIDGE_WATCH_START, targetId: item.targetId,
    threadId: item.threadId, conversationId: 'test', connectionId: item.connectionId }, trustedSender), {
    ok: true, data: { item, created: true, transferred: false },
  });
  assert.deepEqual(current.calls, ['auto:claim:target-1:test:4', `start:target-1:thread-1:${item.connectionId}`]);

  const competing = handlerFixture(item.connectionId, [item], [event], false, true,
    false, false, 'other-tab');
  assert.deepEqual(await competing.handle({ type: CODEX_BRIDGE_WATCH_START, targetId: item.targetId,
    threadId: item.threadId, conversationId: 'test' }, trustedSender), {
    ok: false, reason: 'auto-owner-conflict',
  });
  assert.deepEqual(competing.calls, ['auto:claim:target-1:test:4']);

  const recovering = handlerFixture(item.connectionId, [item], [event], false, true,
    false, false, 'recovering');
  assert.deepEqual(await recovering.handle({ type: CODEX_BRIDGE_WATCH_START, targetId: item.targetId,
    threadId: item.threadId, conversationId: 'test' }, trustedSender), {
    ok: false, reason: 'owner-recovering',
  });
  assert.deepEqual(recovering.calls, ['auto:claim:target-1:test:4']);
});

test('start, stop, read, list, and foreground refresh are explicit bounded operations', async () => {
  const { handle, calls } = handlerFixture();
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_START, targetId: 'target-1', threadId: 'thread-1', conversationId: 'test' }, trustedSender), {
    ok: true, data: { item, created: true, transferred: false },
  });
  assert.deepEqual(await handle({
    type: CODEX_BRIDGE_WATCH_STOP, connectionId: item.connectionId, targetId: item.targetId, threadId: item.threadId, conversationId: 'test',
  }, trustedSender), { ok: true, data: { removed: true } });
  assert.deepEqual(await handle({
    type: CODEX_BRIDGE_WATCH_READ, connectionId: item.connectionId, targetId: item.targetId, threadId: item.threadId, conversationId: 'test',
  }, trustedSender), { ok: true, data: item });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'test' }, trustedSender), {
    ok: true, data: { ownerConversationId: 'test', items: [item], events: [event], currentConnectionId: item.connectionId,
      summary: { watchingCount: 1, unacknowledgedThreadCount: 1 } },
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, conversationId: 'test' }, trustedSender), {
    ok: true, data: { ownerConversationId: 'test', items: [item], events: [event], currentConnectionId: item.connectionId,
      summary: { watchingCount: 1, unacknowledgedThreadCount: 1 } },
  });
  assert.deepEqual(calls, [
    'start:target-1:thread-1',
    `stop:${item.connectionId}:${item.targetId}:${item.threadId}`,
    `read:${item.connectionId}:${item.targetId}:${item.threadId}`,
    'snapshot:test', 'foreground-request', 'snapshot:test',
  ]);
});

test('LIST期待conversation IDは正式な認可・応答owner契約でSPA旧sender routeを復旧する', async () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  const diagnostics = createSenderVerificationDiagnostics({ sessionLabel: 'S-test', emit: (event) => events.push(event) });
  const { handle, calls } = handlerFixture(item.connectionId, [item], [event], false, false,
    false, false, 'current', false, diagnostics);
  const staleSender = { ...trustedSender, url: 'https://chatgpt.com/c/test', documentId: 'document-A',
    tab: { id: 4, url: 'https://chatgpt.com/c/conversation-B' } };
  const response = await handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'conversation-B' }, staleSender);
  assert.equal(response?.ok, true);
  assert.ok(calls.includes('snapshot:conversation-B'));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.outcome, 'accepted');
  assert.equal(events[0]?.expectedRouteLabel, 'R1');
  assert.equal(events[0]?.senderRouteLabel, 'R2');
  assert.equal(events[0]?.senderMatchesExpectedRoute, false);
  assert.equal(events[0]?.tabMatchesExpectedRoute, true);
  assert.equal(events[0]?.documentCheck, 'confirmed');
  assert.ok(response?.ok && response.data && 'ownerConversationId' in response.data);
  if (response?.ok && response.data && 'ownerConversationId' in response.data) {
    assert.equal(response.data.ownerConversationId, 'conversation-B');
  }
  assert.deepEqual(events[0]?.failedConditions, []);
});

test('list snapshot does not report a connection from an invalidated local access generation', async () => {
  const fixture = handlerFixture();
  fixture.accessIsCurrent = false;
  const response = await fixture.handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'test' }, trustedSender);
  assert.deepEqual(response, { ok: true, data: { ownerConversationId: 'test', items: [item], events: [event], currentConnectionId: null,
    summary: { watchingCount: 1, unacknowledgedThreadCount: 1 } } });
});

test('candidate endpoint returns owner-verified Bridge IDs before the final registration message', async () => {
  const { handle, calls } = handlerFixture(item.connectionId, [item], [event], false, true);
  const response = await handle({ type: 'CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES', targetId: 'target-1',
    conversationId: 'test', turnKey: 'completed-turn', assistantMessageId: 'assistant-message',
    correlationId: 'completion-correlation', detectedAt: Date.now() }, trustedSender);
  assert.deepEqual(response, { ok: true, data: { connectionId: item.connectionId,
    generation: 1, threads: [{ threadId: 'thread-1', turnId: 'turn-1' }] } });
  assert.deepEqual(calls, ['auto:candidates:target-1:4:test:completed-turn:assistant-message']);
});

test('candidate request rejects oversized identity fields and extra payload before calling the owner service', async () => {
  const { handle, calls } = handlerFixture(item.connectionId, [item], [event], false, true);
  const base = { type: CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES, targetId: 'target-1', conversationId: 'test',
    turnKey: 'turn-1', assistantMessageId: 'answer-1', correlationId: 'completion-correlation', detectedAt: Date.now() };
  assert.deepEqual(await handle({ ...base, body: 'must not cross the message boundary' }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ ...base, turnKey: ` ${'x'.repeat(1_024)}` }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(calls, []);
});

test('trusted senderが別会話から登録を要求すると移管結果を返し、sender不一致は拒否する', async () => {
  const { handle, calls, requestedOwners } = handlerFixture(item.connectionId, [item], [event], true);
  const senderB = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_START, targetId: item.targetId, threadId: item.threadId, conversationId: 'other' }, senderB), {
    ok: true, data: { item: { ...item, ownerTabId: 8, ownerConversationId: 'other', ownerMuted: false, ownerMuteRevision: 0 }, created: false, transferred: true },
  });
  assert.deepEqual(requestedOwners, [{ ownerTabId: 8, ownerConversationId: 'other', ownerMuted: false, ownerMuteRevision: 0 }]);
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_START, targetId: item.targetId, threadId: item.threadId, conversationId: 'other' }, {
    ...senderB, tab: { id: 8, url: trustedSender.url },
  }), { ok: false, reason: 'sender-unverified' });
  assert.deepEqual(calls, ['start:target-1:thread-1']);
});

test('final answer requests read only saved exact events and require the current connection', async () => {
  const current = handlerFixture();
  assert.deepEqual(await current.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: event.eventId, conversationId: 'test' }, trustedSender), {
    ok: true, data: { status: 'retrieved', text: 'final', completeness: 'unconfirmed' },
  });
  assert.deepEqual(current.calls, [`read-event:${event.eventId}`, `final:${event.targetId}:${event.threadId}:${event.turnId}`, `read-event:${event.eventId}`]);

  const changed = handlerFixture('sha256:other');
  assert.deepEqual(await changed.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: event.eventId, conversationId: 'test' }, trustedSender), {
    ok: true, data: { status: 'failed', reason: 'connection-changed' },
  });
  assert.deepEqual(changed.calls, [`read-event:${event.eventId}`]);

  const changedDuringRead = handlerFixture(item.connectionId, [item], [event], false, false, true);
  assert.deepEqual(await changedDuringRead.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: event.eventId, conversationId: 'test' }, trustedSender), {
    ok: true, data: { status: 'failed', reason: 'connection-changed' },
  });
  assert.deepEqual(changedDuringRead.calls, [
    `read-event:${event.eventId}`, `final:${event.targetId}:${event.threadId}:${event.turnId}`, `read-event:${event.eventId}`,
  ]);

  const removedDuringRead = handlerFixture(item.connectionId, [item], [event], false, false, false, true);
  assert.deepEqual(await removedDuringRead.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: event.eventId, conversationId: 'test' }, trustedSender), {
    ok: true, data: { status: 'failed', reason: 'event-not-found' },
  });

  const invalid = handlerFixture();
  assert.deepEqual(await invalid.handle({
    type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: event.eventId, threadId: 'arbitrary', conversationId: 'test',
  }, trustedSender), { ok: false, reason: 'invalid-request' });
  assert.deepEqual(invalid.calls, []);
});

test('listとforeground refreshはowner会話だけを返し、watch read/stopも別会話から隠す', async () => {
  const itemB = { ...item, watchId: 'watch-B', targetId: 'target-B', threadId: 'thread-B', ownerTabId: 8, ownerConversationId: 'other' };
  const eventB = { ...event, eventId: 'event-B', watchId: 'watch-B', targetId: 'target-B', threadId: 'thread-B', ownerTabId: 8, ownerConversationId: 'other' };
  const legacy = { ...item, watchId: 'watch-legacy', targetId: 'target-legacy', threadId: 'thread-legacy',
    ownerTabId: undefined, ownerConversationId: undefined, ownerMuted: undefined, ownerMuteRevision: undefined };
  const legacyEvent = { ...event, eventId: 'event-legacy', watchId: 'watch-legacy', targetId: 'target-legacy', threadId: 'thread-legacy',
    ownerTabId: undefined, ownerConversationId: undefined, ownerMuted: undefined, ownerMuteRevision: undefined };
  const { handle, calls } = handlerFixture(item.connectionId, [item, itemB, legacy], [event, eventB, legacyEvent]);
  const otherSender = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  const expected = { ownerConversationId: 'test', items: [item], events: [event], currentConnectionId: item.connectionId,
    summary: { watchingCount: 1, unacknowledgedThreadCount: 1 } };
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'test' }, trustedSender), { ok: true, data: expected });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, conversationId: 'test' }, trustedSender), { ok: true, data: expected });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_READ, connectionId: item.connectionId, targetId: item.targetId, threadId: item.threadId,
    conversationId: 'other' }, otherSender), {
    ok: true, data: null,
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_STOP, connectionId: item.connectionId, targetId: item.targetId, threadId: item.threadId,
    conversationId: 'other' }, otherSender), {
    ok: true, data: { removed: false },
  });
  assert.deepEqual(calls.slice(0, 3), ['snapshot:test', 'foreground-request', 'snapshot:test']);
});

test('ACKは要求元会話のevent IDsだけ確認し、越権・unknownを同じ拒否にする', async () => {
  const { handle, calls } = handlerFixture();
  const otherSender = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_ACK_EVENTS, conversationId: 'other', eventIds: [event.eventId] }, otherSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_ACK_EVENTS, conversationId: 'test', eventIds: ['missing-event'] }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_ACK_EVENTS, conversationId: 'test', eventIds: [event.eventId] }, trustedSender), {
    ok: true, data: { acknowledged: true },
  });
  assert.deepEqual(calls, ['ack:other:event-1', 'ack:test:missing-event', 'ack:test:event-1']);
});

test('通知clearはtrusted sender会話のevent IDsだけ削除し、owner越権を拒否する', async () => {
  const { handle, calls } = handlerFixture();
  const otherSender = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_CLEAR_EVENTS, conversationId: 'other', eventIds: [event.eventId] }, otherSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_CLEAR_EVENTS, conversationId: 'test', eventIds: [event.eventId] }, trustedSender), {
    ok: true, data: { cleared: true },
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_CLEAR_EVENTS, conversationId: 'test', eventIds: Array(129).fill('event-1') }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(calls, ['clear:other:event-1', 'clear:test:event-1']);
});

test('final-answerは別会話のevent IDから本文を取得しない', async () => {
  const { handle, calls } = handlerFixture();
  const otherSender = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: event.eventId, conversationId: 'other' }, otherSender), {
    ok: true, data: { status: 'failed', reason: 'event-not-found' },
  });
  assert.deepEqual(calls, [`read-event:${event.eventId}`]);
});

test('sender URLの会話ID欠落・要求ID不一致は一覧・登録を拒否する', async () => {
  const { handle, calls } = handlerFixture();
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_LIST, conversationId: 'test' }, {
    ...trustedSender, url: 'https://chatgpt.com/', tab: { id: 4, url: 'https://chatgpt.com/' },
  }), { ok: false, reason: 'sender-unverified' });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_WATCH_START, targetId: 'target-1', threadId: 'thread-1', conversationId: 'other' }, trustedSender), {
    ok: false, reason: 'sender-unverified',
  });
  assert.deepEqual(calls, []);
});

test('自動登録のGET/SET/completionはtrusted current conversationだけに束ね、foreground refreshで探索しない', async () => {
  const { handle, calls } = handlerFixture(item.connectionId, [item], [event], false, true);
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_AUTO_WATCH_GET, targetId: 'target-1', conversationId: 'test' }, trustedSender), {
    ok: true, data: { targetId: 'target-1', connectionId: item.connectionId, enabled: false, ownerConversationId: 'test',
      state: 'off', failure: null, watchingThreadCount: 0 },
  });
  assert.deepEqual(await handle({ type: CODEX_BRIDGE_AUTO_WATCH_SET, targetId: 'target-1', conversationId: 'test', enabled: true }, trustedSender), {
    ok: true, data: { targetId: 'target-1', connectionId: item.connectionId, enabled: false, ownerConversationId: 'test',
      state: 'off', failure: null, watchingThreadCount: 0 },
  });
  const candidateRequest = { type: CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES, targetId: 'target-1', conversationId: 'test',
    turnKey: 'turn-1', assistantMessageId: 'answer-1', correlationId: 'completion-correlation', detectedAt: Date.now() };
  assert.deepEqual(await handle(candidateRequest, trustedSender), {
    ok: true, data: { connectionId: item.connectionId, generation: 1, threads: [{ threadId: 'thread-1', turnId: 'turn-1' }] },
  });
  const completed = {
    type: CODEX_BRIDGE_AUTO_WATCH_COMPLETED, targetId: 'target-1', candidateConnectionId: item.connectionId,
    candidateGeneration: 1, correlationId: 'completion-correlation', detectedAt: Date.now(),
    conversationId: 'test', turnKey: 'turn-1',
    assistantMessageId: 'answer-1', threadIds: ['01a207cf-52ab-7900-a91d-3288982ab221'],
    expectedTurns: [{ threadId: '01a207cf-52ab-7900-a91d-3288982ab221', turnId: 'turn-1' }],
  };
  assert.deepEqual(await handle(completed, trustedSender), { ok: true, data: { registeredCount: 1, outcomes: [], accepted: true, jobStatus: 'complete' } });
  const mismatched = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  assert.deepEqual(await handle(completed, mismatched), { ok: false, reason: 'sender-unverified' });
  await handle({ type: CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, conversationId: 'test' }, trustedSender);
  assert.deepEqual(calls.slice(0, 7), [
    'auto:get:target-1:test:4',
    'auto:set:target-1:4:test:true',
    'auto:get:target-1:test:4',
    'auto:candidates:target-1:4:test:turn-1:answer-1',
    `auto:completed:target-1:${item.connectionId}:4:test:turn-1:answer-1:01a207cf-52ab-7900-a91d-3288982ab221`,
    'auto:expected-turns:01a207cf-52ab-7900-a91d-3288982ab221=turn-1',
    'foreground-request',
  ]);
  assert.equal(calls.some((call) => call.startsWith('auto:foreground:')), false);
});

test('自動登録completionの余分なfieldと32件超過を拒否する', async () => {
  const { handle, calls } = handlerFixture(item.connectionId, [item], [event], false, true);
  const base = {
    type: CODEX_BRIDGE_AUTO_WATCH_COMPLETED, targetId: 'target-1', candidateConnectionId: item.connectionId,
    candidateGeneration: 1, correlationId: 'completion-correlation', detectedAt: Date.now(),
    conversationId: 'test', turnKey: 'turn-1',
    assistantMessageId: 'answer-1', threadIds: ['01a207cf-52ab-7900-a91d-3288982ab221'],
    expectedTurns: [{ threadId: '01a207cf-52ab-7900-a91d-3288982ab221', turnId: 'turn-1' }],
  };
  assert.deepEqual(await handle({ ...base, text: 'must not cross the message boundary' }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ ...base, threadIds: Array.from({ length: 33 }, () => '01a207cf-52ab-7900-a91d-3288982ab221') }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(calls, []);
});

test('completion validatorはcanonical threadに結びついた期待turnを検証しhandlerから転送する', async () => {
  const { handle, calls } = handlerFixture(item.connectionId, [item], [event], false, true);
  const threadId = '01a207cf-52ab-7900-a91d-3288982ab221';
  const turnId = '01a20fc8-e85f-7333-9501-cac4e67cd7dd';
  const base = {
    type: CODEX_BRIDGE_AUTO_WATCH_COMPLETED, targetId: 'target-1', candidateConnectionId: item.connectionId,
    candidateGeneration: 1, correlationId: 'completion-correlation', detectedAt: Date.now(),
    conversationId: 'test', turnKey: 'turn-1', assistantMessageId: 'answer-1', threadIds: [threadId],
    expectedTurns: [{ threadId, turnId }],
  };
  assert.deepEqual(await handle({ ...base, expectedTurns: [{ threadId, turnId }] }, trustedSender), {
    ok: true, data: { registeredCount: 1, outcomes: [], accepted: true, jobStatus: 'complete' },
  });
  assert.deepEqual(calls, [
    `auto:completed:target-1:${item.connectionId}:4:test:turn-1:answer-1:${threadId}`,
    `auto:expected-turns:${threadId}=${turnId}`,
  ]);
  calls.length = 0;
  assert.deepEqual(await handle({ ...base, expectedTurns: [{ threadId: 'unmatched-thread', turnId }] }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(await handle({ ...base, expectedTurns: [{ threadId, turnId }, { threadId, turnId }] }, trustedSender), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(calls, []);
});

test('completion handlerは詳細登録理由を互換フィールドと一緒に返す', async () => {
  const { handle } = handlerFixture(item.connectionId, [item], [event], false, true, false, false, 'current', true);
  const completed = {
    type: CODEX_BRIDGE_AUTO_WATCH_COMPLETED, targetId: 'target-1', candidateConnectionId: item.connectionId,
    candidateGeneration: 1, correlationId: 'completion-correlation', detectedAt: Date.now(),
    conversationId: 'test', turnKey: 'turn-1', assistantMessageId: 'answer-1',
    threadIds: ['01a207cf-52ab-7900-a91d-3288982ab221'],
    expectedTurns: [{ threadId: '01a207cf-52ab-7900-a91d-3288982ab221', turnId: 'turn-1' }],
  };
  assert.deepEqual(await handle(completed, trustedSender), {
    ok: true, data: { registeredCount: 0, outcomes: [{ reason: 'already-watching-same-owner', count: 1 }],
      accepted: true, jobStatus: 'complete' },
  });
});
