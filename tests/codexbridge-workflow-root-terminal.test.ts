import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_THREAD_MONITOR_ALARM,
  CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY,
  CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX,
  CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX,
  CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY,
  type CodexBridgeTerminalEvent,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import {
  CodexBridgeThreadMonitor,
  type CodexBridgeNotificationHandler,
  type CodexBridgeTerminalEventSavedHandler,
} from '../src/background/thread-monitor.ts';
import { CodexBridgeThreadMonitorStorage } from '../src/background/thread-monitor-storage.ts';
import { McpTransportError } from '../src/background/mcp-transport.ts';
import { isValidWorkflowTerminalMessage, workflowTerminalMessage, workflowTerminalProjection } from '../src/background/workflow-root-terminal.ts';
import { CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS } from '../src/background/codexbridge-final-answer.ts';
import type { CodexBridgeThreadStatus } from '../src/shared/codexbridge-mcp-protocol.ts';

const workflowId = '6d7b83f6-227f-430f-92ef-0aca0feefdcb';
const runId = 'run-0123456789abcdef0123456789abcdef';
const threadId = `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${workflowId}`;
const turnId = `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${runId}`;
const targetId = 'target-root';

class MemoryStorage {
  readonly values: Record<string, unknown> = {};
  failKey: string | null = null;

  async get(keys: string[]): Promise<Record<string, unknown>> {
    return Object.fromEntries(keys.filter((key) => key in this.values).map((key) => [key, structuredClone(this.values[key])]));
  }

  async set(items: Record<string, unknown>): Promise<void> {
    if (this.failKey && this.failKey in items) throw new Error('quota exceeded');
    Object.assign(this.values, structuredClone(items));
  }
}

class MemoryAlarms {
  active = false;
  async get(name: string): Promise<unknown> { return this.active && name === CODEX_BRIDGE_THREAD_MONITOR_ALARM ? { name } : undefined; }
  create(): void { this.active = true; }
  async clear(): Promise<boolean> { this.active = false; return true; }
}

type StatusOptions = Readonly<{
  lifecycle?: string;
  businessStatus?: string | null;
  turnStatus?: 'completed' | 'failed' | 'interrupted' | 'in_progress' | 'unknown';
  latestAgentMessage?: string | null;
  terminalVerified?: boolean;
  evidenceSource?: string;
  responseTerminalVerified?: boolean;
  lastTerminalVerified?: boolean;
  responseEvidenceSource?: string;
  lastEvidenceSource?: string;
  workflowId?: string;
  runId?: string;
  currentWorkflowId?: string;
  currentRunId?: string;
  responseWorkflowId?: string | null;
  responseRunId?: string | null;
  lastWorkflowId?: string | null;
  lastRunId?: string | null;
  responseTaskKind?: string | null;
  lastTaskKind?: string | null;
  responseLifecycle?: string | null;
  lastLifecycle?: string | null;
  responseTurnId?: string;
  currentTurnId?: string;
  lastTurnId?: string;
  responseThreadId?: string | null;
  currentThreadId?: string | null;
  responseState?: string | null;
  currentState?: string | null;
  needsReconciliation?: boolean;
  rootTaskKind?: string;
  withProof?: boolean;
}>;

