import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchRunningThreadSummary } from '../src/content/codexbridge-running-summary-loader.ts';
import { formatRunningThreadCount } from '../src/content/codexbridge-running-summary.ts';
import type { CodexBridgeThreadPage, CodexBridgeReadResponse } from '../src/shared/codexbridge-mcp-protocol.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function thread(id: string, lifecycle?: string) {
  return {
    targetId: 'target', id, title: id, preview: null, cwd: null, updatedAt: null,
    currentExecution: lifecycle ? { state: 'unknown', taskKind: 'workflow_root', workflowLifecycle: lifecycle } : null,
    lastTurn: null, needsAttention: null,
  } as unknown as CodexBridgeThreadPage['threads'][number];
}

test('running_only summaryは接続IDを保持し、件数とthread一覧からneeds_reconciliation rootだけ除く', async () => {
  const page: CodexBridgeThreadPage = { threads: [thread('root', 'needs_reconciliation'), thread('unknown')], nextCursor: null };
  const response: CodexBridgeReadResponse<CodexBridgeThreadPage> = {
    ok: true, data: page, runningSnapshot: {
      connectionId: 'connection-a', freshness: 'fresh', observedAt: '2026-12-20T10:00:00.000Z', ageMs: 0, reason: null,
    },
  };
  const summary = await fetchRunningThreadSummary('target', 'foreground', false, async () => response, () => true);
  assert.equal(summary?.connectionId, 'connection-a');
  assert.deepEqual(summary?.threads?.map(({ id }) => id), ['unknown']);
  assert.equal(formatRunningThreadCount(summary!, 'target', 'connected', 'connection-a').value, 1);
});

test('一時失敗の理由と同じconnection identityをsummary loaderから返す', async () => {
  const response: CodexBridgeReadResponse<CodexBridgeThreadPage> = {
    ok: false, reason: 'timeout', runningSnapshot: {
      connectionId: 'connection-a', freshness: 'error', observedAt: '2026-12-20T10:00:00.000Z', ageMs: 0, reason: 'timeout',
    },
  };
  const summary = await fetchRunningThreadSummary('target', 'foreground', false, async () => response, () => true);
  assert.equal(summary?.connectionId, 'connection-a');
  assert.equal(summary?.failureReason, 'timeout');
  assert.equal(summary?.threads, null);
});

test('runtime例外でも呼出時connection identityを保って最終成功件数を使える', async () => {
  const summary = await fetchRunningThreadSummary('target', 'foreground', false,
    async () => { throw new Error('transport unavailable'); }, () => true, 'connection-a');
  assert.equal(summary?.connectionId, 'connection-a');
  assert.equal(summary?.failureReason, 'runtime-unavailable');
});

test('応答が明示するconnection identity欠落を呼出時IDで上書きしない', async () => {
  const response: CodexBridgeReadResponse<CodexBridgeThreadPage> = {
    ok: false, reason: 'connection-changed', runningSnapshot: {
      connectionId: null, freshness: 'error', observedAt: null, ageMs: null, reason: 'connection-changed',
    },
  };
  const summary = await fetchRunningThreadSummary('target', 'foreground', false, async () => response,
    () => true, 'connection-a');
  assert.equal(summary?.connectionId, null);
});

test('target switch中に遅れて届いたrunning_only応答を破棄する', async () => {
  const delayed = deferred<unknown>();
  let current = true;
  const request = fetchRunningThreadSummary('target', 'foreground', false, () => delayed.promise, () => current);
  current = false;
  delayed.resolve({ ok: true, data: { threads: [], nextCursor: null }, runningSnapshot: {
    connectionId: 'connection-a', freshness: 'fresh', observedAt: '2026-12-20T10:00:00.000Z', ageMs: 0, reason: null,
  } });
  assert.equal(await request, null);
});
