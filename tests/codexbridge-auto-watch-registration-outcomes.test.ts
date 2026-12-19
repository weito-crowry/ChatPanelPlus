import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY,
  CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeTarget, CodexBridgeThread, CodexBridgeThreadPage } from '../src/shared/codexbridge-mcp-protocol.ts';
import { CodexBridgeAutoThreadRegistration } from '../src/background/thread-monitor-auto-registration.ts';
import { CodexBridgeThreadMonitor } from '../src/background/thread-monitor.ts';
import { readAutoWatchCompletionJobs, type AutoWatchCompletionJobInput } from '../src/background/thread-monitor-auto-registration-jobs.ts';
import { formatRegistrationOutcomes, parseRegistrationOutcomes,
  registrationOutcomesHaveFailure } from '../src/content/codexbridge-auto-watch-registration-diagnostics.ts';

class FakeStorage {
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

const target: CodexBridgeTarget = { id: 'target-1', name: 'Workstation', kind: 'local', available: true };
const threadId = '01a207cf-52ab-7900-a91d-3288982ab221';
const turnOneId = '01a207d1-12ab-7c00-a911-3288982ab223';
const turnTwoId = '01a207d2-12ab-7c00-a911-3288982ab224';
const ownerTabId = 4;
const conversationId = 'conversation-A';

function registrationSummary(value: Awaited<ReturnType<ReturnType<typeof harness>['auto']['registerCompletedAnswerWithDiagnostics']>>) {
  return { registeredCount: value.registeredCount, outcomes: value.outcomes };
}

function liveThread(turnId: string): CodexBridgeThread {
  return { targetId: target.id, id: threadId, title: threadId, preview: null, cwd: null, updatedAt: null,
    currentExecution: { turnId, state: 'in_progress', evidence: 'live', reason: null, observedAt: null, needsAttention: false },
    lastTurn: { turnId, status: 'in_progress', category: null, evidence: 'live', reason: null, observedAt: null, needsAttention: false },
    needsAttention: false };
}

function harness(initialTurnId: string, useOwnerLease = false, options: Readonly<{
  generation?: number;
  connectionId?: string;
  processEpoch?: string;
  storage?: FakeStorage;
  alarms?: FakeAlarms;
}> = {}) {
  const storage = options.storage ?? new FakeStorage();
  const alarms = options.alarms ?? new FakeAlarms();
  let threads = [liveThread(initialTurnId)];
  let generation = options.generation ?? 1;
  let connectionId = options.connectionId ?? 'connection-A';
  let claim: 'current' | 'other-tab' | 'recovering' | 'storage-error' = 'current';
  let setGenerationAfterRead: number | null = null;
  let ownerBarrier: Promise<void> | null = null;
  let ownerTabAvailable = true;
  let targetAvailable = true;
  const monitorNow = Date.now();
  const resolveAccess = async () => ({
    connectionId,
    generation,
    readStatus: async (targetId: string, id: string) => ({ targetId, threadId: id, state: 'in_progress',
      currentExecution: null, lastTurn: null, needsAttention: false }),
    readTargets: async () => [targetAvailable ? target : { ...target, available: false }],
    readRunningThreads: async (): Promise<CodexBridgeThreadPage> => {
      const page = { threads, nextCursor: null };
      if (setGenerationAfterRead !== null) { generation = setGenerationAfterRead; setGenerationAfterRead = null; }
      return page;
    },
  });
  let watchId = 0;
  const ownerLeases = { async claim() { return claim; }, async release() { return 'released' as const; } };
  const createMonitor = () => new CodexBridgeThreadMonitor(storage, alarms, resolveAccess, {
    now: () => monitorNow, createWatchId: () => `watch-${++watchId}`,
  });
  const ownerTabMatches = async (tabId: number, conversation: string) => {
    const barrier = ownerBarrier;
    if (barrier) await barrier;
    return ownerTabAvailable && tabId === ownerTabId && conversation === conversationId;
  };
  const createAuto = (selectedMonitor: CodexBridgeThreadMonitor, processEpoch?: string) => new CodexBridgeAutoThreadRegistration(
    storage, alarms, selectedMonitor, resolveAccess,
    async () => ({ ok: true as const, muted: false, revision: 0 }), ownerTabMatches, async () => false,
    useOwnerLease ? ownerLeases : undefined, undefined, processEpoch,
  );
  const monitor = createMonitor();
  const auto = createAuto(monitor, options.processEpoch);
  return {
    storage, alarms, monitor, auto,
    setTurn(turnId: string) { threads = [liveThread(turnId)]; },
    setThreads(value: readonly CodexBridgeThread[]) { threads = [...value]; },
    setGeneration(value: number) { generation = value; },
    setConnectionId(value: string) { connectionId = value; },
    setOwnerTabAvailable(value: boolean) { ownerTabAvailable = value; },
    setTargetAvailable(value: boolean) { targetAvailable = value; },
    setOwnerBarrier(value: Promise<void> | null) { ownerBarrier = value; },
    setClaim(value: typeof claim) { claim = value; },
    advanceGenerationAfterRead(value: number) { setGenerationAfterRead = value; },
    createWorker(processEpoch: string) {
      const workerMonitor = createMonitor();
      return { monitor: workerMonitor, auto: createAuto(workerMonitor, processEpoch) };
    },
  };
}

function completionJobState(storage: FakeStorage) {
  const state = readAutoWatchCompletionJobs(storage.values[CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
  assert.ok(state);
  return state;
}

async function completionJobInput(h: ReturnType<typeof harness>, detectedAt = Date.now()): Promise<AutoWatchCompletionJobInput> {
  const candidates = await h.auto.getRunningCandidates(target.id, ownerTabId, conversationId, 'answer-turn', 'assistant-message');
  assert.equal(candidates.ok, true);
  if (!candidates.ok || !candidates.data.connectionId || candidates.data.generation === null) throw new Error('candidate lookup failed');
  return {
    targetId: target.id, connectionId: candidates.data.connectionId, generation: candidates.data.generation!,
    ownerTabId, ownerConversationId: conversationId, conversationId,
    turnKey: 'answer-turn', assistantMessageId: 'assistant-message', correlationId: 'corr-review', detectedAt,
    threadIds: candidates.data.threads.map((candidate) => candidate.threadId),
    expectedTurns: candidates.data.threads.map(({ threadId: candidateThreadId, turnId }) => ({ threadId: candidateThreadId, turnId })),
  };
}

async function priorWorkerJob(): Promise<ReturnType<typeof harness>> {
  const prior = harness(turnOneId, false, { generation: 3, processEpoch: 'worker-old' });
  await prior.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  const job = await completionJobInput(prior);
  prior.setOwnerBarrier(new Promise<void>(() => {}));
  const accepted = await prior.auto.acceptCompletionJob(job);
  assert.equal(accepted.accepted, true);
  for (let index = 0; index < 30; index += 1) {
    if (completionJobState(prior.storage).jobs[0]?.status === 'running') return prior;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail('prior worker did not persist its running job state');
}

test('legacy null-turn manual skip binds to the observed live turn and expires for the next turn', async () => {
  const h = harness(turnOneId);
  await h.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  const state = h.storage.values[CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY] as {
    entries: Array<{ skippedExecutions: Array<{ threadId: string; turnId: string | null }> }>;
  };
  state.entries[0]!.skippedExecutions = [{ threadId, turnId: null }];
  await h.storage.set({ [CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY]: state });

  assert.deepEqual(registrationSummary(await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId, conversationId,
    'answer-one', 'assistant-one', [threadId])), {
    registeredCount: 0, outcomes: [{ reason: 'explicit-skip', count: 1 }],
  });
  const persisted = h.storage.values[CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY] as typeof state;
  assert.deepEqual(persisted.entries[0]!.skippedExecutions, [{ threadId, turnId: turnOneId }]);

  h.setTurn(turnTwoId);
  assert.equal(await h.auto.registerCompletedAnswer(target.id, 'connection-A', ownerTabId, conversationId,
    'answer-two', 'assistant-two', [threadId]), 1);
  assert.equal((await h.monitor.list())[0]?.baselineTurnId, turnTwoId);
});

test('登録結果は候補のlive消失と既存watch ownerを件数だけで返す', async () => {
  const stale = harness(turnOneId);
  await stale.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  stale.setThreads([]);
  assert.deepEqual(registrationSummary(await stale.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
    conversationId, 'stale-turn', 'stale-answer', [threadId])), {
    registeredCount: 0, outcomes: [{ reason: 'candidate-no-longer-live', count: 1 }],
  });

  for (const [owner, reason] of [
    [{ ownerTabId, ownerConversationId: conversationId, ownerMuted: false, ownerMuteRevision: 0 }, 'already-watching-same-owner'],
    [{ ownerTabId: 9, ownerConversationId: 'conversation-B', ownerMuted: false, ownerMuteRevision: 0 }, 'already-watching-different-owner'],
    [undefined, 'already-watching-ownerless'],
  ] as const) {
    const h = harness(turnOneId);
    await h.auto.setEnabled(target.id, ownerTabId, conversationId, true);
    await h.monitor.startWatch(target.id, threadId, owner);
    const response = await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
      conversationId, `watch-${reason}`, 'assistant-watch', [threadId]);
    assert.equal(response.registeredCount, 0);
    assert.deepEqual(response.outcomes, [{ reason, count: 1 }]);
  }
});

test('Turn ID由来の候補は同じthreadでも登録前にturnが変われば拒否し、thread指定は現行意味を保つ', async () => {
  const expectedTurnId = turnOneId;
  const changed = harness(turnTwoId);
  await changed.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  assert.deepEqual(registrationSummary(await changed.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
    conversationId, 'answer-changed-turn', 'assistant-changed-turn', [threadId], [{ threadId, turnId: expectedTurnId }])), {
    registeredCount: 0, outcomes: [{ reason: 'candidate-no-longer-live', count: 1 }],
  });
  assert.deepEqual(await changed.monitor.list(), []);

  const explicitThread = harness(turnTwoId);
  await explicitThread.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  assert.equal(await explicitThread.auto.registerCompletedAnswer(target.id, 'connection-A', ownerTabId,
    conversationId, 'answer-explicit-thread', 'assistant-explicit-thread', [threadId]), 1);
});

