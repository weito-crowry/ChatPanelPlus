import type { UnifiedConversationNotification } from '../shared/conversation-notifications-protocol.ts';

export function selectCodexNotificationEvent(
  notification: UnifiedConversationNotification,
  onSelectEvent: (eventId: string) => void,
): void {
  if (notification.source === 'codex') onSelectEvent(notification.event.eventId);
}
