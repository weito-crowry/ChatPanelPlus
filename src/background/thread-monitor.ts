import {
  CODEX_BRIDGE_THREAD_MONITOR_ALARM,
  CODEX_BRIDGE_THREAD_MONITOR_FOREGROUND_MS,
  CODEX_BRIDGE_THREAD_MONITOR_MINUTES,
  CODEX_BRIDGE_WATCH_ACK_EVENT_IDS_LIMIT,
  codexBridgeTerminalEventKey,
  codexBridgeWatchKey,
  isCodexBridgeWatchIdentifier,
  type CodexBridgeNotificationReason,
  type CodexBridgeTerminalEvent,
  type CodexBridgeFinalAnswerResult,
  type CodexBridgeWatchFetchOutcome,
  type CodexBridgeWatchSnapshot,
  type CodexBridgeWatchOwnerMute,
  type CodexBridgeWatchTurnChange,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeTarget, CodexBridgeThreadPage, CodexBridgeThreadStatus } from '../shared/codexbridge-mcp-protocol.ts';
import type { CodexBridgeRunningSnapshot, CodexBridgeReadPriority } from './codexbridge-read-service.ts';
import { codexBridgeTerminalHoldReason, detectCodexBridgeTerminalStatus } from './thread-monitor-events.ts';
import { verifyWorkflowRootTerminal, workflowTerminalMessage } from './workflow-root-terminal.ts';
import { refreshMissingCodexBridgeWatches } from './thread-monitor-running-snapshot.ts';
import { selectDueWatchPolls } from './thread-monitor-refresh.ts';
import { CodexBridgeForegroundRefreshQueue } from './thread-monitor-foreground-refresh.ts';
import { CodexBridgeThreadMonitorStorage, type LocalStorageLike } from './thread-monitor-storage.ts';
import { registerCodexBridgeWatchForGeneration } from './thread-monitor-registration.ts';
import { notifyForTerminalEvent } from './thread-monitor-notification.ts';
import { mapMonitorError as mapError, monitorTimestamp as timestamp, statusEvidence } from './thread-monitor-utils.ts';

type AlarmLike = Readonly<{
  get(name: string): Promise<unknown>;
  create(name: string, alarmInfo: { delayInMinutes: number; periodInMinutes: number }): void;
  clear(name: string): Promise<boolean>;
}>;

export type CodexBridgeMonitorAccess = Readonly<{
  connectionId: string | null;
  generation?: number; readsScheduled?: boolean; isCurrent?: () => boolean;
  readTargets?: (priority?: CodexBridgeReadPriority) => Promise<readonly CodexBridgeTarget[]>;
  readRunningThreads?: (targetId: string) => Promise<CodexBridgeThreadPage>;
  readRunningSnapshot?: (targetId: string, options?: Readonly<{ priority?: CodexBridgeReadPriority; force?: boolean; maxAgeMs?: number }>) => Promise<CodexBridgeRunningSnapshot>;
  readStatus?: (targetId: string, threadId: string, priority?: CodexBridgeReadPriority) => Promise<CodexBridgeThreadStatus>;
  readFinalAnswer?: (targetId: string, threadId: string, turnId: string, priority?: CodexBridgeReadPriority) => Promise<CodexBridgeFinalAnswerResult>;
  failure?: CodexBridgeWatchFetchOutcome;
}>;

export type CodexBridgeNotificationPlayResult =
  | Readonly<{ ok: true; reason?: CodexBridgeNotificationReason }>
  | Readonly<{ ok: false; reason: CodexBridgeNotificationReason }>;

export type CodexBridgeNotificationPreparation =
  | Readonly<{ state: 'skipped' | 'failed'; reason: CodexBridgeNotificationReason }>
  | Readonly<{ state: 'ready'; play: () => Promise<CodexBridgeNotificationPlayResult> }>;
