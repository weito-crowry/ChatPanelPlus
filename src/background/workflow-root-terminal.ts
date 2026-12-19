import {
  isWorkflowId,
  isWorkflowLifecycle,
  isWorkflowRunId,
  CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX,
  CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX,
  type CodexBridgeWorkflowTerminalProjection,
  type CodexBridgeWorkflowTerminalRecord,
  type CodexBridgeTerminalEvent,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type {
  CodexBridgeThreadStatus,
  CodexBridgeWorkflowAttributes,
} from '../shared/codexbridge-mcp-protocol.ts';
import { CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS } from './codexbridge-final-answer.ts';

export type VerifiedWorkflowRootTerminal = Readonly<{
  status: CodexBridgeTerminalEvent['status'];
  taskKind: 'workflow_root';
  workflowId: string;
  runId: string;
  workflowLifecycle: string;
  businessStatus: string | null;
  terminalEvidenceSource: 'persisted_workflow_run';
}>;

function evidenceRecord(
  attributes: CodexBridgeWorkflowAttributes,
  turnId: string | null | undefined,
  evidence: string | null | undefined,
  state: string | null | undefined,
): CodexBridgeWorkflowTerminalRecord {
  return {
    taskKind: attributes.taskKind ?? null,
    workflowId: attributes.workflowId ?? null,
    runId: attributes.runId ?? null,
    turnId: turnId ?? null,
    workflowLifecycle: attributes.workflowLifecycle ?? null,
    businessStatus: attributes.businessStatus ?? null,
    terminalVerified: attributes.terminalVerified ?? null,
    terminalEvidenceSource: attributes.terminalEvidenceSource ?? null,
    needsReconciliation: attributes.needsReconciliation ?? null,
    evidence: evidence ?? null,
    state: state ?? null,
  };
}

export function workflowTerminalProjection(status: CodexBridgeThreadStatus): CodexBridgeWorkflowTerminalProjection | undefined {
  const currentExecution = status.currentExecution;
  const lastTurn = status.lastTurn;
  const hasWorkflowData = [status, currentExecution, lastTurn].some((record) => record && (
    record.taskKind !== undefined || record.workflowId !== undefined || record.runId !== undefined
      || record.terminalVerified !== undefined || record.terminalEvidenceSource !== undefined
      || record.workflowLifecycle !== undefined || record.businessStatus !== undefined
      || record.needsReconciliation !== undefined
  ));
  if (!hasWorkflowData) return undefined;
  return {
    response: evidenceRecord(status, status.turnId, status.evidence, status.state),
    currentExecution: currentExecution
      ? evidenceRecord(currentExecution, currentExecution.turnId, currentExecution.evidence, currentExecution.state) : null,
    lastTurn: lastTurn
      ? evidenceRecord(lastTurn, lastTurn.turnId, lastTurn.evidence, lastTurn.status) : null,
  };
}

function anyWorkflowRoot(projection: CodexBridgeWorkflowTerminalProjection | null | undefined): boolean {
  return [projection?.response, projection?.currentExecution, projection?.lastTurn]
    .some((record) => record?.taskKind === 'workflow_root');
}

function mappedTurnStatus(lifecycle: string, businessStatus: string | null, lastTurnStatus: string | null):
  CodexBridgeTerminalEvent['status'] | null {
  const normalized = lifecycle.toLowerCase();
  const businessFailure = businessStatus?.toUpperCase() === 'BLOCKED';
  if (normalized === 'succeeded' || normalized === 'completed') {
    if (lastTurnStatus === 'completed' && !businessFailure) return 'completed';
    if (lastTurnStatus === 'failed' && businessFailure) return 'failed';
    return null;
  }
  if (normalized === 'failed' || normalized === 'timed_out') return lastTurnStatus === 'failed' ? 'failed' : null;
  if (normalized === 'interrupted') return lastTurnStatus === 'interrupted' ? 'interrupted' : null;
  return null;
}

function hasExecutionConflict(record: CodexBridgeWorkflowTerminalRecord, status: CodexBridgeTerminalEvent['status']): boolean {
  const state = record.state?.toLowerCase();
  if (state === 'running' || state === 'in_progress' || state === 'not_loaded'
    || state === 'estimated_running' || state === 'unknown') return true;
  if (state === 'completed' || state === 'succeeded') return status !== 'completed';
  if (state === 'failed' || state === 'timed_out') return status !== 'failed';
  if (state === 'interrupted') return status !== 'interrupted';
  return false;
}

export function isWorkflowRootTerminalCandidate(projection: CodexBridgeWorkflowTerminalProjection | null | undefined): boolean {
  return anyWorkflowRoot(projection);
}

export function verifyWorkflowRootTerminal(
  projection: CodexBridgeWorkflowTerminalProjection | null | undefined,
  threadId: string,
  turnId: string,
): VerifiedWorkflowRootTerminal | null {
  if (!projection?.currentExecution || !projection.lastTurn) return null;
  const { response, currentExecution, lastTurn } = projection;
  const workflowId = response.workflowId;
  const runId = response.runId;
  if (!isWorkflowId(workflowId) || !isWorkflowRunId(runId)
    || threadId !== `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${workflowId}`
    || turnId !== `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${runId}`) return null;
  const records = [response, currentExecution, lastTurn];
  if (currentExecution.taskKind !== 'workflow_root'
    || [response, lastTurn].some((record) => record.taskKind !== null && record.taskKind !== 'workflow_root')
    || !records.every((record) => record.workflowId === workflowId
    && record.runId === runId && record.turnId === turnId && record.terminalVerified === true
    && record.terminalEvidenceSource === 'persisted_workflow_run')
    || records.some((record) => record.needsReconciliation === true)) return null;
  if (lastTurn.evidence?.toLowerCase() !== 'persisted'
    || (response.evidence !== null && response.evidence.toLowerCase() !== 'persisted')) return null;
  const workflowLifecycle = currentExecution.workflowLifecycle;
  if (!isWorkflowLifecycle(workflowLifecycle)) return null;
  if ([response, lastTurn].some((record) => record.workflowLifecycle !== null
    && record.workflowLifecycle !== workflowLifecycle)) return null;
  const businessStatuses = records.map((record) => record.businessStatus).filter((value): value is string => value !== null);
  if (businessStatuses.some((value) => value !== businessStatuses[0])) return null;
  const businessStatus = businessStatuses[0] ?? null;
  const result = mappedTurnStatus(workflowLifecycle, businessStatus, lastTurn.state);
  if (!result || records.some((record) => hasExecutionConflict(record, result))) return null;
  return {
    status: result, taskKind: 'workflow_root', workflowId, runId,
    workflowLifecycle, businessStatus, terminalEvidenceSource: 'persisted_workflow_run',
  };
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

export function isValidWorkflowTerminalMessage(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && value.length <= CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS && !hasUnpairedSurrogate(value);
}

export function workflowTerminalMessage(
  status: CodexBridgeThreadStatus,
  terminal: VerifiedWorkflowRootTerminal,
): string {
  if (isValidWorkflowTerminalMessage(status.latestAgentMessage)) return status.latestAgentMessage;
  if (terminal.workflowLifecycle === 'timed_out') return 'Workflowがタイムアウトしました。';
  if (terminal.status === 'interrupted') return 'Workflowが中断されました。';
  if (terminal.businessStatus?.toUpperCase() === 'BLOCKED' && terminal.status === 'failed') {
    return 'Workflowが業務失敗で終了しました。';
  }
  if (terminal.status === 'completed') return 'Workflowが正常終了しました。';
  return 'Workflowが異常終了しました。';
}