function workflowStatus(options: StatusOptions = {}): CodexBridgeThreadStatus {
  const rootWorkflowId = options.workflowId ?? workflowId;
  const rootRunId = options.runId ?? runId;
  const rootThreadId = `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${rootWorkflowId}`;
  const rootTurnId = `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${rootRunId}`;
  const lifecycle = options.lifecycle ?? 'succeeded';
  const businessStatus = options.businessStatus === undefined ? 'READY_FOR_REVIEW' : options.businessStatus;
  const defaultState = lifecycle === 'succeeded'
    ? (['BLOCKED', 'FAILED', 'FAIL', 'INTERRUPTED', 'REJECTED', 'UNKNOWN'].includes(businessStatus?.toUpperCase() ?? '')
      ? 'failed' : 'completed')
    : lifecycle === 'interrupted' ? 'interrupted' : lifecycle === 'running' ? 'in_progress' : 'failed';
  const state = options.responseState === undefined ? defaultState : options.responseState;
  const withProof = options.withProof ?? true;
  const terminalProof = (verified: boolean, source: string) => withProof
    ? { terminalVerified: verified, terminalEvidenceSource: source } : {};
  const needsReconciliation = options.needsReconciliation ? { needsReconciliation: true } : {};
  const currentExecution = {
    threadId: options.currentThreadId === undefined ? rootThreadId : options.currentThreadId,
    turnId: options.currentTurnId ?? rootTurnId,
    state: options.currentState === undefined ? state : options.currentState,
    evidence: 'persisted', reason: null, observedAt: null, needsAttention: true,
    taskKind: options.rootTaskKind ?? 'workflow_root',
    workflowId: options.currentWorkflowId ?? rootWorkflowId,
    runId: options.currentRunId ?? rootRunId,
    workflowLifecycle: lifecycle,
    businessStatus,
    ...terminalProof(options.terminalVerified ?? true, options.evidenceSource ?? 'persisted_workflow_run'),
    ...needsReconciliation,
  };
  const lastTurn = {
    turnId: options.lastTurnId ?? rootTurnId,
    status: options.turnStatus ?? state, category: null, evidence: 'persisted', reason: null,
    observedAt: null, needsAttention: true,
    ...terminalProof(options.lastTerminalVerified ?? options.terminalVerified ?? true,
      options.lastEvidenceSource ?? options.evidenceSource ?? 'persisted_workflow_run'),
    ...needsReconciliation,
    ...(options.lastWorkflowId === undefined ? {} : { workflowId: options.lastWorkflowId }),
    ...(options.lastRunId === undefined ? {} : { runId: options.lastRunId }),
    ...(options.lastTaskKind === undefined ? {} : { taskKind: options.lastTaskKind }),
    ...(options.lastLifecycle === undefined ? {} : { workflowLifecycle: options.lastLifecycle }),
  };
  return {
    targetId, threadId: rootThreadId, responseThreadId: options.responseThreadId === undefined ? rootThreadId : options.responseThreadId,
    turnId: options.responseTurnId ?? rootTurnId, state, evidence: null,
    latestAgentMessage: options.latestAgentMessage === undefined ? 'Workflow done 🙂\n' : options.latestAgentMessage,
    currentExecution, lastTurn, needsAttention: true,
    ...terminalProof(options.responseTerminalVerified ?? options.terminalVerified ?? true,
      options.responseEvidenceSource ?? options.evidenceSource ?? 'persisted_workflow_run'),
    ...needsReconciliation,
    ...(options.responseWorkflowId === undefined ? {} : { workflowId: options.responseWorkflowId }),
    ...(options.responseRunId === undefined ? {} : { runId: options.responseRunId }),
    ...(options.responseTaskKind === undefined ? {} : { taskKind: options.responseTaskKind }),
    ...(options.responseLifecycle === undefined ? {} : { workflowLifecycle: options.responseLifecycle }),
  } as unknown as CodexBridgeThreadStatus;
}

function monitorHarness(initial: CodexBridgeThreadStatus, options: {
  notification?: CodexBridgeNotificationHandler;
  onTerminalEventSaved?: CodexBridgeTerminalEventSavedHandler;
  failCache?: boolean;
} = {}) {
  const storage = new MemoryStorage();
  if (options.failCache) storage.failKey = CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY;
  const alarms = new MemoryAlarms();
  let status = initial;
  let failure: Error | null = null;
  let now = Date.parse('2026-12-19T00:00:00.000Z');
  let sequence = 0;
  let reads = 0;
  const monitor = new CodexBridgeThreadMonitor(storage, alarms, async () => ({
    connectionId: 'connection-A',
    async readStatus() {
      reads += 1;
      if (failure) throw failure;
      return status;
    },
  }), {
    now: () => now,
    createWatchId: () => `watch-${++sequence}`,
    createEventId: () => `event-${++sequence}`,
    notification: options.notification,
    onTerminalEventSaved: options.onTerminalEventSaved,
  });
  return {
    monitor, storage, alarms, threadId: initial.threadId,
    setStatus(value: CodexBridgeThreadStatus) { status = value; },
    setFailure(value: Error | null) { failure = value; },
    advance(ms: number) { now += ms; },
    get reads() { return reads; },
  };
}

async function startAndFinish(h: ReturnType<typeof monitorHarness>, terminal = workflowStatus()) {
  const started = await h.monitor.startWatch(targetId, h.threadId);
  assert.equal(started.ok, true);
  h.setStatus(terminal);
  h.advance(30_000);
  await h.monitor.refreshAlarm();
}

