import type { CodexBridgeWatchSnapshot } from './codexbridge-thread-monitor-protocol.ts';

export function deriveCodexBridgeWatchTurnState(snapshot: CodexBridgeWatchSnapshot):
  | 'unknown' | 'baseline' | 'running' | 'in_progress' | 'completed' | 'failed' | 'interrupted' | 'gap' {
  if (snapshot.fetchOutcome !== 'ok' || !snapshot.baselineCaptured
    || snapshot.statusState === 'not_loaded' || snapshot.statusState === 'unknown'
    || snapshot.currentExecutionState === 'estimated_running') return 'unknown';

  const executionState = snapshot.currentExecutionState;
  const executionActive = executionState === 'running' || executionState === 'in_progress';
  const executionEvidence = snapshot.currentExecutionEvidence?.toLowerCase() ?? '';
  if (executionActive) {
    if (executionEvidence !== 'live' || !snapshot.currentExecutionTurnId) return 'unknown';
    if (snapshot.currentExecutionTurnId !== snapshot.lastObservedTurnId) return 'running';
    if (snapshot.turnChange === 'gap') return 'gap';
    return 'in_progress';
  }
  if (snapshot.currentExecutionTurnId
    && snapshot.currentExecutionTurnId !== snapshot.lastObservedTurnId) return 'unknown';
  if (snapshot.turnChange === 'gap') return 'gap';

  if (snapshot.baselineTurnKind === 'none' && snapshot.turnChange === 'baseline'
    && snapshot.lastObservedTurnId === null && snapshot.lastTurnStatus === null) return 'baseline';
  if (snapshot.lastTurnStatus === null) return 'unknown';
  if (snapshot.lastTurnStatus === 'in_progress') return 'in_progress';
  if (!['completed', 'failed', 'interrupted'].includes(snapshot.lastTurnStatus)) return 'unknown';
  if (snapshot.baselineTurnKind === 'unknown' || snapshot.lastObservedTurnId === null) return 'unknown';
  if (snapshot.baselineTurnKind === 'none') {
    return snapshot.turnChange === 'advanced' || snapshot.turnChange === 'same'
      ? snapshot.lastTurnStatus : 'unknown';
  }
  if (snapshot.lastObservedTurnId !== snapshot.baselineTurnId) return snapshot.lastTurnStatus;
  if (snapshot.baselineTurnStatus === 'completed' || snapshot.baselineTurnStatus === 'failed'
    || snapshot.baselineTurnStatus === 'interrupted') return 'baseline';
  return snapshot.lastTurnStatus;
}
