import assert from 'node:assert/strict';
import test from 'node:test';
import type { CodexBridgeTarget, CodexBridgeThread, CodexBridgeThreadPage, CodexBridgeThreadStatus } from '../src/shared/codexbridge-mcp-protocol.ts';
import { CodexBridgeAutoThreadRegistration } from '../src/background/thread-monitor-auto-registration.ts';
import { CodexBridgeThreadMonitor } from '../src/background/thread-monitor.ts';
import { formatRegistrationOutcomes, parseRegistrationOutcomes,
  registrationOutcomesHaveFailure } from '../src/content/codexbridge-auto-watch-registration-diagnostics.ts';

const target: CodexBridgeTarget = { id: 'target-1', name: 'Workstation', kind: 'local', available: true };
const rootId = 'root-thread';
const childId = 'child-thread';
const reusedId = 'reused-thread';
const rootTurnId = 'root-turn';
const childTurnId = 'child-turn';
const owner = { ownerTabId: 4, ownerConversationId: 'conversation-A', ownerMuted: false, ownerMuteRevision: 0 } as const;

class MemoryStorage {
  readonly values: Record<string, unknown> = {};
  async get(keys: string[]): Promise<Record<string, unknown>> {
    return Object.fromEntries(keys.filter((key) => key in this.values)
      .map((key) => [key, structuredClone(this.values[key])]));
  }
  async set(items: Record<string, unknown>): Promise<void> { Object.assign(this.values, structuredClone(items)); }
}

class FakeAlarms {
  async get(): Promise<undefined> { return undefined; }
  async create(): Promise<void> {}
  async clear(): Promise<boolean> { return false; }
}

function liveThread(id: string, turnId: string, options: {
  rowKind?: string;
  executionKind?: string;
  lastTurnKind?: string;
  lastTurnId?: string;
} = {}): CodexBridgeThread {
  return {
    targetId: target.id, id, title: id, preview: null, cwd: null, updatedAt: null,
    ...(options.rowKind === undefined ? {} : { taskKind: options.rowKind }),
    currentExecution: { turnId, state: 'in_progress', evidence: 'live', reason: null, observedAt: null,
      needsAttention: false, ...(options.executionKind === undefined ? {} : { taskKind: options.executionKind }) },
    lastTurn: { turnId: options.lastTurnId ?? turnId, status: 'in_progress', category: null, evidence: 'live',
      reason: null, observedAt: null, needsAttention: false,
      ...(options.lastTurnKind === undefined ? {} : { taskKind: options.lastTurnKind }) },
    needsAttention: false,
  };
}

function harness(initialThreads: readonly CodexBridgeThread[]) {
  const storage = new MemoryStorage();
  const alarms = new FakeAlarms();
  let threads = [...initialThreads];
  let runningReads = 0;
  const access = async () => ({
    connectionId: 'connection-A', generation: 7,
    async readTargets() { return [target]; },
    async readRunningThreads(targetId: string): Promise<CodexBridgeThreadPage> {
      assert.equal(targetId, target.id);
      runningReads += 1;
      return { threads, nextCursor: null };
    },
    async readStatus(targetId: string, threadId: string): Promise<CodexBridgeThreadStatus> {
      const thread = threads.find((candidate) => candidate.id === threadId);
      return { targetId, threadId, state: 'in_progress', currentExecution: thread?.currentExecution ?? null,
        lastTurn: thread?.lastTurn ?? null, needsAttention: false };
    },
  });
  let watchId = 0;
  const monitor = new CodexBridgeThreadMonitor(storage, alarms, access, {
    now: () => 1_800_000_000_000, createWatchId: () => `watch-${++watchId}`,
  });
  const auto = new CodexBridgeAutoThreadRegistration(storage, alarms, monitor, access,
    async () => ({ ok: true as const, muted: false, revision: 0 }), async () => true);
  return {
    storage, monitor, auto,
    get runningReads() { return runningReads; },
    setThreads(value: readonly CodexBridgeThread[]) { threads = [...value]; },
  };
}

async function enable(h: ReturnType<typeof harness>) {
  const result = await h.auto.setEnabled(target.id, owner.ownerTabId, owner.ownerConversationId, true);
  assert.equal(result.ok, true);
}