test('persisted Workflow Root success saves one metadata-only event, caches the exact message, notifies, and removes its watch atomically', async () => {
  let notificationSawCache = false;
  let callbackSawAtomicState = false;
  const h = monitorHarness(workflowStatus({ lifecycle: 'running', turnStatus: 'in_progress', terminalVerified: false }), {
    notification: { async prepare() {
      notificationSawCache = Boolean(h.storage.values[CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]);
      return { state: 'failed', reason: 'settings-unavailable' };
    } },
    onTerminalEventSaved: async () => {
      const state = h.storage.values[CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY] as { items: unknown[]; events: unknown[] };
      callbackSawAtomicState = state.items.length === 0 && state.events.length === 1
        && Boolean(h.storage.values[CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]);
    },
  });
  await startAndFinish(h);
  const [event] = await h.monitor.listEvents();
  assert.ok(event);
  assert.equal(event.taskKind, 'workflow_root');
  assert.equal(event.workflowId, workflowId);
  assert.equal(event.runId, runId);
  assert.equal(event.workflowLifecycle, 'succeeded');
  assert.equal(event.businessStatus, 'READY_FOR_REVIEW');
  assert.equal(event.terminalEvidenceSource, 'persisted_workflow_run');
  assert.equal('terminalMessage' in event, false);
  assert.equal(await h.monitor.readTerminalMessage(event), 'Workflow done 🙂\n');
  assert.equal(notificationSawCache, true);
  assert.equal(callbackSawAtomicState, true);
  assert.deepEqual(await h.monitor.list(), []);
  assert.equal(h.alarms.active, false);
  const persisted = JSON.stringify(h.storage.values[CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY]);
  assert.equal(persisted.includes('Workflow done'), false);
});

test('business failure, technical failure, interruption, and timeout retain their distinct status and fallback message', async (t) => {
  const cases = [
    { name: 'business failure', options: { lifecycle: 'succeeded', businessStatus: 'BLOCKED', turnStatus: 'failed' as const }, status: 'failed', message: 'Workflowが業務失敗で終了しました。' },
    { name: 'technical failure', options: { lifecycle: 'failed', businessStatus: null, turnStatus: 'failed' as const }, status: 'failed', message: 'Workflowが異常終了しました。' },
    { name: 'interruption', options: { lifecycle: 'interrupted', turnStatus: 'interrupted' as const }, status: 'interrupted', message: 'Workflowが中断されました。' },
    { name: 'timeout', options: { lifecycle: 'timed_out', businessStatus: null, turnStatus: 'failed' as const }, status: 'failed', message: 'Workflowがタイムアウトしました。' },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const h = monitorHarness(workflowStatus({ lifecycle: 'running', turnStatus: 'in_progress', terminalVerified: false }));
    await startAndFinish(h, workflowStatus({ ...scenario.options, latestAgentMessage: '' }));
    const [event] = await h.monitor.listEvents();
    assert.equal(event?.status, scenario.status);
    assert.equal(event?.workflowLifecycle, scenario.options.lifecycle);
    assert.equal(await h.monitor.readTerminalMessage(event!), scenario.message);
  });
});

test('a valid latest_agent_message overrides defaults and keeps original whitespace and Unicode', () => {
  const status = workflowStatus({ latestAgentMessage: '  exact\n答案🙂  ' });
  const proof = workflowTerminalProjection(status)!;
  assert.equal(isValidWorkflowTerminalMessage(status.latestAgentMessage), true);
  assert.equal(workflowTerminalMessage(status, {
    status: 'completed', taskKind: 'workflow_root', workflowId, runId,
    workflowLifecycle: 'succeeded', businessStatus: 'READY_FOR_REVIEW', terminalEvidenceSource: 'persisted_workflow_run',
  }), '  exact\n答案🙂  ');
  assert.ok(proof);
});

test('empty, whitespace-only, malformed Unicode, and over-limit messages use the status default', () => {
  const terminal = {
    status: 'completed' as const, taskKind: 'workflow_root' as const, workflowId, runId,
    workflowLifecycle: 'succeeded', businessStatus: 'READY_FOR_REVIEW', terminalEvidenceSource: 'persisted_workflow_run' as const,
  };
  for (const latestAgentMessage of ['', '  \n ', '\ud800', 'x'.repeat(CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS + 1), null]) {
    assert.equal(isValidWorkflowTerminalMessage(latestAgentMessage), false);
    assert.equal(workflowTerminalMessage(workflowStatus({ latestAgentMessage }), terminal), 'Workflowが正常終了しました。');
  }
});

