import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import {
  AUTO_WATCH_JOB_MAX_STORAGE_BYTES,
  AUTO_WATCH_JOB_RETRY_DELAYS_MS,
  AUTO_WATCH_JOB_TOMBSTONE_TTL_MS,
  byteLength,
  CodexBridgeAutoWatchCompletionJobs,
  createAutoWatchCompletionJob,
  readAutoWatchCompletionJobs,
  type AutoWatchCompletionJob,
  type AutoWatchCompletionJobInput,
  type AutoWatchCompletionJobsState,
  type AutoWatchOwnerResolution,
  type AutoWatchJobCandidateResult,
} from '../src/background/thread-monitor-auto-registration-jobs.ts';

const THREAD_A = '01a207cf-52ab-7900-a91d-3288982ab221';
const THREAD_B = '01a207d0-12ab-7c00-a911-3288982ab222';

class MemoryStorage {
  value: unknown;
  failGet = false;
  failSet = false;
  async get(keys: string[]) {
    if (this.failGet) throw new Error('storage unavailable');
    return { [keys[0]!]: this.value };
  }
  async set(items: Record<string, unknown>) {
    if (this.failSet) throw new Error('storage unavailable');
    this.value = items[CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY];
  }
}

class FakeAlarms {
  readonly values = new Map<string, number>();
  create(name: string, info: { when: number }) { this.values.set(name, info.when); }
  async clear(name: string) { return this.values.delete(name); }
}

function input(now: number, threadIds: readonly string[] = [THREAD_A]): AutoWatchCompletionJobInput {
  return {
    targetId: 'target-1', connectionId: 'connection-A', generation: 3, ownerTabId: 4,
    ownerConversationId: 'owner', conversationId: 'owner', turnKey: 'completed-turn',
    assistantMessageId: 'assistant-message', correlationId: 'corr-1', detectedAt: now,
    threadIds, expectedTurns: threadIds.map((threadId, index) => ({ threadId, turnId: `live-turn-${index + 1}` })),
  };
}