test('owner claimと接続generationの早期終了を区別する', async () => {
  const claimed = harness(turnOneId, true);
  await claimed.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  claimed.setClaim('other-tab');
  assert.deepEqual(registrationSummary(await claimed.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
    conversationId, 'owner-turn', 'owner-answer', [threadId])), {
    registeredCount: 0, outcomes: [{ reason: 'owner-claim-other-tab', count: 1 }],
  });
  assert.equal((await claimed.auto.getStatus(target.id, conversationId, ownerTabId)).state, 'conflict');
  claimed.setClaim('recovering');
  assert.deepEqual(registrationSummary(await claimed.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
    conversationId, 'recovering-turn', 'recovering-answer', [threadId])), {
    registeredCount: 0, outcomes: [{ reason: 'owner-claim-recovering', count: 1 }],
  });
  assert.equal((await claimed.auto.getStatus(target.id, conversationId, ownerTabId)).state, 'recovering');

  const generation = harness(turnOneId);
  await generation.auto.setEnabled(target.id, ownerTabId, conversationId, true);
  generation.advanceGenerationAfterRead(2);
  assert.deepEqual(registrationSummary(await generation.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
    conversationId, 'generation-turn', 'generation-answer', [threadId])), {
    registeredCount: 0, outcomes: [{ reason: 'generation-changed', count: 1 }],
  });
});