test('unverified, reconciliating, unknown, mismatched, running, and old-Bridge root snapshots stay watched', async (t) => {
  const cases: Array<{ name: string; status: CodexBridgeThreadStatus }> = [
    { name: 'terminal_verified false', status: workflowStatus({ terminalVerified: false }) },
    { name: 'source mismatch', status: workflowStatus({ evidenceSource: 'live' }) },
    { name: 'workflow ID mismatch', status: workflowStatus({ currentWorkflowId: 'f566e906-cd1d-409e-b74c-8b0ed9485119' }) },
    { name: 'run ID mismatch', status: workflowStatus({ currentRunId: 'run-abcdef0123456789abcdef0123456789' }) },
    { name: 'optional response workflow ID mismatch', status: workflowStatus({ responseWorkflowId: 'f566e906-cd1d-409e-b74c-8b0ed9485119' }) },
    { name: 'optional response run ID mismatch', status: workflowStatus({ responseRunId: 'run-abcdef0123456789abcdef0123456789' }) },
    { name: 'optional last-turn workflow ID mismatch', status: workflowStatus({ lastWorkflowId: 'f566e906-cd1d-409e-b74c-8b0ed9485119' }) },
    { name: 'optional last-turn run ID mismatch', status: workflowStatus({ lastRunId: 'run-abcdef0123456789abcdef0123456789' }) },
    { name: 'optional response Root kind mismatch', status: workflowStatus({ responseTaskKind: 'workflow_child' }) },
    { name: 'optional last-turn lifecycle mismatch', status: workflowStatus({ lastLifecycle: 'failed' }) },
    { name: 'optional response thread mismatch', status: workflowStatus({ responseThreadId: 'other-thread' }) },
    { name: 'current execution thread mismatch', status: workflowStatus({ currentThreadId: 'other-thread' }) },
    { name: 'response turn mismatch', status: workflowStatus({ responseTurnId: 'codexbridge-workflow-turn:v1:run-abcdef0123456789abcdef0123456789' }) },
    { name: 'last turn mismatch', status: workflowStatus({ lastTurnId: 'codexbridge-workflow-turn:v1:run-abcdef0123456789abcdef0123456789' }) },
    { name: 'top and nested state mismatch', status: workflowStatus({ responseState: 'completed', currentState: 'failed', turnStatus: 'failed' }) },
    { name: 'last status conflicts with mapped lifecycle', status: workflowStatus({ turnStatus: 'failed' }) },
    { name: 'execution still running', status: workflowStatus({ currentState: 'running' }) },
    { name: 'needs reconciliation', status: workflowStatus({ needsReconciliation: true }) },
    { name: 'unknown lifecycle', status: workflowStatus({ lifecycle: 'unknown' }) },
    { name: 'legacy timed_out without verification fields', status: workflowStatus({ lifecycle: 'timed_out', withProof: false }) },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const h = monitorHarness(workflowStatus({ lifecycle: 'running', turnStatus: 'in_progress', terminalVerified: false }));
    await startAndFinish(h, scenario.status);
    assert.equal((await h.monitor.listEvents()).length, 0);
    assert.equal((await h.monitor.list()).length, 1);
  });
});

test('needs_attention alone does not block a verified terminal status', async () => {
  const h = monitorHarness(workflowStatus({ lifecycle: 'running', turnStatus: 'in_progress', terminalVerified: false }));
  await startAndFinish(h, workflowStatus());
  assert.equal((await h.monitor.listEvents()).length, 1);
});

test('a persisted terminal seen at manual watch registration remains baseline and does not notify historically', async () => {
  const terminal = workflowStatus({ latestAgentMessage: 'already finished' });
  const h = monitorHarness(terminal);
  await startAndFinish(h, terminal);
  assert.equal((await h.monitor.listEvents()).length, 0);
  assert.equal((await h.monitor.list()).length, 1);
});

