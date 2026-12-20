import type { CodexBridgeThread } from '../shared/codexbridge-mcp-protocol.ts';
import { codexBridgeReadErrorLabel } from './codexbridge-read-error-label.ts';
import { filterRunningOnlyWorkflowRoots } from './codexbridge-thread-order.ts';

export type RunningThreadSummaryStatus = 'loading' | 'ready' | 'stale' | 'unknown' | 'unsupported' | 'error';
export type RunningThreadSummary = Readonly<{
  connectionId?: string | null;
  targetId: string | null;
  threads: readonly CodexBridgeThread[] | null;
  status: RunningThreadSummaryStatus;
  observedAt?: string | null;
  failureReason?: string;
  refreshing?: boolean;
}>;
export type BridgeConnectionState = 'loading' | 'connected' | 'error';
export type RunningThreadCountView = Readonly<{ value: number | '—'; title: string }>;

export function staleRunningThreadSummary(targetId: string | null, connectionId: string | null,
  previous: RunningThreadSummary, failureReason?: string, refreshing = false): RunningThreadSummary {
  const sameScope = connectionId !== null && previous.connectionId === connectionId
    && previous.targetId === targetId && previous.threads !== null;
  if (sameScope && failureReason !== 'running-only-unsupported') {
    return { ...previous, status: 'stale', refreshing, failureReason };
  }
  return { targetId, connectionId, threads: null,
    status: failureReason === 'running-only-unsupported' ? 'unsupported' : failureReason ? 'error' : 'loading',
    ...(failureReason ? { failureReason } : {}), refreshing };
}

const RUNNING_COUNT_TITLE = '選択中の対象に対するBridgeの実行中一覧です（確定・推定を含む）。';

function lastSuccessLabel(observedAt: string | null | undefined): string {
  if (!observedAt) return '最終成功時刻: 不明';
  const timestamp = Date.parse(observedAt);
  return Number.isFinite(timestamp)
    ? `最終成功時刻: ${new Date(timestamp).toLocaleString('ja-JP')}` : '最終成功時刻: 不明';
}

export function formatRunningThreadCount(
  summary: RunningThreadSummary,
  targetId: string | null,
  connectionState: BridgeConnectionState,
  connectionId?: string | null,
): RunningThreadCountView {
  if (!targetId) return { value: '—', title: '対象マシンが選択されていません。' };
  if (summary.targetId !== targetId) return { value: '—', title: '対象マシン切替後の実行中一覧を取得中です。' };
  if (connectionId !== undefined && summary.connectionId !== connectionId) {
    const failure = summary.failureReason ? ` ${codexBridgeReadErrorLabel(summary.failureReason)}` : '';
    return { value: '—', title: `接続切替後の実行中一覧を取得中です。${failure}` };
  }
  if (summary.threads) {
    const count = filterRunningOnlyWorkflowRoots(summary.threads).length;
    if (summary.status === 'ready' && !summary.refreshing && connectionState === 'connected') {
      return { value: count, title: RUNNING_COUNT_TITLE };
    }
    const state = summary.refreshing ? '更新中' : summary.failureReason
      ? `一時取得失敗: ${codexBridgeReadErrorLabel(summary.failureReason)}`
      : connectionState === 'connected' ? '最新状態を確認できていません' : 'Bridge接続を再確認中です';
    return { value: count, title: `古い件数を表示しています（${state}）。${lastSuccessLabel(summary.observedAt)}` };
  }
  if (summary.status === 'stale') return { value: '—', title: '実行中一覧は古いデータです。最新状態を確認できていません。' };
  if (summary.status === 'unknown') return { value: '—', title: '実行中threadの状態は未確認です。' };
  if (summary.status === 'unsupported') return { value: '—', title: 'Bridge更新待ちです。running_onlyに未対応です。' };
  if (summary.status === 'error') return { value: '—', title: summary.failureReason
    ? `Bridgeの実行中一覧を取得できませんでした。${codexBridgeReadErrorLabel(summary.failureReason)}`
    : 'Bridgeの実行中一覧を取得できませんでした。' };
  if (connectionState !== 'connected') return { value: '—', title: 'Bridge接続を確認できていません。' };
  return { value: '—', title: '実行中一覧を取得中です。' };
}
