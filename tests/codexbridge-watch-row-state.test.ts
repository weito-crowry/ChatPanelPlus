import assert from 'node:assert/strict';
import test from 'node:test';
import {
  codexBridgeWatchRowState,
  codexBridgeWatchStartOperationKey,
  type CodexBridgeWatchRowIdentity,
} from '../src/content/codexbridge-watch-row-state.ts';
import { startCodexBridgeWatchRow } from '../src/content/codexbridge-watch-row-start.ts';
import { CodexBridgeWatchStartFeedback } from '../src/content/codexbridge-watch-start-feedback.ts';
import { CODEX_BRIDGE_WATCH_START, type CodexBridgeWatchMessage } from '../src/shared/codexbridge-thread-monitor-protocol.ts';

const identity: CodexBridgeWatchRowIdentity = {
  connectionId: 'connection-a', targetId: 'target-a', threadId: 'thread-a', ownerConversationId: 'conversation-a',
};

test('A行はconnection・target・thread・ownerが一致するwatchだけを監視済みと表示する', () => {
  const result = codexBridgeWatchRowState({ ...identity, items: [identity], busyKey: '', disabledReason: '' });
  assert.equal(result.status, 'watching');
  assert.equal(result.operationKey, codexBridgeWatchStartOperationKey(identity));
  for (const mismatch of [
    { ...identity, connectionId: 'connection-b' },
    { ...identity, targetId: 'target-b' },
    { ...identity, threadId: 'thread-b' },
    { ...identity, ownerConversationId: 'conversation-b' },
  ]) {
    assert.equal(codexBridgeWatchRowState({ ...identity, items: [mismatch], busyKey: '', disabledReason: '' }).status, 'ready');
  }
});

test('同じ行の登録中は状態を示して再クリックを止める', () => {
  const result = codexBridgeWatchRowState({ ...identity, items: [],
    busyKey: codexBridgeWatchStartOperationKey(identity), disabledReason: '監視操作を処理中です。' });
  assert.equal(result.status, 'registering');
  assert.equal(result.disabledReason, '');
});

test('別のwatch操作中は未登録行を開始不可として表示する', () => {
  const result = codexBridgeWatchRowState({ ...identity, items: [], busyKey: 'stop:watch-a', disabledReason: '監視操作を処理中です。' });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.disabledReason, '監視操作を処理中です。');
});

test('A行の連打は同一registrationを1回だけ送り、thread・owner・connectionを固定する', async () => {
  let resolveResponse: ((response: unknown) => void) | undefined;
  const response = new Promise<unknown>((resolve) => { resolveResponse = resolve; });
  const messages: Extract<CodexBridgeWatchMessage, { type: typeof CODEX_BRIDGE_WATCH_START }>[] = [];
  const inFlight = { current: null as string | null };
  const feedback = new CodexBridgeWatchStartFeedback();
  let busyKey = '';
  let refreshes = 0;
  const input = {
    thread: { id: identity.threadId, targetId: identity.targetId }, conversationId: identity.ownerConversationId,
    connectionId: identity.connectionId, currentTargetId: identity.targetId, candidateIsCurrent: true,
    listConversationId: identity.ownerConversationId, listLoading: false, listFailed: false, busy: false,
    alreadyWatching: false, routeIsCurrent: true, getCurrentIdentity: () => ({ ...identity, conversationId: identity.ownerConversationId }),
    isContextCurrent: () => true, feedback, inFlight,
    sendMessage: async (message: Extract<CodexBridgeWatchMessage, { type: typeof CODEX_BRIDGE_WATCH_START }>) => {
      messages.push(message);
      return response;
    },
    refreshList: async () => { refreshes += 1; },
    setBusyKey: (key: string) => { busyKey = key; },
    clearBusyKey: (key: string) => { if (busyKey === key) busyKey = ''; },
    setError: () => {}, setMessage: () => {},
  };

  const first = startCodexBridgeWatchRow(input);
  await startCodexBridgeWatchRow(input);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { type: CODEX_BRIDGE_WATCH_START, targetId: identity.targetId,
    threadId: identity.threadId, conversationId: identity.ownerConversationId, connectionId: identity.connectionId });
  assert.notEqual(inFlight.current, null);
  resolveResponse?.({ ok: true, data: { transferred: false } });
  await first;
  assert.equal(refreshes, 1);
  assert.equal(busyKey, '');
  assert.equal(inFlight.current, null);
});
