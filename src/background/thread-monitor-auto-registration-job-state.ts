import {
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS,
  CODEX_BRIDGE_AUTO_WATCH_REGISTRATION_REASONS,
  isCodexBridgeAutoWatchIdentity,
  isCodexBridgeWatchIdentifier,
  type CodexBridgeAutoWatchCompletionJobStatus,
  type CodexBridgeAutoWatchExpectedTurn,
  type CodexBridgeAutoWatchRegistrationOutcome,
  type CodexBridgeAutoWatchRegistrationReason,
  type CodexBridgeAutoWatchRegistrationResult,
  type CodexBridgeAutoWatchRegistrationStage,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import { isConversationId } from '../shared/conversation-route.ts';
import type { LocalStorageLike } from './thread-monitor-storage.ts';

export const AUTO_WATCH_JOB_MAX_CANDIDATES = 32;
export const AUTO_WATCH_JOB_MAX_PENDING = 64;
export const AUTO_WATCH_JOB_MAX_TOMBSTONES = 256;
export const AUTO_WATCH_JOB_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60_000;
export const AUTO_WATCH_JOB_MAX_STORAGE_BYTES = 1024 * 1024;
export const AUTO_WATCH_JOB_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000] as const;

export type AutoWatchJobCandidate = Readonly<{
  threadId: string;
  turnId: string;
  state: 'pending' | 'running' | 'done';
  reason: CodexBridgeAutoWatchRegistrationReason | null;
  registeredCount: 0 | 1;
  recoveredAttempt: boolean;
}>;
export type AutoWatchCompletionJob = Readonly<{
  version: 1;
  processEpoch: string;
  dedupeKey: string;
  targetId: string;
  connectionId: string;
  generation: number;
  ownerTabId: number;
  ownerConversationId: string;
  conversationId: string;
  turnKey: string;
  assistantMessageId: string;
  correlationId: string;
  detectedAt: number;
  createdAt: number;
  expiresAt: number;
  attempt: number;
  nextRetryAt: number | null;
  lastFailure: string | null;
  lastStage: CodexBridgeAutoWatchRegistrationStage;
  lastStageElapsedMs: number;
  status: CodexBridgeAutoWatchCompletionJobStatus;
  candidates: readonly AutoWatchJobCandidate[];
}>;
export type AutoWatchCompletionTombstone = Readonly<{
  dedupeKey: string;
  expiresAt: number;
  status: 'complete' | 'cancelled' | 'expired';
  registeredCount: number;
  outcomes: readonly CodexBridgeAutoWatchRegistrationOutcome[];
  lastFailure: string | null;
  correlationId: string;
  attempt: number;
  lastStage: CodexBridgeAutoWatchRegistrationStage;
  lastStageElapsedMs: number;
}>;
export type AutoWatchCompletionJobsState = Readonly<{
  version: 1;
  jobs: readonly AutoWatchCompletionJob[];
  tombstones: readonly AutoWatchCompletionTombstone[];
}>;
export type AutoWatchCompletionJobInput = Readonly<{
  targetId: string;
  connectionId: string;
  generation: number;
  ownerTabId: number;
  ownerConversationId: string;
  conversationId: string;
  turnKey: string;
  assistantMessageId: string;
  correlationId: string;
  detectedAt: number;
  threadIds: readonly string[];
  expectedTurns: readonly CodexBridgeAutoWatchExpectedTurn[];
}>;
export type AutoWatchJobCandidateResult = Readonly<{
  status: 'done' | 'retry';
  reason: CodexBridgeAutoWatchRegistrationReason;
  registeredCount: 0 | 1;
  verifiedGeneration?: number;
  lastFailure?: string | null;
  stage?: CodexBridgeAutoWatchRegistrationStage;
  elapsedMs?: number;
}>;
export type AutoWatchOwnerResolution = number | null | Readonly<{ retryReason: 'storage-error' | 'owner-recovering' }>;
export type AutoWatchCompletionJobDependencies = Readonly<{
  storage: LocalStorageLike;
  alarms: Readonly<{ create?(name: string, info: { when: number }): void; clear(name: string): Promise<boolean> }>;
  withStorage<T>(operation: () => Promise<T>): Promise<T>;
  withTarget<T>(job: AutoWatchCompletionJob, operation: () => Promise<T>): Promise<T>;
  resolveOwnerTab(job: AutoWatchCompletionJob): Promise<AutoWatchOwnerResolution>;
  processCandidate(job: AutoWatchCompletionJob, candidate: AutoWatchJobCandidate, ownerTabId: number,
    allowGenerationRebase: boolean, onGenerationVerified: (generation: number) => void): Promise<AutoWatchJobCandidateResult>;
  processEpoch?: string;
  now?: () => number;
  setTimer?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}>;

