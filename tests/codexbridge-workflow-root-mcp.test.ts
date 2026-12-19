import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexBridgeMcpClient } from '../src/background/mcp-client.ts';
import { McpTransportError } from '../src/background/mcp-transport.ts';

const targetId = 'target-root';
const workflowId = '6d7b83f6-227f-430f-92ef-0aca0feefdcb';
const runId = 'run-0123456789abcdef0123456789abcdef';
const threadId = `codexbridge-workflow-run:v1:${workflowId}`;
const turnId = `codexbridge-workflow-turn:v1:${runId}`;

function rpcResponse(id: number, result: unknown, sessionId?: string): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (sessionId) headers.set('mcp-session-id', sessionId);
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers });
}

function clientFor(status: Record<string, unknown>) {
  const requests: Array<Record<string, unknown>> = [];
  let session = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push(payload);
    const id = payload.id as number;
    if (payload.method === 'initialize') {
      session += 1;
      return rpcResponse(id, { protocolVersion: '2025-03-26' }, `session-${session}`);
    }
    if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (payload.method === 'tools/list') return rpcResponse(id, { tools: [{ name: 'codex_status' }] });
    if (payload.method === 'tools/call') return rpcResponse(id, { structuredContent: status });
    return new Response(null, { status: 400 });
  };
  return {
    client: new CodexBridgeMcpClient('http://127.0.0.1:18000/mcp', 'test-token', { fetchImpl }),
    requests,
  };
}

test('codex_status preserves Workflow Root IDs, verified terminal metadata and raw message at all response layers', async () => {
  const message = '  そのまま🙂\n';
  const { client, requests } = clientFor({
    thread_id: threadId,
    turn_id: turnId,
    workflow_id: workflowId,
    run_id: runId,
    status: 'succeeded',
    business_status: 'READY_FOR_REVIEW',
    evidence: 'persisted',
    terminal_verified: true,
    terminal_evidence_source: 'persisted_workflow_run',
    latest_agent_message: message,
    current_execution: {
      turn_id: turnId, task_kind: 'workflow_root', workflow_id: workflowId, run_id: runId,
      status: 'succeeded', business_status: 'READY_FOR_REVIEW', evidence: 'persisted',
      terminal_verified: true, terminal_evidence_source: 'persisted_workflow_run', state: 'idle',
    },
    last_turn: {
      turn_id: turnId, task_kind: 'workflow_root', workflow_id: workflowId, run_id: runId,
      status: 'completed', evidence: 'persisted', terminal_verified: true,
      terminal_evidence_source: 'persisted_workflow_run',
    },
    needs_attention: true,
  });
  const status = await client.readStatus(targetId, threadId);
  assert.equal(status.turnId, turnId);
  assert.equal(status.workflowId, workflowId);
  assert.equal(status.runId, runId);
  assert.equal(status.workflowLifecycle, 'succeeded');
  assert.equal(status.businessStatus, 'READY_FOR_REVIEW');
  assert.equal(status.terminalVerified, true);
  assert.equal(status.terminalEvidenceSource, 'persisted_workflow_run');
  assert.equal(status.evidence, 'persisted');
  assert.equal(status.latestAgentMessage, message);
  assert.equal(status.currentExecution?.workflowId, workflowId);
  assert.equal(status.currentExecution?.runId, runId);
  assert.equal(status.currentExecution?.workflowLifecycle, 'succeeded');
  assert.equal(status.currentExecution?.terminalVerified, true);
  assert.equal(status.lastTurn?.workflowId, workflowId);
  assert.equal(status.lastTurn?.runId, runId);
  assert.equal(status.lastTurn?.turnId, turnId);
  assert.equal(status.lastTurn?.terminalEvidenceSource, 'persisted_workflow_run');
  assert.equal(status.needsAttention, true);
  assert.deepEqual(requests.filter((request) => request.method === 'tools/call').map((request) =>
    (request.params as { name: string }).name), ['codex_status']);
});

test('old Bridge status remains parseable when Workflow Root attributes are absent', async () => {
  const { client } = clientFor({
    state: 'idle',
    current_execution: { turn_id: null, state: 'unknown', evidence: 'inferred' },
    last_turn: { turn_id: 'ordinary-turn', status: 'completed', evidence: 'live' },
    needs_attention: false,
  });
  const status = await client.readStatus(targetId, 'ordinary-thread');
  assert.equal(status.workflowId, undefined);
  assert.equal(status.runId, undefined);
  assert.equal(status.turnId, undefined);
  assert.equal(status.latestAgentMessage, undefined);
  assert.equal(status.lastTurn?.status, 'completed');
});

test('a returned thread identity that differs from the watched root is a protocol error', async () => {
  const { client } = clientFor({
    thread_id: 'different-root', state: 'idle', current_execution: null,
    last_turn: { turn_id: 'turn-1', status: 'completed', evidence: 'persisted' },
  });
  await assert.rejects(client.readStatus(targetId, threadId), (error: unknown) =>
    error instanceof McpTransportError && error.code === 'protocol-error');
});
