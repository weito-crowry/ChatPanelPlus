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

test('codex_status parses the real Workflow Root contract with IDs only on current_execution', async () => {
  const message = '  B1 business_failure ended BLOCKED / run-c275739d148349dfa970d11df3e828c5  ';
  const { client, requests } = clientFor({
    thread_id: threadId,
    turn_id: turnId,
    state: 'failed',
    latest_agent_message: message,
    terminal_verified: true,
    terminal_evidence_source: 'persisted_workflow_run',
    current_execution: {
      thread_id: threadId, turn_id: turnId, task_kind: 'workflow_root', workflow_id: workflowId, run_id: runId,
      status: 'succeeded', state: 'failed', business_status: 'BLOCKED', evidence: 'persisted',
      terminal_verified: true, terminal_evidence_source: 'persisted_workflow_run',
    },
    last_turn: {
      turn_id: turnId, status: 'failed', evidence: 'persisted', terminal_verified: true,
      terminal_evidence_source: 'persisted_workflow_run',
    },
    needs_attention: true,
  });
  const status = await client.readStatus(targetId, threadId);
  assert.equal(status.responseThreadId, threadId);
  assert.equal(status.turnId, turnId);
  assert.equal(status.state, 'failed');
  assert.equal(status.workflowId, undefined);
  assert.equal(status.runId, undefined);
  assert.equal(status.workflowLifecycle, undefined);
  assert.equal(status.businessStatus, undefined);
  assert.equal(status.terminalVerified, true);
  assert.equal(status.terminalEvidenceSource, 'persisted_workflow_run');
  assert.equal(status.evidence, undefined);
  assert.equal(status.latestAgentMessage, message);
  assert.equal(status.currentExecution?.threadId, threadId);
  assert.equal(status.currentExecution?.workflowId, workflowId);
  assert.equal(status.currentExecution?.runId, runId);
  assert.equal(status.currentExecution?.workflowLifecycle, 'succeeded');
  assert.equal(status.currentExecution?.state, 'failed');
  assert.equal(status.currentExecution?.businessStatus, 'BLOCKED');
  assert.equal(status.currentExecution?.terminalVerified, true);
  assert.equal(status.lastTurn?.workflowId, undefined);
  assert.equal(status.lastTurn?.runId, undefined);
  assert.equal(status.lastTurn?.taskKind, undefined);
  assert.equal(status.lastTurn?.turnId, turnId);
  assert.equal(status.lastTurn?.status, 'failed');
  assert.equal(status.lastTurn?.evidence, 'persisted');
  assert.equal(status.lastTurn?.terminalEvidenceSource, 'persisted_workflow_run');
  assert.equal(status.needsAttention, true);
  assert.deepEqual(requests.filter((request) => request.method === 'tools/call').map((request) =>
    (request.params as { name: string }).name), ['codex_status']);
});

test('a Workflow Root rejects mismatched optional layer identities and a missing top-level thread identity', async (t) => {
  const valid = {
    thread_id: threadId, turn_id: turnId, state: 'completed', latest_agent_message: 'ready',
    terminal_verified: true, terminal_evidence_source: 'persisted_workflow_run',
    current_execution: {
      thread_id: threadId, turn_id: turnId, task_kind: 'workflow_root', workflow_id: workflowId, run_id: runId,
      status: 'succeeded', state: 'completed', business_status: 'READY_FOR_REVIEW', evidence: 'persisted',
      terminal_verified: true, terminal_evidence_source: 'persisted_workflow_run',
    },
    last_turn: { turn_id: turnId, status: 'completed', evidence: 'persisted', terminal_verified: true,
      terminal_evidence_source: 'persisted_workflow_run' },
  };
  const mismatches = [
    ['optional top workflow ID', { workflow_id: 'f566e906-cd1d-409e-b74c-8b0ed9485119' }],
    ['optional last-turn run ID', { last_turn: { ...valid.last_turn, run_id: 'run-abcdef0123456789abcdef0123456789' } }],
    ['optional last-turn task kind', { last_turn: { ...valid.last_turn, task_kind: 'workflow_child' } }],
    ['current lifecycle alias', { current_execution: { ...valid.current_execution, workflow_lifecycle: 'failed' } }],
    ['nested thread ID', { current_execution: { ...valid.current_execution, thread_id: 'other-thread' } }],
  ] as const;
  for (const [name, override] of mismatches) await t.test(name, async () => {
    const { client } = clientFor({ ...valid, ...override });
    await assert.rejects(client.readStatus(targetId, threadId), (error: unknown) =>
      error instanceof McpTransportError && error.code === 'protocol-error');
  });
  const { client } = clientFor({ ...valid, thread_id: undefined });
  await assert.rejects(client.readStatus(targetId, threadId), (error: unknown) =>
    error instanceof McpTransportError && error.code === 'protocol-error');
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