const JOB_KEYS = ['version', 'processEpoch', 'dedupeKey', 'targetId', 'connectionId', 'generation', 'ownerTabId', 'ownerConversationId',
  'conversationId', 'turnKey', 'assistantMessageId', 'correlationId', 'detectedAt', 'createdAt', 'expiresAt', 'attempt',
  'nextRetryAt', 'lastFailure', 'lastStage', 'lastStageElapsedMs', 'status', 'candidates'] as const;
const CANDIDATE_KEYS = ['threadId', 'turnId', 'state', 'reason', 'registeredCount', 'recoveredAttempt'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function readCandidate(value: unknown): AutoWatchJobCandidate | null {
  if (!isRecord(value) || !exactKeys(value, CANDIDATE_KEYS) || !isCodexBridgeWatchIdentifier(value.threadId)
    || value.threadId.length > 512 || !isCodexBridgeWatchIdentifier(value.turnId) || value.turnId.length > 512
    || !['pending', 'running', 'done'].includes(String(value.state))
    || !(value.reason === null || (typeof value.reason === 'string'
      && CODEX_BRIDGE_AUTO_WATCH_REGISTRATION_REASONS.includes(value.reason as CodexBridgeAutoWatchRegistrationReason)))
    || (value.registeredCount !== 0 && value.registeredCount !== 1) || typeof value.recoveredAttempt !== 'boolean') return null;
  return value as unknown as AutoWatchJobCandidate;
}

function readJob(value: unknown): AutoWatchCompletionJob | null {
  if (!isRecord(value) || !exactKeys(value, JOB_KEYS) || value.version !== 1
    || typeof value.processEpoch !== 'string' || !/^[\w-]{1,96}$/.test(value.processEpoch)
    || typeof value.dedupeKey !== 'string'
    || value.dedupeKey.length > 4096 || !isCodexBridgeWatchIdentifier(value.targetId) || value.targetId.length > 512
    || !isCodexBridgeWatchIdentifier(value.connectionId) || value.connectionId.length > 96
    || !Number.isSafeInteger(value.generation) || (value.generation as number) < 0
    || !Number.isSafeInteger(value.ownerTabId) || (value.ownerTabId as number) < 0
    || !isConversationId(value.ownerConversationId) || value.conversationId !== value.ownerConversationId
    || !isCodexBridgeAutoWatchIdentity(value.turnKey) || !isCodexBridgeAutoWatchIdentity(value.assistantMessageId)
    || typeof value.correlationId !== 'string' || !/^[\w-]{1,96}$/.test(value.correlationId)
    || !Number.isSafeInteger(value.detectedAt) || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt)
    || (value.expiresAt as number) !== (value.detectedAt as number) + CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS
    || !Number.isSafeInteger(value.attempt) || (value.attempt as number) < 0 || (value.attempt as number) > 120
    || !(value.nextRetryAt === null || (Number.isSafeInteger(value.nextRetryAt) && (value.nextRetryAt as number) >= 0))
    || !(value.lastFailure === null || (typeof value.lastFailure === 'string' && value.lastFailure.length <= 96))
    || !['candidate-request', 'queue-wait', 'owner-recheck', 'target-check', 'running-snapshot', 'connection-recheck', 'watch-start', 'persistence'].includes(String(value.lastStage))
    || !Number.isSafeInteger(value.lastStageElapsedMs) || (value.lastStageElapsedMs as number) < 0
    || (value.lastStageElapsedMs as number) > CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS
    || !['pending', 'running', 'retry_wait', 'complete', 'cancelled', 'expired'].includes(String(value.status))
    || !Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > AUTO_WATCH_JOB_MAX_CANDIDATES) return null;
  const candidates = value.candidates.map(readCandidate);
  if (candidates.some((candidate) => candidate === null)) return null;
  if (new Set((candidates as AutoWatchJobCandidate[]).map((candidate) => candidate.threadId)).size !== candidates.length) return null;
  const dedupeKey = completionDedupeKey(value as unknown as AutoWatchCompletionJobInput);
  if (value.dedupeKey !== dedupeKey) return null;
  return { ...value, candidates: candidates as AutoWatchJobCandidate[] } as unknown as AutoWatchCompletionJob;
}