test('Worker再起動後は同一connectionのgeneration3 jobをgeneration1で再検証して登録する', async () => {
  const prior = await priorWorkerJob();
  const saved = completionJobState(prior.storage).jobs[0]!;
  assert.equal(saved.generation, 3);
  assert.equal(saved.processEpoch, 'worker-old');
  assert.equal(saved.status, 'running');

  const restarted = harness(turnOneId, false, { storage: prior.storage, alarms: prior.alarms,
    generation: 1, processEpoch: 'worker-new' });
  await restarted.auto.restore();
  const state = completionJobState(restarted.storage);
  assert.equal(state.jobs.length, 0);
  assert.equal(state.tombstones[0]?.status, 'complete');
  assert.equal(state.tombstones[0]?.registeredCount, 1);
  assert.deepEqual(state.tombstones[0]?.outcomes, [{ reason: 'registered', count: 1 }]);
  assert.equal((await restarted.monitor.list())[0]?.baselineTurnId, turnOneId);
});

test('generation rebase after restart still rejects same-process changes, wrong connection, owner, and turn', async () => {
  for (const scenario of [
    ['same-process-generation', 'worker-old', 'generation-changed'],
    ['target-unavailable', 'worker-new', 'target-unavailable'],
    ['wrong-connection', 'worker-new', 'connection-changed'],
    ['owner-changed', 'worker-new', 'auto-watch-disabled'],
    ['wrong-turn', 'worker-new', 'candidate-no-longer-live'],
  ] as const) {
    const prior = await priorWorkerJob();
    if (scenario[0] === 'owner-changed') {
      const autoState = structuredClone(prior.storage.values[CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY]) as {
        version: 1; entries: Array<Record<string, unknown> & { ownerTabId: number }>;
      };
      autoState.entries[0]!.ownerTabId = ownerTabId + 1;
      await prior.storage.set({ [CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY]: autoState });
    }
    const restarted = harness(scenario[0] === 'wrong-turn' ? turnTwoId : turnOneId, false, {
      storage: prior.storage, alarms: prior.alarms, generation: 1,
      connectionId: scenario[0] === 'wrong-connection' ? 'connection-B' : 'connection-A', processEpoch: scenario[1],
    });
    if (scenario[0] === 'target-unavailable') restarted.setTargetAvailable(false);
    await restarted.auto.restore();
    const state = completionJobState(restarted.storage);
    assert.equal(state.jobs.length, 0, scenario[0]);
    assert.equal(state.tombstones[0]?.registeredCount, 0, scenario[0]);
    assert.deepEqual(state.tombstones[0]?.outcomes.map(({ reason }) => reason), [scenario[2]], scenario[0]);
    assert.deepEqual(await restarted.monitor.list(), [], scenario[0]);
  }
});

