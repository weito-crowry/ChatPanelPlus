export const AUTO_WATCH_COMPLETION_TTL_MS = 10 * 60_000;
export const AUTO_WATCH_CANDIDATE_TIMEOUT_MS = 25_000;
export const AUTO_WATCH_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000] as const;

const TRANSIENT_FAILURES = new Set([
  'timeout', 'disconnected', 'read-queue-full', 'http-error', 'unknown', 'unknown-error',
  'runtime-unavailable', 'storage-error',
]);

export function candidateFailureIsRetryable(reason: string): boolean {
  return TRANSIENT_FAILURES.has(reason);
}

export function autoWatchRetryDelay(attempt: number): number {
  const index = Math.max(0, Math.min(AUTO_WATCH_RETRY_DELAYS_MS.length - 1, Math.floor(attempt)));
  return AUTO_WATCH_RETRY_DELAYS_MS[index]!;
}

export type CandidateRetryOutcome<T> = Readonly<{ status: 'ok'; value: T; attempt: number }>
  | Readonly<{ status: 'failed'; reason: string; attempt: number }>
  | Readonly<{ status: 'cancelled'; attempt: number }>;

export type CandidateRetryOptions = Readonly<{
  detectedAt: number;
  isCurrent: () => boolean;
  classify: (value: unknown) => Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>;
  now?: () => number;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
  setTimer?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  signal?: AbortSignal;
  onRetry?: (attempt: number, nextRetryAt: number, reason: string) => void;
}>;

function defaultWait(milliseconds: number, signal: AbortSignal | undefined,
  setTimer: CandidateRetryOptions['setTimer'] = setTimeout,
  clearTimer: CandidateRetryOptions['clearTimer'] = clearTimeout): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimer(() => finish(), milliseconds);
    const finish = () => {
      clearTimer(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    signal?.addEventListener('abort', finish, { once: true });
  });
}

async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number,
  setTimer: CandidateRetryOptions['setTimer'] = setTimeout,
  clearTimer: CandidateRetryOptions['clearTimer'] = clearTimeout,
  signal?: AbortSignal): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    if (signal?.aborted) throw Object.assign(new Error('candidate request cancelled'), { code: 'cancelled' });
    let operationResult: Promise<T>;
    try { operationResult = Promise.resolve(operation()); }
    catch (error) { operationResult = Promise.reject(error); }
    return await Promise.race([
      operationResult,
      new Promise<never>((_, reject) => {
        timeout = setTimer(() => reject(Object.assign(new Error('candidate request timed out'), { code: 'timeout' })), timeoutMs);
      }),
      ...(signal ? [new Promise<never>((_, reject) => {
        abort = () => reject(Object.assign(new Error('candidate request cancelled'), { code: 'cancelled' }));
        signal.addEventListener('abort', abort, { once: true });
      })] : []),
    ]);
  } finally {
    if (timeout !== undefined) clearTimer(timeout);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

export async function retryCandidateLookup<T>(operation: () => Promise<T>, options: CandidateRetryOptions): Promise<CandidateRetryOutcome<T>> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((milliseconds, signal) => defaultWait(milliseconds, signal, options.setTimer, options.clearTimer));
  const deadline = options.detectedAt + AUTO_WATCH_COMPLETION_TTL_MS;
  let attempt = 0;
  while (true) {
    if (options.signal?.aborted || !options.isCurrent()) return { status: 'cancelled', attempt };
    if (now() >= deadline) return { status: 'failed', reason: 'completion-job-expired', attempt };
    let value: T;
    try { value = await withTimeout(operation, options.timeoutMs ?? AUTO_WATCH_CANDIDATE_TIMEOUT_MS,
      options.setTimer, options.clearTimer, options.signal); }
    catch (error) {
      if (options.signal?.aborted) return { status: 'cancelled', attempt };
      const reason = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code : 'runtime-unavailable';
      if (!candidateFailureIsRetryable(reason)) return { status: 'failed', reason, attempt };
      const delay = autoWatchRetryDelay(attempt);
      const nextRetryAt = now() + delay;
      if (nextRetryAt >= deadline) return { status: 'failed', reason: 'completion-job-expired', attempt };
      options.onRetry?.(attempt + 1, nextRetryAt, reason);
      await wait(delay, options.signal);
      if (options.signal?.aborted || !options.isCurrent()) return { status: 'cancelled', attempt };
      attempt += 1;
      continue;
    }
    const classification = options.classify(value);
    if (classification.ok) return { status: 'ok', value, attempt };
    if (!candidateFailureIsRetryable(classification.reason)) {
      return { status: 'failed', reason: classification.reason, attempt };
    }
    const delay = autoWatchRetryDelay(attempt);
    const nextRetryAt = now() + delay;
    if (nextRetryAt >= deadline) return { status: 'failed', reason: 'completion-job-expired', attempt };
    options.onRetry?.(attempt + 1, nextRetryAt, classification.reason);
    await wait(delay, options.signal);
    if (options.signal?.aborted || !options.isCurrent()) return { status: 'cancelled', attempt };
    attempt += 1;
  }
}
