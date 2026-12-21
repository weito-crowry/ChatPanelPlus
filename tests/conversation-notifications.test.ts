import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatGPTCompletionNotificationStore } from '../src/background/conversation-notifications.ts';
import { createCodexBridgeThreadMonitorMessageHandler } from '../src/background/codexbridge-thread-monitor.ts';
import {
  CONVERSATION_NOTIFICATIONS_ACK,
  CONVERSATION_NOTIFICATIONS_CLEAR,
  CONVERSATION_NOTIFICATIONS_GET,
  CONVERSATION_NOTIFICATIONS_REGISTER,
  CONVERSATION_NOTIFICATIONS_STORAGE_KEY,
  type ConversationNotificationsMessage,
  type UnifiedConversationNotificationSnapshot,
} from '../src/shared/conversation-notifications-protocol.ts';
import type { CodexBridgeTerminalEvent } from '../src/shared/codexbridge-thread-monitor-protocol.ts';

class MemoryStorage {
  readonly values = new Map<string, unknown>();
  async get(keys: string[]) { return Object.fromEntries(keys.flatMap((key) => this.values.has(key) ? [[key, this.values.get(key)]] : [])); }
  async set(items: Record<string, unknown>) { for (const [key, value] of Object.entries(items)) this.values.set(key, value); }
}

function notification(assistantMessageId: string, conversationId = 'test', completedAt = '2026-12-20T00:00:00.000Z') {
  return { conversationId, turnKey: `turn-${assistantMessageId}`, assistantMessageId,
    completedAt };
}

function codexEvent(eventId: string, threadId: string, acknowledgedAt: string | null = null,
  detectedAt = '2026-12-20T00:00:00.000Z'): CodexBridgeTerminalEvent {
  return { eventId, watchId: `watch-${threadId}`, connectionId: 'connection-1', targetId: 'target-1', threadId,
    turnId: `turn-${eventId}`, status: 'completed', detectedAt,
    notificationState: 'skipped', notificationReason: 'disabled', ownerTabId: 4, ownerConversationId: 'test',
    ownerMuted: false, ownerMuteRevision: 0, acknowledgedAt };
}

const sender = { id: 'test-extension', origin: 'https://chatgpt.com', url: 'https://chatgpt.com/c/test', frameId: 0,
  tab: { id: 4, url: 'https://chatgpt.com/c/test' } };

test('ChatGPT完了通知は冪等に保存され、ACK履歴とclear tombstoneが再配送で復活しない', async () => {
  const storage = new MemoryStorage();
  const store = new ChatGPTCompletionNotificationStore(storage);
  assert.equal(await store.register(notification('message-1')), true);
  assert.equal(await store.register({ ...notification('message-1'), completedAt: '2026-12-20T00:01:00.000Z' }), false);
  assert.equal(await store.register(notification('message-2', 'other-conversation')), true);
  const first = (await store.list('test'))[0]!;
  assert.equal(first.notificationId, 'chatgpt:test:message-1');
  assert.equal('body' in first, false);
  assert.equal(await store.acknowledge('test', [first.notificationId], '2026-12-20T00:02:00.000Z'), true);
  const resumedAfterAck = new ChatGPTCompletionNotificationStore(storage);
  assert.equal((await resumedAfterAck.list('test'))[0]?.acknowledgedAt, '2026-12-20T00:02:00.000Z');
  assert.equal(await resumedAfterAck.clear('test', [first.notificationId], '2026-12-20T00:03:00.000Z'), true);
  const resumedAfterClear = new ChatGPTCompletionNotificationStore(storage);
  assert.deepEqual(await resumedAfterClear.list('test'), []);
  assert.equal(await resumedAfterClear.register(notification('message-1')), false);
  assert.deepEqual((await store.list('test')).map((item) => item.assistantMessageId), []);
  assert.equal((await store.list('other-conversation')).length, 1);
  assert.ok(storage.values.has(CONVERSATION_NOTIFICATIONS_STORAGE_KEY));
});