function harness(options: Readonly<{
  processCandidate?: (job: AutoWatchCompletionJob, candidate: AutoWatchCompletionJob['candidates'][number],
    allowGenerationRebase: boolean, onGenerationVerified: (generation: number) => void) => Promise<AutoWatchJobCandidateResult>;
  resolveOwnerTab?: (job: AutoWatchCompletionJob) => Promise<AutoWatchOwnerResolution>;
  processEpoch?: string;
  now?: () => number;
  failSet?: boolean;
  storage?: MemoryStorage;
  alarms?: FakeAlarms;
}>) {
  const storage = options.storage ?? new MemoryStorage();
  storage.failSet = Boolean(options.failSet);
  const alarms = options.alarms ?? new FakeAlarms();
  let tail = Promise.resolve();
  const withStorage = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation, operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  const manager = new CodexBridgeAutoWatchCompletionJobs({
    storage, alarms, withStorage,
    async withTarget(_job, operation) { return operation(); },
    async resolveOwnerTab(job) { return options.resolveOwnerTab ? options.resolveOwnerTab(job) : job.ownerTabId; },
    async processCandidate(job, candidate, _ownerTabId, allowGenerationRebase, onGenerationVerified) {
      return options.processCandidate?.(job, candidate, allowGenerationRebase, onGenerationVerified)
        ?? { status: 'done', reason: 'registered', registeredCount: 1 };
    },
    ...(options.processEpoch === undefined ? {} : { processEpoch: options.processEpoch }),
    ...(options.now ? { now: options.now } : {}), setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => {},
  });
  return { manager, storage, alarms };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function stateOf(storage: MemoryStorage): Promise<AutoWatchCompletionJobsState> {
  const state = readAutoWatchCompletionJobs(storage.value);
  assert.ok(state);
  return state;
}

test('initial job write must succeed before acceptance and failure is reported distinctly', async () => {
  const h = harness({ failSet: true });
  const accepted = await h.manager.accept(input(Date.now()));
  assert.equal(accepted.accepted, false);
  assert.equal(accepted.outcomes[0]?.reason, 'completion-job-storage-error');
  assert.equal(h.alarms.values.size, 0);
  const restored = readAutoWatchCompletionJobs(undefined);
  assert.deepEqual(restored, { version: 1, jobs: [], tombstones: [] });
});

test('completion event outside the ten-minute window is reported expired, not invalid', async () => {
  const now = Date.now();
  const h = harness({ now: () => now });
  const expired = await h.manager.accept(input(now - CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS));
  assert.equal(expired.accepted, false);
  assert.equal(expired.outcomes[0]?.reason, 'completion-job-expired');
  assert.equal(expired.jobStatus, 'expired');
  assert.equal((await stateOf(h.storage)).jobs.length, 0);
});

test('storage上限では古い完了tombstoneを先に削除して新しいjobを受理する', async () => {
  const now = Date.now();
  const h = harness({ now: () => now });
  h.storage.value = { version: 1, jobs: [], tombstones: Array.from({ length: 256 }, (_, index) => ({
    dedupeKey: `${index}-${'x'.repeat(4_000)}`, expiresAt: now + AUTO_WATCH_JOB_TOMBSTONE_TTL_MS + index,
    status: 'complete', registeredCount: 1, outcomes: [{ reason: 'registered', count: 1 }], lastFailure: null,
    correlationId: `tombstone-${index}`, attempt: 1, lastStage: 'watch-start', lastStageElapsedMs: 1,
  })) };
  assert.ok(byteLength(h.storage.value) > AUTO_WATCH_JOB_MAX_STORAGE_BYTES);
  const result = await h.manager.accept(input(now));
  assert.equal(result.accepted, true);
  const state = await stateOf(h.storage);
  assert.ok(state.tombstones.length < 256);
  assert.ok(byteLength(h.storage.value) <= AUTO_WATCH_JOB_MAX_STORAGE_BYTES);
});

test('storage read outage retains a recovery alarm and worker restore resumes the fixed job', async () => {
  let now = 40_000;
  const first = harness({ now: () => now, processCandidate: async () => await new Promise<AutoWatchJobCandidateResult>(() => {}) });
  await first.manager.accept(input(now));
  await settle();
  assert.equal((await stateOf(first.storage)).jobs[0]?.status, 'running');

  first.storage.failGet = true;
  const restored = harness({ now: () => now, storage: first.storage, alarms: first.alarms });
  await restored.manager.onAlarm();
  assert.equal(first.alarms.values.get(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM), now + 5_000);
  first.storage.failGet = false;
  now += 5_000;
  await restored.manager.onAlarm();
  await settle();
  const state = await stateOf(first.storage);
  assert.equal(state.jobs.length, 0);
  assert.equal(state.tombstones[0]?.registeredCount, 1);
});

test('owner lease storage outage and recovering state retry before resolving the owner tab', async () => {
  let now = 45_000;
  let ownerChecks = 0;
  let candidateCalls = 0;
  const h = harness({ now: () => now, resolveOwnerTab: async (job) => {
    ownerChecks += 1;
    if (ownerChecks === 1) return { retryReason: 'storage-error' };
    if (ownerChecks === 2) return { retryReason: 'owner-recovering' };
    return job.ownerTabId;
  }, processCandidate: async () => {
    candidateCalls += 1;
    return { status: 'done', reason: 'registered', registeredCount: 1 };
  } });
  await h.manager.accept(input(now));
  await settle();
  let job = (await stateOf(h.storage)).jobs[0]!;
  assert.equal(job.status, 'retry_wait');
  assert.equal(job.lastFailure, 'storage-error');
  assert.equal(candidateCalls, 0);

  now = job.nextRetryAt!;
  await h.manager.onAlarm();
  await settle();
  job = (await stateOf(h.storage)).jobs[0]!;
  assert.equal(job.status, 'retry_wait');
  assert.equal(job.lastFailure, 'owner-recovering');
  assert.equal(candidateCalls, 0);

  now = job.nextRetryAt!;
  await h.manager.onAlarm();
  await settle();
  const final = await stateOf(h.storage);
  assert.equal(final.jobs.length, 0);
  assert.equal(final.tombstones[0]?.registeredCount, 1);
  assert.equal(ownerChecks, 3);
  assert.equal(candidateCalls, 1);
});

test('duplicate delivery returns the persisted running job and only one worker processes it', async () => {
  let release!: (value: AutoWatchJobCandidateResult) => void;
  let processCount = 0;
  const h = harness({ processCandidate: async () => {
    processCount += 1;
    return await new Promise((resolve) => { release = resolve; });
  } });
  const accepted = await h.manager.accept(input(Date.now()));
  assert.equal(accepted.accepted, true);
  await settle();
  const duplicate = await h.manager.accept(input(Date.now()));
  assert.equal(duplicate.accepted, true);
  assert.equal(duplicate.jobStatus, 'running');
  assert.equal(processCount, 1);
  release({ status: 'done', reason: 'registered', registeredCount: 1 });
  await settle();
  const state = await stateOf(h.storage);
  assert.equal(state.jobs.length, 0);
  assert.equal(state.tombstones[0]?.registeredCount, 1);
});

test('retry delays follow 5/10/20/30/60/60 seconds then complete with one fixed candidate', async () => {
  let now = 50_000;
  let calls = 0;
  const h = harness({ now: () => now, processCandidate: async () => {
    calls += 1;
    return calls <= AUTO_WATCH_JOB_RETRY_DELAYS_MS.length + 1
      ? { status: 'retry', reason: 'bridge-read-failed', registeredCount: 0, lastFailure: 'timeout' }
      : { status: 'done', reason: 'registered', registeredCount: 1 };
  } });
  await h.manager.accept(input(now));
  await settle();
  const observedDelays: number[] = [];
  for (const delay of [...AUTO_WATCH_JOB_RETRY_DELAYS_MS, 60_000] as const) {
    const state = await stateOf(h.storage);
    const job = state.jobs[0]!;
    assert.equal(job.nextRetryAt! - now, delay);
    observedDelays.push(job.nextRetryAt! - now);
    assert.equal(job.candidates[0]?.threadId, THREAD_A);
    assert.equal(job.candidates[0]?.turnId, 'live-turn-1');
    now = job.nextRetryAt!;
    await h.manager.onAlarm();
    await settle();
    assert.equal(calls, observedDelays.length + 1);
    if (calls === AUTO_WATCH_JOB_RETRY_DELAYS_MS.length + 2) break;
  }
  assert.deepEqual(observedDelays, [...AUTO_WATCH_JOB_RETRY_DELAYS_MS, 60_000]);
  const state = await stateOf(h.storage);
  assert.equal(state.jobs.length, 0);
  assert.equal(state.tombstones[0]?.status, 'complete');
  assert.equal(state.tombstones[0]?.registeredCount, 1);
  assert.equal(state.tombstones[0]?.expiresAt, now + AUTO_WATCH_JOB_TOMBSTONE_TTL_MS);
});

test('partial success persists per-candidate outcome and retry does not revisit completed turns', async () => {
  let now = 70_000;
  const calls: string[] = [];
  const h = harness({ now: () => now, processCandidate: async (_job, candidate) => {
    calls.push(candidate.threadId);
    return candidate.threadId === THREAD_A || calls.filter((id) => id === THREAD_B).length > 1
      ? { status: 'done', reason: 'registered', registeredCount: 1 }
      : { status: 'retry', reason: 'bridge-read-failed', registeredCount: 0, lastFailure: 'disconnected' };
  } });
  await h.manager.accept(input(now, [THREAD_A, THREAD_B]));
  await settle();
  let state = await stateOf(h.storage);
  assert.deepEqual(state.jobs[0]?.candidates.map(({ state: status }) => status), ['done', 'pending']);
  now = state.jobs[0]!.nextRetryAt!;
  await h.manager.onAlarm();
  await settle();
  state = await stateOf(h.storage);
  assert.equal(state.jobs.length, 0);
  assert.deepEqual(calls, [THREAD_A, THREAD_B, THREAD_B]);
  assert.equal(state.tombstones[0]?.registeredCount, 2);
});

test('worker restore resets an in-flight marker and same-owner watch is recovered idempotently', async () => {
  let now = 90_000;
  let abandoned!: () => void;
  const first = harness({ now: () => now, processCandidate: async () => {
    await new Promise<void>((resolve) => { abandoned = resolve; });
    return { status: 'done', reason: 'registered', registeredCount: 1 };
  } });
  await first.manager.accept(input(now));
  await settle();
  let state = await stateOf(first.storage);
  assert.equal(state.jobs[0]?.candidates[0]?.state, 'running');

  const second = harness({ now: () => now, processCandidate: async (_job, candidate) => {
    assert.equal(candidate.recoveredAttempt, true);
    return { status: 'done', reason: 'already-watching-same-owner', registeredCount: 0 };
  } });
  second.storage.value = first.storage.value;
  await second.manager.restore();
  state = await stateOf(second.storage);
  assert.equal(state.jobs.length, 0);
  assert.equal(state.tombstones[0]?.registeredCount, 1);
  assert.equal(state.tombstones[0]?.outcomes[0]?.reason, 'registered');
  assert.equal(state.tombstones[0]?.status, 'complete');
  now += 1;
  await second.manager.onAlarm();
  void abandoned;
});

test('prior worker epoch safely rebases generation for restored pending and running jobs', async () => {
  for (const priorStatus of ['pending', 'running'] as const) {
    let now = priorStatus === 'pending' ? 95_000 : 96_000;
    const storage = new MemoryStorage();
    const priorJob = createAutoWatchCompletionJob(input(now, [THREAD_A, THREAD_B]), now, 'worker-old');
    assert.ok(priorJob);
    storage.value = { version: 1, jobs: [{ ...priorJob, status: priorStatus,
      candidates: priorJob.candidates.map((candidate, index) => index === 0 && priorStatus === 'running'
        ? { ...candidate, state: 'running' as const } : candidate) }], tombstones: [] };
    const calls: Array<Readonly<{ threadId: string; generation: number; allowRebase: boolean }>> = [];
    const h = harness({ now: () => now, storage, processEpoch: 'worker-new', processCandidate: async (job, candidate, allowRebase) => {
      calls.push({ threadId: candidate.threadId, generation: job.generation, allowRebase });
      if (candidate.threadId === THREAD_A && calls.filter((call) => call.threadId === THREAD_A).length === 1) {
        return { status: 'retry', reason: 'bridge-read-failed', registeredCount: 0,
          lastFailure: 'timeout', verifiedGeneration: 1 };
      }
      return { status: 'done', reason: 'registered', registeredCount: 1 };
    } });
    await h.manager.restore();
    let state = await stateOf(storage);
    assert.equal(state.jobs[0]?.status, 'retry_wait');
    assert.equal(state.jobs[0]?.generation, 1);
    assert.equal(state.jobs[0]?.processEpoch, 'worker-new');
    assert.deepEqual(calls, [
      { threadId: THREAD_A, generation: 3, allowRebase: true },
      { threadId: THREAD_B, generation: 1, allowRebase: false },
    ]);

    now = state.jobs[0]!.nextRetryAt!;
    await h.manager.onAlarm();
    state = await stateOf(storage);
    assert.equal(state.jobs.length, 0);
    assert.equal(state.tombstones[0]?.status, 'complete');
    assert.deepEqual(calls[2], { threadId: THREAD_A, generation: 1, allowRebase: false });
  }
});

test('保存失敗後は期限内のbackoff alarmでrunningジョブを再実行する', async () => {
  let now = 100_000;
  let processCount = 0;
  let releaseFirst!: (value: AutoWatchJobCandidateResult) => void;
  const h = harness({ now: () => now, processCandidate: async () => {
    processCount += 1;
    if (processCount === 1) return await new Promise((resolve) => { releaseFirst = resolve; });
    return { status: 'done', reason: 'already-watching-same-owner', registeredCount: 0 };
  } });
  await h.manager.accept(input(now));
  await settle();
  h.storage.failSet = true;
  releaseFirst({ status: 'done', reason: 'registered', registeredCount: 1 });
  await settle();
  assert.equal((await stateOf(h.storage)).jobs[0]?.status, 'running');
  assert.equal(h.alarms.values.get(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM), now + 5_000);
  h.storage.failSet = false;
  now += 5_000;
  await h.manager.onAlarm();
  await settle();
  const final = await stateOf(h.storage);
  assert.equal(processCount, 2);
  assert.equal(final.jobs.length, 0);
  assert.equal(final.tombstones[0]?.registeredCount, 1);
});

test('generation verification is kept in memory when its first job write fails, so same-worker retries stay strict', async () => {
  let now = 105_000;
  const storage = new MemoryStorage();
  const priorJob = createAutoWatchCompletionJob(input(now), now, 'worker-old');
  assert.ok(priorJob);
  storage.value = { version: 1, jobs: [{ ...priorJob, status: 'running',
    candidates: priorJob.candidates.map((candidate) => ({ ...candidate, state: 'running' as const })) }], tombstones: [] };
  const observed: Array<Readonly<{ generation: number; allowRebase: boolean }>> = [];
  const h = harness({ now: () => now, storage, processEpoch: 'worker-new', processCandidate: async (job, _candidate, allowRebase, verified) => {
    observed.push({ generation: job.generation, allowRebase });
    if (observed.length === 1) {
      verified(1);
      storage.failSet = true;
      return { status: 'retry', reason: 'bridge-read-failed', registeredCount: 0,
        lastFailure: 'timeout', verifiedGeneration: 1 };
    }
    return { status: 'done', reason: 'registered', registeredCount: 1 };
  } });
  await h.manager.restore();
  assert.deepEqual(observed, [{ generation: 3, allowRebase: true }]);
  assert.equal((await stateOf(storage)).jobs[0]?.status, 'running');
  const retryAt = h.alarms.values.get(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM);
  assert.equal(retryAt, now + AUTO_WATCH_JOB_RETRY_DELAYS_MS[0]);

  storage.failSet = false;
  now = retryAt!;
  await h.manager.onAlarm();
  assert.deepEqual(observed, [
    { generation: 3, allowRebase: true },
    { generation: 1, allowRebase: false },
  ]);
  assert.equal((await stateOf(storage)).tombstones[0]?.status, 'complete');
});

test('exact-turn cancellation tombstones the job and prevents its next alarm retry', async () => {
  let now = 110_000;
  let calls = 0;
  const h = harness({ now: () => now, processCandidate: async () => {
    calls += 1;
    return { status: 'retry', reason: 'bridge-read-failed', registeredCount: 0, lastFailure: 'timeout' };
  } });
  await h.manager.accept(input(now));
  await settle();
  const job = (await stateOf(h.storage)).jobs[0]!;
  await h.manager.cancel('target-1', 'connection-A', 'owner', { threadId: THREAD_A, turnId: 'live-turn-1' });
  const status = await h.manager.status({ targetId: 'target-1', connectionId: 'connection-A',
    ownerConversationId: 'owner', turnKey: 'completed-turn', assistantMessageId: 'assistant-message' });
  assert.equal(status?.jobStatus, 'cancelled');
  now = job.expiresAt;
  await h.manager.onAlarm();
  await settle();
  assert.equal(calls, 1);
  assert.equal((await h.manager.status({ targetId: 'target-1', connectionId: 'connection-A',
    ownerConversationId: 'owner', turnKey: 'completed-turn', assistantMessageId: 'assistant-message' }))?.jobStatus, 'cancelled');
});

test('TTL expiry is measured from the original completion event and never extends on retry', async () => {
  let now = 130_000;
  const h = harness({ now: () => now, processCandidate: async () => ({
    status: 'retry', reason: 'bridge-read-failed', registeredCount: 0, lastFailure: 'unknown-error',
  }) });
  await h.manager.accept(input(now));
  await settle();
  const job = (await stateOf(h.storage)).jobs[0]!;
  assert.equal(job.expiresAt, job.detectedAt + CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS);
  now = job.expiresAt;
  await h.manager.onAlarm();
  const status = await h.manager.status({ targetId: 'target-1', connectionId: 'connection-A',
    ownerConversationId: 'owner', turnKey: 'completed-turn', assistantMessageId: 'assistant-message' });
  assert.equal(status?.jobStatus, 'expired');
  assert.equal(status?.lastFailure, 'completion-job-expired');
});
