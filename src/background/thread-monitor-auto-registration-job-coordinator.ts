import {
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS,
  type CodexBridgeAutoWatchExpectedTurn,
  type CodexBridgeAutoWatchRegistrationReason,
  type CodexBridgeAutoWatchRegistrationResult,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import {
  AUTO_WATCH_JOB_MAX_STORAGE_BYTES,
  AUTO_WATCH_JOB_MAX_PENDING,
  AUTO_WATCH_JOB_RETRY_DELAYS_MS,
  byteLength,
  completionDedupeKey,
  createAutoWatchCompletionJob,
  readAutoWatchCompletionJobs,
  resultFor,
  sortedTombstones,
  tombstoneFrom,
  type AutoWatchCompletionJob,
  type AutoWatchCompletionJobDependencies,
  type AutoWatchCompletionJobInput,
  type AutoWatchCompletionJobsState,
  type AutoWatchJobCandidate,
  type AutoWatchJobCandidateResult,
} from './thread-monitor-auto-registration-job-state.ts';
export class CodexBridgeAutoWatchCompletionJobs {
  private readonly dependencies: AutoWatchCompletionJobDependencies;
  private readonly now: () => number;
  private readonly processEpoch: string;
  private readonly setTimer: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly flights = new Set<string>();
  private readonly rebasedGenerations = new Map<string, number>();
  private readonly storageRetries = new Map<string, Readonly<{ expiresAt: number; attempt: number; nextRetryAt: number }>>();
  private storageRecoveryDeadline: number | null = null;
  private storageRecoveryAttempt = 0;
  private restored = false;

  constructor(dependencies: AutoWatchCompletionJobDependencies) {
    this.dependencies = dependencies; this.now = dependencies.now ?? Date.now;
    this.processEpoch = dependencies.processEpoch ?? globalThis.crypto.randomUUID();
    this.setTimer = dependencies.setTimer ?? setTimeout; this.clearTimer = dependencies.clearTimer ?? clearTimeout;
  }

  async accept(input: AutoWatchCompletionJobInput): Promise<CodexBridgeAutoWatchRegistrationResult> {
    const now = this.now();
    const job = createAutoWatchCompletionJob(input, now, this.processEpoch);
    if (!job) {
      const expired = Number.isSafeInteger(input.detectedAt)
        && now >= input.detectedAt + CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS;
      return { registeredCount: 0, outcomes: [{ reason: expired ? 'completion-job-expired' : 'invalid-request', count: 1 }],
        accepted: false, ...(expired ? { jobStatus: 'expired' as const, lastFailure: 'completion-job-expired' } : {}) };
    }
    const saved = await this.dependencies.withStorage(async () => {
      try {
        const stored = await this.dependencies.storage.get([CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
        const state = readAutoWatchCompletionJobs(stored[CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
        if (!state) return { error: 'storage' as const };
        const existing = state.jobs.find((item) => item.dedupeKey === job.dedupeKey);
        if (existing) return { result: resultFor(existing, true) };
        const tombstone = state.tombstones.find((item) => item.dedupeKey === job.dedupeKey);
        if (tombstone) return { result: resultFor(tombstone, true) };
        const jobs = state.jobs.filter((item) => item.expiresAt > now);
        if (jobs.length >= AUTO_WATCH_JOB_MAX_PENDING) return { error: 'capacity' as const };
        const next = this.fitState({ version: 1 as const, jobs: [...jobs, job], tombstones: sortedTombstones(state.tombstones, now) });
        if (byteLength(next) > AUTO_WATCH_JOB_MAX_STORAGE_BYTES) return { error: 'capacity' as const };
        await this.dependencies.storage.set({ [CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]: next });
        return { result: resultFor(job, true) };
      } catch { return { error: 'storage' as const }; }
    }).catch(() => ({ error: 'storage' as const }));
    if (!saved || 'error' in saved) return { registeredCount: 0,
      outcomes: [{ reason: saved?.error === 'capacity' ? 'completion-job-capacity' : 'completion-job-storage-error', count: 1 }],
      accepted: false, lastFailure: 'storage-error' };
    const acceptedResult = saved.result;
    void this.runDue().catch(() => {});
    return acceptedResult;
  }

  async status(input: Pick<AutoWatchCompletionJobInput,
    'targetId' | 'connectionId' | 'ownerConversationId' | 'turnKey' | 'assistantMessageId'>): Promise<CodexBridgeAutoWatchRegistrationResult | null> {
    const key = completionDedupeKey(input);
    const state = await this.read();
    if (!state) return null;
    const job = state.jobs.find((candidate) => candidate.dedupeKey === key);
    if (job) return resultFor(job, true);
    const tombstone = state.tombstones.find((candidate) => candidate.dedupeKey === key);
    return tombstone ? resultFor(tombstone, true) : null;
  }

  async cancel(targetId: string, connectionId: string, ownerConversationId: string,
    candidate?: Pick<CodexBridgeAutoWatchExpectedTurn, 'threadId' | 'turnId'>, reason: 'explicit-skip' | 'auto-watch-disabled' = 'explicit-skip'): Promise<boolean> {
    const now = this.now();
    const cancelledKeys: string[] = [];
    const saved = await this.mutate((state) => {
      const jobs: AutoWatchCompletionJob[] = [];
      const tombstones = sortedTombstones(state.tombstones, now);
      for (const job of state.jobs) {
        if (job.targetId !== targetId || job.connectionId !== connectionId || job.ownerConversationId !== ownerConversationId) {
          jobs.push(job); continue;
        }
        cancelledKeys.push(job.dedupeKey);
        const updatedCandidates = job.candidates.map((item) => candidate && (item.threadId !== candidate.threadId || item.turnId !== candidate.turnId)
          ? item : item.state === 'done' ? item : { ...item, state: 'done' as const, reason, registeredCount: 0 as const });
        const allDone = updatedCandidates.every((item) => item.state === 'done');
        const updated = { ...job, candidates: updatedCandidates, status: allDone ? 'cancelled' as const : 'pending' as const,
          nextRetryAt: allDone ? null : now, lastFailure: null };
        if (allDone) tombstones.push(tombstoneFrom(updated, 'cancelled', now));
        else jobs.push(updated);
      }
      return { state: { version: 1 as const, jobs, tombstones: sortedTombstones(tombstones, now) }, value: true };
    });
    if (saved === true) for (const key of cancelledKeys) this.rebasedGenerations.delete(key);
    void this.schedule().catch(() => {});
    return saved === true;
  }

  async restore(): Promise<void> {
    if (this.restored) { await this.schedule(); return; }
    const now = this.now();
    const restored = await this.mutate((state) => {
      const jobs: AutoWatchCompletionJob[] = [];
      const tombstones = sortedTombstones(state.tombstones, now);
      for (const prior of state.jobs) {
        let job = prior.status === 'running' ? { ...prior, status: 'pending' as const,
          nextRetryAt: now, candidates: prior.candidates.map((candidate) => candidate.state === 'running'
            ? { ...candidate, state: 'pending' as const, recoveredAttempt: true } : candidate) } : prior;
        if (job.expiresAt <= now) {
          job = { ...job, status: 'expired', lastFailure: 'completion-job-expired', nextRetryAt: null,
            candidates: job.candidates.map((candidate) => candidate.state === 'done' ? candidate
              : { ...candidate, state: 'done' as const, reason: 'completion-job-expired', registeredCount: 0 }) };
          tombstones.push(tombstoneFrom(job, 'expired', now));
        } else jobs.push(job);
      }
      return { state: { version: 1 as const, jobs, tombstones: sortedTombstones(tombstones, now) }, value: true };
    });
    if (restored !== true) { await this.scheduleStorageRecovery(); return; }
    this.restored = true;
    this.storageRecoveryDeadline = null; this.storageRecoveryAttempt = 0;
    await this.schedule();
    await this.runDue();
  }

  async onAlarm(): Promise<void> {
    if (!this.restored) { await this.restore(); return; }
    await this.runDue();
  }

  async close(): Promise<void> {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    await this.dependencies.alarms.clear(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM).catch(() => false);
  }

  private async runDue(): Promise<void> {
    const state = await this.read();
    if (!state) { await this.scheduleStorageRecovery(); return; }
    const now = this.now();
    for (const job of state.jobs) {
      if (job.expiresAt <= now) { await this.finishJob(job.dedupeKey, 'expired', 'completion-job-expired'); continue; }
      const storageRetry = this.storageRetries.get(job.dedupeKey);
      if (job.status === 'running' && (!storageRetry || storageRetry.nextRetryAt > now)) continue;
      if (job.status === 'cancelled' || job.status === 'complete') continue;
      if (job.nextRetryAt !== null && job.nextRetryAt > now) continue;
      if (this.flights.has(job.dedupeKey)) continue;
      this.flights.add(job.dedupeKey);
      const queueStartedAt = this.now();
      try { await this.dependencies.withTarget(job, async () => {
        await this.recordStage(job.dedupeKey, 'queue-wait', this.now() - queueStartedAt);
        await this.runJob(job.dedupeKey);
      }); }
      catch { await this.retryJob(job.dedupeKey, 'storage-error'); }
      finally {
        this.flights.delete(job.dedupeKey);
        const after = await this.read();
        if (!after) this.deferStorageRetry(job.dedupeKey, job.expiresAt);
        else {
          if (!after.jobs.some((item) => item.dedupeKey === job.dedupeKey)) this.rebasedGenerations.delete(job.dedupeKey);
          if (after.jobs.some((item) => item.dedupeKey === job.dedupeKey && item.status === 'running')) {
            this.deferStorageRetry(job.dedupeKey, job.expiresAt);
          } else this.storageRetries.delete(job.dedupeKey);
        }
      }
    }
    await this.schedule();
  }

  private async runJob(key: string): Promise<void> {
    const now = this.now();
    const started = await this.mutate((state) => {
      const job = state.jobs.find((item) => item.dedupeKey === key);
      if (!job || job.status === 'cancelled' || job.status === 'complete' || job.expiresAt <= now) return { state, value: null };
      const next = { ...job, status: 'running' as const, attempt: job.attempt + 1, nextRetryAt: null };
      return { state: { ...state, jobs: state.jobs.map((item) => item.dedupeKey === key ? next : item) }, value: next };
    });
    if (!started) return;
    const ownerCheckStartedAt = this.now();
    const ownerResolution = await this.dependencies.resolveOwnerTab(started);
    await this.recordStage(key, 'owner-recheck', this.now() - ownerCheckStartedAt);
    if (ownerResolution && typeof ownerResolution === 'object') {
      await this.retryJob(key, ownerResolution.retryReason);
      return;
    }
    const ownerTabId = ownerResolution;
    if (ownerTabId === null) {
      await this.finishAll(key, 'owner-tab-unavailable', 'owner-tab-unavailable');
      return;
    }
    for (const originalCandidate of started.candidates) {
      const latest = await this.findJob(key);
      if (!latest || latest.status === 'cancelled') return;
      const candidate = latest.candidates.find((item) => item.threadId === originalCandidate.threadId);
      if (!candidate || candidate.state === 'done') continue;
      const rebasedGeneration = this.rebasedGenerations.get(key);
      const candidateJob = rebasedGeneration === undefined ? latest : { ...latest, generation: rebasedGeneration,
        processEpoch: this.processEpoch };
      const allowGenerationRebase = candidateJob.processEpoch !== this.processEpoch;
      const marked = await this.setCandidateState(key, candidate.threadId, 'running');
      if (!marked) { await this.retryJob(key, 'storage-error'); return; }
      let outcome: AutoWatchJobCandidateResult;
      try { outcome = await this.dependencies.processCandidate(candidateJob, candidate, ownerTabId, allowGenerationRebase,
        (generation) => this.rebasedGenerations.set(key, generation)); }
      catch { outcome = { status: 'retry', reason: 'bridge-read-failed', registeredCount: 0,
        lastFailure: 'unknown-error', stage: 'running-snapshot', elapsedMs: 0 }; }
      if ((candidate.recoveredAttempt || candidate.state === 'running')
        && outcome.reason === 'already-watching-same-owner' && outcome.status === 'done') {
        outcome = { ...outcome, reason: 'registered', registeredCount: 1 };
      }
      if (outcome.reason === 'completion-job-expired') {
        await this.finishJob(key, 'expired', 'completion-job-expired');
        return;
      }
      if (Number.isSafeInteger(outcome.verifiedGeneration) && outcome.verifiedGeneration! >= 0) {
        this.rebasedGenerations.set(key, outcome.verifiedGeneration!);
      }
      if (outcome.status === 'done') {
        const saved = await this.completeCandidate(key, candidate.threadId, outcome);
        if (!saved) { await this.retryJob(key, 'storage-error'); return; }
      } else {
        const saved = await this.resetCandidate(key, candidate.threadId, outcome);
        if (!saved) { await this.retryJob(key, 'storage-error'); return; }
      }
      const fresh = await this.findJob(key);
      if (!fresh || fresh.status === 'cancelled') return;
    }
    const finished = await this.findJob(key);
    if (!finished) return;
    if (finished.candidates.every((candidate) => candidate.state === 'done')) {
      await this.finishJob(key, 'complete', null);
    } else {
      const delay = AUTO_WATCH_JOB_RETRY_DELAYS_MS[Math.min(finished.attempt - 1, AUTO_WATCH_JOB_RETRY_DELAYS_MS.length - 1)]!;
      if (this.now() + delay >= finished.expiresAt) await this.finishJob(key, 'expired', 'completion-job-expired');
      else await this.retryJob(key, finished.lastFailure ?? 'unknown-error', this.now() + delay);
    }
  }

  private async finishAll(key: string, reason: CodexBridgeAutoWatchRegistrationReason, failure: string): Promise<void> {
    const saved = await this.mutate((state) => {
      const job = state.jobs.find((item) => item.dedupeKey === key);
      if (!job) return state;
      const next = { ...job, status: 'cancelled' as const, nextRetryAt: null, lastFailure: failure,
        candidates: job.candidates.map((candidate) => candidate.state === 'done' ? candidate
          : { ...candidate, state: 'done' as const, reason, registeredCount: 0 as const }) };
      return { ...state, jobs: state.jobs.filter((item) => item.dedupeKey !== key),
        tombstones: sortedTombstones([...state.tombstones, tombstoneFrom(next, 'cancelled', this.now())], this.now()) };
    });
    if (saved !== null) this.rebasedGenerations.delete(key);
  }

  private async finishJob(key: string, status: 'complete' | 'expired', failure: string | null): Promise<void> {
    const now = this.now();
    const saved = await this.mutate((state) => {
      const job = state.jobs.find((item) => item.dedupeKey === key);
      if (!job) return state;
      const next = { ...job, status, nextRetryAt: null, lastFailure: failure,
        candidates: status === 'expired' ? job.candidates.map((candidate) => candidate.state === 'done' ? candidate
          : { ...candidate, state: 'done' as const, reason: 'completion-job-expired' as const, registeredCount: 0 as const }) : job.candidates };
      return { version: 1 as const, jobs: state.jobs.filter((item) => item.dedupeKey !== key),
        tombstones: sortedTombstones([...state.tombstones, tombstoneFrom(next, status, now)], now) };
    });
    if (saved !== null) this.rebasedGenerations.delete(key);
  }

  private async completeCandidate(key: string, threadId: string, result: AutoWatchJobCandidateResult): Promise<boolean> {
    return this.updateJob(key, (job) => ({ ...job,
      ...(Number.isSafeInteger(result.verifiedGeneration) && result.verifiedGeneration! >= 0
        ? { generation: result.verifiedGeneration!, processEpoch: this.processEpoch } : {}),
      lastStage: result.stage ?? job.lastStage,
      lastStageElapsedMs: this.boundedElapsed(result.elapsedMs, job.lastStageElapsedMs), candidates: job.candidates.map((candidate) => candidate.threadId === threadId
      ? { ...candidate, state: 'done', reason: result.reason, registeredCount: result.registeredCount } : candidate) }));
  }

  private async setCandidateState(key: string, threadId: string, stateValue: AutoWatchJobCandidate['state']): Promise<boolean> {
    return this.updateJob(key, (job) => ({ ...job, candidates: job.candidates.map((candidate) => candidate.threadId === threadId
      ? { ...candidate, state: stateValue } : candidate) }));
  }

  private async resetCandidate(key: string, threadId: string, result: AutoWatchJobCandidateResult): Promise<boolean> {
    return this.updateJob(key, (job) => ({ ...job,
      ...(Number.isSafeInteger(result.verifiedGeneration) && result.verifiedGeneration! >= 0
        ? { generation: result.verifiedGeneration!, processEpoch: this.processEpoch } : {}),
      lastFailure: result.lastFailure ?? result.reason,
      lastStage: result.stage ?? job.lastStage, lastStageElapsedMs: this.boundedElapsed(result.elapsedMs, job.lastStageElapsedMs),
      candidates: job.candidates.map((candidate) => candidate.threadId === threadId
      ? { ...candidate, state: 'pending', reason: null, registeredCount: 0 } : candidate) }));
  }

  private async retryJob(key: string, failure: string, nextRetryAt?: number): Promise<void> {
    const now = this.now();
    await this.mutate((state) => {
      const job = state.jobs.find((item) => item.dedupeKey === key);
      if (!job) return state;
      const delay = AUTO_WATCH_JOB_RETRY_DELAYS_MS[Math.min(Math.max(0, job.attempt - 1), AUTO_WATCH_JOB_RETRY_DELAYS_MS.length - 1)]!;
      const retryAt = nextRetryAt ?? now + delay;
      if (retryAt >= job.expiresAt) {
        const expired = { ...job, status: 'expired' as const, lastFailure: 'completion-job-expired', nextRetryAt: null,
          candidates: job.candidates.map((candidate) => candidate.state === 'done' ? candidate
            : { ...candidate, state: 'done' as const, reason: 'completion-job-expired' as const, registeredCount: 0 as const }) };
        return { version: 1 as const, jobs: state.jobs.filter((item) => item.dedupeKey !== key),
          tombstones: sortedTombstones([...state.tombstones, tombstoneFrom(expired, 'expired', now)], now) };
      }
      return { version: 1 as const, jobs: state.jobs.map((item) => item.dedupeKey !== key ? item : {
        ...job, status: 'retry_wait' as const, lastFailure: failure, nextRetryAt: retryAt,
        candidates: job.candidates.map((candidate) => candidate.state === 'running'
          ? { ...candidate, state: 'pending' as const, recoveredAttempt: true } : candidate),
      }), tombstones: state.tombstones };
    });
  }

  private async recordStage(key: string, stage: AutoWatchCompletionJob['lastStage'], elapsedMs: number): Promise<void> {
    await this.updateJob(key, (job) => ({ ...job, lastStage: stage, lastStageElapsedMs: this.boundedElapsed(elapsedMs, 0) }));
  }

  private boundedElapsed(value: number | undefined, fallback: number): number {
    return value === undefined || !Number.isSafeInteger(value) || value < 0 ? fallback
      : Math.min(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS, value);
  }

  private fitState(state: AutoWatchCompletionJobsState): AutoWatchCompletionJobsState {
    const now = this.now();
    const sorted = sortedTombstones(state.tombstones, now);
    let next = sorted.length === state.tombstones.length && sorted.every((item, index) => item === state.tombstones[index])
      ? state : { ...state, tombstones: sorted };
    if (byteLength(next) <= AUTO_WATCH_JOB_MAX_STORAGE_BYTES) return next;
    const tombstones = [...next.tombstones];
    while (tombstones.length && byteLength(next) > AUTO_WATCH_JOB_MAX_STORAGE_BYTES) {
      tombstones.pop();
      next = { ...next, tombstones };
    }
    return next;
  }

  private async updateJob(key: string, update: (job: AutoWatchCompletionJob) => AutoWatchCompletionJob): Promise<boolean> {
    const result = await this.mutate((state) => {
      const job = state.jobs.find((item) => item.dedupeKey === key);
      if (!job) return { state, value: false };
      const nextJob = update(job);
      const next = { ...state, jobs: state.jobs.map((item) => item.dedupeKey === key ? nextJob : item) };
      return { state: next, value: true };
    });
    return result === true;
  }

  private async findJob(key: string): Promise<AutoWatchCompletionJob | null> {
    const state = await this.read();
    return state?.jobs.find((job) => job.dedupeKey === key) ?? null;
  }

  private async read(): Promise<AutoWatchCompletionJobsState | null> {
    try {
      const state = await this.dependencies.withStorage(async () => {
        try {
          const stored = await this.dependencies.storage.get([CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
          return readAutoWatchCompletionJobs(stored[CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
        } catch { return null; }
      });
      if (state) { this.storageRecoveryDeadline = null; this.storageRecoveryAttempt = 0; }
      return state;
    } catch { return null; }
  }

  private async mutate<T>(operation: (state: AutoWatchCompletionJobsState) => AutoWatchCompletionJobsState
    | { state: AutoWatchCompletionJobsState; value: T }): Promise<T | null> {
    return this.dependencies.withStorage(async () => {
      try {
        const stored = await this.dependencies.storage.get([CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
        const state = readAutoWatchCompletionJobs(stored[CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]);
        if (!state) return null;
        const changed = operation(state);
        const rawNext = 'state' in changed && 'value' in changed ? changed.state : changed as AutoWatchCompletionJobsState;
        const next = this.fitState(rawNext);
        const value = 'state' in changed && 'value' in changed ? changed.value : undefined as T;
        if (next !== state) {
          if (byteLength(next) > AUTO_WATCH_JOB_MAX_STORAGE_BYTES) return null;
          await this.dependencies.storage.set({ [CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]: next });
        }
        return value;
      } catch { return null; }
    });
  }

  private async schedule(): Promise<void> {
    const state = await this.read();
    if (!state) { await this.scheduleStorageRecovery(); return; }
    const jobs = state?.jobs.filter((job) => job.status !== 'running') ?? [];
    let next = jobs.reduce((minimum, job) => Math.min(minimum, job.nextRetryAt ?? this.now()), Number.POSITIVE_INFINITY);
    for (const [key, retry] of this.storageRetries) {
      if (retry.expiresAt <= this.now()) { this.storageRetries.delete(key); continue; }
      next = Math.min(next, retry.nextRetryAt);
    }
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    await this.dependencies.alarms.clear(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM).catch(() => false);
    if (!Number.isFinite(next)) return;
    const when = Math.max(this.now() + 1_000, next);
    try { this.dependencies.alarms.create?.(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM, { when }); } catch { /* active timer remains */ }
    this.timer = this.setTimer(() => { this.timer = null; void this.runDue().catch(() => {}); }, Math.max(0, next - this.now()));
  }

  private async scheduleStorageRecovery(): Promise<void> {
    const now = this.now();
    if (this.storageRecoveryDeadline === null) this.storageRecoveryDeadline = now + CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS;
    if (now >= this.storageRecoveryDeadline) return;
    const delay = AUTO_WATCH_JOB_RETRY_DELAYS_MS[Math.min(this.storageRecoveryAttempt, AUTO_WATCH_JOB_RETRY_DELAYS_MS.length - 1)]!;
    const next = now + delay;
    if (next >= this.storageRecoveryDeadline) return;
    this.storageRecoveryAttempt += 1;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      void (this.restored ? this.runDue() : this.restore()).catch(() => {});
    }, delay);
    try { this.dependencies.alarms.create?.(CODEX_BRIDGE_AUTO_WATCH_COMPLETION_ALARM, { when: Math.max(now + 1_000, next) }); }
    catch { /* active timer remains */ }
  }

  private deferStorageRetry(key: string, expiresAt: number): void {
    const previous = this.storageRetries.get(key);
    const attempt = (previous?.attempt ?? 0) + 1;
    const delay = AUTO_WATCH_JOB_RETRY_DELAYS_MS[Math.min(attempt - 1, AUTO_WATCH_JOB_RETRY_DELAYS_MS.length - 1)]!;
    const nextRetryAt = this.now() + delay;
    if (nextRetryAt >= expiresAt) { this.storageRetries.delete(key); return; }
    this.storageRetries.set(key, { expiresAt, attempt, nextRetryAt });
  }
}