test('Worker generation changes during restored exact-turn verification reject the stale registration', async () => {
  const prior = await priorWorkerJob();
  const restarted = harness(turnOneId, false, { storage: prior.storage, alarms: prior.alarms,
    generation: 1, processEpoch: 'worker-new' });
  restarted.advanceGenerationAfterRead(2);
  await restarted.auto.restore();
  const state = completionJobState(restarted.storage);
  assert.equal(state.jobs.length, 0);
  assert.deepEqual(state.tombstones[0]?.outcomes, [{ reason: 'generation-changed', count: 1 }]);
  assert.deepEqual(await restarted.monitor.list(), []);
});

test('watch limitとstartWatch例外は異なる登録理由になる', async () => {
  for (const [mode, reason] of [
    ['limit', 'start-watch-watch-limit'], ['throw', 'start-watch-failed'],
  ] as const) {
    const h = harness(turnOneId);
    await h.auto.setEnabled(target.id, ownerTabId, conversationId, true);
    let startAttempts = 0;
    h.monitor.startWatch = (async () => {
      startAttempts += 1;
      return mode === 'limit' ? { ok: false as const, reason: 'watch-limit' as const }
        : Promise.reject(new Error('private exception text'));
    }) as typeof h.monitor.startWatch;
    const response = await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
      conversationId, `start-${mode}`, 'assistant-start', [threadId]);
    assert.equal(response.registeredCount, 0);
    assert.deepEqual(response.outcomes, [{ reason, count: 1 }]);
    assert.equal(JSON.stringify(response).includes('private exception text'), false);
    assert.deepEqual(registrationSummary(await h.auto.registerCompletedAnswerWithDiagnostics(target.id, 'connection-A', ownerTabId,
      conversationId, `start-${mode}`, 'assistant-start', [threadId])), {
      registeredCount: 0, outcomes: [{ reason: mode === 'throw' ? 'start-watch-failed' : 'completion-already-processed', count: 1 }],
    });
    assert.equal(startAttempts, mode === 'throw' ? 2 : 1);
  }
});

test('診断parserは許可済み理由と件数だけを受け入れ、ID等は拒否する', () => {
  const value = [{ reason: 'already-watching-different-owner', count: 2 }];
  assert.deepEqual(parseRegistrationOutcomes(value), value);
  assert.equal(formatRegistrationOutcomes(parseRegistrationOutcomes(value)!), 'already-watching-different-owner×2');
  assert.equal(registrationOutcomesHaveFailure(parseRegistrationOutcomes(value)!), true);
  assert.equal(registrationOutcomesHaveFailure([{ reason: 'explicit-skip', count: 1 }]), false);
  assert.equal(parseRegistrationOutcomes([{ reason: threadId, count: 1 }]), null);
  assert.equal(parseRegistrationOutcomes([{ reason: 'explicit-skip', count: 0 }]), null);
});
