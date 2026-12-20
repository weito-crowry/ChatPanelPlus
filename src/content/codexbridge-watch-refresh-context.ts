import type { CodexBridgeThreadListMode } from './codexbridge-request-tracker.ts';

export type CodexBridgeWatchRefreshContext = Readonly<{
  ownerConversationId: string;
  connectionId: string;
  targetId: string;
  mode: CodexBridgeThreadListMode;
  watchGeneration: number;
  routeGeneration: number;
}>;

export type CodexBridgeWatchRefreshSnapshot = Readonly<{
  ownerConversationId: string;
  connectionId: string | null;
  generation: number;
  routeGeneration: number;
}>;

export function currentCodexBridgeWatchRefreshContext(snapshot: CodexBridgeWatchRefreshSnapshot | null,
  targetId: string, mode: CodexBridgeThreadListMode): CodexBridgeWatchRefreshContext | null {
  if (!snapshot?.connectionId || !targetId) return null;
  return { ownerConversationId: snapshot.ownerConversationId, connectionId: snapshot.connectionId, targetId, mode,
    watchGeneration: snapshot.generation, routeGeneration: snapshot.routeGeneration };
}

export function isCodexBridgeWatchRefreshContextCurrent(
  expected: CodexBridgeWatchRefreshContext,
  current: CodexBridgeWatchRefreshContext & Readonly<{ connected: boolean; routeCurrent: boolean }>,
): boolean {
  return current.ownerConversationId === expected.ownerConversationId && current.connectionId === expected.connectionId
    && current.targetId === expected.targetId && current.mode === expected.mode
    && current.watchGeneration === expected.watchGeneration && current.routeGeneration === expected.routeGeneration
    && current.connected && current.routeCurrent;
}

export function isCurrentCodexBridgeWatchRefreshContext(expected: CodexBridgeWatchRefreshContext,
  snapshot: CodexBridgeWatchRefreshSnapshot | null, targetId: string, mode: CodexBridgeThreadListMode,
  connected: boolean, routeCurrent: boolean): boolean {
  return Boolean(snapshot && isCodexBridgeWatchRefreshContextCurrent(expected, {
    ownerConversationId: snapshot.ownerConversationId, connectionId: snapshot.connectionId ?? '',
    targetId, mode, watchGeneration: snapshot.generation, routeGeneration: snapshot.routeGeneration,
    connected, routeCurrent,
  }));
}
