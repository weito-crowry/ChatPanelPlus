import assert from 'node:assert/strict';
import test from 'node:test';
import { CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH, CODEX_BRIDGE_WATCH_LIST } from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { requestCodexBridgeWatchList } from '../src/content/codexbridge-watch-list-request.ts';

const snapshot = { ok: true, data: { items: [], events: [], currentConnectionId: 'connection-A',
  summary: { watchingCount: 0, unacknowledgedThreadCount: 0 } } };

test('automatic retry uses only LIST and does not force a foreground MCP refresh', async () => {
  for (const kind of ['retry', 'storage', 'action', 'initial'] as const) {
    let sent: string | null = null;
    const result = await requestCodexBridgeWatchList(kind, (type) => { sent = type; return snapshot; });
    assert.equal(result.ok, true);
    assert.equal(sent, CODEX_BRIDGE_WATCH_LIST);
  }
});

test('manual and normal foreground reads retain the Issue #31 refresh request', async () => {
  for (const kind of ['manual', 'foreground'] as const) {
    let sent: string | null = null;
    const result = await requestCodexBridgeWatchList(kind, (type) => { sent = type; return snapshot; });
    assert.equal(result.ok, true);
    assert.equal(sent, CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH);
  }
});

test('a runtime rejection becomes a retryable runtime-unavailable failure', async () => {
  const result = await requestCodexBridgeWatchList('retry', () => Promise.reject(new Error('worker unavailable')));
  assert.deepEqual(result, { ok: false, reason: 'runtime-unavailable' });
});

test('only a clear extension context invalidation gets a reload-specific failure', async () => {
  const result = await requestCodexBridgeWatchList('retry', () => Promise.reject(new Error('Extension context invalidated.')));
  assert.deepEqual(result, { ok: false, reason: 'context-invalidated' });
});
