import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyConversationNotificationSnapshot,
  beginConversationNotificationRefresh,
  ConversationNotificationRefreshCoordinator,
  failConversationNotificationRefresh,
  type ConversationNotificationsState,
} from '../src/content/conversation-notification-refresh.ts';
import type { UnifiedConversationNotificationSnapshot } from '../src/shared/conversation-notifications-protocol.ts';

function snapshot(conversationId: string, notificationIds: readonly string[]): UnifiedConversationNotificationSnapshot {
  const notifications = notificationIds.map((notificationId) => ({ notificationId, source: 'chatgpt' as const,
    conversationId, status: 'unacknowledged' as const, title: notificationId, sourceIdentity: notificationId,
    turnKey: `turn-${notificationId}`, assistantMessageId: notificationId,
    completedAt: '2026-12-21T00:00:00.000Z', acknowledgedAt: null }));
  return { conversationId, notifications, unreadCount: notifications.length,
    unreadChatGPTIds: notificationIds, unreadCodexEventIds: [] };
}

function readyState(value: UnifiedConversationNotificationSnapshot): ConversationNotificationsState {
  return { conversationId: value.conversationId, status: 'ready', snapshot: value, error: null };
}

test('同一会話の再取得中は既存snapshotを保持し、会話切替時は初期loadingに戻す', () => {
  const existing = readyState(snapshot('conversation-a', ['notice-a']));
  assert.equal(beginConversationNotificationRefresh(existing, 'conversation-a'), existing);
  assert.deepEqual(beginConversationNotificationRefresh(existing, 'conversation-b'), {
    conversationId: 'conversation-b', status: 'loading', snapshot: null, error: null,
  });
  assert.deepEqual(beginConversationNotificationRefresh(existing, null), {
    conversationId: null, status: 'loading', snapshot: null, error: null,
  });
});

test('同一snapshotはstateを置き換えず、新着通知は新しいsnapshotとして反映する', () => {
  const existing = readyState(snapshot('conversation-a', ['notice-a']));
  assert.equal(applyConversationNotificationSnapshot(existing, 'conversation-a', snapshot('conversation-a', ['notice-a'])), existing);
  const updated = applyConversationNotificationSnapshot(existing, 'conversation-a', snapshot('conversation-a', ['notice-b', 'notice-a']));
  assert.notEqual(updated, existing);
  assert.equal(updated.status, 'ready');
  assert.equal(updated.snapshot?.unreadCount, 2);
});

test('バックグラウンド取得失敗は履歴を保持し、成功応答でエラーを解消する', () => {
  const existing = readyState(snapshot('conversation-a', ['notice-a']));
  const failed = failConversationNotificationRefresh(existing, 'conversation-a', '取得失敗');
  assert.equal(failed.status, 'ready');
  assert.equal(failed.snapshot, existing.snapshot);
  assert.equal(failed.error, '取得失敗');
  const recovered = applyConversationNotificationSnapshot(failed, 'conversation-a', snapshot('conversation-a', ['notice-a', 'notice-b']));
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.error, null);
  assert.equal(recovered.snapshot?.unreadCount, 2);
});

test('初回取得エラーはsnapshotなしのerror状態となり、再取得成功でreadyに戻る', () => {
  const loading: ConversationNotificationsState = { conversationId: 'conversation-a', status: 'loading', snapshot: null, error: null };
  const failed = failConversationNotificationRefresh(loading, 'conversation-a', '取得失敗');
  assert.equal(failed.status, 'error');
  assert.equal(failed.snapshot, null);
  const recovered = applyConversationNotificationSnapshot(failed, 'conversation-a', snapshot('conversation-a', ['notice-a']));
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.error, null);
  assert.equal(recovered.snapshot?.unreadCount, 1);
});

test('同一会話の要求をまとめ、要求中に届いた更新契機では後続snapshotを一度取得する', async () => {
  const coordinator = new ConversationNotificationRefreshCoordinator();
  let releaseFirst: (() => void) | null = null;
  const firstRequestPaused = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let calls = 0;
  const latestResults: boolean[] = [];
  const execute = async (isLatest: () => boolean) => {
    calls += 1;
    if (calls === 1) await firstRequestPaused;
    latestResults.push(isLatest());
  };
  const first = coordinator.request('conversation-a', execute);
  const second = coordinator.request('conversation-a', execute);
  const third = coordinator.request('conversation-a', execute);
  assert.equal(calls, 1);
  releaseFirst!();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2);
  assert.deepEqual(latestResults, [false, true]);
});

test('異なる会話の要求は互いに独立し、同一会話の再取得後に調停を解放する', async () => {
  const coordinator = new ConversationNotificationRefreshCoordinator();
  let firstConversationCalls = 0;
  let secondConversationCalls = 0;
  let releaseFirst: (() => void) | null = null;
  const paused = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const first = coordinator.request('conversation-a', async () => {
    firstConversationCalls += 1;
    await paused;
  });
  await coordinator.request('conversation-b', async () => { secondConversationCalls += 1; });
  releaseFirst!();
  await first;
  await coordinator.request('conversation-a', async () => { firstConversationCalls += 1; });
  assert.equal(firstConversationCalls, 2);
  assert.equal(secondConversationCalls, 1);
});

test('ACK/クリア開始時のinvalidateは先行GETを捨て、操作後の再取得を許可する', async () => {
  const coordinator = new ConversationNotificationRefreshCoordinator();
  let releaseFirst: (() => void) | null = null;
  const paused = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const latestResults: boolean[] = [];
  const first = coordinator.request('conversation-a', async (isLatest) => {
    await paused;
    latestResults.push(isLatest());
  });
  coordinator.invalidate('conversation-a');
  releaseFirst!();
  await first;
  assert.deepEqual(latestResults, [false]);
  await coordinator.request('conversation-a', async (isLatest) => { latestResults.push(isLatest()); });
  assert.deepEqual(latestResults, [false, true]);
});
