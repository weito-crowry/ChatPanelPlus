import type { CodexBridgeWatchListFailureReason } from './codexbridge-watch-response.ts';

export type CodexBridgeWatchListFailure = CodexBridgeWatchListFailureReason | 'runtime-unavailable' | 'timeout';

export function shouldRetainWatchListAfterFailure(reason: CodexBridgeWatchListFailure | null,
  snapshotConversationId: string | null, requestConversationId: string): boolean {
  return reason !== null && reason !== 'sender-unverified' && snapshotConversationId === requestConversationId;
}