test('worker snapshotはChatGPT回答数とCodexの未確認thread identity数を合算し、ACKはLIST時点のIDsだけを対象にする', async () => {
  const storage = new MemoryStorage();
  const store = new ChatGPTCompletionNotificationStore(storage);
  await store.register(notification('chatgpt-1', 'test', '2026-12-20T09:00:01.000+09:00'));
  await store.register(notification('chatgpt-2', 'test', '2026-12-20T09:00:03.000+09:00'));
  const events = [{ ...codexEvent('codex-1', 'thread-a', null, '2026-12-20T00:00:02.000Z'), ownerDeliveryAckIndependent: true },
    codexEvent('codex-2', 'thread-a', null, '2026-12-20T00:00:04.000Z'),
    codexEvent('codex-3', 'thread-b', '2026-12-20T00:00:01.000Z', '2026-12-20T00:00:05.000Z')];
  const monitor = {
    async listSnapshot(conversationId: string) {
      return { items: [], events: events.filter((event) => event.ownerConversationId === conversationId) };
    },
    async acknowledgeEvents(conversationId: string, ids: readonly string[], at: string) {
      if (conversationId !== 'test' || ids.some((id) => !events.some((event) => event.eventId === id))) return false;
      for (let index = 0; index < events.length; index += 1) {
        if (ids.includes(events[index]!.eventId)) events[index] = { ...events[index]!, acknowledgedAt: at };
      }
      return true;
    },
    async clearEvents(conversationId: string, ids: readonly string[]) {
      if (conversationId !== 'test' || ids.some((id) => !events.some((event) => event.eventId === id))) return false;
      for (let index = events.length - 1; index >= 0; index -= 1) if (ids.includes(events[index]!.eventId)) events.splice(index, 1);
      return true;
    },
  };
  const handle = createCodexBridgeThreadMonitorMessageHandler({
    extensionId: 'test-extension', monitor: monitor as never, resolveAccess: async () => ({ connectionId: null }),
    loadOwnerMute: async () => ({ ok: false }), conversationNotifications: store,
  });
  const listed = await handle({ type: CONVERSATION_NOTIFICATIONS_GET, conversationId: 'test' }, sender);
  const listedSnapshot = listed?.ok ? listed.data as UnifiedConversationNotificationSnapshot : null;
  assert.ok(listedSnapshot);
  assert.equal(listedSnapshot.unreadCount, 3);
  assert.deepEqual(listedSnapshot.unreadChatGPTIds, ['chatgpt:test:chatgpt-2', 'chatgpt:test:chatgpt-1']);
  assert.deepEqual(listedSnapshot.unreadCodexEventIds, ['codex-1', 'codex-2']);
  assert.equal(listedSnapshot.notifications.length, 5);
  assert.deepEqual(listedSnapshot.notifications.map((item) => item.notificationId),
    ['codex-2', 'chatgpt:test:chatgpt-2', 'codex-1', 'chatgpt:test:chatgpt-1', 'codex-3']);
  const independentNotification = listedSnapshot.notifications.find((notification) => notification.notificationId === 'codex-1');
  assert.equal(independentNotification?.source, 'codex');
  if (independentNotification?.source === 'codex') {
    assert.equal(independentNotification.event.ownerDeliveryAckIndependent, true);
  }

  await store.register(notification('chatgpt-new'));
  events.push(codexEvent('codex-new', 'thread-a'));
  const acknowledged = await handle({ type: CONVERSATION_NOTIFICATIONS_ACK, conversationId: 'test',
    chatGPTNotificationIds: listedSnapshot.unreadChatGPTIds, codexEventIds: listedSnapshot.unreadCodexEventIds }, sender);
  assert.deepEqual(acknowledged, { ok: true, data: { chatGPTSucceeded: true, codexSucceeded: true, complete: true } });
  const afterAck = await handle({ type: CONVERSATION_NOTIFICATIONS_GET, conversationId: 'test' }, sender);
  const afterAckSnapshot = afterAck?.ok ? afterAck.data as UnifiedConversationNotificationSnapshot : null;
  assert.equal(afterAckSnapshot?.unreadCount, 2);
  assert.deepEqual(afterAckSnapshot?.unreadChatGPTIds, ['chatgpt:test:chatgpt-new']);
  assert.deepEqual(afterAckSnapshot?.unreadCodexEventIds, ['codex-new']);

  const cleared = await handle({ type: CONVERSATION_NOTIFICATIONS_CLEAR, conversationId: 'test',
    chatGPTNotificationIds: ['chatgpt:test:chatgpt-new'], codexEventIds: ['codex-new'] }, sender);
  assert.deepEqual(cleared, { ok: true, data: { chatGPTSucceeded: true, codexSucceeded: true, complete: true } });
  const replay = await handle({ type: CONVERSATION_NOTIFICATIONS_REGISTER, ...notification('chatgpt-new') }, sender);
  assert.deepEqual(replay, { ok: true, data: { registered: false } });
  const afterClear = await handle({ type: CONVERSATION_NOTIFICATIONS_GET, conversationId: 'test' }, sender);
  assert.equal(afterClear?.ok ? (afterClear.data as UnifiedConversationNotificationSnapshot).unreadCount : undefined, 0);
});

test('common notification messages reject duplicates and reject requests from another conversation owner', async () => {
  const storage = new MemoryStorage();
  const store = new ChatGPTCompletionNotificationStore(storage);
  const monitor = { async listSnapshot() { return { items: [], events: [] }; } };
  const handle = createCodexBridgeThreadMonitorMessageHandler({
    extensionId: 'test-extension', monitor: monitor as never, resolveAccess: async () => ({ connectionId: null }),
    loadOwnerMute: async () => ({ ok: false }), conversationNotifications: store,
  });
  const wrongOwner = { ...sender, url: 'https://chatgpt.com/c/other', tab: { id: 5, url: 'https://chatgpt.com/c/other' } };
  const request: ConversationNotificationsMessage = { type: CONVERSATION_NOTIFICATIONS_GET, conversationId: 'test' };
  assert.deepEqual(await handle(request, wrongOwner), { ok: false, reason: 'sender-unverified' });
  assert.deepEqual(await handle({ ...request, extra: true }, sender), { ok: false, reason: 'invalid-request' });
});
