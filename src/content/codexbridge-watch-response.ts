import {
  isCodexBridgeTerminalEvent,
  isCodexBridgeFinalAnswerReason,
  isCodexBridgeWatchFetchOutcome,
  isCodexBridgeWatchIdentifier,
  isCodexBridgeWorkflowTerminalProjection,
  type CodexBridgeFinalAnswerResult,
  type CodexBridgeWatchListData,
  type CodexBridgeWatchSnapshot,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import { isConversationId } from '../shared/conversation-route.ts';

export type CodexBridgeWatchListFailureReason = 'sender-unverified' | 'invalid-request' | 'context-invalidated'
  | 'storage-error' | 'invalid-response' | 'timeout'
  | 'runtime-unavailable' | 'permission-required' | 'authentication-required' | 'forbidden' | 'settings-unavailable';
export type CodexBridgeWatchListParseResult = Readonly<{ ok: true; data: CodexBridgeWatchListData }> |
  Readonly<{ ok: false; reason: CodexBridgeWatchListFailureReason }>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function nullableText(value: unknown, maximum = 512): value is string | null {
  return value === null || (typeof value === 'string' && value.length <= maximum);
}

function isStatus(value: unknown): boolean {
  return value === null || ['completed', 'failed', 'interrupted', 'in_progress', 'unknown'].includes(String(value));
}

const WATCH_SNAPSHOT_KEYS = ['watchId', 'connectionId', 'targetId', 'threadId', 'enabled', 'baselineCaptured',
  'baselineTurnKind', 'baselineTurnId', 'baselineTurnStatus', 'lastObservedTurnId', 'statusState', 'lastTurnStatus',
  'lastTurnEvidence', 'currentExecutionState', 'currentExecutionEvidence', 'currentExecutionReason',
  'currentExecutionTurnId', 'workflowTerminal', 'terminalHoldReason', 'needsAttention', 'turnChange', 'observedAt',
  'lastSuccessAt', 'fetchOutcome', 'nextPollAt', 'failureCount', 'ownerTabId', 'ownerConversationId', 'ownerMuted',
  'ownerMuteRevision'] as const;
const TERMINAL_EVENT_KEYS = ['eventId', 'watchId', 'connectionId', 'targetId', 'threadId', 'turnId', 'status',
  'taskKind', 'workflowId', 'runId', 'workflowLifecycle', 'businessStatus', 'terminalEvidenceSource', 'detectedAt',
  'notificationState', 'notificationReason', 'ownerTabId', 'ownerConversationId', 'ownerMuted', 'ownerMuteRevision',
  'ownerDeliveryState', 'ownerDeliveryAckIndependent', 'acknowledgedAt'] as const;

function isWatchSnapshot(value: unknown): value is CodexBridgeWatchSnapshot {
  if (!isRecord(value) || !hasOnlyKeys(value, WATCH_SNAPSHOT_KEYS)) return false;
  const ownerFieldsPresent = ['ownerTabId', 'ownerConversationId', 'ownerMuted', 'ownerMuteRevision']
    .every((key) => Object.hasOwn(value, key));
  const terminalHoldReason = value.terminalHoldReason ?? null;
  const validTerminalHold = terminalHoldReason === null || ['previous-fetch-failed', 'observation-gap', 'thread-still-active',
    'terminal-evidence-unconfirmed', 'execution-evidence-unconfirmed', 'terminal-transition-not-confirmed'].includes(String(terminalHoldReason));
  return typeof value.watchId === 'string' && value.watchId.length <= 96
    && isCodexBridgeWatchIdentifier(value.connectionId) && typeof value.connectionId === 'string' && value.connectionId.length <= 96
    && isCodexBridgeWatchIdentifier(value.targetId) && isCodexBridgeWatchIdentifier(value.threadId) && value.enabled === true
    && typeof value.baselineCaptured === 'boolean' && ['turn', 'none', 'unknown'].includes(String(value.baselineTurnKind))
    && nullableText(value.baselineTurnId) && isStatus(value.baselineTurnStatus) && nullableText(value.lastObservedTurnId)
    && nullableText(value.statusState, 80) && isStatus(value.lastTurnStatus) && nullableText(value.lastTurnEvidence, 80)
    && nullableText(value.currentExecutionState, 80) && nullableText(value.currentExecutionEvidence, 80)
    && (value.currentExecutionReason === undefined || nullableText(value.currentExecutionReason, 160))
    && nullableText(value.currentExecutionTurnId) && validTerminalHold
    && (value.workflowTerminal === undefined || value.workflowTerminal === null
      || isCodexBridgeWorkflowTerminalProjection(value.workflowTerminal))
    && (typeof value.needsAttention === 'boolean' || value.needsAttention === null)
    && ['baseline', 'same', 'advanced', 'gap', 'unknown'].includes(String(value.turnChange))
    && nullableText(value.observedAt, 40) && nullableText(value.lastSuccessAt, 40)
    && isCodexBridgeWatchFetchOutcome(value.fetchOutcome)
    && Number.isSafeInteger(value.nextPollAt) && (value.nextPollAt as number) >= 0
    && Number.isSafeInteger(value.failureCount) && (value.failureCount as number) >= 0 && (value.failureCount as number) <= 8
    && ownerFieldsPresent && Number.isSafeInteger(value.ownerTabId) && (value.ownerTabId as number) >= 0
    && isConversationId(value.ownerConversationId)
    && (typeof value.ownerMuted === 'boolean' || value.ownerMuted === null)
    && Number.isSafeInteger(value.ownerMuteRevision) && (value.ownerMuteRevision as number) >= 0;
}

export function parseCodexBridgeWatchListResponse(value: unknown,
  expectedConversationId: string): CodexBridgeWatchListParseResult {
  if (!isConversationId(expectedConversationId)) return { ok: false, reason: 'invalid-response' };
  if (isRecord(value) && value.ok === false && Object.keys(value).length === 2) {
    if (value.reason === 'invalid-request') return { ok: false, reason: 'invalid-request' };
    if (value.reason === 'sender-unverified') return { ok: false, reason: 'sender-unverified' };
    if (value.reason === 'storage-error') return { ok: false, reason: 'storage-error' };
    if (isTerminalCodexBridgeWatchListFailure(value.reason)) return { ok: false, reason: value.reason };
    return { ok: false, reason: 'invalid-response' };
  }
  if (!isRecord(value) || Object.keys(value).length !== 2 || value.ok !== true || !isRecord(value.data)
    || Object.keys(value.data).length !== 5 || value.data.ownerConversationId !== expectedConversationId
    || !Array.isArray(value.data.items)
    || !Array.isArray(value.data.events)
    || !value.data.items.every((item) => isWatchSnapshot(item) && item.ownerConversationId === expectedConversationId)
    || !value.data.events.every((event) => isRecord(event) && hasOnlyKeys(event, TERMINAL_EVENT_KEYS)
      && isCodexBridgeTerminalEvent(event) && event.ownerConversationId === expectedConversationId)
    || !(typeof value.data.currentConnectionId === 'string' || value.data.currentConnectionId === null)
    || !isRecord(value.data.summary) || Object.keys(value.data.summary).length !== 2
    || !Number.isSafeInteger(value.data.summary.watchingCount) || (value.data.summary.watchingCount as number) < 0
    || value.data.summary.watchingCount !== value.data.items.length
    || !Number.isSafeInteger(value.data.summary.unacknowledgedThreadCount)
    || (value.data.summary.unacknowledgedThreadCount as number) < 0) {
    return { ok: false, reason: 'invalid-response' };
  }
  const unacknowledged = new Set<string>();
  for (const event of value.data.events) {
    if (!isRecord(event)) continue;
    if (!event.acknowledgedAt) unacknowledged.add(`${event.connectionId}\u0000${event.targetId}\u0000${event.threadId}`);
  }
  if (value.data.summary.unacknowledgedThreadCount !== unacknowledged.size) return { ok: false, reason: 'invalid-response' };
  return {
    ok: true,
    data: {
      ownerConversationId: expectedConversationId,
      items: value.data.items,
      events: value.data.events,
      currentConnectionId: value.data.currentConnectionId,
      summary: {
        watchingCount: value.data.summary.watchingCount as number,
        unacknowledgedThreadCount: value.data.summary.unacknowledgedThreadCount as number,
      },
    },
  };
}

export function isTerminalCodexBridgeWatchListFailure(reason: unknown): reason is Extract<CodexBridgeWatchListFailureReason,
  'invalid-request' | 'context-invalidated' | 'permission-required' | 'authentication-required' | 'forbidden' | 'settings-unavailable'> {
  return reason === 'invalid-request' || reason === 'context-invalidated' || reason === 'permission-required' || reason === 'authentication-required'
    || reason === 'forbidden' || reason === 'settings-unavailable';
}

export function parseCodexBridgeFinalAnswer(value: unknown): CodexBridgeFinalAnswerResult | null {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.data)) return null;
  const data = value.data;
  if (data.status === 'retrieved' && typeof data.text === 'string' && data.text.length <= 256 * 1024
    && (data.completeness === 'confirmed' || data.completeness === 'unconfirmed')) {
    return { status: 'retrieved', text: data.text, completeness: data.completeness };
  }
  if (data.status === 'no-final-answer' && data.completeness === 'unconfirmed') {
    return { status: 'no-final-answer', completeness: 'unconfirmed' };
  }
  if (data.status === 'pending' && !('text' in data)
    && (data.reason === undefined || isCodexBridgeFinalAnswerReason(data.reason))) {
    return data.reason === undefined ? { status: 'pending' } : { status: 'pending', reason: data.reason };
  }
  if (data.status === 'incomplete' && !('text' in data) && isCodexBridgeFinalAnswerReason(data.reason)
    && data.completeness === 'unconfirmed') {
    return { status: 'incomplete', reason: data.reason, completeness: 'unconfirmed' };
  }
  if (data.status === 'unavailable' && !('text' in data) && isCodexBridgeFinalAnswerReason(data.reason)) {
    return { status: 'unavailable', reason: data.reason };
  }
  if (data.status === 'failed' && ['connection-changed', 'event-not-found', 'authentication-required', 'forbidden',
    'endpoint-not-found', 'session-expired', 'http-error', 'disconnected', 'timeout', 'protocol-error',
    'protocol-version-unsupported', 'readonly-tool-unavailable', 'readonly-probe-failed', 'permission-required',
    'settings-unavailable', 'unknown-error'].includes(String(data.reason))) {
    return { status: 'failed', reason: data.reason as Extract<CodexBridgeFinalAnswerResult, { status: 'failed' }>['reason'] };
  }
  return null;
}
