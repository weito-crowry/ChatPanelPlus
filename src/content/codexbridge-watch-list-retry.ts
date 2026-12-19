export type WatchListRetryStatus = 'idle' | 'in_flight' | 'waiting_retry' | 'terminal_failure';

export type WatchListRetrySnapshot = Readonly<{
  status: WatchListRetryStatus;
  retryAttempt: number;
  nextRetryAt: number | null;
  failureReason: string | null;
  routeId: string | null;
  routeGeneration: number;
}>;

export type WatchListRetryScheduler = Readonly<{
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}>;

export function initialWatchListRetrySnapshot(routeId: string | null, routeGeneration: number): WatchListRetrySnapshot {
  return { status: 'idle', retryAttempt: 0, nextRetryAt: null, failureReason: null, routeId, routeGeneration };
}

const RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000] as const;

export function watchListRetryDelayMs(attempt: number): number {
  const index = Math.max(0, Math.floor(attempt) - 1);
  return RETRY_DELAYS_MS[Math.min(index, RETRY_DELAYS_MS.length - 1)]!;
}

export function watchListRetryRemainingSeconds(nextRetryAt: number | null, now: number): number | null {
  return nextRetryAt === null ? null : Math.max(0, Math.ceil((nextRetryAt - now) / 1_000));
}

export function watchListRetryStatusLabel(status: WatchListRetryStatus, remainingSeconds: number | null): string | null {
  if (status === 'waiting_retry') return `自動再試行まで残り${remainingSeconds ?? 0}秒です。`;
  if (status === 'in_flight') return '監視一覧を再取得中です。';
  if (status === 'terminal_failure') return '恒久的な失敗のため自動再試行を停止しました。';
  return null;
}

export function scheduleWatchListRetry(nextRetryAt: number, now: () => number, scheduler: WatchListRetryScheduler,
  isCurrent: () => boolean, onDue: () => void): () => void {
  let timeout: unknown;
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    scheduler.clearTimeout(timeout);
  };
  const checkDeadline = () => {
    if (cancelled) return;
    if (!isCurrent()) { cancel(); return; }
    const remaining = nextRetryAt - now();
    if (remaining > 0) {
      timeout = scheduler.setTimeout(checkDeadline, remaining);
      return;
    }
    cancel();
    onDue();
  };
  timeout = scheduler.setTimeout(checkDeadline, Math.max(0, nextRetryAt - now()));
  return cancel;
}
