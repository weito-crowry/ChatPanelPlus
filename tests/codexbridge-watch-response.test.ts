import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCodexBridgeWatchListResponse } from '../src/content/codexbridge-watch-response.ts';
import { filterOwnedWatchData } from '../src/content/codexbridge-watch-presentation.ts';

function terminalEvent(overrides: Record<string, unknown> = {}) {
  return {
    eventId: 'event-1', watchId: 'watch-1', connectionId: 'connection-A', targetId: 'target-A',
    threadId: 'thread-A', turnId: 'turn-A', status: 'completed', detectedAt: '2026-12-21T00:00:00.000Z',
    notificationState: 'pending', notificationReason: null,
    ownerTabId: 4, ownerConversationId: 'conversation-A', ownerMuted: false, ownerMuteRevision: 0,
    ...overrides,
  };
}

function watchList(events: unknown[]) {
  return { ok: true, data: { ownerConversationId: 'conversation-A', items: [], events, currentConnectionId: 'connection-A',
    summary: { watchingCount: 0, unacknowledgedThreadCount: 1 } } };
}

test('watch一覧はsender拒否・storage失敗・不正応答を区別する', () => {
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'invalid-request' }, 'conversation-A'), {
    ok: false, reason: 'invalid-request',
  });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'sender-unverified' }, 'conversation-A'), {
    ok: false, reason: 'sender-unverified',
  });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: false, reason: 'storage-error' }, 'conversation-A'), {
    ok: false, reason: 'storage-error',
  });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: {} }, 'conversation-A'), {
    ok: false, reason: 'invalid-response',
  });
});

test('正しいwatch一覧応答では接続ID nullと0件を成功値として保持する', () => {
  assert.deepEqual(parseCodexBridgeWatchListResponse({
    ok: true,
    data: { ownerConversationId: 'conversation-A', items: [], events: [], currentConnectionId: null,
      summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } },
  }, 'conversation-A'), {
    ok: true,
    data: { ownerConversationId: 'conversation-A', items: [], events: [], currentConnectionId: null,
      summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } },
  });
});

test('欠落または不正なwatch/event配列は成功した0件として扱わない', () => {
  const base = { ownerConversationId: 'conversation-A', items: [], events: [], currentConnectionId: null,
    summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } };
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: { ...base, events: undefined } }, 'conversation-A'), {
    ok: false, reason: 'invalid-response',
  });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: { ...base, items: [null] } }, 'conversation-A'), {
    ok: false, reason: 'invalid-response',
  });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: { ...base, events: [null] } }, 'conversation-A'), {
    ok: false, reason: 'invalid-response',
  });
});

test('response owner・nested ownerとunknown schema fieldが異なる一覧を拒否する', () => {
  const base = { ownerConversationId: 'conversation-A', items: [], events: [], currentConnectionId: null,
    summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } };
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: { ...base, ownerConversationId: 'conversation-B' } },
    'conversation-A'), { ok: false, reason: 'invalid-response' });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: { ...base, unexpected: true } }, 'conversation-A'),
    { ok: false, reason: 'invalid-response' });
  assert.deepEqual(parseCodexBridgeWatchListResponse({ ok: true, data: { ...base,
    items: [{ watchId: 'watch', connectionId: 'connection', targetId: 'target', threadId: 'thread', enabled: true,
      baselineCaptured: true, fetchOutcome: 'ok', ownerConversationId: 'conversation-B' }] } }, 'conversation-A'),
  { ok: false, reason: 'invalid-response' });
});

test('ownerDeliveryAckIndependent:trueを含む一覧は受理され、owner scopeの監視表示に反映される', () => {
  const event = terminalEvent({ ownerDeliveryState: 'requested', ownerDeliveryAckIndependent: true });
  const parsed = parseCodexBridgeWatchListResponse(watchList([event]), 'conversation-A');
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.data.events, [event]);
  const display = filterOwnedWatchData(parsed.data, 'conversation-A');
  assert.deepEqual(display.events, [event]);
  assert.deepEqual(display.summary, { watchingCount: 0, unacknowledgedThreadCount: 1 });
});

test('markerなしの旧形式一覧は維持し、markerはliteral trueだけを許可する', () => {
  assert.equal(parseCodexBridgeWatchListResponse(watchList([terminalEvent()]), 'conversation-A').ok, true);
  for (const invalidValue of [false, null, 'true', 1]) {
    assert.deepEqual(parseCodexBridgeWatchListResponse(watchList([
      terminalEvent({ ownerDeliveryAckIndependent: invalidValue }),
    ]), 'conversation-A'), { ok: false, reason: 'invalid-response' });
  }
});

test('marker追加後もunknown keyと異なるowner会話は厳密に拒否する', () => {
  assert.deepEqual(parseCodexBridgeWatchListResponse(watchList([
    terminalEvent({ ownerDeliveryAckIndependent: true, unexpected: true }),
  ]), 'conversation-A'), { ok: false, reason: 'invalid-response' });
  assert.deepEqual(parseCodexBridgeWatchListResponse(watchList([
    terminalEvent({ ownerDeliveryAckIndependent: true, ownerConversationId: 'conversation-B' }),
  ]), 'conversation-A'), { ok: false, reason: 'invalid-response' });
});
