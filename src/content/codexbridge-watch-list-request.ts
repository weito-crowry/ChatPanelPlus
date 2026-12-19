import { CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, CODEX_BRIDGE_WATCH_LIST } from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { WatchListRequestKind, WatchListTimeoutScheduler } from './codexbridge-watch-list-coordinator.ts';
import { sendWatchListRequestWithTimeout, CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS } from './codexbridge-watch-list-coordinator.ts';
import { parseCodexBridgeWatchListResponse, type CodexBridgeWatchListParseResult } from './codexbridge-watch-response.ts';

export type CodexBridgeWatchListMessageType = typeof CODEX_BRIDGE_WATCH_LIST | typeof CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH;

export async function requestCodexBridgeWatchList(kind: WatchListRequestKind,
  send: (type: CodexBridgeWatchListMessageType) => Promise<unknown> | unknown,
  timeoutMs = CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS, scheduler?: WatchListTimeoutScheduler): Promise<CodexBridgeWatchListParseResult> {
  const type = kind === 'foreground' || kind === 'manual' ? CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH : CODEX_BRIDGE_WATCH_LIST;
  const result = await sendWatchListRequestWithTimeout(() => send(type), timeoutMs, scheduler);
  if (result.kind === 'timeout') return { ok: false, reason: 'timeout' };
  if (result.kind === 'send-error') return { ok: false, reason: 'runtime-unavailable' };
  return parseCodexBridgeWatchListResponse(result.response);
}
