import type { CodexBridgeTerminalEvent } from './codexbridge-thread-monitor-protocol.ts';
import { isConversationId } from './conversation-route.ts';

export const CONVERSATION_NOTIFICATIONS_STORAGE_KEY = 'chatPanelPlus.conversationNotifications.v1';
export const CONVERSATION_NOTIFICATIONS_REGISTER = 'CONVERSATION_NOTIFICATIONS_REGISTER' as const;
export const CONVERSATION_NOTIFICATIONS_GET = 'CONVERSATION_NOTIFICATIONS_GET' as const;
export const CONVERSATION_NOTIFICATIONS_ACK = 'CONVERSATION_NOTIFICATIONS_ACK' as const;
export const CONVERSATION_NOTIFICATIONS_CLEAR = 'CONVERSATION_NOTIFICATIONS_CLEAR' as const;
export const CONVERSATION_NOTIFICATIONS_IDS_LIMIT = 128;

export type ChatGPTCompletionNotification = Readonly<{
  notificationId: string;
  source: 'chatgpt';
  conversationId: string;
  status: 'unacknowledged' | 'acknowledged';
  title: string;
  sourceIdentity: string;
  turnKey: string;
  assistantMessageId: string;
  completedAt: string;
  acknowledgedAt: string | null;
}>;

export type UnifiedConversationNotification = ChatGPTCompletionNotification | Readonly<{
  notificationId: string;
  source: 'codex';
  conversationId: string;
  status: 'unacknowledged' | 'acknowledged';
  title: string;
  sourceIdentity: string;
  completedAt: string;
  acknowledgedAt: string | null;
  event: CodexBridgeTerminalEvent;
}>;

export type UnifiedConversationNotificationSnapshot = Readonly<{
  conversationId: string;
  notifications: readonly UnifiedConversationNotification[];
  unreadCount: number;
  unreadChatGPTIds: readonly string[];
  unreadCodexEventIds: readonly string[];
}>;

export type ConversationNotificationsMessage =
  | Readonly<{ type: typeof CONVERSATION_NOTIFICATIONS_REGISTER; conversationId: string; turnKey: string;
    assistantMessageId: string; completedAt: string }>
  | Readonly<{ type: typeof CONVERSATION_NOTIFICATIONS_GET; conversationId: string }>
  | Readonly<{ type: typeof CONVERSATION_NOTIFICATIONS_ACK | typeof CONVERSATION_NOTIFICATIONS_CLEAR;
    conversationId: string; chatGPTNotificationIds: readonly string[]; codexEventIds: readonly string[] }>;

function isIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1_024 && value.trim() === value
    && !Array.from(value).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    });
}

function isIdList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= CONVERSATION_NOTIFICATIONS_IDS_LIMIT
    && value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 2_048
      && item.trim() === item && !Array.from(item).some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
      }))
    && new Set(value).size === value.length;
}

export function isConversationNotificationsMessage(value: unknown): value is ConversationNotificationsMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  if (!isConversationId(message.conversationId) || typeof message.type !== 'string') return false;
  const keys = Object.keys(message);
  if (message.type === CONVERSATION_NOTIFICATIONS_GET) return keys.length === 2;
  if (message.type === CONVERSATION_NOTIFICATIONS_REGISTER) {
    return keys.length === 5 && isIdentity(message.turnKey) && isIdentity(message.assistantMessageId)
      && typeof message.completedAt === 'string' && message.completedAt.length <= 40
      && Number.isFinite(Date.parse(message.completedAt));
  }
  if (message.type === CONVERSATION_NOTIFICATIONS_ACK || message.type === CONVERSATION_NOTIFICATIONS_CLEAR) {
    return keys.length === 4 && isIdList(message.chatGPTNotificationIds) && isIdList(message.codexEventIds)
      && (message.chatGPTNotificationIds.length > 0 || message.codexEventIds.length > 0);
  }
  return false;
}
