import assert from 'node:assert/strict';
import test from 'node:test';
import { isExtensionContextInvalidated, panelReadFailure, panelReadFailureFromException } from '../src/content/panel-refresh-outcome.ts';

test('read recovery retries temporary Bridge and runtime failures, but stops on permanent setup failures', () => {
  for (const reason of ['timeout', 'disconnected', 'read-queue-full', 'runtime-unavailable', 'storage-error', 'sender-unverified']) {
    assert.deepEqual(panelReadFailure(reason), { ok: false, retryable: true, reason });
  }
  for (const reason of ['invalid-request', 'invalid-response', 'protocol-error', 'permission-required',
    'authentication-required', 'forbidden', 'invalid-endpoint', 'invalid-settings', 'context-invalidated']) {
    assert.deepEqual(panelReadFailure(reason), { ok: false, retryable: false, reason });
  }
});

test('only the exact extension context invalidation gets reload guidance', () => {
  const invalidated = new Error('Extension context invalidated.');
  assert.equal(isExtensionContextInvalidated(invalidated), true);
  assert.deepEqual(panelReadFailureFromException(invalidated), {
    ok: false, retryable: false, reason: 'context-invalidated',
  });
  assert.deepEqual(panelReadFailureFromException(new Error('The message port closed before a response was received.')), {
    ok: false, retryable: true, reason: 'runtime-unavailable',
  });
});
