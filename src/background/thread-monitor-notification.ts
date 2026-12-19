import type {
  CodexBridgeNotificationReason,
  CodexBridgeNotificationState,
  CodexBridgeTerminalEvent,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeThreadMonitorStorage } from './thread-monitor-storage.ts';
import type { CodexBridgeNotificationHandler, CodexBridgeNotificationPreparation } from './thread-monitor.ts';

async function updateNotification(
  storage: CodexBridgeThreadMonitorStorage,
  eventId: string,
  state: CodexBridgeNotificationState,
  reason: CodexBridgeNotificationReason | null,
  reservePending = false,
): Promise<boolean> {
  try {
    return await storage.mutate((items, events) => {
      const index = events.findIndex((event) => event.eventId === eventId);
      if (index < 0 || (reservePending && events[index]!.notificationState !== 'pending')) {
        return { items, events, result: false };
      }
      const next = [...events];
      next[index] = { ...events[index]!, notificationState: state, notificationReason: reason };
      return { items, events: next, result: true };
    });
  } catch { return false; }
}

export async function notifyForTerminalEvent(
  storage: CodexBridgeThreadMonitorStorage,
  notification: CodexBridgeNotificationHandler | undefined,
  event: CodexBridgeTerminalEvent,
): Promise<void> {
  const latestEvent = await storage.readEvent(event.eventId) ?? event;
  let preparation: CodexBridgeNotificationPreparation;
  try {
    preparation = notification ? await notification.prepare(latestEvent)
      : { state: 'failed', reason: 'settings-unavailable' };
  } catch {
    await updateNotification(storage, event.eventId, 'failed', 'settings-unavailable');
    return;
  }
  if (preparation.state !== 'ready') {
    await updateNotification(storage, event.eventId, preparation.state, preparation.reason);
    return;
  }
  if (!await updateNotification(storage, event.eventId, 'requested', null, true)) return;
  try {
    const result = await preparation.play();
    const suppressed = !result.ok && (result.reason === 'muted' || result.reason === 'owner-unavailable');
    await updateNotification(storage, event.eventId, result.ok ? 'played' : suppressed ? 'skipped' : 'failed',
      result.ok ? result.reason ?? null : result.reason);
  } catch { await updateNotification(storage, event.eventId, 'failed', 'playback-failed'); }
}
