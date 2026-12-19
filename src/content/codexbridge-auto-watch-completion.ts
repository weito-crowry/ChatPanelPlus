import {
  CODEX_BRIDGE_AUTO_WATCH_BRIDGE_CANDIDATE_CHARS_LIMIT,
  CODEX_BRIDGE_AUTO_WATCH_BRIDGE_CANDIDATE_IDS_LIMIT,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETED,
  CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES,
  CODEX_BRIDGE_AUTO_WATCH_THREAD_IDS_LIMIT,
  isCodexBridgeAutoWatchIdentity,
  isCodexBridgeAutoWatchExpectedTurns,
  isCodexBridgeWatchIdentifier,
  type CodexBridgeAutoWatchCandidateRequest,
  type CodexBridgeAutoWatchCompletionMessage,
  type CodexBridgeAutoWatchExpectedTurn,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import { conversationIdFromPath, isConversationId } from '../shared/conversation-route.ts';
import type { AnswerCompletionCheckReason, AnswerCompletionEvent } from './answer-completion-sound.ts';
import { findUniqueTurnElement, readCompletedAssistantMessageText } from './conversation-statistics-dom.ts';
import { retryCandidateLookup, type CandidateRetryOptions } from './codexbridge-auto-watch-retry.ts';

const MAX_ANSWER_TEXT_CODE_UNITS = 65_536;
const MAX_RECENT_COMPLETIONS = 256;
const TOKEN_CONTINUATION = /[\p{L}\p{N}\p{M}\p{Pc}\p{Cf}\p{Dash_Punctuation}._~%/\\?&#=+@:]/u;
const JAPANESE_TEXT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const URL_TOKEN = /(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|www\.)[^\s<>"'`]+/giu;
const CANDIDATE_FAILURES = new Set([
  'ok', '401', '403', 'authentication-required', 'forbidden', 'invalid-endpoint', 'response-too-large',
  'sender-unverified', 'auto-owner-conflict', 'owner-recovering', 'timeout', 'disconnected', 'unknown', 'permission-required', 'settings-unavailable',
  'endpoint-not-found', 'session-expired', 'http-error', 'protocol-error', 'protocol-version-unsupported',
  'readonly-tool-unavailable', 'readonly-probe-failed', 'running-only-unsupported', 'connection-changed',
  'connection-unavailable', 'target-unavailable', 'owner-conflict', 'ownerless-watch', 'watch-limit',
  'owner-tab-unavailable', 'storage-error', 'read-queue-full', 'unknown-error',
]);

export type CodexBridgeAutoWatchCompletionNotice = Readonly<{ conversationId: string; turnKey: string; assistantMessageId: string;
  pathname: string; detectedAt: number; correlationId: string }>;

export type CodexBridgeAutoWatchCompletionCheck = Readonly<{
  eventDetected: boolean;
  reason: AnswerCompletionCheckReason | null;
  occurredAt: number;
}>;

export type CodexBridgeAutoWatchCompletionPublishResult = Readonly<{ status: 'ready' }>
  | Readonly<{ status: 'skipped'; reason: 'invalid-route' | 'duplicate-event' }>;

export type CodexBridgeAutoWatchMatchResult = Readonly<{ status: 'ready'; connectionId: string; threadIds: readonly string[];
  candidateThreadIds: readonly string[]; candidateThreads?: readonly CodexBridgeAutoWatchLiveCandidate[];
  generation: number; expectedTurns: readonly CodexBridgeAutoWatchExpectedTurn[] }>
  | Readonly<{ status: 'skipped'; reason: 'invalid-route' | 'candidate-response-invalid' | 'no-running-candidates'
    | 'dom-unavailable' | 'turn-not-unique' | 'candidate-turn-unavailable' | 'answer-not-confirmed' | 'answer-too-large' | 'no-matching-ids'
    | 'ambiguous-match'
    | 'too-many-matches' }>
  | Readonly<{ status: 'failed'; reason: string }>;

export type CodexBridgeAutoWatchCurrentMatchResult = Readonly<{ status: 'ready'; threadIds: readonly string[];
  expectedTurns?: readonly CodexBridgeAutoWatchExpectedTurn[] }>
  | Readonly<{ status: 'skipped'; reason: 'invalid-route' | 'dom-unavailable' | 'turn-not-unique' | 'candidate-turn-unavailable'
    | 'answer-not-confirmed' | 'answer-too-large' | 'no-matching-ids' | 'ambiguous-match' | 'too-many-matches' }>;

export type CodexBridgeAutoWatchCompletionProgress =
  | Readonly<{ stage: 'candidates'; status: 'ok'; count: number; elapsedMs?: number; correlationId?: string }>
  | Readonly<{ stage: 'candidates'; status: 'failed' | 'skipped'; reason: string; elapsedMs?: number; correlationId?: string }>
  | Readonly<{ stage: 'candidates'; status: 'pending'; reason: string; attempt: number; nextRetryAt: number;
    elapsedMs?: number; correlationId?: string }>
  | Readonly<{ stage: 'match'; status: 'ok'; count: number; elapsedMs?: number; correlationId?: string }>
  | Readonly<{ stage: 'match'; status: 'skipped'; reason: string; elapsedMs?: number; correlationId?: string }>;

export type CodexBridgeAutoWatchDomContext = Readonly<{
  document: Document;
  pathname: string;
  targetId: string | null;
  conversationId: string | null;
  routeGeneration?: number;
}>;

type CompletionListener = (notice: CodexBridgeAutoWatchCompletionNotice) => void;
type CompletionCheckListener = (check: CodexBridgeAutoWatchCompletionCheck) => void;
export type CodexBridgeAutoWatchLiveCandidate = Readonly<{ threadId: string; turnId: string | null }>;
export type { CodexBridgeAutoWatchExpectedTurn } from '../shared/codexbridge-thread-monitor-protocol.ts';
type CandidateSet = Readonly<{ connectionId: string | null; generation: number | null; threadIds: readonly string[];
  threads: readonly CodexBridgeAutoWatchLiveCandidate[] }>;
const listeners = new Set<CompletionListener>();
const completionCheckListeners = new Set<CompletionCheckListener>();
const recentCompletionKeys = new Set<string>();

export function publishCodexBridgeAutoWatchCompletionCheck(
  pathname: string,
  conversationId: string | null,
  eventDetected: boolean,
  reason: AnswerCompletionCheckReason | null,
): Readonly<{ status: 'ready' }> | Readonly<{ status: 'skipped'; reason: 'invalid-route' }> {
  if (!conversationId || !isConversationId(conversationId) || conversationIdFromPath(pathname) !== conversationId
    || (eventDetected ? reason !== null : reason === null)) return { status: 'skipped', reason: 'invalid-route' };
  const check: CodexBridgeAutoWatchCompletionCheck = { eventDetected, reason, occurredAt: Date.now() };
  for (const listener of completionCheckListeners) {
    try { listener(check); } catch { /* Diagnostics must not affect answer completion or audio. */ }
  }
  return { status: 'ready' };
}

export function subscribeCodexBridgeAutoWatchCompletionCheck(listener: CompletionCheckListener): () => void {
  completionCheckListeners.add(listener);
  return () => completionCheckListeners.delete(listener);
}

function validCompletionIdentity(event: AnswerCompletionEvent, conversationId: string | null): boolean {
  return Boolean(conversationId && isConversationId(conversationId)
    && isCodexBridgeAutoWatchIdentity(event.turnKey) && isCodexBridgeAutoWatchIdentity(event.assistantMessageId));
}

export function publishCodexBridgeAutoWatchCompletion(
  pathname: string,
  event: AnswerCompletionEvent,
  conversationId: string | null,
): CodexBridgeAutoWatchCompletionPublishResult {
  if (!validCompletionIdentity(event, conversationId) || conversationIdFromPath(pathname) !== conversationId) {
    return { status: 'skipped', reason: 'invalid-route' };
  }
  const key = `${conversationId}\u0000${event.turnKey}\u0000${event.assistantMessageId}`;
  if (recentCompletionKeys.has(key)) return { status: 'skipped', reason: 'duplicate-event' };
  recentCompletionKeys.add(key);
  while (recentCompletionKeys.size > MAX_RECENT_COMPLETIONS) {
    recentCompletionKeys.delete(recentCompletionKeys.values().next().value!);
  }
  const notice: CodexBridgeAutoWatchCompletionNotice = {
    conversationId: conversationId!, turnKey: event.turnKey, assistantMessageId: event.assistantMessageId,
    pathname, detectedAt: Date.now(), correlationId: crypto.randomUUID(),
  };
  for (const listener of listeners) {
    try { listener(notice); } catch { /* A completion listener must not affect answer completion or audio. */ }
  }
  return { status: 'ready' };
}

export function subscribeCodexBridgeAutoWatchCompletion(listener: CompletionListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function createCodexBridgeAutoWatchCandidatesMessage(
  targetId: string | null,
  conversationId: string | null,
  pathname: string,
  notice: CodexBridgeAutoWatchCompletionNotice,
): CodexBridgeAutoWatchCandidateRequest | null {
  if (!targetId || !isCodexBridgeWatchIdentifier(targetId) || targetId.length > 512
    || !conversationId || !isConversationId(conversationId) || conversationIdFromPath(pathname) !== conversationId
    || notice.conversationId !== conversationId || !isCodexBridgeAutoWatchIdentity(notice.turnKey)
    || !isCodexBridgeAutoWatchIdentity(notice.assistantMessageId)) return null;
  return {
    type: CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES,
    targetId, conversationId, turnKey: notice.turnKey, assistantMessageId: notice.assistantMessageId,
    correlationId: notice.correlationId, detectedAt: notice.detectedAt,
  };
}

export function createCodexBridgeAutoWatchCompletionMessage(
  targetId: string | null,
  candidateConnectionId: string | null,
  conversationId: string | null,
  pathname: string,
  notice: CodexBridgeAutoWatchCompletionNotice,
  threadIds: readonly string[],
  expectedTurns: readonly CodexBridgeAutoWatchExpectedTurn[],
  candidateGeneration: number | null,
): CodexBridgeAutoWatchCompletionMessage | null {
  if (!targetId || !isCodexBridgeWatchIdentifier(targetId) || targetId.length > 512
    || !candidateConnectionId || !isCodexBridgeWatchIdentifier(candidateConnectionId) || candidateConnectionId.length > 96
    || !conversationId || !isConversationId(conversationId) || conversationIdFromPath(pathname) !== conversationId
    || notice.conversationId !== conversationId || !isCodexBridgeAutoWatchIdentity(notice.turnKey)
    || !isCodexBridgeAutoWatchIdentity(notice.assistantMessageId) || !Number.isSafeInteger(notice.detectedAt)
    || notice.detectedAt > Date.now() || typeof notice.correlationId !== 'string' || !notice.correlationId
    || !Number.isSafeInteger(candidateGeneration) || (candidateGeneration as number) < 0
    || !Array.isArray(threadIds) || threadIds.length === 0
    || threadIds.length > CODEX_BRIDGE_AUTO_WATCH_THREAD_IDS_LIMIT
    || Array.from(threadIds).some((id) => !isCodexBridgeWatchIdentifier(id) || id.length > 512)
    || new Set(threadIds).size !== threadIds.length || !Array.isArray(expectedTurns)
    || expectedTurns.length !== threadIds.length || !isCodexBridgeAutoWatchExpectedTurns(expectedTurns, threadIds)) return null;
  return { type: CODEX_BRIDGE_AUTO_WATCH_COMPLETED, targetId, candidateConnectionId,
    candidateGeneration: candidateGeneration as number, correlationId: notice.correlationId, detectedAt: notice.detectedAt,
    conversationId, turnKey: notice.turnKey, assistantMessageId: notice.assistantMessageId, threadIds: [...threadIds],
    expectedTurns: [...expectedTurns] };
}

function parseCandidateResponse(value: unknown): CandidateSet | null | Readonly<{ failed: string }> {
  if (value === undefined) return { failed: 'runtime-unavailable' };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { failed: 'protocol-error' };
  const response = value as Record<string, unknown>;
  if (response.ok !== true) {
    return Object.keys(response).length === 2 && typeof response.reason === 'string' && CANDIDATE_FAILURES.has(response.reason)
      ? { failed: response.reason } : { failed: 'protocol-error' };
  }
  if (Object.keys(response).length !== 2 || typeof response.data !== 'object' || response.data === null
    || Array.isArray(response.data)) return null;
  const data = response.data as Record<string, unknown>;
  if (!(data.connectionId === null || (isCodexBridgeWatchIdentifier(data.connectionId) && data.connectionId.length <= 96))
    || !(data.generation === null || (Number.isSafeInteger(data.generation) && (data.generation as number) >= 0))) {
    return null;
  }
  let threads: CodexBridgeAutoWatchLiveCandidate[];
  if (Object.keys(data).length === 3 && Array.isArray(data.threads)) {
    if (data.threads.length > CODEX_BRIDGE_AUTO_WATCH_BRIDGE_CANDIDATE_IDS_LIMIT
      || Array.from(data.threads).some((item) => !item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).length !== 2 || !isCodexBridgeWatchIdentifier((item as Record<string, unknown>).threadId)
        || !isCodexBridgeWatchIdentifier((item as Record<string, unknown>).turnId)
        || ((item as Record<string, unknown>).threadId as string).length > 512
        || ((item as Record<string, unknown>).turnId as string).length > 512)) return null;
    threads = Array.from(data.threads) as CodexBridgeAutoWatchLiveCandidate[];
  } else if (Object.keys(data).length === 3 && Array.isArray(data.threadIds)) {
    if (data.threadIds.length > CODEX_BRIDGE_AUTO_WATCH_BRIDGE_CANDIDATE_IDS_LIMIT
      || Array.from(data.threadIds).some((id) => !isCodexBridgeWatchIdentifier(id) || id.length > 512)) return null;
    threads = Array.from(data.threadIds, (threadId) => ({ threadId: threadId as string, turnId: null }));
  } else return null;
  const ids = threads.map(({ threadId }) => threadId);
  if (new Set(ids).size !== ids.length) return null;
  const totalCharacters = threads.reduce((total, candidate) =>
    total + candidate.threadId.length + (candidate.turnId?.length ?? 0) + 2, 0);
  if (totalCharacters > CODEX_BRIDGE_AUTO_WATCH_BRIDGE_CANDIDATE_CHARS_LIMIT
    || (data.connectionId === null && (ids.length > 0 || data.generation !== null))
    || (data.connectionId !== null && data.generation === null)) return null;
  return { connectionId: data.connectionId, generation: data.generation as number | null, threadIds: ids, threads };
}

function isExpectedCompletionPage(page: CodexBridgeAutoWatchDomContext | null, targetId: string,
  conversationId: string, pathname: string): page is CodexBridgeAutoWatchDomContext {
  return Boolean(page && page.targetId === targetId && page.conversationId === conversationId
    && page.pathname === pathname && conversationIdFromPath(page.pathname) === conversationId);
}

export function matchCurrentCompletedAssistantMessage(
  page: CodexBridgeAutoWatchDomContext | null,
  targetId: string,
  conversationId: string,
  pathname: string,
  event: AnswerCompletionEvent,
  candidateThreadIds: readonly string[] | readonly CodexBridgeAutoWatchLiveCandidate[],
): CodexBridgeAutoWatchCurrentMatchResult {
  if (!isExpectedCompletionPage(page, targetId, conversationId, pathname)) {
    return { status: 'skipped', reason: 'invalid-route' };
  }
  const root = page.document.querySelector('main');
  if (!root) return { status: 'skipped', reason: 'dom-unavailable' };
  const turn = findUniqueTurnElement(root, event.turnKey);
  if (!turn) return { status: 'skipped', reason: 'turn-not-unique' };
  const text = readCompletedAssistantMessageText(turn, event.assistantMessageId);
  if (text === null) return { status: 'skipped', reason: 'answer-not-confirmed' };
  if (text.length > MAX_ANSWER_TEXT_CODE_UNITS) return { status: 'skipped', reason: 'answer-too-large' };
  const candidates: CodexBridgeAutoWatchLiveCandidate[] = candidateThreadIds.length === 0
    || typeof candidateThreadIds[0] === 'string'
    ? Array.from(candidateThreadIds as readonly string[], (threadId) => ({ threadId, turnId: null }))
    : Array.from(candidateThreadIds as readonly CodexBridgeAutoWatchLiveCandidate[]);
  const matched = matchKnownBridgeRunningExecutionIds(text, targetId, candidates);
  if (matched.status === 'skipped') return matched;
  if (!matched.threadIds.length) return { status: 'skipped', reason: 'no-matching-ids' };
  return { status: 'ready', threadIds: matched.threadIds,
    ...(matched.expectedTurns.length ? { expectedTurns: matched.expectedTurns } : {}) };
}

function verifyCompletedAnswer(page: CodexBridgeAutoWatchDomContext | null, targetId: string, conversationId: string,
  pathname: string, event: AnswerCompletionEvent): string | null {
  if (!isExpectedCompletionPage(page, targetId, conversationId, pathname)) return 'invalid-route';
  const root = page.document.querySelector('main');
  if (!root) return 'dom-unavailable';
  const turn = findUniqueTurnElement(root, event.turnKey);
  if (!turn) return 'turn-not-unique';
  const text = readCompletedAssistantMessageText(turn, event.assistantMessageId);
  if (text === null) return 'answer-not-confirmed';
  if (text.length > MAX_ANSWER_TEXT_CODE_UNITS) return 'answer-too-large';
  return null;
}

function charBefore(text: string, index: number): string {
  if (index <= 0) return '';
  const last = text.charCodeAt(index - 1);
  const start = last >= 0xdc00 && last <= 0xdfff && index > 1 ? index - 2 : index - 1;
  return text.slice(start, index);
}

function charAfter(text: string, index: number): string {
  if (index >= text.length) return '';
  return String.fromCodePoint(text.codePointAt(index)!);
}

function urlRanges(text: string): readonly (readonly [number, number])[] {
  return [...text.matchAll(URL_TOKEN)].map((match) => [match.index!, match.index! + match[0].length] as const);
}

function withinUrl(ranges: readonly (readonly [number, number])[], start: number, end: number): boolean {
  return ranges.some(([from, to]) => start >= from && end <= to);
}

function isTokenContinuation(character: string, aliasIsAscii: boolean): boolean {
  if (!TOKEN_CONTINUATION.test(character)) return false;
  return !(aliasIsAscii && JAPANESE_TEXT.test(character));
}

function isIndependentToken(text: string, start: number, end: number, aliasIsAscii: boolean,
  ranges: readonly (readonly [number, number])[]): boolean {
  if (withinUrl(ranges, start, end)) return false;
  return !isTokenContinuation(charBefore(text, start), aliasIsAscii)
    && !isTokenContinuation(charAfter(text, end), aliasIsAscii);
}

function aliasesForBridgeId(targetId: string, bridgeId: string): readonly string[] {
  const separator = bridgeId.indexOf('::');
  if (separator >= 0) {
    if (bridgeId.slice(0, separator) !== targetId) return [];
    const nativeId = bridgeId.slice(separator + 2);
    return nativeId ? [bridgeId, nativeId] : [];
  }
  const publicId = `${targetId}::${bridgeId}`;
  return publicId.length <= 512 ? [bridgeId, publicId] : [bridgeId];
}

export function matchKnownBridgeRunningThreadIds(
  text: string,
  targetId: string,
  bridgeThreadIds: readonly string[],
): Readonly<{ status: 'ok'; threadIds: readonly string[] }>
  | Readonly<{ status: 'skipped'; reason: 'answer-too-large' | 'too-many-matches' | 'ambiguous-match' | 'candidate-turn-unavailable' }> {
  const matched = matchKnownBridgeRunningExecutionIds(text, targetId,
    bridgeThreadIds.map((threadId) => ({ threadId, turnId: null })), false);
  return matched.status === 'ok' ? { status: 'ok', threadIds: matched.threadIds } : matched;
}

export function matchKnownBridgeRunningExecutionIds(
  text: string,
  targetId: string,
  candidates: readonly CodexBridgeAutoWatchLiveCandidate[],
  requireTurn = true,
): Readonly<{ status: 'ok'; threadIds: readonly string[]; expectedTurns: readonly CodexBridgeAutoWatchExpectedTurn[] }>
  | Readonly<{ status: 'skipped'; reason: 'answer-too-large' | 'too-many-matches' | 'ambiguous-match' | 'candidate-turn-unavailable' }> {
  if (text.length > MAX_ANSWER_TEXT_CODE_UNITS) return { status: 'skipped', reason: 'answer-too-large' };
  const aliases = new Map<string, Map<string, { threadId: string; threadAlias: boolean }>>();
  const addAlias = (alias: string, candidate: CodexBridgeAutoWatchLiveCandidate, kind: 'thread' | 'turn') => {
    const entries = aliases.get(alias) ?? new Map<string, { threadId: string; threadAlias: boolean }>();
    const entry = entries.get(candidate.threadId) ?? { threadId: candidate.threadId, threadAlias: false };
    if (kind === 'thread') entry.threadAlias = true;
    entries.set(candidate.threadId, entry);
    aliases.set(alias, entries);
  };
  for (const candidate of candidates) {
    if (!isCodexBridgeWatchIdentifier(candidate.threadId) || candidate.threadId.length > 512) continue;
    for (const alias of aliasesForBridgeId(targetId, candidate.threadId)) addAlias(alias, candidate, 'thread');
    if (candidate.turnId && isCodexBridgeWatchIdentifier(candidate.turnId) && candidate.turnId.length <= 512) {
      addAlias(candidate.turnId, candidate, 'turn');
    }
  }
  const ranges = urlRanges(text);
  const matched = new Map<string, { threadAlias: boolean }>();
  const occurrences: { start: number; end: number; id: string }[] = [];
  for (const [alias, canonicalThreads] of aliases) {
    if (canonicalThreads.size !== 1) continue;
    const aliasIsAscii = Array.from(alias).every((character) => (character.codePointAt(0) ?? 0) <= 0x7f);
    let offset = 0;
    while (offset < text.length) {
      const start = text.indexOf(alias, offset);
      if (start < 0) break;
      const end = start + alias.length;
      offset = start + 1;
      if (!isIndependentToken(text, start, end, aliasIsAscii, ranges)) continue;
      const entry = canonicalThreads.values().next().value!;
      const prior = matched.get(entry.threadId);
      matched.set(entry.threadId, { threadAlias: Boolean(prior?.threadAlias || entry.threadAlias) });
      occurrences.push({ start, end, id: entry.threadId });
      if (matched.size > CODEX_BRIDGE_AUTO_WATCH_THREAD_IDS_LIMIT) {
        return { status: 'skipped', reason: 'too-many-matches' };
      }
      break;
    }
  }
  occurrences.sort((left, right) => left.start - right.start || right.end - left.end);
  for (let index = 0; index < occurrences.length; index += 1) {
    const current = occurrences[index]!;
    for (let otherIndex = index + 1; otherIndex < occurrences.length
      && occurrences[otherIndex]!.start < current.end; otherIndex += 1) {
      if (occurrences[otherIndex]!.id !== current.id) return { status: 'skipped', reason: 'ambiguous-match' };
    }
  }
  const threadIds = [...matched.keys()];
  const expectedTurns = threadIds.flatMap((threadId) => {
    const candidate = candidates.find((item) => item.threadId === threadId);
    return candidate?.turnId ? [{ threadId, turnId: candidate.turnId }] : [];
  });
  if ((requireTurn && expectedTurns.length !== threadIds.length)
    || new Set(expectedTurns.map(({ turnId }) => turnId)).size !== expectedTurns.length) {
    return { status: 'skipped', reason: 'candidate-turn-unavailable' };
  }
  return { status: 'ok', threadIds, expectedTurns };
}

function reportProgress(onProgress: ((progress: CodexBridgeAutoWatchCompletionProgress) => void) | undefined,
  progress: CodexBridgeAutoWatchCompletionProgress): void {
  try { onProgress?.(progress); } catch { /* Diagnostic consumers must not affect matching. */ }
}

export async function matchCompletedAnswerAfterBridgeCandidates(
  requestCandidates: () => Promise<unknown>,
  getCurrentPage: () => CodexBridgeAutoWatchDomContext | null,
  targetId: string,
  conversationId: string,
  event: AnswerCompletionEvent,
  onProgress?: (progress: CodexBridgeAutoWatchCompletionProgress) => void,
  expectedPathname?: string,
  retryContext?: Partial<Pick<CandidateRetryOptions, 'now' | 'wait' | 'timeoutMs' | 'setTimer' | 'clearTimer' | 'signal' | 'onRetry'>> &
    Readonly<{ detectedAt?: number; isCurrent?: () => boolean; routeGeneration?: number; correlationId?: string }>,
): Promise<CodexBridgeAutoWatchMatchResult> {
  type SkipReason = Extract<CodexBridgeAutoWatchMatchResult, { status: 'skipped' }>['reason'];
  const skip = (reason: SkipReason): CodexBridgeAutoWatchMatchResult => {
    reportProgress(onProgress, { stage: 'match', status: 'skipped', reason });
    return { status: 'skipped', reason };
  };
  if (!isCodexBridgeWatchIdentifier(targetId) || targetId.length > 512 || !isConversationId(conversationId)
    || !validCompletionIdentity(event, conversationId)) {
    reportProgress(onProgress, { stage: 'candidates', status: 'skipped', reason: 'invalid-route' });
    return { status: 'skipped', reason: 'invalid-route' };
  }
  const initialPage = getCurrentPage();
  if (!initialPage || initialPage.targetId !== targetId || initialPage.conversationId !== conversationId
    || conversationIdFromPath(initialPage.pathname) !== conversationId
    || (expectedPathname !== undefined && initialPage.pathname !== expectedPathname)) {
    reportProgress(onProgress, { stage: 'candidates', status: 'skipped', reason: 'invalid-route' });
    return { status: 'skipped', reason: 'invalid-route' };
  }
  const routePathname = expectedPathname ?? initialPage.pathname;
  const getNow = retryContext?.now ?? Date.now;
  const candidateStartedAt = getNow();
  const candidateProgress = (progress: CodexBridgeAutoWatchCompletionProgress) => reportProgress(onProgress, {
    ...progress, elapsedMs: Math.max(0, getNow() - candidateStartedAt),
    ...(retryContext?.correlationId ? { correlationId: retryContext.correlationId } : {}),
  });
  const isCurrent = () => {
    if (retryContext?.isCurrent && !retryContext.isCurrent()) return false;
    const page = getCurrentPage();
    return Boolean(page && page.targetId === targetId && page.conversationId === conversationId
      && page.pathname === routePathname && (retryContext?.routeGeneration === undefined
        || page.routeGeneration === retryContext.routeGeneration));
  };
  let candidateAttempts = 0;
  const lookup = await retryCandidateLookup(async () => {
    if (!isCurrent()) throw Object.assign(new Error('completion route changed'), { code: 'invalid-route' });
    if (candidateAttempts++ > 0) {
      const invalid = verifyCompletedAnswer(getCurrentPage(), targetId, conversationId, routePathname, event);
      if (invalid) throw Object.assign(new Error('completion answer changed'), { code: invalid });
    }
    let response: unknown;
    try { response = await requestCandidates(); }
    catch { return { failed: 'runtime-unavailable' as const }; }
    return parseCandidateResponse(response);
  }, {
    detectedAt: retryContext?.detectedAt ?? Date.now(), isCurrent,
    classify: (value) => value && typeof value === 'object' && 'failed' in value
      ? { ok: false as const, reason: typeof value.failed === 'string' ? value.failed : 'runtime-unavailable' }
      : value === null ? { ok: false as const, reason: 'candidate-response-invalid' } : { ok: true as const },
    ...(retryContext?.now ? { now: retryContext.now } : {}), ...(retryContext?.wait ? { wait: retryContext.wait } : {}),
    ...(retryContext?.timeoutMs ? { timeoutMs: retryContext.timeoutMs } : {}),
    ...(retryContext?.setTimer ? { setTimer: retryContext.setTimer } : {}),
    ...(retryContext?.clearTimer ? { clearTimer: retryContext.clearTimer } : {}),
    ...(retryContext?.signal ? { signal: retryContext.signal } : {}),
    onRetry: (attempt, nextRetryAt, reason) => {
      candidateProgress({ stage: 'candidates', status: 'pending', reason, attempt, nextRetryAt });
      retryContext?.onRetry?.(attempt, nextRetryAt, reason);
    },
  });
  if (lookup.status === 'cancelled') return { status: 'skipped', reason: 'invalid-route' };
  if (lookup.status === 'failed') {
    const skipReasons = new Set(['invalid-route', 'dom-unavailable', 'turn-not-unique', 'answer-not-confirmed', 'answer-too-large']);
    if (skipReasons.has(lookup.reason)) return skip(lookup.reason as SkipReason);
    candidateProgress({ stage: 'candidates', status: 'failed', reason: lookup.reason });
    return { status: 'failed', reason: lookup.reason };
  }
  const candidates = lookup.value;
  if (typeof candidates === 'object' && candidates !== null && 'failed' in candidates) {
    candidateProgress({ stage: 'candidates', status: 'failed', reason: candidates.failed });
    return { status: 'failed', reason: candidates.failed };
  }
  if (!candidates) {
    candidateProgress({ stage: 'candidates', status: 'failed', reason: 'candidate-response-invalid' });
    return { status: 'skipped', reason: 'candidate-response-invalid' };
  }
  if (!isCurrent()) return skip('invalid-route');
  candidateProgress({ stage: 'candidates', status: 'ok', count: candidates.threadIds.length });
  if (!candidates.connectionId || candidates.generation === null || !candidates.threadIds.length) return skip('no-running-candidates');

  const matchStartedAt = getNow();
  const matched = matchCurrentCompletedAssistantMessage(getCurrentPage(), targetId, conversationId,
    routePathname, event, candidates.threads);
  if (matched.status === 'skipped') {
    reportProgress(onProgress, { stage: 'match', status: 'skipped', reason: matched.reason,
      elapsedMs: Math.max(0, getNow() - matchStartedAt), ...(retryContext?.correlationId ? { correlationId: retryContext.correlationId } : {}) });
    return { status: 'skipped', reason: matched.reason };
  }
  reportProgress(onProgress, { stage: 'match', status: 'ok', count: matched.threadIds.length,
    elapsedMs: Math.max(0, getNow() - matchStartedAt), ...(retryContext?.correlationId ? { correlationId: retryContext.correlationId } : {}) });
  if (!matched.expectedTurns || matched.expectedTurns.length !== matched.threadIds.length) return skip('candidate-turn-unavailable');
  return { status: 'ready', connectionId: candidates.connectionId, generation: candidates.generation, threadIds: matched.threadIds,
    candidateThreadIds: candidates.threadIds,
    candidateThreads: candidates.threads, expectedTurns: matched.expectedTurns };
}