test('ordinary Codex persisted status remains pending while its existing live terminal path still completes', async () => {
  const ordinary = (evidence: string, status: 'completed' | 'in_progress' = 'completed'): CodexBridgeThreadStatus => ({
    targetId, threadId: 'ordinary-thread', state: 'idle', currentExecution: null, needsAttention: false,
    lastTurn: { turnId: 'turn-1', status, category: null, evidence, reason: null, observedAt: null, needsAttention: false },
  });
  const persisted = monitorHarness(ordinary('live', 'in_progress'));
  await persisted.monitor.startWatch(targetId, 'ordinary-thread');
  persisted.setStatus(ordinary('persisted'));
  persisted.advance(30_000);
  await persisted.monitor.refreshAlarm();
  assert.equal((await persisted.monitor.listEvents()).length, 0);
  assert.equal((await persisted.monitor.list()).length, 1);

  const live = monitorHarness(ordinary('live', 'in_progress'));
  await live.monitor.startWatch(targetId, 'ordinary-thread');
  live.setStatus(ordinary('live'));
  live.advance(30_000);
  await live.monitor.refreshAlarm();
  assert.equal((await live.monitor.listEvents()).length, 1);
});

test('a transient Bridge disconnect followed by the same verified run completes once; event and cache survive monitor restart', async () => {
  const h = monitorHarness(workflowStatus({ lifecycle: 'running', turnStatus: 'in_progress', terminalVerified: false }));
  await h.monitor.startWatch(targetId, threadId);
  h.setFailure(new McpTransportError('disconnected'));
  h.advance(30_000);
  await h.monitor.refreshAlarm();
  h.setFailure(null);
  h.setStatus(workflowStatus({ latestAgentMessage: 'reconnected answer' }));
  h.advance(30_000);
  await h.monitor.refreshAlarm();
  const events = await h.monitor.listEvents();
  assert.equal(events.length, 1);
  const restarted = new CodexBridgeThreadMonitorStorage(h.storage);
  assert.equal(await restarted.readTerminalMessage(events[0]!), 'reconnected answer');
  const reads = h.reads;
  h.advance(60_000);
  await h.monitor.refreshAlarm();
  assert.equal(h.reads, reads);
  assert.equal((await h.monitor.listEvents()).length, 1);
});

test('cache quota failure and notification failure do not restore a removed watch', async () => {
  const h = monitorHarness(workflowStatus({ lifecycle: 'running', turnStatus: 'in_progress', terminalVerified: false }), {
    failCache: true,
    notification: { async prepare() { throw new Error('notification unavailable'); } },
    onTerminalEventSaved: async () => { throw new Error('delivery unavailable'); },
  });
  await startAndFinish(h);
  assert.equal((await h.monitor.listEvents()).length, 1);
  assert.deepEqual(await h.monitor.list(), []);
  assert.equal(h.alarms.active, false);
  assert.equal(h.storage.values[CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY], undefined);
});

test('old stored watches without workflow metadata remain readable', async () => {
  const h = monitorHarness(workflowStatus());
  const legacy = {
    watchId: 'legacy-watch', connectionId: 'connection-A', targetId, threadId: 'legacy-thread', enabled: true,
    baselineCaptured: true, baselineTurnKind: 'turn', baselineTurnId: 'legacy-turn', baselineTurnStatus: 'in_progress',
    lastObservedTurnId: 'legacy-turn', statusState: 'idle', lastTurnStatus: 'in_progress', lastTurnEvidence: 'live',
    currentExecutionState: null, currentExecutionEvidence: null, currentExecutionTurnId: null, needsAttention: false,
    turnChange: 'same', observedAt: null, lastSuccessAt: null, fetchOutcome: 'ok', nextPollAt: 0, failureCount: 0,
  };
  h.storage.values[CODEX_BRIDGE_THREAD_MONITOR_STORAGE_KEY] = { version: 2, items: [legacy], events: [] };
  const [snapshot] = await new CodexBridgeThreadMonitorStorage(h.storage).listItems();
  assert.equal(snapshot?.watchId, 'legacy-watch');
  assert.equal(snapshot?.workflowTerminal, null);
});

test('event type includes no terminal body and retains exact workflow/run identity', () => {
  const event: CodexBridgeTerminalEvent = {
    eventId: 'event-1', watchId: 'watch-1', connectionId: 'connection-A', targetId,
    threadId, turnId, status: 'completed', detectedAt: new Date().toISOString(),
    taskKind: 'workflow_root', workflowId, runId, workflowLifecycle: 'succeeded',
    businessStatus: 'READY_FOR_REVIEW', terminalEvidenceSource: 'persisted_workflow_run',
    notificationState: 'pending', notificationReason: null,
  };
  assert.equal(event.workflowId, workflowId);
  assert.equal('terminalMessage' in event, false);
});
