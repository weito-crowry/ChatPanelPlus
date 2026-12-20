import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCodexBridgeWatchListResponse } from '../src/content/codexbridge-watch-response.ts';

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