export type CodexBridgeNotificationHandler = Readonly<{
  prepare: (event: CodexBridgeTerminalEvent) => Promise<CodexBridgeNotificationPreparation>;
}>;
export type CodexBridgeTerminalEventSavedHandler = (event: CodexBridgeTerminalEvent) => Promise<void> | void;

type PollCadence = 'foreground' | 'background';
type MonitorOptions = Readonly<{
  now?: () => number;
  createWatchId?: () => string;
  maxPollsPerCycle?: number;
  maxConcurrentRequests?: number;
  gapThresholdMs?: number;
  createEventId?: () => string;
  notification?: CodexBridgeNotificationHandler;
  onTerminalEventSaved?: CodexBridgeTerminalEventSavedHandler;
  storage?: CodexBridgeThreadMonitorStorage;
}>;

const MAX_POLL_FAILURES = 8;
const MAX_BACKOFF_MS = 5 * 60_000;

export class CodexBridgeThreadMonitor {
  private readonly now: () => number;
  private readonly createWatchId: () => string;
  private readonly maxPollsPerCycle: number;
  private readonly maxConcurrentRequests: number;
  private readonly gapThresholdMs: number;
  private readonly onTerminalEventSaved?: CodexBridgeTerminalEventSavedHandler;
  private alarmTail: Promise<void> = Promise.resolve();
  private readonly pollFlights = new Map<string, Promise<void>>();
  private readonly targetTails = new Map<string, Promise<void>>();
  private readonly requestWaiters: Array<() => void> = [];
  private activeRequests = 0;
  private foregroundUntil = 0;
  private readonly storage: CodexBridgeThreadMonitorStorage;
  private readonly foregroundRefreshQueue: CodexBridgeForegroundRefreshQueue;
  private readonly alarms: AlarmLike;
  private readonly resolveAccess: () => Promise<CodexBridgeMonitorAccess>;
  private readonly createEventId: () => string;
  private readonly notification: CodexBridgeNotificationHandler | undefined;

  constructor(
    storage: LocalStorageLike,
    alarms: AlarmLike,
    resolveAccess: () => Promise<CodexBridgeMonitorAccess>,
    options: MonitorOptions = {},
  ) {
    this.storage = options.storage ?? new CodexBridgeThreadMonitorStorage(storage);
    this.foregroundRefreshQueue = new CodexBridgeForegroundRefreshQueue(
      () => { this.foregroundUntil = this.now() + 35_000; }, () => this.refresh('foreground'));
    this.alarms = alarms;
    this.resolveAccess = resolveAccess;
    this.now = options.now ?? Date.now;
    this.createWatchId = options.createWatchId ?? (() => globalThis.crypto?.randomUUID?.()
      ?? `${this.now()}-${Math.random().toString(36).slice(2, 12)}`);
    this.createEventId = options.createEventId ?? this.createWatchId;
    this.notification = options.notification;
    this.onTerminalEventSaved = options.onTerminalEventSaved;
    this.maxPollsPerCycle = options.maxPollsPerCycle ?? 12;
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? 3;
    this.gapThresholdMs = options.gapThresholdMs ?? 90_000;
  }

  async list(): Promise<readonly CodexBridgeWatchSnapshot[]> {
    return this.storage.listItems();
  }

  async listEvents(): Promise<readonly CodexBridgeTerminalEvent[]> {
    return [...await this.storage.listEvents()].sort((left, right) => right.detectedAt.localeCompare(left.detectedAt));
  }

  async listSnapshot(ownerConversationId: string): Promise<Readonly<{
    items: readonly CodexBridgeWatchSnapshot[];
    events: readonly CodexBridgeTerminalEvent[];
  }>> {
    const snapshot = await this.storage.listSnapshot(ownerConversationId);
    return { ...snapshot, events: [...snapshot.events].sort((left, right) => right.detectedAt.localeCompare(left.detectedAt)) };
  }

  async readEvent(eventId: string, ownerConversationId?: string): Promise<CodexBridgeTerminalEvent | null> {
    const event = await this.storage.readEvent(eventId);
    return ownerConversationId === undefined || event?.ownerConversationId === ownerConversationId ? event : null;
  }

