export type PanelRefreshReadResult = Readonly<{ ok: true }> | Readonly<{ ok: false; retryable: boolean; reason: string }>
  | Readonly<{ skipped: true }>;
export type PanelRefreshMode = 'manual' | 'retry';
export type PanelRefreshReaderContext = Readonly<{
  routeIdentity: string | null;
  epoch: number;
  mode: PanelRefreshMode;
  isCurrent: () => boolean;
}>;
export type PanelRefreshReader = (context: PanelRefreshReaderContext) => Promise<PanelRefreshReadResult> | PanelRefreshReadResult;
export type PanelRefreshScheduler = Readonly<{
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}>;
export type PanelRefreshSnapshot = Readonly<{
  routeIdentity: string | null;
  epoch: number;
  status: 'idle' | 'refreshing' | 'success' | 'partial' | 'failed' | 'waiting_retry';
  nextRetryAt: number | null;
  failures: readonly string[];
}>;

type ReaderEntry = {
  reader: PanelRefreshReader;
  attempt: number;
  nextRetryAt: number | null;
  failureReason: string | null;
  terminal: boolean;
};
type ActiveRun = {
  routeIdentity: string | null;
  routeEpoch: number;
  epoch: number;
  mode: PanelRefreshMode;
  promise: Promise<PanelRefreshSnapshot> | null;
};
type ManualFollowup = Readonly<{
  routeIdentity: string | null;
  routeEpoch: number;
  promise: Promise<PanelRefreshSnapshot>;
  resolve: (snapshot: PanelRefreshSnapshot) => void;
}>;

const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000] as const;
const defaultScheduler: PanelRefreshScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function retryDelay(attempt: number): number {
  return RETRY_DELAYS_MS[Math.min(Math.max(0, Math.floor(attempt) - 1), RETRY_DELAYS_MS.length - 1)]!;
}

function emptySnapshot(routeIdentity: string | null, epoch: number): PanelRefreshSnapshot {
  return { routeIdentity, epoch, status: 'idle', nextRetryAt: null, failures: [] };
}

export class PanelRefreshCoordinator {
  private readonly now: () => number;
  private readonly scheduler: PanelRefreshScheduler;
  private readonly readers = new Map<string, ReaderEntry>();
  private readonly listeners = new Set<() => void>();
  private routeIdentity: string | null = null;
  private routeEpoch = 0;
  private epoch = 0;
  private active: ActiveRun | null = null;
  private manualFollowup: ManualFollowup | null = null;
  private retryTimer: unknown = null;
  private snapshot = emptySnapshot(null, 0);

  constructor(options: Readonly<{ now?: () => number; scheduler?: PanelRefreshScheduler }> = {}) {
    this.now = options.now ?? Date.now;
    this.scheduler = options.scheduler ?? defaultScheduler;
  }

  getSnapshot = (): PanelRefreshSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setRoute(routeIdentity: string | null): void {
    if (this.routeIdentity === routeIdentity) return;
    this.routeIdentity = routeIdentity;
    this.routeEpoch += 1;
    this.epoch += 1;
    this.active = null;
    this.cancelManualFollowup();
    this.clearRetryTimer();
    for (const entry of this.readers.values()) {
      entry.attempt = 0;
      entry.nextRetryAt = null;
      entry.failureReason = null;
      entry.terminal = false;
    }
    this.publish(emptySnapshot(routeIdentity, this.epoch));
  }

  register(id: string, reader: PanelRefreshReader): () => void {
    const previous = this.readers.get(id);
    const entry: ReaderEntry = previous
      ? { ...previous, reader }
      : { reader, attempt: 0, nextRetryAt: null, failureReason: null, terminal: false };
    this.readers.set(id, entry);
    return () => {
      if (this.readers.get(id) !== entry) return;
      this.readers.delete(id);
      if (this.readers.size === 0) this.cancelManualFollowup();
      this.scheduleRetryTimer();
    };
  }

  report(id: string, result: PanelRefreshReadResult): void {
    const entry = this.readers.get(id);
    if (!entry) return;
    this.applyResult(entry, result);
    this.updateRetrySnapshot();
    this.scheduleRetryTimer();
  }

  refresh(): Promise<PanelRefreshSnapshot> {
    if (this.active?.promise) {
      if (this.active.mode === 'manual') return this.active.promise;
      if (this.manualFollowup) return this.manualFollowup.promise;
      let resolve!: (snapshot: PanelRefreshSnapshot) => void;
      const promise = new Promise<PanelRefreshSnapshot>((done) => { resolve = done; });
      this.manualFollowup = { routeIdentity: this.routeIdentity, routeEpoch: this.routeEpoch, promise, resolve };
      return promise;
    }
    return this.startRun([...this.readers.entries()], 'manual');
  }

  invalidate(): void {
    this.epoch += 1;
    this.active = null;
    this.cancelManualFollowup();
    this.clearRetryTimer();
    for (const entry of this.readers.values()) {
      entry.attempt = 0;
      entry.nextRetryAt = null;
      entry.failureReason = null;
      entry.terminal = false;
    }
    this.publish(emptySnapshot(this.routeIdentity, this.epoch));
  }

