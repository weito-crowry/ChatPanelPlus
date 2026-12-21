import assert from 'node:assert/strict';
import test from 'node:test';
import type { UnifiedConversationNotification } from '../src/shared/conversation-notifications-protocol.ts';
import type { CodexBridgeTerminalEvent } from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { selectCodexNotificationEvent } from '../src/content/codexbridge-notification-selection.ts';

const codexEvent: CodexBridgeTerminalEvent = {
  eventId: 'codex-event-1', watchId: 'watch-1', connectionId: 'connection-1', targetId: 'target-1', threadId: 'thread-1',
  turnId: 'turn-1', status: 'completed', detectedAt: '2026-12-21T00:00:00.000Z', notificationState: 'skipped',
  notificationReason: 'disabled', ownerTabId: 4, ownerConversationId: 'conversation-1', ownerMuted: false,
  ownerMuteRevision: 0, acknowledgedAt: null,
};

const codexNotification: UnifiedConversationNotification = {
  notificationId: codexEvent.eventId, source: 'codex', conversationId: 'conversation-1', status: 'unacknowledged',
  title: codexEvent.status, sourceIdentity: codexEvent.eventId, completedAt: codexEvent.detectedAt,
  acknowledgedAt: null, event: codexEvent,
};

const chatGPTNotification: UnifiedConversationNotification = {
  notificationId: 'chatgpt:conversation-1:message-1', source: 'chatgpt', conversationId: 'conversation-1',
  status: 'unacknowledged', title: '回答完了', sourceIdentity: 'message-1', turnKey: 'turn-1',
  assistantMessageId: 'message-1', completedAt: '2026-12-21T00:00:00.000Z', acknowledgedAt: null,
};

test('統合通知のCodex行は付属event IDを選択し、ChatGPT行はCodex選択を呼ばない', () => {
  const selectedEventIds: string[] = [];
  const onSelectEvent = (eventId: string) => selectedEventIds.push(eventId);

  selectCodexNotificationEvent(codexNotification, onSelectEvent);
  selectCodexNotificationEvent(chatGPTNotification, onSelectEvent);

  assert.deepEqual(selectedEventIds, ['codex-event-1']);
});
