import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CONVERSATION_NOTIFICATIONS_ACK,
  CONVERSATION_NOTIFICATIONS_CLEAR,
  CONVERSATION_NOTIFICATIONS_GET,
  CONVERSATION_NOTIFICATIONS_STORAGE_KEY,
  type UnifiedConversationNotification,
  type UnifiedConversationNotificationSnapshot,
} from '../shared/conversation-notifications-protocol.ts';
import { CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY } from '../shared/codexbridge-thread-monitor-protocol.ts';
import { conversationIdFromPath } from '../shared/conversation-route.ts';
import {
  applyConversationNotificationSnapshot,
  beginConversationNotificationRefresh,
  ConversationNotificationRefreshCoordinator,
  failConversationNotificationRefresh,
  type ConversationNotificationsState,
} from './conversation-notification-refresh.ts';

export type { ConversationNotificationsState } from './conversation-notification-refresh.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotification(value: unknown): value is UnifiedConversationNotification {
  if (!isRecord(value) || typeof value.notificationId !== 'string' || typeof value.conversationId !== 'string'
    || typeof value.completedAt !== 'string' || typeof value.title !== 'string' || typeof value.sourceIdentity !== 'string'
    || !['unacknowledged', 'acknowledged'].includes(String(value.status))
    || (value.acknowledgedAt !== null && typeof value.acknowledgedAt !== 'string')) return false;
  if (value.status !== (value.acknowledgedAt === null ? 'unacknowledged' : 'acknowledged')) return false;
  if (value.source === 'chatgpt') return typeof value.turnKey === 'string' && typeof value.assistantMessageId === 'string'
    && value.sourceIdentity === value.assistantMessageId;
  if (value.source !== 'codex' || !isRecord(value.event)) return false;
  return value.sourceIdentity === value.notificationId && value.event.eventId === value.notificationId
    && value.event.ownerConversationId === value.conversationId;
}

function readSnapshot(value: unknown, conversationId: string): UnifiedConversationNotificationSnapshot | null {
  if (!isRecord(value) || value.conversationId !== conversationId || !Array.isArray(value.notifications)
    || !Number.isSafeInteger(value.unreadCount) || (value.unreadCount as number) < 0
    || !Array.isArray(value.unreadChatGPTIds) || !Array.isArray(value.unreadCodexEventIds)
    || !value.notifications.every(isNotification)
    || !value.unreadChatGPTIds.every((id) => typeof id === 'string')
    || !value.unreadCodexEventIds.every((id) => typeof id === 'string')) return null;
  return value as unknown as UnifiedConversationNotificationSnapshot;
}