  readTerminalMessage(event: CodexBridgeTerminalEvent): Promise<string | null> {
    return this.storage.readTerminalMessage(event);
  }

  saveTerminalMessage(event: CodexBridgeTerminalEvent, text: string): Promise<boolean> {
    return this.storage.saveTerminalMessage(event, text);
  }

  markTerminalMessageReflected(event: CodexBridgeTerminalEvent): Promise<boolean> {
    return this.storage.markTerminalMessageReflected(event);
  }

  rebindOwner(identity: Readonly<{ connectionId: string; targetId: string; conversationId: string }>,
    owner: CodexBridgeWatchOwnerMute): Promise<void> {
    return this.storage.rebindOwner(identity, owner);
  }

  async read(connectionId: string, targetId: string, threadId: string): Promise<CodexBridgeWatchSnapshot | null> {
    const key = codexBridgeWatchKey(connectionId, targetId, threadId);
    return (await this.list()).find((item) => codexBridgeWatchKey(item.connectionId, item.targetId, item.threadId) === key) ?? null;
  }

  async startWatch(targetId: string, threadId: string, owner?: CodexBridgeWatchOwnerMute, registration: {
    allowOwnerTransfer?: boolean;
    expectedConnectionId?: string;
    expectedGeneration?: number;
    notAfter?: number;
    initialStatus?: CodexBridgeThreadStatus;
  } = {}): Promise<
    | Readonly<{ ok: true; item: CodexBridgeWatchSnapshot; created: boolean; transferred: boolean }>
    | Readonly<{ ok: false; reason: 'watch-limit' | 'connection-unavailable' | 'connection-changed'
      | 'owner-unavailable' | 'owner-conflict' | 'completion-job-expired' }>
  > {
    if (!isCodexBridgeWatchIdentifier(targetId) || !isCodexBridgeWatchIdentifier(threadId)) {
      return { ok: false, reason: 'connection-unavailable' };
    }
    let access: CodexBridgeMonitorAccess;
    try {
      access = await this.resolveAccess();
    } catch {
      access = { connectionId: null, failure: 'settings-unavailable' };
    }
    if (!access.connectionId) return { ok: false, reason: 'connection-unavailable' };
    if ((registration.expectedConnectionId && access.connectionId !== registration.expectedConnectionId)
      || (registration.expectedGeneration !== undefined && access.generation !== registration.expectedGeneration)) {
      return { ok: false, reason: 'connection-changed' };
    }

    const initial: CodexBridgeWatchSnapshot = {
      watchId: this.createWatchId(), connectionId: access.connectionId, targetId, threadId, enabled: true,
      ...(owner ?? {}),
      baselineCaptured: false, baselineTurnKind: 'unknown', baselineTurnId: null, baselineTurnStatus: null,
      lastObservedTurnId: null, statusState: null, lastTurnStatus: null, lastTurnEvidence: null,
      currentExecutionState: null, currentExecutionEvidence: null, currentExecutionReason: null, currentExecutionTurnId: null,
      terminalHoldReason: null, needsAttention: null, turnChange: 'unknown', observedAt: null, lastSuccessAt: null,
      fetchOutcome: 'unknown', nextPollAt: this.now(), failureCount: 0,
    };
    const guardedAccess = registration.notAfter === undefined ? access : { ...access,
      isCurrent: () => this.now() < registration.notAfter!
        && (!access.isCurrent || access.isCurrent()) };
    const { registration: result, generationChanged } = await this.storage.mutate((items, events) =>
      registerCodexBridgeWatchForGeneration(items, events, initial, owner, registration.allowOwnerTransfer !== false,
        guardedAccess, registration.expectedGeneration));
    if (generationChanged) return { ok: false, reason: registration.notAfter !== undefined && this.now() >= registration.notAfter
      ? 'completion-job-expired' : 'connection-changed' };
    if (result.ownerConflict) return { ok: false, reason: 'owner-conflict' };
    if (result.ownerUnavailable) return { ok: false, reason: 'owner-unavailable' };
    if (!result.item) return { ok: false, reason: 'watch-limit' };
    await this.syncAlarm();
    if (result.created) {
      if (registration.initialStatus) await this.saveSuccess(result.item, registration.initialStatus, 'background');
      else await this.poll(result.item, access, 'background');
    }
    return { ok: true, item: (await this.read(access.connectionId, targetId, threadId)) ?? result.item,
      created: result.created, transferred: result.transferred };
  }

