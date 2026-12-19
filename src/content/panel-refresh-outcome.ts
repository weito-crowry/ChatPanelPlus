import type { PanelRefreshReadResult } from './panel-refresh-coordinator.ts';
import { isExtensionContextInvalidatedError } from '../shared/extension-context-error.ts';

const TERMINAL_READ_FAILURES = new Set([
  'invalid-request', 'invalid-response', 'protocol-error', 'permission-required', 'authentication-required',
  'forbidden', 'invalid-endpoint', 'invalid-settings', 'settings-unavailable', 'context-invalidated',
]);

export function isExtensionContextInvalidated(error: unknown): boolean {
  return isExtensionContextInvalidatedError(error);
}

export function panelReadFailure(reason: string): PanelRefreshReadResult {
  return { ok: false, retryable: !TERMINAL_READ_FAILURES.has(reason), reason };
}

export function panelReadFailureFromException(error: unknown): PanelRefreshReadResult {
  return isExtensionContextInvalidated(error)
    ? { ok: false, retryable: false, reason: 'context-invalidated' }
    : panelReadFailure('runtime-unavailable');
}
