import {
  CODEX_BRIDGE_AUTO_WATCH_REGISTRATION_REASONS,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type {
  CodexBridgeAutoWatchCompletionCheck,
  CodexBridgeAutoWatchCompletionProgress,
} from './codexbridge-auto-watch-completion.ts';

export const AUTO_FAILURES = new Set([
  'ok', '401', '403', 'authentication-required', 'forbidden', 'invalid-endpoint', 'response-too-large',
  'sender-unverified', 'timeout', 'disconnected', 'unknown', 'permission-required', 'settings-unavailable',
  'endpoint-not-found', 'session-expired', 'http-error', 'protocol-error', 'protocol-version-unsupported',
  'readonly-tool-unavailable', 'readonly-probe-failed', 'running-only-unsupported', 'connection-changed', 'context-invalidated',
  'connection-unavailable', 'target-unavailable', 'owner-conflict', 'auto-owner-conflict', 'ownerless-watch',
  'watch-limit', 'owner-tab-unavailable', 'owner-recovering', 'storage-error',
]);

export type AutoWatchDiagnosticStage = Readonly<{
  status: 'not-run' | 'pending' | 'ok' | 'failed' | 'skipped';
  count: number | null;
  reason: string | null;
  details: string | null;
  nextRetryAt?: number | null;
}>;
export type AutoWatchCompletionDiagnostic = Readonly<{
  scope: number;
  run: number;
  checkedAt: number;
  eventDetected: boolean;
  eventReason: string | null;
  candidates: AutoWatchDiagnosticStage;
  match: AutoWatchDiagnosticStage;
  registration: AutoWatchDiagnosticStage;
}>;

const DIAGNOSTIC_REASONS = new Set([
  ...AUTO_FAILURES,
  ...CODEX_BRIDGE_AUTO_WATCH_REGISTRATION_REASONS,
  'invalid-route', 'candidate-response-invalid', 'no-running-candidates', 'dom-unavailable', 'turn-not-unique', 'retry-wait',
  'answer-not-confirmed', 'answer-too-large', 'no-matching-ids', 'ambiguous-match', 'too-many-matches',
  'no-active-cycle', 'assistant-message-unavailable', 'answer-completion-event-not-fired', 'invalid-request',
  'no-thread-registered', 'candidate-selection-changed',
]);

export function diagnosticStage(status: AutoWatchDiagnosticStage['status'], count: number | null = null,
  reason: string | null = null, details: string | null = null, nextRetryAt?: number | null): AutoWatchDiagnosticStage {
  return { status, count, reason, details, ...(nextRetryAt === undefined ? {} : { nextRetryAt }) };
}

export function safeDiagnosticReason(reason: string | null): string | null {
  if (reason === 'ok') return null;
  return reason && DIAGNOSTIC_REASONS.has(reason) ? reason : reason ? 'runtime-unavailable' : null;
}

export function stageLabel(stage: AutoWatchDiagnosticStage, now = Date.now()): string {
  const label = stage.status === 'not-run' ? '未実行' : stage.status === 'pending' ? '待機中'
    : stage.status === 'ok' ? 'OK' : stage.status === 'failed' ? '失敗' : 'スキップ';
  const retry = stage.status === 'pending' && stage.nextRetryAt !== undefined && stage.nextRetryAt !== null
    ? `・自動再試行まで${Math.max(0, Math.ceil((stage.nextRetryAt - now) / 1_000))}秒` : '';
  return `${label}${stage.count === null ? '' : `・${stage.count}件`}${stage.reason ? `（${stage.reason}）${retry}` : retry}`
    + (stage.details ? ` [${stage.details}]` : '');
}

export function diagnosticTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(timestamp);
}

export function initialDiagnostic(check: CodexBridgeAutoWatchCompletionCheck, scope: number, run: number): AutoWatchCompletionDiagnostic {
  const notRun = diagnosticStage('not-run');
  return {
    scope, run, checkedAt: check.occurredAt, eventDetected: check.eventDetected,
    eventReason: safeDiagnosticReason(check.reason),
    candidates: check.eventDetected ? diagnosticStage('pending') : diagnosticStage('skipped', null, 'answer-completion-event-not-fired'),
    match: check.eventDetected ? diagnosticStage('pending') : notRun,
    registration: notRun,
  };
}

export function progressStage(progress: CodexBridgeAutoWatchCompletionProgress): AutoWatchDiagnosticStage {
  const elapsed = progress.elapsedMs === undefined ? null : `${progress.elapsedMs}ms`;
  const correlation = progress.correlationId ? `corr:${progress.correlationId}` : null;
  const details = [elapsed, correlation].filter(Boolean).join(' · ') || null;
  if (progress.status === 'ok') return diagnosticStage('ok', progress.count, null, details);
  if (progress.status === 'pending') return diagnosticStage('pending', null, progress.reason,
    [`試行${progress.attempt}`, details].filter(Boolean).join(' · '), progress.nextRetryAt);
  return diagnosticStage(progress.status, null, safeDiagnosticReason(progress.reason), details);
}
