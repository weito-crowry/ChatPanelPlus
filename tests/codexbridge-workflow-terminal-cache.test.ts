import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX,
  CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX,
  CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY,
  CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES,
  type CodexBridgeTerminalEvent,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { CodexBridgeWorkflowTerminalCache } from '../src/background/thread-monitor-terminal-cache.ts';
import { CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS } from '../src/background/codexbridge-final-answer.ts';

class MemoryStorage {
  readonly values: Record<string, unknown> = {};
  fail = false;
  async get(keys: string[]): Promise<Record<string, unknown>> {
    return Object.fromEntries(keys.filter((key) => key in this.values).map((key) => [key, structuredClone(this.values[key])]));
  }
  async set(items: Record<string, unknown>): Promise<void> {
    if (this.fail && CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY in items) throw new Error('quota exceeded');
    Object.assign(this.values, structuredClone(items));
  }
}

function event(index: number, detectedAt = new Date(Date.UTC(2026, 0, index + 1)).toISOString()): CodexBridgeTerminalEvent {
  const workflowId = `6d7b83f6-227f-430f-92ef-0aca0feefd${String(index).padStart(2, '0')}`;
  const runId = `run-${index.toString(16).padStart(32, '0')}`;
  return {
    eventId: `event-${index}`, watchId: `watch-${index}`, connectionId: 'connection-A', targetId: 'target-root',
    threadId: `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${workflowId}`,
    turnId: `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${runId}`,
    status: 'completed', taskKind: 'workflow_root', workflowId, runId, workflowLifecycle: 'succeeded',
    businessStatus: 'READY_FOR_REVIEW', terminalEvidenceSource: 'persisted_workflow_run',
    detectedAt, notificationState: 'pending', notificationReason: null,
  };
}

function encodedEntryBytes(item: CodexBridgeTerminalEvent, text: string): number {
  const value = {
    [CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]: { version: 1, items: [{
      eventId: item.eventId, connectionId: item.connectionId, targetId: item.targetId,
      threadId: item.threadId, turnId: item.turnId, workflowId: item.workflowId, runId: item.runId,
      workflowLifecycle: item.workflowLifecycle, businessStatus: item.businessStatus,
      terminalEvidenceSource: item.terminalEvidenceSource,
      text, reflected: false, storedAt: item.detectedAt,
    }] },
  };
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function exactMaximumText(item: CodexBridgeTerminalEvent): string {
  const prefix = '漢🙂'.repeat(10_000);
  const maxNulls = CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS - prefix.length;
  let low = 0;
  let high = maxNulls;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encodedEntryBytes(item, prefix + '\0'.repeat(middle)) <= CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES) low = middle;
    else high = middle - 1;
  }
  const base = prefix + '\0'.repeat(low);
  const remaining = CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES - encodedEntryBytes(item, base);
  const exact = base + 'x'.repeat(remaining);
  assert.ok(exact.length <= CODEX_BRIDGE_FINAL_ANSWER_MAX_CHARS);
  assert.equal(encodedEntryBytes(item, exact), CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES);
  return exact;
}

test('cache includes key and metadata in its exact UTF-8 quota; Japanese and emoji at the boundary are preserved', async () => {
  const storage = new MemoryStorage();
  const cache = new CodexBridgeWorkflowTerminalCache(storage);
  const item = event(1);
  const exact = exactMaximumText(item);
  assert.equal(await cache.save(item, exact), true);
  assert.equal(await cache.read(item), exact);
  const over = exact + 'x';
  assert.equal(encodedEntryBytes(item, over), CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES + 1);
  assert.equal(await cache.save(item, over), false);
  assert.equal(await cache.read(item), exact);
  const saved = storage.values[CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY];
  assert.ok(new TextEncoder().encode(JSON.stringify({ [CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_KEY]: saved })).byteLength
    <= CODEX_BRIDGE_WORKFLOW_TERMINAL_CACHE_MAX_BYTES);
});

test('reflected entries evict before older unreflected entries, while the new item remains cached', async () => {
  const storage = new MemoryStorage();
  const cache = new CodexBridgeWorkflowTerminalCache(storage);
  const unreflected = event(2, '2025-01-01T00:00:00.000Z');
  const reflected = event(3, '2025-01-02T00:00:00.000Z');
  const newest = event(4, '2025-01-03T00:00:00.000Z');
  const text = '🙂'.repeat(125_000);
  assert.equal(await cache.save(unreflected, text), true);
  assert.equal(await cache.save(reflected, text), true);
  assert.equal(await cache.markReflected(reflected), true);
  assert.equal(await cache.save(newest, text), true);
  assert.equal(await cache.read(reflected), null);
  assert.equal(await cache.read(unreflected), text);
  assert.equal(await cache.read(newest), text);
});

test('a single over-quota item is not saved and malformed Unicode is rejected', async () => {
  const storage = new MemoryStorage();
  const cache = new CodexBridgeWorkflowTerminalCache(storage);
  const item = event(5);
  assert.equal(await cache.save(item, '\0'.repeat(200_000)), false);
  assert.equal(await cache.save(item, '\ud800'), false);
  assert.equal(await cache.read(item), null);
});

test('quota errors leave cache misses available for status re-fetch', async () => {
  const storage = new MemoryStorage();
  const cache = new CodexBridgeWorkflowTerminalCache(storage);
  storage.fail = true;
  const item = event(6);
  assert.equal(await cache.save(item, 'message'), false);
  assert.equal(await cache.read(item), null);
});

test('parallel cache updates serialize without losing entries, and a new worker reads saved text', async () => {
  const storage = new MemoryStorage();
  const cache = new CodexBridgeWorkflowTerminalCache(storage);
  const items = Array.from({ length: 8 }, (_, index) => event(index + 10));
  const results = await Promise.all(items.map((item) => cache.save(item, `終端🙂 ${item.eventId}`)));
  assert.ok(results.every(Boolean));
  const restarted = new CodexBridgeWorkflowTerminalCache(storage);
  for (const item of items) assert.equal(await restarted.read(item), `終端🙂 ${item.eventId}`);
});

test('event and Workflow/Run identity mismatches never return cached text', async () => {
  const storage = new MemoryStorage();
  const cache = new CodexBridgeWorkflowTerminalCache(storage);
  const item = event(7);
  assert.equal(await cache.save(item, 'bound answer'), true);
  assert.equal(await cache.read({ ...item, workflowId: event(8).workflowId }), null);
  assert.equal(await cache.read({ ...item, connectionId: 'connection-B' }), null);
  assert.equal(await cache.read({ ...item, runId: event(8).runId }), null);
  assert.equal(await cache.read({ ...item, threadId: 'different-thread' }), null);
});