  async stopWatch(connectionId: string, targetId: string, threadId: string, ownerConversationId?: string): Promise<boolean> {
    const key = codexBridgeWatchKey(connectionId, targetId, threadId);
    const removed = await this.storage.mutate((items, events) => {
      const next = items.filter((item) => codexBridgeWatchKey(item.connectionId, item.targetId, item.threadId) !== key
        || (ownerConversationId !== undefined && item.ownerConversationId !== ownerConversationId));
      return { items: next, events, result: next.length !== items.length };
    });
    if (removed) await this.syncAlarm();
    return removed;
  }

  async updateOwnerMute(ownerTabId: number, ownerConversationId: string, ownerMuted: boolean | null, ownerMuteRevision?: number): Promise<void> {
    await this.storage.mutate((items, events) => ({
      items: items.map((item) => item.ownerTabId === ownerTabId && item.ownerConversationId === ownerConversationId
        ? { ...item, ownerMuted, ...(ownerMuteRevision === undefined ? {} : { ownerMuteRevision }) } : item),
      events: events.map((event) => event.ownerTabId === ownerTabId && event.ownerConversationId === ownerConversationId
        ? { ...event, ownerMuted, ...(ownerMuteRevision === undefined ? {} : { ownerMuteRevision }) } : event),
      result: undefined,
    }));
  }

  async acknowledgeEvents(ownerConversationId: string, eventIds: readonly string[], acknowledgedAt: string): Promise<boolean> {
    return this.storage.mutate((items, events) => {
      const unique = [...new Set(eventIds)];
      const selected = events.filter((event) => unique.includes(event.eventId));
      if (unique.length !== eventIds.length || selected.length !== unique.length
        || selected.some((event) => event.ownerConversationId !== ownerConversationId)) {
        return { items, events, result: false };
      }
      const ids = new Set(unique);
      return {
        items,
        events: events.map((event) => ids.has(event.eventId)
          ? { ...event, acknowledgedAt: event.acknowledgedAt ?? acknowledgedAt } : event),
        result: true,
      };
    });
  }

  async clearEvents(ownerConversationId: string, eventIds: readonly string[]): Promise<boolean> {
    return this.storage.mutate((items, events) => {
      const ids = new Set(eventIds);
      if (ids.size !== eventIds.length || ids.size === 0 || ids.size > CODEX_BRIDGE_WATCH_ACK_EVENT_IDS_LIMIT
        || events.some((event) => ids.has(event.eventId) && event.ownerConversationId !== ownerConversationId)) {
        return { items, events, result: false };
      }
      return { items, events: events.filter((event) => !ids.has(event.eventId)), result: true };
    });
  }

  async restore(): Promise<void> {
    const items = await this.list();
    await this.syncAlarm(items);
    if (items.some((item) => item.enabled)) await this.refresh('background');
  }

  async refreshForeground(): Promise<void> { this.foregroundUntil = this.now() + 35_000; await this.refresh('foreground'); }
  requestForegroundRefresh(): void { this.foregroundRefreshQueue.request(); }
  async refreshAlarm(): Promise<void> { await this.refresh('background'); }
  scheduleTargetRequest<T>(targetId: string, operation: () => Promise<T>): Promise<T> {
    return this.withTarget(targetId, () => this.withRequestSlot(operation));
  }

