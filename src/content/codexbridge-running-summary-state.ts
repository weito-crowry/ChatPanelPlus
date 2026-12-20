import { staleRunningThreadSummary, type RunningThreadSummary } from './codexbridge-running-summary.ts';

export class CodexBridgeRunningSummaryState {
  connectionId: string | null = null;
  generation = 0;
  summary: RunningThreadSummary = { connectionId: null, targetId: null, threads: null, status: 'loading' };

  setConnectionId(connectionId: string | null): boolean {
    if (this.connectionId === connectionId) return false;
    this.connectionId = connectionId;
    this.generation += 1;
    return true;
  }

  invalidate(targetId: string | null, failureReason?: string): RunningThreadSummary {
    this.generation += 1;
    this.summary = staleRunningThreadSummary(targetId, this.connectionId, this.summary,
      failureReason, failureReason === undefined);
    return this.summary;
  }

  begin(targetId: string): number {
    this.generation += 1;
    this.summary = staleRunningThreadSummary(targetId, this.connectionId, this.summary, undefined, true);
    return this.generation;
  }

  isCurrent(generation: number, targetId: string, connectionId: string | null): boolean {
    return this.generation === generation && this.connectionId === connectionId && this.summary.targetId === targetId;
  }

  fail(targetId: string, connectionId: string | null, reason: string): RunningThreadSummary {
    this.summary = staleRunningThreadSummary(targetId, connectionId, this.summary, reason);
    return this.summary;
  }

  complete(generation: number, targetId: string, result: RunningThreadSummary): boolean {
    if (!this.isCurrent(generation, targetId, this.connectionId)) return false;
    if (result.connectionId !== this.connectionId) {
      this.summary = { ...result, threads: null, status: result.status === 'unsupported' ? 'unsupported' : 'error' };
    } else if (!result.threads) this.fail(targetId, result.connectionId ?? null, result.failureReason ?? 'unknown-error');
    else this.summary = { ...result, refreshing: false };
    return true;
  }
}
