import {
  CONVERSATION_NOTIFICATIONS_ACK,
  CONVERSATION_NOTIFICATIONS_GET,
  CONVERSATION_NOTIFICATIONS_REGISTER,
  type ChatGPTCompletionNotification,
  type ConversationNotificationsMessage,
  type UnifiedConversationNotification,
  type UnifiedConversationNotificationSnapshot,
} from '../shared/conversation-notifications-protocol.ts';
import type { CodexBridgeTerminalEvent, CodexBridgeWatchResponse } from '../shared/codexbridge-thread-monitor-protocol.ts';
import { ChatGPTCompletionNotificationStore } from './conversation-notifications.ts';
import type { CodexBridgeThreadMonitor } from './thread-monitor.ts';

type NotificationMonitor = Pick<CodexBridgeThreadMonitor, 'listSnapshot' | 'acknowledgeEvents' | 'clearEvents'>;
type OperationResult = Readonly<{ chatGPTSucceeded: boolean; codexSucceeded: boolean; complete: boolean }>;
export type ConversationNotificationsHandlerResponse = CodexBridgeWatchResponse<UnifiedConversationNotificationSnapshot>
  | CodexBridgeWatchResponse<Readonly<{ registered: boolean }>>
  | CodexBridgeWatchResponse<OperationResult>;

function unifiedSnapshot(conversationId: string, chatgpt: readonly ChatGPTCompletionNotification[],
  codexEvents: readonly CodexBridgeTerminalEvent[]): UnifiedConversationNotificationSnapshot {
  const notifications: UnifiedConversationNotification[] = [
    ...chatgpt,
    ...codexEvents.map((event) => ({ notificationId: event.eventId, source: 'codex' as const, conversationId,
      status: event.acknowledgedAt ? 'acknowledged' as const : 'unacknowledged' as const,
      title: event.status, sourceIdentity: event.eventId,
      completedAt: event.detectedAt, acknowledgedAt: event.acknowledgedAt ?? null, event })),
  ].sort((left, right) => Number(left.acknowledgedAt !== null) - Number(right.acknowledgedAt !== null)
    || Date.parse(right.completedAt) - Date.parse(left.completedAt));
  const unreadCodexEvents = codexEvents.filter((event) => !event.acknowledgedAt);
  const unreadThreads = new Set(unreadCodexEvents.map((event) => `${event.connectionId}\u0000${event.targetId}\u0000${event.threadId}`));
  return {
    conversationId, notifications,
    unreadCount: chatgpt.filter((notification) => !notification.acknowledgedAt).length + unreadThreads.size,
    unreadChatGPTIds: chatgpt.filter((notification) => !notification.acknowledgedAt).map((notification) => notification.notificationId),
    unreadCodexEventIds: unreadCodexEvents.map((event) => event.eventId),
  };
}

export async function handleConversationNotificationsMessage(
  message: ConversationNotificationsMessage,
  conversationId: string,
  monitor: NotificationMonitor,
  store?: ChatGPTCompletionNotificationStore,
): Promise<ConversationNotificationsHandlerResponse> {
  if (!store) return { ok: false, reason: 'storage-error' };
  if (message.conversationId !== conversationId) return { ok: false, reason: 'invalid-request' };
  if (message.type === CONVERSATION_NOTIFICATIONS_REGISTER) {
    const registered = await store.register({ conversationId, turnKey: message.turnKey,
      assistantMessageId: message.assistantMessageId, completedAt: message.completedAt });
    return { ok: true, data: { registered } };
  }
  if (message.type === CONVERSATION_NOTIFICATIONS_GET) {
    const [chatgpt, codex] = await Promise.all([store.list(conversationId), monitor.listSnapshot(conversationId)]);
    return { ok: true, data: unifiedSnapshot(conversationId, chatgpt, codex.events) };
  }
  const acknowledging = message.type === CONVERSATION_NOTIFICATIONS_ACK;
  const chatGPTSucceeded = message.chatGPTNotificationIds.length === 0 || (acknowledging
    ? await store.acknowledge(conversationId, message.chatGPTNotificationIds, new Date().toISOString())
    : await store.clear(conversationId, message.chatGPTNotificationIds, new Date().toISOString()));
  const codexSucceeded = message.codexEventIds.length === 0 || (acknowledging
    ? await monitor.acknowledgeEvents(conversationId, message.codexEventIds, new Date().toISOString())
    : await monitor.clearEvents(conversationId, message.codexEventIds));
  return { ok: true, data: { chatGPTSucceeded, codexSucceeded, complete: chatGPTSucceeded && codexSucceeded } };
}