  private async refresh(cadence: PollCadence, force = false): Promise<void> {
    let access: CodexBridgeMonitorAccess;
    try {
      access = await this.resolveAccess();
    } catch {
      access = { connectionId: null, failure: 'settings-unavailable' };
    }
    if (!access.connectionId) return;
    const items = await this.list();
    const now = this.now();
    const cadenceNow: PollCadence = cadence === 'foreground' || this.foregroundUntil > now ? 'foreground' : 'background';
    const { interval, due } = selectDueWatchPolls(items, access.connectionId, now, cadenceNow, force,
      this.maxPollsPerCycle, CODEX_BRIDGE_THREAD_MONITOR_FOREGROUND_MS);
    const snapshotRefresh = refreshMissingCodexBridgeWatches(items, access, cadence,
      (item, priority) => this.poll(item, access, cadence, interval, priority));
    const statusRefresh = Promise.all(due.map((item) => this.poll(item, access, cadence, interval,
      cadenceNow === 'foreground' ? 'foreground' : 'candidate')));
    await Promise.all([snapshotRefresh, statusRefresh]);
  }

  private poll(item: CodexBridgeWatchSnapshot, access: CodexBridgeMonitorAccess, cadence: PollCadence,
    interval?: number, priority: CodexBridgeReadPriority = 'background'): Promise<void> {
    const key = codexBridgeWatchKey(item.connectionId, item.targetId, item.threadId);
    const flightKey = `${key}\u0000${item.watchId}`;
    const current = this.pollFlights.get(flightKey);
    if (current) {
      if (priority === 'urgent' && access.readsScheduled && access.readStatus) {
        void access.readStatus(item.targetId, item.threadId, priority).catch(() => {});
      }
      return current;
    }
    const read = async () => {
      const active = (await this.read(item.connectionId, item.targetId, item.threadId))?.watchId === item.watchId;
      if (!active) return;
      if (!access.readStatus) { await this.saveFailure(item, access.failure ?? 'unknown', cadence); return; }
      let status: CodexBridgeThreadStatus;
      try {
        status = access.readsScheduled
          ? await access.readStatus(item.targetId, item.threadId, priority)
          : await access.readStatus(item.targetId, item.threadId);
      } catch (error) {
        await this.saveFailure(item, mapError(error), cadence);
        return;
      }
      if (access.isCurrent && !access.isCurrent()) return;
      try {
        await this.saveSuccess(item, status, cadence, interval);
      } catch { /* Keep the last persisted observation for terminal detection on the next poll. */ }
    };
    const task = access.readsScheduled ? read() : this.withTarget(item.targetId, () => this.withRequestSlot(read));
    this.pollFlights.set(flightKey, task);
    const cleanup = () => {
      if (this.pollFlights.get(flightKey) === task) this.pollFlights.delete(flightKey);
    };
    void task.then(cleanup, cleanup);
    return task;
  }