function readTombstone(value: unknown): AutoWatchCompletionTombstone | null {
  if (!isRecord(value) || !exactKeys(value, ['dedupeKey', 'expiresAt', 'status', 'registeredCount', 'outcomes', 'lastFailure', 'correlationId', 'attempt', 'lastStage', 'lastStageElapsedMs'])
    || typeof value.dedupeKey !== 'string' || value.dedupeKey.length > 4096 || !Number.isSafeInteger(value.expiresAt)
    || !['complete', 'cancelled', 'expired'].includes(String(value.status))
    || !Number.isSafeInteger(value.registeredCount) || (value.registeredCount as number) < 0
    || !Array.isArray(value.outcomes) || value.outcomes.length > 64
    || value.outcomes.some((outcome) => !isRecord(outcome) || !exactKeys(outcome, ['reason', 'count'])
      || typeof outcome.reason !== 'string'
      || !CODEX_BRIDGE_AUTO_WATCH_REGISTRATION_REASONS.includes(outcome.reason as CodexBridgeAutoWatchRegistrationReason)
      || !Number.isSafeInteger(outcome.count) || (outcome.count as number) < 1)
    || !(value.lastFailure === null || (typeof value.lastFailure === 'string' && value.lastFailure.length <= 96))
    || typeof value.correlationId !== 'string' || value.correlationId.length > 96
    || !Number.isSafeInteger(value.attempt) || (value.attempt as number) < 0) return null;
  if (!['candidate-request', 'queue-wait', 'owner-recheck', 'target-check', 'running-snapshot', 'connection-recheck', 'watch-start', 'persistence'].includes(String(value.lastStage))
    || !Number.isSafeInteger(value.lastStageElapsedMs) || (value.lastStageElapsedMs as number) < 0
    || (value.lastStageElapsedMs as number) > CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS) return null;
  return value as unknown as AutoWatchCompletionTombstone;
}

export function readAutoWatchCompletionJobs(value: unknown): AutoWatchCompletionJobsState | null {
  if (value === undefined) return { version: 1, jobs: [], tombstones: [] };
  if (!isRecord(value) || !exactKeys(value, ['version', 'jobs', 'tombstones']) || value.version !== 1
    || !Array.isArray(value.jobs) || value.jobs.length > AUTO_WATCH_JOB_MAX_PENDING
    || !Array.isArray(value.tombstones) || value.tombstones.length > AUTO_WATCH_JOB_MAX_TOMBSTONES) return null;
  const jobs = value.jobs.map(readJob);
  const tombstones = value.tombstones.map(readTombstone);
  if (jobs.some((job) => job === null) || tombstones.some((entry) => entry === null)) return null;
  const keys = [...(jobs as AutoWatchCompletionJob[]).map((job) => job.dedupeKey),
    ...(tombstones as AutoWatchCompletionTombstone[]).map((entry) => entry.dedupeKey)];
  return new Set(keys).size === keys.length
    ? { version: 1, jobs: jobs as AutoWatchCompletionJob[], tombstones: tombstones as AutoWatchCompletionTombstone[] } : null;
}

export function completionDedupeKey(input: Pick<AutoWatchCompletionJobInput,
  'targetId' | 'connectionId' | 'ownerConversationId' | 'turnKey' | 'assistantMessageId'>): string {
  return [input.targetId, input.connectionId, input.ownerConversationId, input.turnKey, input.assistantMessageId].join('\u0000');
}

