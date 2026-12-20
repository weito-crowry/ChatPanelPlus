import { CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, CODEX_BRIDGE_WATCH_LIST } from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { WatchListRequestKind, WatchListTimeoutScheduler } from './codexbridge-watch-list-coordinator.ts';
import { sendWatchListRequestWithTimeout, CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS } from './codexbridge-watch-list-coordinator.ts';
import { parseCodexBridgeWatchListResponse, type CodexBridgeWatchListParseResult } from './codexbridge-watch-response.ts';
import { isExtensionContextInvalidatedError } from '../shared/extension-context-error.ts';

export type CodexBridgeWatchListMessageType = typeof CODEX_BRIDGE_WATCH_LIST | typeof CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH;
export type CodexBridgeWatchListSender = (type: CodexBridgeWatchListMessageType,
  diagnosticExpectedConversationId: string) => Promise<unknown> | unknown;

export async function requestCodexBridgeWatchList(kind: WatchListRequestKind,
  diagnosticExpectedConversationId: string,
  send: CodexBridgeWatchListSender,
  timeoutMs = CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS, scheduler?: WatchListTimeoutScheduler): Promise<CodexBridgeWatchListParseResult> {
  const type = kind === 'foreground' || kind === 'manual' ? CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH : CODEX_BRIDGE_WATCH_LIST;
  let sendError: unknown;
  const result = await sendWatchListRequestWithTimeout(() => Promise.resolve().then(() => send(type, diagnosticExpectedConversationId)).catch((error) => {
    sendError = error;
    throw error;
  }), timeoutMs, scheduler);
  if (result.kind === 'timeout') return { ok: false, reason: 'timeout' };
  if (result.kind === 'send-error') return { ok: false,
    reason: isExtensionContextInvalidatedError(sendError) ? 'context-invalidated' : 'runtime-unavailable' };
  return parseCodexBridgeWatchListResponse(result.response);
}
