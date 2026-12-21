import type { CodexBridgeWatchSnapshot } from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeThread } from '../shared/codexbridge-mcp-protocol.ts';

export type CodexBridgeWatchRowIdentity = Readonly<{
  connectionId: string;
  targetId: string;
  threadId: string;
  ownerConversationId: string;
}>;

export type CodexBridgeWatchRowStatus = 'ready' | 'registering' | 'watching' | 'unavailable';

export type CodexBridgeWatchRowActions = Readonly<{
  connectionId: string | null;
  ownerConversationId: string | null;
  items: readonly Pick<CodexBridgeWatchSnapshot, 'connectionId' | 'targetId' | 'threadId' | 'ownerConversationId'>[];
  busyKey: string;
  disabledReason: string;
  start: (thread: Pick<CodexBridgeThread, 'id' | 'targetId'>) => void;
}>;

export function codexBridgeWatchStartOperationKey(identity: CodexBridgeWatchRowIdentity): string {
  return `start:${JSON.stringify([identity.connectionId, identity.targetId, identity.threadId, identity.ownerConversationId])}`;
}

export function codexBridgeWatchRowState(input: Readonly<{
  connectionId: string | null;
  targetId: string;
  threadId: string;
  ownerConversationId: string | null;
  items: readonly Pick<CodexBridgeWatchSnapshot, 'connectionId' | 'targetId' | 'threadId' | 'ownerConversationId'>[];
  busyKey: string;
  disabledReason: string;
}>): Readonly<{ status: CodexBridgeWatchRowStatus; operationKey: string | null; disabledReason: string }> {
  const { connectionId, targetId, threadId, ownerConversationId, items, busyKey, disabledReason } = input;
  if (!connectionId || !ownerConversationId) return { status: 'unavailable', operationKey: null, disabledReason };

  const identity = { connectionId, targetId, threadId, ownerConversationId };
  const operationKey = codexBridgeWatchStartOperationKey(identity);
  const watching = items.some((item) => item.connectionId === connectionId && item.targetId === targetId
    && item.threadId === threadId && item.ownerConversationId === ownerConversationId);
  if (watching) return { status: 'watching', operationKey, disabledReason: '' };
  if (busyKey === operationKey) return { status: 'registering', operationKey, disabledReason: '' };
  return disabledReason
    ? { status: 'unavailable', operationKey, disabledReason }
    : { status: 'ready', operationKey, disabledReason: '' };
}