export function createAutoWatchCompletionJob(input: AutoWatchCompletionJobInput, createdAt: number,
  processEpoch: string): AutoWatchCompletionJob | null {
  if (!isCodexBridgeWatchIdentifier(input.targetId) || input.targetId.length > 512
    || !isCodexBridgeWatchIdentifier(input.connectionId) || input.connectionId.length > 96
    || !Number.isSafeInteger(input.generation) || input.generation < 0 || !Number.isSafeInteger(input.ownerTabId) || input.ownerTabId < 0
    || !isConversationId(input.ownerConversationId) || input.conversationId !== input.ownerConversationId
    || !isCodexBridgeAutoWatchIdentity(input.turnKey) || !isCodexBridgeAutoWatchIdentity(input.assistantMessageId)
    || typeof processEpoch !== 'string' || !/^[\w-]{1,96}$/.test(processEpoch)
    || typeof input.correlationId !== 'string' || !/^[\w-]{1,96}$/.test(input.correlationId)
    || !Number.isSafeInteger(input.detectedAt) || input.detectedAt > createdAt
    || createdAt >= input.detectedAt + CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS
    || !Array.isArray(input.threadIds) || input.threadIds.length < 1 || input.threadIds.length > AUTO_WATCH_JOB_MAX_CANDIDATES
    || input.threadIds.some((id) => !isCodexBridgeWatchIdentifier(id) || id.length > 512)
    || new Set(input.threadIds).size !== input.threadIds.length
    || !Array.isArray(input.expectedTurns) || input.expectedTurns.length !== input.threadIds.length
    || input.expectedTurns.some((turn, index) => turn.threadId !== input.threadIds[index]
      || !isCodexBridgeWatchIdentifier(turn.turnId) || turn.turnId.length > 512)
    || new Set(input.expectedTurns.map(({ turnId }) => turnId)).size !== input.expectedTurns.length) return null;
  const expectedByThread = new Map(input.expectedTurns.map((turn) => [turn.threadId, turn.turnId]));
  const job: AutoWatchCompletionJob = {
    version: 1, processEpoch, dedupeKey: completionDedupeKey(input), targetId: input.targetId, connectionId: input.connectionId,
    generation: input.generation, ownerTabId: input.ownerTabId, ownerConversationId: input.ownerConversationId,
    conversationId: input.conversationId, turnKey: input.turnKey, assistantMessageId: input.assistantMessageId,
    correlationId: input.correlationId, detectedAt: input.detectedAt, createdAt,
    expiresAt: input.detectedAt + CODEX_BRIDGE_AUTO_WATCH_COMPLETION_TTL_MS, attempt: 0, nextRetryAt: createdAt,
    lastFailure: null, lastStage: 'persistence', lastStageElapsedMs: 0, status: 'pending', candidates: input.threadIds.map((threadId) => ({
      threadId, turnId: expectedByThread.get(threadId)!, state: 'pending', reason: null, registeredCount: 0, recoveredAttempt: false,
    })),
  };
  return readJob(job);
}

export function aggregate(job: Pick<AutoWatchCompletionJob, 'candidates'>): { registeredCount: number; outcomes: CodexBridgeAutoWatchRegistrationOutcome[] } {
  const counts = new Map<CodexBridgeAutoWatchRegistrationReason, number>();
  let registeredCount = 0;
  for (const candidate of job.candidates) {
    registeredCount += candidate.registeredCount;
    if (candidate.reason) counts.set(candidate.reason, (counts.get(candidate.reason) ?? 0) + 1);
  }
  return { registeredCount, outcomes: Array.from(counts, ([reason, count]) => ({ reason, count })) };
}

export function resultFor(job: AutoWatchCompletionJob | AutoWatchCompletionTombstone, accepted: boolean): CodexBridgeAutoWatchRegistrationResult {
  const summary = 'candidates' in job ? aggregate(job) : { registeredCount: job.registeredCount, outcomes: [...job.outcomes] };
  return { ...summary, accepted, jobStatus: job.status, attempt: job.attempt,
    nextRetryAt: 'nextRetryAt' in job ? job.nextRetryAt : null, lastFailure: job.lastFailure, correlationId: job.correlationId,
    stage: job.lastStage, elapsedMs: job.lastStageElapsedMs };
}

export function tombstoneFrom(job: AutoWatchCompletionJob, status: AutoWatchCompletionTombstone['status'], now: number): AutoWatchCompletionTombstone {
  const summary = aggregate(job);
  return { dedupeKey: job.dedupeKey, expiresAt: now + AUTO_WATCH_JOB_TOMBSTONE_TTL_MS, status,
    registeredCount: summary.registeredCount, outcomes: summary.outcomes, lastFailure: job.lastFailure,
    correlationId: job.correlationId, attempt: job.attempt, lastStage: job.lastStage, lastStageElapsedMs: job.lastStageElapsedMs };
}

export function sortedTombstones(entries: readonly AutoWatchCompletionTombstone[], now: number): AutoWatchCompletionTombstone[] {
  return entries.filter((entry) => entry.expiresAt > now).sort((a, b) => b.expiresAt - a.expiresAt)
    .slice(0, AUTO_WATCH_JOB_MAX_TOMBSTONES);
}

export function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