  wake(): void {
    if (this.active) return;
    this.runDueReaders();
  }

  private applyResult(entry: ReaderEntry, result: PanelRefreshReadResult): void {
    if ('skipped' in result) {
      entry.attempt = 0;
      entry.nextRetryAt = null;
      entry.failureReason = null;
      entry.terminal = false;
    } else if (result.ok) {
      entry.attempt = 0;
      entry.nextRetryAt = null;
      entry.failureReason = null;
      entry.terminal = false;
    } else if (result.retryable) {
      entry.attempt += 1;
      entry.nextRetryAt = this.now() + retryDelay(entry.attempt);
      entry.failureReason = result.reason;
      entry.terminal = false;
    } else {
      entry.nextRetryAt = null;
      entry.failureReason = result.reason;
      entry.terminal = true;
    }
  }

  private startRun(entries: Array<[string, ReaderEntry]>, mode: PanelRefreshMode): Promise<PanelRefreshSnapshot> {
    if (mode === 'manual') {
      this.clearRetryTimer();
      for (const entry of this.readers.values()) entry.nextRetryAt = null;
    }
    const run: ActiveRun = { routeIdentity: this.routeIdentity, routeEpoch: this.routeEpoch,
      epoch: ++this.epoch, mode, promise: null };
    this.active = run;
    this.publish({ ...this.snapshot, routeIdentity: run.routeIdentity, epoch: run.epoch, status: 'refreshing', nextRetryAt: null });
    run.promise = this.executeRun(run, entries);
    return run.promise;
  }

  private async executeRun(run: ActiveRun, entries: Array<[string, ReaderEntry]>): Promise<PanelRefreshSnapshot> {
    for (const [, entry] of entries) {
      if (!this.isCurrent(run)) break;
      const context: PanelRefreshReaderContext = {
        routeIdentity: run.routeIdentity,
        epoch: run.epoch,
        mode: run.mode,
        isCurrent: () => this.isCurrent(run),
      };
      let result: PanelRefreshReadResult;
      try { result = await entry.reader(context); }
      catch { result = { ok: false, retryable: true, reason: 'reader-error' }; }
      if (!this.isCurrent(run)) break;
      this.applyResult(entry, result);
      this.updateRetrySnapshot();
    }
    if (this.isCurrent(run)) {
      this.active = null;
      this.updateRetrySnapshot();
      const followup = this.manualFollowup;
      if (followup) {
        this.manualFollowup = null;
        if (followup.routeEpoch === this.routeEpoch && followup.routeIdentity === this.routeIdentity) {
          const manualRun = this.startRun([...this.readers.entries()], 'manual');
          void manualRun.then(followup.resolve);
        } else followup.resolve(this.snapshot);
      } else this.scheduleRetryTimer();
    }
    return this.snapshot;
  }

  private isCurrent(run: ActiveRun): boolean {
    return this.active === run && this.routeEpoch === run.routeEpoch && this.routeIdentity === run.routeIdentity;
  }

  private runDueReaders(): void {
    if (this.active) { this.scheduleRetryTimer(); return; }
    const now = this.now();
    const due = [...this.readers.entries()].filter(([, entry]) => entry.nextRetryAt !== null && entry.nextRetryAt <= now);
    if (!due.length) { this.scheduleRetryTimer(); return; }
    for (const [, entry] of due) entry.nextRetryAt = null;
    void this.startRun(due, 'retry');
  }

  private updateRetrySnapshot(): void {
    const deadlines = [...this.readers.values()].flatMap((entry) => entry.nextRetryAt === null ? [] : [entry.nextRetryAt]);
    const failures = [...this.readers.values()].flatMap((entry) => entry.failureReason ? [entry.failureReason] : []);
    const hasTerminalFailure = [...this.readers.values()].some((entry) => entry.terminal);
    const nextRetryAt = deadlines.length ? Math.min(...deadlines) : null;
    const status: PanelRefreshSnapshot['status'] = this.active ? 'refreshing'
      : nextRetryAt !== null && hasTerminalFailure ? 'partial' : nextRetryAt !== null ? 'waiting_retry'
      : failures.length ? 'failed' : this.snapshot.status === 'idle' ? 'idle' : 'success';
    this.publish({ routeIdentity: this.routeIdentity, epoch: this.epoch, status, nextRetryAt, failures: [...new Set(failures)] });
  }

  private scheduleRetryTimer(): void {
    this.clearRetryTimer();
    if (this.active) return;
    const deadlines = [...this.readers.values()].flatMap((entry) => entry.nextRetryAt === null ? [] : [entry.nextRetryAt]);
    if (!deadlines.length) return;
    const next = Math.min(...deadlines);
    this.retryTimer = this.scheduler.setTimeout(() => {
      this.retryTimer = null;
      this.runDueReaders();
    }, Math.max(0, next - this.now()));
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    this.scheduler.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private cancelManualFollowup(): void {
    const pending = this.manualFollowup;
    this.manualFollowup = null;
    pending?.resolve(emptySnapshot(this.routeIdentity, this.epoch));
  }

  private publish(snapshot: PanelRefreshSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
