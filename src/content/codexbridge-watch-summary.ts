import type { CodexBridgeTerminalEvent, CodexBridgeWatchSnapshot } from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeWatchListFailureReason } from './codexbridge-watch-response.ts';
import { filterOwnedWatchData, watchListFailureLabel, type CodexBridgeUnacknowledgedEventGroup } from './codexbridge-watch-presentation.ts';
import { watchListRetryStatusLabel, type WatchListRetryStatus } from './codexbridge-watch-list-retry.ts';

export type CodexBridgeWatchSummary = Readonly<{
  conversationId: string;
  status: 'loading' | 'ready' | 'error';
  currentConnectionId: string | null;
  items: readonly CodexBridgeWatchSnapshot[];
  events: readonly CodexBridgeTerminalEvent[];
  unacknowledgedGroups: readonly CodexBridgeUnacknowledgedEventGroup[];
  watchingCount: number | null;
  unacknowledgedThreadCount: number | null;
  operationBusy: boolean;
  error: string | null;
  lastSuccessAt: number | null;
  retryStatus: WatchListRetryStatus;
  retryRemainingSeconds: number | null;
}>;

export type CodexBridgeWatchSummaryInput = Readonly<{
  conversationId: string | null;
  listConversationId: string | null;
  listLoading: boolean;
  listFailure: CodexBridgeWatchListFailureReason | 'runtime-unavailable' | 'timeout' | null;
  listFailureConversationId: string | null;
  currentConnectionId: string | null;
  items: readonly CodexBridgeWatchSnapshot[];
  events: readonly CodexBridgeTerminalEvent[];
  operationBusy: boolean;
  notificationError: string | null;
  listSnapshotAt: number | null;
  retryStatus: WatchListRetryStatus;
  retryRemainingSeconds: number | null;
}>;

const EMPTY_ITEMS: readonly CodexBridgeWatchSnapshot[] = [];
const EMPTY_EVENTS: readonly CodexBridgeTerminalEvent[] = [];
const EMPTY_GROUPS: readonly CodexBridgeUnacknowledgedEventGroup[] = [];

function emptySummary(conversationId: string, input: CodexBridgeWatchSummaryInput,
  status: 'loading' | 'error', error: string | null): CodexBridgeWatchSummary {
  return { conversationId, status, currentConnectionId: null, items: EMPTY_ITEMS, events: EMPTY_EVENTS,
    unacknowledgedGroups: EMPTY_GROUPS, watchingCount: null, unacknowledgedThreadCount: null,
    operationBusy: input.operationBusy, error, lastSuccessAt: input.listSnapshotAt,
    retryStatus: input.retryStatus, retryRemainingSeconds: input.retryRemainingSeconds };
}

function failureMessage(input: CodexBridgeWatchSummaryInput): string {
  const lastSuccess = input.listSnapshotAt === null ? '過去の成功一覧はありません。'
    : `最終成功: ${new Date(input.listSnapshotAt).toLocaleString('ja-JP')}。`;
  const retry = watchListRetryStatusLabel(input.retryStatus, input.retryRemainingSeconds);
  return [input.notificationError, watchListFailureLabel(input.listFailure!), lastSuccess, retry]
    .filter((value): value is string => Boolean(value)).join(' ');
}

export function createCodexBridgeWatchSummary(input: CodexBridgeWatchSummaryInput): CodexBridgeWatchSummary | null {
  const { conversationId } = input;
  if (!conversationId) return null;
  const notificationError = input.listConversationId === conversationId ? input.notificationError : null;
  if (input.listFailure && input.listFailureConversationId === conversationId) {
    return emptySummary(conversationId, { ...input, notificationError }, 'error', failureMessage({ ...input, notificationError }));
  }
  if (input.listLoading || input.listConversationId !== conversationId) {
    return emptySummary(conversationId, input, 'loading', notificationError);
  }
  const owned = filterOwnedWatchData({ items: input.items, events: input.events }, conversationId);
  const unacknowledgedGroups = owned.unacknowledgedGroups;
  return {
    conversationId, status: 'ready', currentConnectionId: input.currentConnectionId,
    items: owned.items, events: owned.events, unacknowledgedGroups,
    watchingCount: owned.summary.watchingCount, unacknowledgedThreadCount: unacknowledgedGroups.length,
    operationBusy: input.operationBusy, error: notificationError, lastSuccessAt: input.listSnapshotAt,
    retryStatus: input.retryStatus, retryRemainingSeconds: input.retryRemainingSeconds,
  };
}
