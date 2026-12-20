import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatRunningThreadCount, staleRunningThreadSummary, type RunningThreadSummary,
} from '../src/content/codexbridge-running-summary.ts';
import { CodexBridgeRunningSummaryState } from '../src/content/codexbridge-running-summary-state.ts';

function summary(status: RunningThreadSummary['status'], threads: RunningThreadSummary['threads']): RunningThreadSummary {
  return { targetId: 'target', threads, status };
}

test('freshな実行中snapshotの0件と複数件をそのまま件数表示する', () => {
  assert.equal(formatRunningThreadCount(summary('ready', []), 'target', 'connected').value, 0);
  assert.equal(formatRunningThreadCount(summary('ready', [
    { targetId: 'target', id: 'one', title: null, preview: null, cwd: null, updatedAt: null,
      currentExecution: null, lastTurn: null, needsAttention: null },
    { targetId: 'target', id: 'two', title: null, preview: null, cwd: null, updatedAt: null,
      currentExecution: null, lastTurn: null, needsAttention: null },
  ]), 'target', 'connected').value, 2);
});

test('更新中と一時失敗時は同じ接続・対象の最終成功件数を残し、理由と時刻を示す', () => {
  const lastSuccess = { ...summary('ready', []), connectionId: 'connection-a', observedAt: '2026-11-24T00:00:00.000Z' };
  const refreshing = staleRunningThreadSummary('target', 'connection-a', lastSuccess, undefined, true);
  const refreshingView = formatRunningThreadCount(refreshing, 'target', 'connected', 'connection-a');
  assert.equal(refreshingView.value, 0);
  assert.match(refreshingView.title, /更新中/);
  assert.match(refreshingView.title, /最終成功時刻/);

  const failed = staleRunningThreadSummary('target', 'connection-a', refreshing, 'timeout');
  const failedView = formatRunningThreadCount(failed, 'target', 'connected', 'connection-a');
  assert.equal(failedView.value, 0);
  assert.match(failedView.title, /古い件数/);
  assert.match(failedView.title, /タイムアウト/);
  assert.match(failedView.title, /最終成功時刻/);
});

test('初回失敗と対象・接続切替では古い値を表示しない', () => {
  const initial = formatRunningThreadCount({ targetId: 'target', connectionId: 'connection-a',
    threads: null, status: 'error', failureReason: 'timeout' }, 'target', 'connected', 'connection-a');
  assert.equal(initial.value, '—');
  assert.match(initial.title, /タイムアウト/);
  const connectionChanged = formatRunningThreadCount({ targetId: 'target', connectionId: null,
    threads: null, status: 'error', failureReason: 'connection-changed' }, 'target', 'connected', 'connection-a');
  assert.match(connectionChanged.title, /接続/);

  const previous = { ...summary('ready', []), connectionId: 'connection-a' };
  const targetSwitch = staleRunningThreadSummary('target-b', 'connection-a', previous);
  const connectionSwitch = staleRunningThreadSummary('target', 'connection-b', previous);
  assert.equal(targetSwitch.threads, null);
  assert.equal(connectionSwitch.threads, null);
  assert.equal(formatRunningThreadCount(previous, 'target-b', 'connected', 'connection-a').value, '—');
  assert.equal(formatRunningThreadCount(previous, 'target', 'connected', 'connection-b').value, '—');
});

test('ready回復は古い件数とfailure理由を置き換える', () => {
  const previous = { ...summary('ready', []), connectionId: 'connection-a', observedAt: '2026-11-24T00:00:00.000Z' };
  const failed = staleRunningThreadSummary('target', 'connection-a', previous, 'timeout');
  const recovered = { ...summary('ready', [{ targetId: 'target', id: 'one', title: null, preview: null,
    cwd: null, updatedAt: null, currentExecution: null, lastTurn: null, needsAttention: null }]),
  connectionId: 'connection-a', observedAt: '2026-11-24T00:01:00.000Z' };
  const view = formatRunningThreadCount(recovered, 'target', 'connected', 'connection-a');
  assert.equal(view.value, 1);
  assert.doesNotMatch(view.title, /timeout|古い件数/);
  assert.equal(failed.failureReason, 'timeout');
});

test('遅延応答は接続切替後に破棄し、同一scopeの失敗後は次の成功で回復する', () => {
  const state = new CodexBridgeRunningSummaryState();
  state.setConnectionId('connection-a');
  const first = state.begin('target');
  assert.equal(state.complete(first, 'target', { ...summary('ready', []), connectionId: 'connection-a',
    observedAt: '2026-11-24T00:00:00.000Z' }), true);

  const pending = state.begin('target');
  assert.equal(state.summary.refreshing, true);
  assert.equal(formatRunningThreadCount(state.summary, 'target', 'connected', 'connection-a').value, 0);
  assert.match(formatRunningThreadCount(state.summary, 'target', 'connected', 'connection-a').title, /更新中/);
  assert.equal(state.complete(pending, 'target', { ...summary('error', null), connectionId: 'connection-a',
    failureReason: 'timeout' }), true);
  assert.equal(formatRunningThreadCount(state.summary, 'target', 'connected', 'connection-a').value, 0);
  assert.equal(state.summary.failureReason, 'timeout');

  const recovery = state.begin('target');
  assert.equal(state.complete(recovery, 'target', { ...summary('ready', [
    { targetId: 'target', id: 'one', title: null, preview: null, cwd: null, updatedAt: null,
      currentExecution: null, lastTurn: null, needsAttention: null },
  ]), connectionId: 'connection-a', observedAt: '2026-11-24T00:01:00.000Z' }), true);
  assert.equal(formatRunningThreadCount(state.summary, 'target', 'connected', 'connection-a').value, 1);
  assert.equal(state.summary.failureReason, undefined);

  const late = state.begin('target');
  state.setConnectionId('connection-b');
  state.invalidate('target');
  assert.equal(state.complete(late, 'target', { ...summary('ready', []), connectionId: 'connection-a' }), false);
  assert.equal(state.summary.connectionId, 'connection-b');
  assert.equal(state.summary.threads, null);
});

test('staleなsnapshotでthread配列がない場合は件数を捏造しない', () => {
  const view = formatRunningThreadCount({ ...summary('stale', null), observedAt: '2026-11-24T00:00:00.000Z' }, 'target', 'connected');
  assert.equal(view.value, '—');
  assert.match(view.title, /古い/);
});

test('未取得状態と取得失敗を0件やloadingと区別する', () => {
  const unknown = formatRunningThreadCount({ targetId: 'target', threads: null, status: 'unknown' }, 'target', 'connected');
  const error = formatRunningThreadCount({ targetId: 'target', threads: null, status: 'error' }, 'target', 'connected');
  assert.equal(unknown.value, '—');
  assert.match(unknown.title, /未確認/);
  assert.equal(error.value, '—');
  assert.match(error.title, /取得できません/);
});
