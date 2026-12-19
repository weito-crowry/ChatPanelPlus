import type { CodexBridgeWatchListFailure } from './codexbridge-watch-list-state.ts';
import { watchListFailureLabel } from './codexbridge-watch-presentation.ts';

type Props = Readonly<{
  failure: CodexBridgeWatchListFailure | null;
  hasSnapshot: boolean;
  lastSuccessAt: number | null;
  connectionKnown: boolean;
  loading: boolean;
  onRetry: () => void;
}>;

export function CodexBridgeWatchListStatus({ failure, hasSnapshot, lastSuccessAt, connectionKnown, loading, onRetry }: Props) {
  if (failure) return <p className="codex-bridge-error" role="alert">
    {watchListFailureLabel(failure)} {hasSnapshot
      ? `保存済み一覧を表示中（最終成功: ${lastSuccessAt === null ? '不明' : new Date(lastSuccessAt).toLocaleString('ja-JP')}）。接続確認まで操作を停止しています。`
      : '一覧と通知件数は未取得です。'}
    <button type="button" className="codex-bridge-button" disabled={loading} onClick={onRetry}>再試行</button>
  </p>;
  if (!connectionKnown) return <p className="codex-bridge-note" role="status">
    Bridge接続を確認できないため、通知件数と操作状態は未確認です。
  </p>;
  return null;
}