  private async saveSuccess(item: CodexBridgeWatchSnapshot, status: CodexBridgeThreadStatus, cadence: PollCadence, interval?: number): Promise<void> {
    const now = this.now();
    const result = await this.storage.mutate((items, events) => {
      const index = items.findIndex((candidate) => candidate.watchId === item.watchId
        && codexBridgeWatchKey(candidate.connectionId, candidate.targetId, candidate.threadId)
          === codexBridgeWatchKey(item.connectionId, item.targetId, item.threadId));
      if (index < 0) return { items, events, result: { event: null, unregistered: false } };
      const previous = items[index]!;
      const currentTurnId = status.lastTurn?.turnId ?? null;
      let baselineCaptured = previous.baselineCaptured;
      let baselineTurnKind = previous.baselineTurnKind;
      let baselineTurnId = previous.baselineTurnId;
      let baselineTurnStatus = previous.baselineTurnStatus;
      let turnChange: CodexBridgeWatchTurnChange;
      if (!baselineCaptured) {
        baselineCaptured = true;
        baselineTurnKind = currentTurnId !== null
          ? 'turn'
          : status.state === 'idle' && status.lastTurn === null && status.currentExecution === null ? 'none' : 'unknown';
        baselineTurnId = currentTurnId;
        baselineTurnStatus = status.lastTurn?.status ?? null;
        turnChange = 'baseline';
      } else if (!currentTurnId) {
        turnChange = previous.turnChange === 'gap' ? 'gap' : 'unknown';
      } else if (previous.lastObservedTurnId === currentTurnId) {
        turnChange = previous.turnChange === 'gap' ? 'gap' : 'same';
      } else if (!previous.lastObservedTurnId) {
        if (previous.baselineTurnKind === 'none') {
          const lastSuccessMs = previous.lastSuccessAt === null ? null : Date.parse(previous.lastSuccessAt);
          turnChange = lastSuccessMs !== null && now - lastSuccessMs >= this.gapThresholdMs ? 'gap' : 'advanced';
        } else {
          turnChange = 'unknown';
        }
      } else {
        const lastSuccessMs = previous.lastSuccessAt === null ? null : Date.parse(previous.lastSuccessAt);
        turnChange = lastSuccessMs !== null && now - lastSuccessMs >= this.gapThresholdMs ? 'gap' : 'advanced';
      }
      const success: CodexBridgeWatchSnapshot = {
        ...previous, ...statusEvidence(status), baselineCaptured, baselineTurnKind, baselineTurnId, baselineTurnStatus,
        lastObservedTurnId: currentTurnId ?? previous.lastObservedTurnId,
        turnChange, observedAt: timestamp(now), lastSuccessAt: timestamp(now), fetchOutcome: 'ok',
        nextPollAt: now + (interval ?? (cadence === 'foreground' || this.foregroundUntil > now ? CODEX_BRIDGE_THREAD_MONITOR_FOREGROUND_MS : 30_000)),
        failureCount: 0, terminalHoldReason: null,
      };
      const terminalStatus = detectCodexBridgeTerminalStatus(previous, success);
      const holdReason = terminalStatus ? null : codexBridgeTerminalHoldReason(previous, success, this.gapThresholdMs);
      const next = [...items];
      next[index] = { ...success, terminalHoldReason: holdReason };
      if (!terminalStatus) return { items: next, events, result: { event: null, unregistered: false } };
      const eventKey = codexBridgeTerminalEventKey(success.connectionId, success.targetId, success.threadId,
        success.lastObservedTurnId!);
      const duplicate = events.some((record) => codexBridgeTerminalEventKey(record.connectionId, record.targetId,
        record.threadId, record.turnId) === eventKey);
      const workflowTerminal = verifyWorkflowRootTerminal(success.workflowTerminal, success.threadId, success.lastObservedTurnId!);
      const created: CodexBridgeTerminalEvent | null = duplicate ? null : {
        eventId: this.createEventId(), watchId: success.watchId, connectionId: success.connectionId,
        targetId: success.targetId, threadId: success.threadId, turnId: success.lastObservedTurnId!,
        status: terminalStatus, detectedAt: timestamp(now) ?? new Date(now).toISOString(),
        ...(workflowTerminal ? {
          taskKind: workflowTerminal.taskKind,
          workflowId: workflowTerminal.workflowId,
          runId: workflowTerminal.runId,
          workflowLifecycle: workflowTerminal.workflowLifecycle,
          businessStatus: workflowTerminal.businessStatus,
          terminalEvidenceSource: workflowTerminal.terminalEvidenceSource,
        } : {}),
        notificationState: 'pending', notificationReason: null,
        ownerDeliveryState: success.ownerConversationId ? 'pending' : 'skipped',
        ...(success.ownerConversationId ? { ownerDeliveryAckIndependent: true } : {}),
        ...(success.ownerTabId !== undefined && success.ownerConversationId !== undefined
          && success.ownerMuted !== undefined && success.ownerMuteRevision !== undefined
          ? {
            ownerTabId: success.ownerTabId, ownerConversationId: success.ownerConversationId,
            ownerMuted: success.ownerMuted, ownerMuteRevision: success.ownerMuteRevision,
          } : {}),
      };
      const remaining = items.filter((_, candidateIndex) => candidateIndex !== index);
      return {
        items: remaining,
        events: created ? [...events, created] : events,
        result: { event: created, unregistered: true },
      };
    });
    if (result.unregistered) {
      try {
        await this.syncAlarm();
      } catch {
        // Keep notification delivery independent of alarm API errors.
      }
    }
    if (result.event) {
      if (result.event.taskKind === 'workflow_root') {
        try {
          const verified = verifyWorkflowRootTerminal(statusEvidence(status).workflowTerminal ?? undefined,
            result.event.threadId, result.event.turnId);
          if (verified) await this.storage.saveTerminalMessage(result.event, workflowTerminalMessage(status, verified));
        } catch { /* Message caching must not affect the saved terminal event or watch removal. */ }
      }
      const tasks = [notifyForTerminalEvent(this.storage, this.notification, result.event)];
      if (this.onTerminalEventSaved) tasks.push(Promise.resolve().then(() => this.onTerminalEventSaved!(result.event!)));
      await Promise.allSettled(tasks);
    }
  }

