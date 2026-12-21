import type { CodexBridgeAutoReflectResult } from './codexbridge-terminal-answer-auto-reflect.ts';

export const CODEX_BRIDGE_AUTO_REFLECT_DIAGNOSTIC_STORAGE_KEY = 'codexBridgeTerminalAnswerAutoReflectLastDiagnosticV1';

export type CodexBridgeAutoReflectDiagnostic = Readonly<{
  schemaVersion: 1;
  recordedAt: number;
  status: 'reflected';
}> | Readonly<{
  schemaVersion: 1;
  recordedAt: number;
  status: 'not-reflected';
  reason: string;
  insertionFailure?: string;
  stage?: string;
}>;

export function createCodexBridgeAutoReflectDiagnostic(
  result: CodexBridgeAutoReflectResult,
  recordedAt: number,
): CodexBridgeAutoReflectDiagnostic {
  if (result.status === 'reflected') return { schemaVersion: 1, recordedAt, status: 'reflected' };
  if (result.reason === 'insertion-failed') {
    return {
      schemaVersion: 1,
      recordedAt,
      status: 'not-reflected',
      reason: result.reason,
      insertionFailure: result.insertionFailure,
    };
  }
  if (result.reason === 'unexpected-error') {
    return { schemaVersion: 1, recordedAt, status: 'not-reflected', reason: result.reason, stage: result.stage };
  }
  return { schemaVersion: 1, recordedAt, status: 'not-reflected', reason: result.reason };
}

export function persistCodexBridgeAutoReflectDiagnostic(result: CodexBridgeAutoReflectResult): void {
  const diagnostic = createCodexBridgeAutoReflectDiagnostic(result, Date.now());
  try {
    if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
    void chrome.storage.local.set({ [CODEX_BRIDGE_AUTO_REFLECT_DIAGNOSTIC_STORAGE_KEY]: diagnostic }).catch(() => {});
  } catch { /* Optional local diagnostics must not affect draft insertion. */ }
}
