import { isTerminalCodexBridgeWatchListFailure, type CodexBridgeWatchListFailureReason } from './codexbridge-watch-response.ts';
import { watchListRetryDelayMs, type WatchListRetrySnapshot, type WatchListRetryStatus } from './codexbridge-watch-list-retry.ts';

export type WatchListRequestKind = 'initial' | 'manual' | 'action' | 'foreground' | 'storage' | 'retry';
export type WatchListRequestToken = Readonly<{
  generation: number;
  routeId: string;
  routeGeneration: number;
  kind: WatchListRequestKind;
}>;
export type WatchListTimeoutScheduler = Readonly<{
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}>;
export type WatchListSendResult<T> = Readonly<{ kind: 'response'; response: T }> |
  Readonly<{ kind: 'timeout' }> | Readonly<{ kind: 'send-error' }>;
type IdleWaiter = Readonly<{ routeId: string; routeGeneration: number; resolve: (current: boolean) => void }>;
type ManualFollowup = {
  promise: Promise<unknown | null>;
  cancel: () => void;
};

export const CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS = 25_000;
const AUTO_REQUESTS = new Set<WatchListRequestKind>(['foreground', 'storage', 'retry']);

export class WatchListRequestCoordinator {
  private routeId: string | null = null;
  private routeGeneration = 0;
  private generation = 0;
  private active: WatchListRequestToken | null = null;
  private pendingStorageRefresh = false;
  private pendingManualFollowup: ManualFollowup | null = null;
  private pendingActionFollowup: ManualFollowup | null = null;
  private readonly idleWaiters = new Set<IdleWaiter>();
  private retryAttempt = 0;
  private nextRetryAt: number | null = null;
  private failureReason: CodexBridgeWatchListFailureReason | null = null;
  private terminalFailure = false;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  setRoute(routeId: string | null, routeGeneration = 0): void {
    if (this.routeId === routeId && this.routeGeneration === routeGeneration) return;
    this.routeId = routeId;
    this.routeGeneration = routeGeneration;
    this.generation += 1;
    this.active = null;
    this.pendingStorageRefresh = false;
    const manualFollowup = this.pendingManualFollowup;
    this.pendingManualFollowup = null;
    manualFollowup?.cancel();
    const actionFollowup = this.pendingActionFollowup;
    this.pendingActionFollowup = null;
    actionFollowup?.cancel();
    this.resolveIdleWaiters(false);
    this.retryAttempt = 0;
    this.nextRetryAt = null;
    this.failureReason = null;
    this.terminalFailure = false;
  }

  begin(routeId: string, kind: WatchListRequestKind, routeGeneration = 0): WatchListRequestToken | null {
    this.setRoute(routeId, routeGeneration);
    if (this.pendingManualFollowup && kind !== 'manual') {
      if (kind === 'storage' || kind === 'action') this.pendingStorageRefresh = true;
      return null;
    }
    if (this.pendingActionFollowup && kind !== 'action') {
      if (kind === 'storage') this.pendingStorageRefresh = true;
      return null;
    }
    if (this.terminalFailure && AUTO_REQUESTS.has(kind)) return null;
    let requestKind = kind;
    if (kind === 'manual') {
      this.nextRetryAt = null;
      this.terminalFailure = false;
      this.failureReason = null;
      this.pendingStorageRefresh = false;
    } else if (kind === 'retry') {
      if (this.nextRetryAt === null || this.now() < this.nextRetryAt) return null;
      this.nextRetryAt = null;
      this.pendingStorageRefresh = false;
    } else if (AUTO_REQUESTS.has(kind) && this.nextRetryAt !== null) {
      if (this.now() < this.nextRetryAt) {
        if (kind === 'storage') this.pendingStorageRefresh = true;
        return null;
      }
      requestKind = 'retry';
      this.nextRetryAt = null;
      this.pendingStorageRefresh = false;
    } else if (kind === 'action' && (this.nextRetryAt !== null || this.terminalFailure)) {
      return null;
    }

    if (this.active) {
      if (kind === 'storage' || kind === 'action') this.pendingStorageRefresh = true;
      return null;
    }
    if (kind === 'action') this.pendingStorageRefresh = false;
    const token = Object.freeze({ generation: ++this.generation, routeId, routeGeneration, kind: requestKind });
    this.active = token;
    return token;
  }

  isCurrent(token: WatchListRequestToken): boolean {
    return this.active === token && this.routeId === token.routeId && this.routeGeneration === token.routeGeneration;
  }

  finish(token: WatchListRequestToken, succeeded: boolean,
    failureReason: CodexBridgeWatchListFailureReason = 'invalid-response'): boolean {
    if (!this.isCurrent(token)) return false;
    this.active = null;
    if (succeeded) {
      this.retryAttempt = 0;
      this.nextRetryAt = null;
      this.failureReason = null;
      this.terminalFailure = false;
    } else {
      this.failureReason = failureReason;
      this.terminalFailure = isTerminalCodexBridgeWatchListFailure(failureReason);
      if (this.terminalFailure) this.nextRetryAt = null;
      else {
        this.retryAttempt += 1;
        this.nextRetryAt = this.now() + watchListRetryDelayMs(this.retryAttempt);
      }
    }
    this.resolveIdleWaiters(true);
    return true;
  }

