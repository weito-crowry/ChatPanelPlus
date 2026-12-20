import {
  CONVERSATION_NOTIFICATIONS_STORAGE_KEY,
  type ChatGPTCompletionNotification,
} from '../shared/conversation-notifications-protocol.ts';
import { isConversationId } from '../shared/conversation-route.ts';

type StorageArea = Readonly<{
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}>;

type StoredEntry = Readonly<{ notification: ChatGPTCompletionNotification; clearedAt: string | null }>;
type StoredState = Readonly<{ version: 1; entries: readonly StoredEntry[] }>;

function isText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value.trim() === value
    && !Array.from(value).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    });
}

function isNotification(value: unknown): value is ChatGPTCompletionNotification {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.source === 'chatgpt' && isConversationId(candidate.conversationId)
    && isText(candidate.notificationId, 2_048) && isText(candidate.turnKey, 1_024)
    && ['unacknowledged', 'acknowledged'].includes(String(candidate.status)) && candidate.title === '回答完了'
    && candidate.sourceIdentity === candidate.assistantMessageId
    && isText(candidate.assistantMessageId, 1_024) && typeof candidate.completedAt === 'string'
    && Number.isFinite(Date.parse(candidate.completedAt))
    && (candidate.acknowledgedAt === null || (typeof candidate.acknowledgedAt === 'string'
      && Number.isFinite(Date.parse(candidate.acknowledgedAt))))
    && candidate.status === (candidate.acknowledgedAt === null ? 'unacknowledged' : 'acknowledged');
}

function readState(value: unknown): StoredState {
  if (value === undefined) return { version: 1, entries: [] };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid notification state');
  const state = value as Record<string, unknown>;
  if (state.version !== 1 || !Array.isArray(state.entries)) throw new Error('invalid notification state');
  const entries: StoredEntry[] = [];
  const ids = new Set<string>();
  for (const raw of state.entries) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid notification entry');
    const entry = raw as Record<string, unknown>;
    if (!isNotification(entry.notification) || (entry.clearedAt !== null
      && (typeof entry.clearedAt !== 'string' || !Number.isFinite(Date.parse(entry.clearedAt))))) {
      throw new Error('invalid notification entry');
    }
    if (ids.has(entry.notification.notificationId)) continue;
    ids.add(entry.notification.notificationId);
    entries.push({ notification: entry.notification, clearedAt: entry.clearedAt as string | null });
  }
  return { version: 1, entries };
}

export class ChatGPTCompletionNotificationStore {
  private readonly storage: StorageArea;
  private tail: Promise<void> = Promise.resolve();

  constructor(storage: StorageArea) { this.storage = storage; }

  register(input: Readonly<{ conversationId: string; turnKey: string; assistantMessageId: string; completedAt: string }>): Promise<boolean> {
    return this.mutate((state) => {
      const notificationId = `chatgpt:${input.conversationId}:${input.assistantMessageId}`;
      if (state.entries.some((entry) => entry.notification.notificationId === notificationId)) return { state, result: false };
      const notification: ChatGPTCompletionNotification = {
        notificationId, source: 'chatgpt', conversationId: input.conversationId, status: 'unacknowledged',
        title: '回答完了', sourceIdentity: input.assistantMessageId, turnKey: input.turnKey,
        assistantMessageId: input.assistantMessageId, completedAt: input.completedAt, acknowledgedAt: null,
      };
      return { state: { version: 1, entries: [...state.entries, { notification, clearedAt: null }] }, result: true };
    });
  }

  list(conversationId: string): Promise<readonly ChatGPTCompletionNotification[]> {
    return this.withStorage(async () => (await this.read()).entries
      .filter((entry) => entry.notification.conversationId === conversationId && entry.clearedAt === null)
      .map((entry) => entry.notification)
      .sort((left, right) => right.completedAt.localeCompare(left.completedAt)));
  }

  acknowledge(conversationId: string, notificationIds: readonly string[], acknowledgedAt: string): Promise<boolean> {
    return this.mutate((state) => {
      const ids = new Set(notificationIds);
      const selected = state.entries.filter((entry) => ids.has(entry.notification.notificationId));
      if (ids.size !== notificationIds.length || selected.length !== ids.size
        || selected.some((entry) => entry.notification.conversationId !== conversationId || entry.clearedAt !== null)) {
        return { state, result: false };
      }
      return { state: { version: 1, entries: state.entries.map((entry) => ids.has(entry.notification.notificationId)
        ? { ...entry, notification: { ...entry.notification, status: 'acknowledged',
          acknowledgedAt: entry.notification.acknowledgedAt ?? acknowledgedAt } }
        : entry) }, result: true };
    });
  }

  clear(conversationId: string, notificationIds: readonly string[], clearedAt: string): Promise<boolean> {
    return this.mutate((state) => {
      const ids = new Set(notificationIds);
      const selected = state.entries.filter((entry) => ids.has(entry.notification.notificationId));
      if (ids.size !== notificationIds.length || selected.length !== ids.size
        || selected.some((entry) => entry.notification.conversationId !== conversationId)) return { state, result: false };
      return { state: { version: 1, entries: state.entries.map((entry) => ids.has(entry.notification.notificationId)
        ? { ...entry, clearedAt: entry.clearedAt ?? clearedAt } : entry) }, result: true };
    });
  }

  private mutate<T>(update: (state: StoredState) => Readonly<{ state: StoredState; result: T }>): Promise<T> {
    return this.withStorage(async () => {
      const current = await this.read();
      const changed = update(current);
      if (changed.state !== current) await this.storage.set({ [CONVERSATION_NOTIFICATIONS_STORAGE_KEY]: changed.state });
      return changed.result;
    });
  }

  private async read(): Promise<StoredState> {
    const stored = await this.storage.get([CONVERSATION_NOTIFICATIONS_STORAGE_KEY]);
    return readState(stored[CONVERSATION_NOTIFICATIONS_STORAGE_KEY]);
  }

  private withStorage<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