  private async saveFailure(item: CodexBridgeWatchSnapshot, outcome: CodexBridgeWatchFetchOutcome, cadence: PollCadence): Promise<void> {
    const now = this.now();
    await this.storage.mutate((items, events) => {
      const index = items.findIndex((candidate) => candidate.watchId === item.watchId
        && codexBridgeWatchKey(candidate.connectionId, candidate.targetId, candidate.threadId)
          === codexBridgeWatchKey(item.connectionId, item.targetId, item.threadId));
      if (index < 0) return { items, events, result: undefined };
      const previous = items[index]!;
      const failureCount = Math.min(MAX_POLL_FAILURES, previous.failureCount + 1);
      const backoff = Math.min(MAX_BACKOFF_MS, 30_000 * (2 ** Math.min(failureCount - 1, 4)));
      const next = [...items];
      next[index] = {
        ...previous, observedAt: timestamp(now), fetchOutcome: outcome, failureCount,
        nextPollAt: now + Math.max(backoff, cadence === 'foreground' ? CODEX_BRIDGE_THREAD_MONITOR_FOREGROUND_MS : 30_000),
      };
      return { items: next, events, result: undefined };
    });
  }

  private syncAlarm(items?: readonly CodexBridgeWatchSnapshot[]): Promise<void> {
    const operation = this.alarmTail.then(async () => {
      const saved = items ?? await this.list();
      if (saved.some((item) => item.enabled)) {
        if (!await this.alarms.get(CODEX_BRIDGE_THREAD_MONITOR_ALARM)) {
          this.alarms.create(CODEX_BRIDGE_THREAD_MONITOR_ALARM, {
            delayInMinutes: CODEX_BRIDGE_THREAD_MONITOR_MINUTES,
            periodInMinutes: CODEX_BRIDGE_THREAD_MONITOR_MINUTES,
          });
        }
      } else {
        await this.alarms.clear(CODEX_BRIDGE_THREAD_MONITOR_ALARM);
      }
    });
    this.alarmTail = operation.catch(() => undefined);
    return operation;
  }

  private withTarget<T>(targetId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.targetTails.get(targetId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(() => undefined, () => undefined);
    this.targetTails.set(targetId, tail);
    void tail.then(() => {
      if (this.targetTails.get(targetId) === tail) this.targetTails.delete(targetId);
    });
    return result;
  }

  private async withRequestSlot<T>(operation: () => Promise<T>): Promise<T> {
    if (this.activeRequests >= this.maxConcurrentRequests) {
      await new Promise<void>((resolve) => this.requestWaiters.push(resolve));
    }
    this.activeRequests += 1;
    try {
      return await operation();
    } finally {
      this.activeRequests -= 1;
      this.requestWaiters.shift()?.();
    }
  }
}