  runManualFollowup<T>(routeId: string, routeGeneration: number, run: () => Promise<T | null>,
    isCurrent: () => boolean = () => true): Promise<T | null> {
    this.setRoute(routeId, routeGeneration);
    if (!this.isRouteCurrent(routeId, routeGeneration) || !isCurrent()) return Promise.resolve(null);
    if (this.pendingManualFollowup) return this.pendingManualFollowup.promise as Promise<T | null>;

    this.nextRetryAt = null;
    this.failureReason = null;
    this.terminalFailure = false;
    let cancel!: () => void;
    const cancelled = new Promise<null>((resolve) => { cancel = () => resolve(null); });
    const operation = Promise.resolve().then(async () => {
      while (this.isRouteCurrent(routeId, routeGeneration) && isCurrent() && this.active) {
        const current = await this.waitForIdle(routeId, routeGeneration);
        if (!current || !isCurrent()) return null;
      }
      if (!this.isRouteCurrent(routeId, routeGeneration) || !isCurrent()) return null;
      return run();
    }).then((result) => result);
    const promise = Promise.race([operation, cancelled]);
    const pending: ManualFollowup = { promise, cancel };
    this.pendingManualFollowup = pending;
    void promise.then(() => {
      if (this.pendingManualFollowup === pending) this.pendingManualFollowup = null;
    }, () => {
      if (this.pendingManualFollowup === pending) this.pendingManualFollowup = null;
    });
    return promise;
  }

  runActionFollowup<T>(routeId: string, routeGeneration: number, run: () => Promise<T | null>,
    isCurrent: () => boolean = () => true): Promise<T | null> {
    this.setRoute(routeId, routeGeneration);
    if (!this.isRouteCurrent(routeId, routeGeneration) || !isCurrent()) return Promise.resolve(null);
    if (this.pendingActionFollowup) return this.pendingActionFollowup.promise as Promise<T | null>;

    let cancel!: () => void;
    const cancelled = new Promise<null>((resolve) => { cancel = () => resolve(null); });
    const operation = Promise.resolve().then(async () => {
      while (this.isRouteCurrent(routeId, routeGeneration) && isCurrent()) {
        if (this.active) {
          const current = await this.waitForIdle(routeId, routeGeneration);
          if (!current || !isCurrent()) return null;
          continue;
        }
        const manualFollowup = this.pendingManualFollowup;
        if (manualFollowup) {
          await manualFollowup.promise;
          continue;
        }
        break;
      }
      if (!this.isRouteCurrent(routeId, routeGeneration) || !isCurrent()) return null;
      return run();
    }).then((result) => result);
    const promise = Promise.race([operation, cancelled]);
    const pending: ManualFollowup = { promise, cancel };
    this.pendingActionFollowup = pending;
    void promise.then(() => {
      if (this.pendingActionFollowup === pending) this.pendingActionFollowup = null;
    }, () => {
      if (this.pendingActionFollowup === pending) this.pendingActionFollowup = null;
    });
    return promise;
  }

  takePendingStorageRefresh(): boolean {
    if (this.pendingManualFollowup || this.pendingActionFollowup) return false;
    if (!this.pendingStorageRefresh || this.active !== null || this.nextRetryAt !== null || this.terminalFailure) return false;
    this.pendingStorageRefresh = false;
    return true;
  }

  getRetrySnapshot(): WatchListRetrySnapshot {
    const status: WatchListRetryStatus = this.active ? 'in_flight' : this.terminalFailure ? 'terminal_failure'
      : this.nextRetryAt !== null ? 'waiting_retry' : 'idle';
    return { status, retryAttempt: this.retryAttempt, nextRetryAt: this.nextRetryAt,
      failureReason: this.failureReason, routeId: this.routeId, routeGeneration: this.routeGeneration };
  }

  isRouteCurrent(routeId: string, routeGeneration: number): boolean {
    return this.routeId === routeId && this.routeGeneration === routeGeneration;
  }

  isRetryDue(): boolean { return this.nextRetryAt !== null && this.now() >= this.nextRetryAt; }

  private waitForIdle(routeId: string, routeGeneration: number): Promise<boolean> {
    if (!this.isRouteCurrent(routeId, routeGeneration)) return Promise.resolve(false);
    if (!this.active) return Promise.resolve(true);
    return new Promise((resolve) => this.idleWaiters.add({ routeId, routeGeneration, resolve }));
  }

  private resolveIdleWaiters(current: boolean): void {
    for (const waiter of this.idleWaiters) {
      this.idleWaiters.delete(waiter);
      waiter.resolve(current && this.isRouteCurrent(waiter.routeId, waiter.routeGeneration));
    }
  }
}

export async function runManualWatchListFollowup<T>(coordinator: WatchListRequestCoordinator,
  routeId: string, routeGeneration: number, run: () => Promise<T | null>, onComplete: () => void,
  isCurrent: () => boolean = () => true): Promise<T | null> {
  const result = await coordinator.runManualFollowup(routeId, routeGeneration, run, isCurrent);
  if (!coordinator.isRouteCurrent(routeId, routeGeneration) || !isCurrent()) return null;
  onComplete();
  return result;
}

export async function runActionWatchListFollowup<T>(coordinator: WatchListRequestCoordinator,
  routeId: string, routeGeneration: number, run: () => Promise<T | null>, onComplete: () => void,
  isCurrent: () => boolean = () => true): Promise<T | null> {
  const result = await coordinator.runActionFollowup(routeId, routeGeneration, run, isCurrent);
  if (!coordinator.isRouteCurrent(routeId, routeGeneration) || !isCurrent()) return null;
  onComplete();
  return result;
}

const defaultScheduler: WatchListTimeoutScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function sendWatchListRequestWithTimeout<T>(
  send: () => Promise<T> | T,
  timeoutMs = CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS,
  scheduler: WatchListTimeoutScheduler = defaultScheduler,
): Promise<WatchListSendResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: WatchListSendResult<T>) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) scheduler.clearTimeout(timer);
      resolve(result);
    };
    const timer = scheduler.setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    Promise.resolve().then(send).then(
      (response) => finish({ kind: 'response', response }),
      () => finish({ kind: 'send-error' }),
    );
  });
}
