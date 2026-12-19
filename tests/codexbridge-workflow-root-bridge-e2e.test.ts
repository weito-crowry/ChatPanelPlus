import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexBridgeMcpClient } from '../src/background/mcp-client.ts';
import {
  CodexBridgeThreadMonitor,
  type CodexBridgeNotificationHandler,
} from '../src/background/thread-monitor.ts';
import type { CodexBridgeTerminalEvent } from '../src/shared/codexbridge-thread-monitor-protocol.ts';

const targetId = 'target-root';
const cases = [
  {
    name: 'normal success', workflowId: '6d7b83f6-227f-430f-92ef-0aca0feefdcb',
    runId: 'run-d69a7d1eb9b34af08a1b240b8b50468a', lifecycle: 'succeeded', state: 'completed',
    businessStatus: 'READY_FOR_REVIEW', terminalStatus: 'completed', message: 'Workflow completed with business status READY_FOR_REVIEW.',
  },
  {
    name: 'business failure', workflowId: 'f566e906-cd1d-409e-b74c-8b0ed9485119',
    runId: 'run-c275739d148349dfa970d11df3e828c5', lifecycle: 'succeeded', state: 'failed',
    businessStatus: 'BLOCKED', terminalStatus: 'failed', message: 'B1 business_failure ended BLOCKED / run-c275739d148349dfa970d11df3e828c5',
  },
  {
    name: 'technical failure', workflowId: '7d7b83f6-227f-430f-92ef-0aca0feefdcb',
    runId: 'run-0123456789abcdef0123456789abcdef', lifecycle: 'failed', state: 'failed',
    businessStatus: null, terminalStatus: 'failed', message: 'Workflow failed.',
  },
  {
    name: 'timed out', workflowId: '8d7b83f6-227f-430f-92ef-0aca0feefdcb',
    runId: 'run-abcdef0123456789abcdef0123456789', lifecycle: 'timed_out', state: 'failed',
    businessStatus: null, terminalStatus: 'failed', message: 'Workflow timed out.',
  },
  {
    name: 'interrupted', workflowId: '9d7b83f6-227f-430f-92ef-0aca0feefdcb',
    runId: 'run-abcdef0123456789abcdef012345678a', lifecycle: 'interrupted', state: 'interrupted',
    businessStatus: null, terminalStatus: 'interrupted', message: 'Workflow was interrupted.',
  },
] as const;

type Scenario = (typeof cases)[number];

function identities(scenario: Scenario) {
  return {
    threadId: `codexbridge-workflow-run:v1:${scenario.workflowId}`,
    turnId: `codexbridge-workflow-turn:v1:${scenario.runId}`,
  };
}

function statusPayload(scenario: Scenario, active: boolean): Record<string, unknown> {
  const { threadId, turnId } = identities(scenario);
  const state = active ? 'in_progress' : scenario.state;
  const lifecycle = active ? 'running' : scenario.lifecycle;
  const proof = active ? false : true;
  const source = active ? null : 'persisted_workflow_run';
  const evidence = active ? 'live' : 'persisted';
  return {
    thread_id: threadId,
    turn_id: turnId,
    state,
    latest_agent_message: active ? '' : scenario.message,
    needs_attention: true,
    terminal_verified: proof,
    terminal_evidence_source: source,
    current_execution: {
      thread_id: threadId,
      turn_id: turnId,
      task_kind: 'workflow_root',
      workflow_id: scenario.workflowId,
      run_id: scenario.runId,
      status: lifecycle,
      state,
      evidence,
      business_status: scenario.businessStatus,
      needs_attention: true,
      terminal_verified: proof,
      terminal_evidence_source: source,
    },
    last_turn: {
      turn_id: turnId,
      status: state,
      evidence,
      needs_attention: true,
      terminal_verified: proof,
      terminal_evidence_source: source,
    },
  };
}

function rpcResponse(id: number, result: unknown, sessionId?: string): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (sessionId) headers.set('mcp-session-id', sessionId);
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers });
}

function createStatusReader(readPayload: () => Record<string, unknown>) {
  let sessionCount = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const id = request.id as number;
    if (request.method === 'initialize') {
      sessionCount += 1;
      return rpcResponse(id, { protocolVersion: '2025-03-26' }, `session-${sessionCount}`);
    }
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (request.method === 'tools/list') return rpcResponse(id, { tools: [{ name: 'codex_status' }] });
    if (request.method === 'tools/call') return rpcResponse(id, { structuredContent: readPayload() });
    return new Response(null, { status: 400 });
  };
  const client = new CodexBridgeMcpClient('http://127.0.0.1:18000/mcp', 'test-token', { fetchImpl });
  return (threadId: string) => client.readStatus(targetId, threadId);
}

class MemoryStorage {
  readonly values: Record<string, unknown> = {};
  async get(keys: string[]): Promise<Record<string, unknown>> {
    return Object.fromEntries(keys.filter((key) => key in this.values).map((key) => [key, structuredClone(this.values[key])]));
  }
  async set(items: Record<string, unknown>): Promise<void> { Object.assign(this.values, structuredClone(items)); }
}

class MemoryAlarms {
  active = false;
  async get(): Promise<unknown> { return this.active ? { name: 'codexBridgeThreadMonitor.poll' } : undefined; }
  create(): void { this.active = true; }
  async clear(): Promise<boolean> { this.active = false; return true; }
}

test('real codex_status field placement flows through event, cache, notification, and watch removal', async (t) => {
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const { threadId, turnId } = identities(scenario);
    let raw = statusPayload(scenario, true);
    const readStatus = createStatusReader(() => raw);
    const storage = new MemoryStorage();
    const alarms = new MemoryAlarms();
    let now = Date.parse('2026-12-19T00:00:00.000Z');
    let eventNumber = 0;
    const prepared: CodexBridgeTerminalEvent[] = [];
    const played: string[] = [];
    const notification: CodexBridgeNotificationHandler = { async prepare(event) {
      prepared.push(event);
      return { state: 'ready', async play() { played.push(event.eventId); return { ok: true }; } };
    } };
    const monitor = new CodexBridgeThreadMonitor(storage, alarms, async () => ({
      connectionId: 'connection-e2e',
      async readStatus(_targetId, requestedThreadId) { return readStatus(requestedThreadId); },
    }), {
      now: () => now,
      createWatchId: () => `watch-${++eventNumber}`,
      createEventId: () => `event-${++eventNumber}`,
      notification,
    });

    assert.equal((await monitor.startWatch(targetId, threadId)).ok, true);
    raw = statusPayload(scenario, false);
    now += 30_000;
    await monitor.refreshAlarm();

    const events = await monitor.listEvents();
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal(event?.threadId, threadId);
    assert.equal(event?.turnId, turnId);
    assert.equal(event?.workflowId, scenario.workflowId);
    assert.equal(event?.runId, scenario.runId);
    assert.equal(event?.workflowLifecycle, scenario.lifecycle);
    assert.equal(event?.businessStatus, scenario.businessStatus);
    assert.equal(event?.status, scenario.terminalStatus);
    assert.equal(await monitor.readTerminalMessage(event!), scenario.message);
    assert.equal(prepared.length, 1);
    assert.equal(played[0], event?.eventId);
    assert.equal((await monitor.list()).length, 0);
    assert.equal(alarms.active, false);
  });
});
