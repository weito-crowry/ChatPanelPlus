import {
  CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX,
  CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX,
  isWorkflowId,
  isWorkflowRunId,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import { McpTransportError } from './mcp-transport.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
}

function validBusinessStatus(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 80
    && value.trim() === value && !hasControlCharacters(value);
}

export function validateWorkflowRootStatusPayload(payload: Record<string, unknown>, requestedThreadId: string): void {
  const currentExecution = isRecord(payload.current_execution) ? payload.current_execution : null;
  const lastTurn = isRecord(payload.last_turn) ? payload.last_turn : null;
  const layers = [payload, ...(currentExecution ? [currentExecution] : []), ...(lastTurn ? [lastTurn] : [])];
  // Only the execution record identifies the monitored run as a Workflow Root.
  // Older or unrelated response-level task metadata stays parseable but cannot verify a terminal.
  if (currentExecution?.task_kind !== 'workflow_root') return;
  if (!lastTurn) throw new McpTransportError('protocol-error');
  const workflowId = currentExecution.workflow_id;
  const runId = currentExecution.run_id;
  if (!isWorkflowId(workflowId) || !isWorkflowRunId(runId)) throw new McpTransportError('protocol-error');
  const expectedThreadId = `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${workflowId}`;
  const expectedTurnId = `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${runId}`;
  if (requestedThreadId !== expectedThreadId || payload.thread_id !== expectedThreadId
    || payload.turn_id !== expectedTurnId || currentExecution.turn_id !== expectedTurnId
    || lastTurn.turn_id !== expectedTurnId) throw new McpTransportError('protocol-error');
  const lifecycle = currentExecution.status;
  if (lifecycle !== undefined && lifecycle !== null
    && (typeof lifecycle !== 'string' || lifecycle.length > 80 || lifecycle.trim() !== lifecycle
    || hasControlCharacters(lifecycle))) throw new McpTransportError('protocol-error');
  const businessStatus = currentExecution.business_status ?? null;
  if (businessStatus !== null && !validBusinessStatus(businessStatus)) throw new McpTransportError('protocol-error');
  for (const layer of layers) {
    if (layer.thread_id !== undefined && layer.thread_id !== null && layer.thread_id !== expectedThreadId) {
      throw new McpTransportError('protocol-error');
    }
    if (layer.workflow_id !== undefined && layer.workflow_id !== null
      && (!isWorkflowId(layer.workflow_id) || layer.workflow_id !== workflowId)) throw new McpTransportError('protocol-error');
    if (layer.run_id !== undefined && layer.run_id !== null
      && (!isWorkflowRunId(layer.run_id) || layer.run_id !== runId)) throw new McpTransportError('protocol-error');
    if (layer.task_kind !== undefined && layer.task_kind !== null && layer.task_kind !== 'workflow_root') {
      throw new McpTransportError('protocol-error');
    }
    for (const key of ['workflow_lifecycle', 'lifecycle']) {
      const layerLifecycle = layer[key];
      if (layerLifecycle !== undefined && layerLifecycle !== null
        && (typeof layerLifecycle !== 'string' || layerLifecycle !== lifecycle)) {
        throw new McpTransportError('protocol-error');
      }
    }
    if (layer.business_status !== undefined && layer.business_status !== null
      && (!validBusinessStatus(layer.business_status) || layer.business_status !== businessStatus)) {
      throw new McpTransportError('protocol-error');
    }
    if (layer.needs_reconciliation !== undefined && typeof layer.needs_reconciliation !== 'boolean') {
      throw new McpTransportError('protocol-error');
    }
  }
}
