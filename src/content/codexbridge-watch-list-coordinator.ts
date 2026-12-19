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

export const CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS = 25_000;
const AUTO_REQUESTS = new Set<WatchListRequestKind>(['foreground', 'storage', 'retry']);

export class WatchListRequestCoordinator {
  private routeId: string | null = null;
  private routeGeneration = 0;
  private generation = 0;
  private active: WatchListRequestToken | null = null;
  private pendingStorageRefresh = false;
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
    this.retryAttempt = 0;
    this.nextRetryAt = null;
    this.failureReason = null;
    this.terminalFailure = false;
  }

  begin(routeId: string, kind: WatchListRequestKind, routeGeneration = 0): WatchListRequestToken | null {
    this.setRoute(routeId, routeGeneration);
    if (this.terminalFailure && AUTO_REQUESTS.has(kind)) return null;
    let requestKind = kind;
    if (kind === 'manual') {
      this.nextRetryAt = null;
      this.terminalFailure = false;
      this.failureReason = null;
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
    return true;
  }

  takePendingStorageRefresh(): boolean {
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