export function useConversationNotifications(conversationId: string | null) {
  const [state, setState] = useState<ConversationNotificationsState>({
    conversationId, status: 'loading', snapshot: null, error: null,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const requestId = useRef(0);
  const refreshCoordinator = useRef<ConversationNotificationRefreshCoordinator | null>(null);
  if (!refreshCoordinator.current) refreshCoordinator.current = new ConversationNotificationRefreshCoordinator();
  const [operationBusy, setOperationBusy] = useState(false);
  const operationBusyRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!conversationId) {
      requestId.current += 1;
      setState({ conversationId: null, status: 'loading', snapshot: null, error: null });
      return;
    }
    await refreshCoordinator.current!.request(conversationId, async (isLatest) => {
      const currentRequest = ++requestId.current;
      const isCurrent = () => currentRequest === requestId.current && isLatest()
        && conversationIdFromPath(window.location.pathname) === conversationId;
      setState((current) => beginConversationNotificationRefresh(current, conversationId));
      try {
        const response: unknown = await chrome.runtime.sendMessage({ type: CONVERSATION_NOTIFICATIONS_GET, conversationId });
        if (!isCurrent()) return;
        const data = isRecord(response) && response.ok === true ? readSnapshot(response.data, conversationId) : null;
        if (!data) throw new Error('通知snapshotを取得できませんでした。');
        setState((current) => isCurrent() ? applyConversationNotificationSnapshot(current, conversationId, data) : current);
      } catch {
        if (!isCurrent()) return;
        setState((current) => isCurrent() ? failConversationNotificationRefresh(current, conversationId,
          '通知snapshotを取得できませんでした。再試行してください。') : current);
      }
    });
  }, [conversationId]);

  useEffect(() => {
    void refresh();
    const onStorageChanged = (changes: Record<string, unknown>, areaName: string) => {
      if (areaName === 'local' && (CONVERSATION_NOTIFICATIONS_STORAGE_KEY in changes
        || CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY in changes)) void refresh();
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    return () => {
      requestId.current += 1;
      chrome.storage.onChanged.removeListener(onStorageChanged);
    };
  }, [refresh]);

  const applySnapshotOperation = useCallback(async (operation: 'ack' | 'clear', requestedSnapshot?: UnifiedConversationNotificationSnapshot): Promise<boolean> => {
    const current = stateRef.current;
    const snapshot = requestedSnapshot ?? current.snapshot;
    if (operationBusyRef.current || !snapshot || snapshot.conversationId !== conversationId
      || (!requestedSnapshot && current.status !== 'ready') || current.conversationId !== conversationId
      || conversationIdFromPath(window.location.pathname) !== conversationId) return false;
    const notifications = operation === 'ack' ? snapshot.notifications.filter((item) => !item.acknowledgedAt) : snapshot.notifications;
    const chatGPTNotificationIds = notifications.filter((item) => item.source === 'chatgpt').map((item) => item.notificationId);
    const codexEventIds = notifications.filter((item) => item.source === 'codex').map((item) => item.notificationId);
    if (chatGPTNotificationIds.length === 0 && codexEventIds.length === 0) return true;
    refreshCoordinator.current!.invalidate(conversationId);
    requestId.current += 1;
    operationBusyRef.current = true;
    setOperationBusy(true);
    let complete = true;
    let chatGPTSucceeded = true;
    let codexSucceeded = true;
    try {
      const batchCount = Math.ceil(Math.max(chatGPTNotificationIds.length, codexEventIds.length) / 128);
      for (let batch = 0; batch < batchCount; batch += 1) {
        const response: unknown = await chrome.runtime.sendMessage({
          type: operation === 'ack' ? CONVERSATION_NOTIFICATIONS_ACK : CONVERSATION_NOTIFICATIONS_CLEAR,
          conversationId,
          chatGPTNotificationIds: chatGPTNotificationIds.slice(batch * 128, (batch + 1) * 128),
          codexEventIds: codexEventIds.slice(batch * 128, (batch + 1) * 128),
        });
        const data = isRecord(response) && response.ok === true && isRecord(response.data) ? response.data : null;
        chatGPTSucceeded = chatGPTSucceeded && Boolean(data?.chatGPTSucceeded);
        codexSucceeded = codexSucceeded && Boolean(data?.codexSucceeded);
        complete = complete && data?.complete === true;
      }
      await refresh();
      if (!complete && conversationIdFromPath(window.location.pathname) === conversationId) {
        setState((latest) => ({ ...latest, error: `通知${operation === 'ack' ? '確認' : '削除'}の一部が完了しませんでした（ChatGPT: ${chatGPTSucceeded ? '完了' : '失敗'}、Codex: ${codexSucceeded ? '完了' : '失敗'}）。` }));
      }
      return complete;
    } catch {
      await refresh();
      if (conversationIdFromPath(window.location.pathname) === conversationId) {
        setState((latest) => ({ ...latest, error: `通知${operation === 'ack' ? '確認' : '削除'}に失敗しました。最新状態を再取得しました。` }));
      }
      return false;
    } finally {
      operationBusyRef.current = false;
      setOperationBusy(false);
    }
  }, [conversationId, refresh]);

  return {
    ...state,
    refresh,
    operationBusy,
    acknowledgeSnapshot: useCallback((snapshot?: UnifiedConversationNotificationSnapshot) => applySnapshotOperation('ack', snapshot),
      [applySnapshotOperation]),
    clearHistory: useCallback((snapshot?: UnifiedConversationNotificationSnapshot) => applySnapshotOperation('clear', snapshot),
      [applySnapshotOperation]),
  };
}
