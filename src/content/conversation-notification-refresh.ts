import type { UnifiedConversationNotificationSnapshot } from '../shared/conversation-notifications-protocol.ts';

export type ConversationNotificationsState = Readonly<{
  conversationId: string | null;
  status: 'loading' | 'ready' | 'error';
  snapshot: UnifiedConversationNotificationSnapshot | null;
  error: string | null;
}>;

export function sameConversationNotificationSnapshot(left: UnifiedConversationNotificationSnapshot | null,
  right: UnifiedConversationNotificationSnapshot | null): boolean {
  return left === right || (left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right));
}

export function beginConversationNotificationRefresh(current: ConversationNotificationsState,
  conversationId: string | null): ConversationNotificationsState {
  if (conversationId !== null && current.conversationId === conversationId && current.snapshot !== null) return current;
  if (current.conversationId === conversationId && current.status === 'loading'
    && current.snapshot === null && current.error === null) return current;
  return { conversationId, status: 'loading', snapshot: null, error: null };
}

export function applyConversationNotificationSnapshot(current: ConversationNotificationsState,
  conversationId: string, snapshot: UnifiedConversationNotificationSnapshot): ConversationNotificationsState {
  if (current.conversationId === conversationId && current.status === 'ready' && current.error === null
    && sameConversationNotificationSnapshot(current.snapshot, snapshot)) return current;
  return { conversationId, status: 'ready', snapshot, error: null };
}

export function failConversationNotificationRefresh(current: ConversationNotificationsState,
  conversationId: string, error: string): ConversationNotificationsState {
  if (current.conversationId === conversationId && current.snapshot !== null) {
    if (current.status === 'ready' && current.error === error) return current;
    return { conversationId, status: 'ready', snapshot: current.snapshot, error };
  }
  if (current.conversationId === conversationId && current.status === 'error' && current.error === error) return current;
  return { conversationId, status: 'error', snapshot: null, error };
}

type RefreshEntry = { requestedVersion: number; invalidationVersion: number; promise: Promise<void> };

export class ConversationNotificationRefreshCoordinator {
  private readonly inFlight = new Map<string, RefreshEntry>();

  request(conversationId: string, execute: (isLatest: () => boolean) => Promise<void>): Promise<void> {
    const current = this.inFlight.get(conversationId);
    if (current) {
      current.requestedVersion += 1;
      return current.promise;
    }
    const entry: RefreshEntry = { requestedVersion: 1, invalidationVersion: 0, promise: Promise.resolve() };
    this.inFlight.set(conversationId, entry);
    entry.promise = this.drain(conversationId, entry, execute);
    return entry.promise;
  }

  invalidate(conversationId: string): void {
    const current = this.inFlight.get(conversationId);
    if (current) current.invalidationVersion += 1;
  }

  private async drain(conversationId: string, entry: RefreshEntry,
    execute: (isLatest: () => boolean) => Promise<void>): Promise<void> {
    let completedVersion = 0;
    try {
      while (completedVersion < entry.requestedVersion) {
        const version = entry.requestedVersion;
        const invalidationVersion = entry.invalidationVersion;
        await execute(() => entry.requestedVersion === version && entry.invalidationVersion === invalidationVersion);
        completedVersion = version;
      }
    } finally {
      if (this.inFlight.get(conversationId) === entry) this.inFlight.delete(conversationId);
    }
  }
}