async function candidates(h: ReturnType<typeof harness>) {
  return h.auto.getRunningCandidates(target.id, owner.ownerTabId, owner.ownerConversationId,
    'answer-turn', 'assistant-message');
}

function registrationSummary(value: Awaited<ReturnType<ReturnType<typeof harness>['auto']['registerCompletedAnswerWithDiagnostics']>>) {
  return { registeredCount: value.registeredCount, outcomes: value.outcomes };
}

test('32-01 rootとChildのIDが回答に含まれる場合はrootだけ候補となり、Childなしで登録する', async () => {
  const h = harness([liveThread(rootId, rootTurnId, { executionKind: 'workflow_root' }),
    liveThread(childId, childTurnId, { executionKind: 'workflow_child' })]);
  await enable(h);
  const found = await candidates(h);
  assert.equal(found.ok, true);
  if (!found.ok) return;
  assert.deepEqual(found.data.threads.map(({ threadId }) => threadId), [rootId]);

  const result = await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'answer-turn', 'assistant-message', [rootId, childId]);
  assert.deepEqual(registrationSummary(result), { registeredCount: 1, outcomes: [
    { reason: 'workflow-child-excluded', count: 1 }, { reason: 'registered', count: 1 },
  ] });
  assert.deepEqual((await h.monitor.list()).map(({ threadId }) => threadId), [rootId]);
});

test('32-02 Childのみの場合は候補を返さず登録しない（親IDなしでも除外）', async () => {
  const h = harness([liveThread(childId, childTurnId, { executionKind: 'workflow_child' })]);
  await enable(h);
  const found = await candidates(h);
  assert.deepEqual(found, { ok: true, data: { connectionId: 'connection-A', generation: 7, threads: [] } });
  assert.deepEqual(await h.monitor.list(), []);
});

test('32-03 Childの手動監視登録は成功する', async () => {
  const child = liveThread(childId, childTurnId, { executionKind: 'workflow_child' });
  const h = harness([child]);
  const started = await h.monitor.startWatch(target.id, childId, owner);
  assert.equal(started.ok, true);
  assert.deepEqual((await h.monitor.list()).map(({ threadId }) => threadId), [childId]);
});

test('32-04 通常Codexは従来通り自動登録する', async () => {
  const h = harness([liveThread(rootId, rootTurnId, { executionKind: 'codex' })]);
  await enable(h);
  assert.equal(await h.auto.registerCompletedAnswer(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'normal-turn', 'normal-message', [rootId]), 1);
});

test('32-05 Native Taskと未知の種別は従来通り自動登録する', async () => {
  for (const [id, kind] of [['native-thread', 'native_task'], ['future-thread', 'future_kind']] as const) {
    const h = harness([liveThread(id, `${id}-turn`, { executionKind: kind })]);
    await enable(h);
    assert.equal(await h.auto.registerCompletedAnswer(target.id, 'connection-A', owner.ownerTabId,
      owner.ownerConversationId, `${id}-answer`, `${id}-message`, [id]), 1);
  }
});

test('32-06 旧Bridgeの種別なしは従来通り自動登録する', async () => {
  const h = harness([liveThread(rootId, rootTurnId)]);
  await enable(h);
  assert.equal(await h.auto.registerCompletedAnswer(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'legacy-turn', 'legacy-message', [rootId]), 1);
});

test('32-07 登録直前にChild種別が判明した候補は除外理由付きで登録しない', async () => {
  const h = harness([liveThread(childId, childTurnId)]);
  await enable(h);
  assert.deepEqual(await candidates(h), { ok: true, data: { connectionId: 'connection-A', generation: 7,
    threads: [{ threadId: childId, turnId: childTurnId }] } });
  h.setThreads([liveThread(childId, childTurnId, { executionKind: 'workflow_child' })]);
  const result = await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'late-child-turn', 'late-child-message', [childId], [{ threadId: childId, turnId: childTurnId }]);
  assert.deepEqual(registrationSummary(result), { registeredCount: 0, outcomes: [{ reason: 'workflow-child-excluded', count: 1 }] });
  assert.deepEqual(await h.monitor.list(), []);
});

test('32-08 既存Child監視は自動登録判定で解除されず保持する', async () => {
  const h = harness([liveThread(childId, childTurnId, { executionKind: 'workflow_child' })]);
  const started = await h.monitor.startWatch(target.id, childId, owner);
  assert.equal(started.ok, true);
  await enable(h);
  const result = await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'existing-child-turn', 'existing-child-message', [childId]);
  assert.deepEqual(result.outcomes, [{ reason: 'workflow-child-excluded', count: 1 }]);
  assert.deepEqual((await h.monitor.list()).map(({ threadId }) => threadId), [childId]);
});

test('32-09 通常Turn再利用時はrow属性をChildにせず、古いChild last_turnを継承しない', async () => {
  const reused = liveThread(reusedId, 'turn-current', { lastTurnKind: 'workflow_child', lastTurnId: 'turn-previous' });
  assert.equal(reused.taskKind, undefined);
  assert.equal(reused.currentExecution?.taskKind, undefined);
  const h = harness([reused]);
  await enable(h);
  assert.equal(await h.auto.registerCompletedAnswer(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'reused-turn', 'reused-message', [reusedId]), 1);
  assert.deepEqual((await h.monitor.list()).map(({ threadId }) => threadId), [reusedId]);

  const missingCurrentKind = liveThread('missing-current-kind', 'turn-current', {
    lastTurnKind: 'workflow_child', lastTurnId: 'turn-previous',
  });
  const legacy = harness([missingCurrentKind]);
  await enable(legacy);
  assert.equal(await legacy.auto.registerCompletedAnswer(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'no-inheritance-turn', 'no-inheritance-message', ['missing-current-kind']), 1);
});

test('32-12 row直下の現在Turn Childはlast_turnが別Turnでも自動監視から除外する', async () => {
  const rowOnlyChild = liveThread(childId, 'turn-current', {
    rowKind: 'workflow_child', lastTurnKind: 'workflow_root', lastTurnId: 'turn-previous',
  });
  assert.equal(rowOnlyChild.currentExecution?.taskKind, undefined);
  assert.equal(rowOnlyChild.taskKind, 'workflow_child');
  assert.notEqual(rowOnlyChild.lastTurn?.turnId, rowOnlyChild.currentExecution?.turnId);
  const h = harness([rowOnlyChild]);
  await enable(h);

  const found = await candidates(h);
  assert.deepEqual(found, { ok: true, data: { connectionId: 'connection-A', generation: 7, threads: [] } });
  const result = await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'row-child-turn', 'row-child-message', [childId]);
  assert.deepEqual(registrationSummary(result), { registeredCount: 0, outcomes: [{ reason: 'workflow-child-excluded', count: 1 }] });
});

test('32-10 一覧と手動操作ではChildを表示・監視できる', async () => {
  const child = liveThread(childId, childTurnId, { executionKind: 'workflow_child' });
  const h = harness([child]);
  const started = await h.monitor.startWatch(target.id, childId, owner);
  assert.equal(started.ok, true);
  const list = await h.monitor.list();
  assert.equal(list.length, 1);
  assert.equal(list[0]?.threadId, childId);
  assert.equal(await h.monitor.stopWatch(list[0]!.connectionId, target.id, childId, owner.ownerConversationId), true);
  assert.deepEqual(await h.monitor.list(), []);
});

test('32-11 自動候補取得と登録再確認のBridge API呼び出し数は各1回のまま', async () => {
  const h = harness([liveThread(rootId, rootTurnId, { executionKind: 'workflow_root' }),
    liveThread(childId, childTurnId, { executionKind: 'workflow_child' })]);
  await enable(h);
  const found = await candidates(h);
  assert.equal(found.ok, true);
  assert.equal(h.runningReads, 1);
  await h.auto.registerCompletedAnswer(target.id, 'connection-A', owner.ownerTabId,
    owner.ownerConversationId, 'api-count-turn', 'api-count-message', [rootId]);
  assert.equal(h.runningReads, 2);
});

test('workflow-child-excludedは診断上の正常除外として表示・解析する', () => {
  const outcomes = [{ reason: 'workflow-child-excluded', count: 1 }] as const;
  assert.deepEqual(parseRegistrationOutcomes(outcomes), outcomes);
  assert.equal(formatRegistrationOutcomes(outcomes), 'workflow-child-excluded×1');
  assert.equal(registrationOutcomesHaveFailure(outcomes), false);
});
