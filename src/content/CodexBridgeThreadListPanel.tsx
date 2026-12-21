import type { CodexBridgeTarget, CodexBridgeThread, CodexBridgeThreadStatus } from '../shared/codexbridge-mcp-protocol.ts';
import type { CodexBridgeThreadListMode } from './codexbridge-request-tracker.ts';
import { CodexBridgeSelectedThreadDetails } from './CodexBridgeSelectedThreadDetails.tsx';
import { CodexBridgeThreadModePicker } from './CodexBridgeThreadModePicker.tsx';
import { CodexBridgeProjectFolderFilter } from './CodexBridgeProjectFolderFilter.tsx';
import type { CodexBridgeWatchRowActions } from './codexbridge-watch-row-state.ts';

export type CodexBridgeConnectionState = 'loading' | 'connected' | 'error';

export type CodexBridgeThreadListViewModel = Readonly<{
  connection: CodexBridgeConnectionState;
  connectionMessage: string;
  targets: readonly CodexBridgeTarget[];
  targetId: string;
  threads: readonly CodexBridgeThread[];
  nextCursor: string | null;
  threadsLoaded: boolean;
  threadsBusy: boolean;
  threadsError: string;
  listMode: CodexBridgeThreadListMode;
  selected: CodexBridgeThread | null;
  selectedMissing: boolean;
  selectedStatus: CodexBridgeThreadStatus | null;
  selectedTargetName: string | null;
  selectedListRow: CodexBridgeThread | null;
  statusBusy: boolean;
  statusError: string;
  watch: CodexBridgeWatchRowActions;
}>;

type Props = Readonly<{
  model: CodexBridgeThreadListViewModel;
  currentProjectId: string | null;
  onRefreshTargets: () => void;
  onTargetChange: (targetId: string) => void;
  onRefreshThreads: () => void;
  onLoadMore: () => void;
  onChangeMode: (mode: CodexBridgeThreadListMode) => void;
  onSelectThread: (thread: CodexBridgeThread) => void;
  onCheckStatus: () => void;
}>;

export function CodexBridgeThreadListPanel({
  model, currentProjectId, onRefreshTargets, onTargetChange, onRefreshThreads, onLoadMore,
  onChangeMode, onSelectThread, onCheckStatus,
}: Props) {
  const { connection, connectionMessage, targets, targetId, threads, nextCursor, threadsLoaded, threadsBusy,
    threadsError, listMode, selected, selectedMissing, selectedStatus, selectedTargetName, selectedListRow,
    statusBusy, statusError, watch } = model;
  const selectedTarget = targets.find((target) => target.id === targetId);

  return (
    <section className="phase6-card phase6-card-a" aria-label="スレッド一覧">
      <div className="codex-bridge-heading">
        <h2>A スレッド一覧</h2>
        <button type="button" className="codex-bridge-button" onClick={onRefreshTargets} disabled={connection === 'loading'}>
          {connection === 'loading' ? '確認中…' : '接続更新'}
        </button>
      </div>
      <p className={`codex-bridge-connection is-${connection}`} role="status">接続状態: {connectionMessage}</p>
      {targets.length > 0 && (
        <label className="codex-bridge-target">
          対象マシン
          <select value={targetId} title={selectedTarget?.name ?? '対象マシン'}
            onChange={(event) => onTargetChange(event.currentTarget.value)}>
            {targets.map((target) => (
              <option key={target.id} value={target.id}>
                {target.name} · {target.available === true ? '利用可能' : target.available === false ? '利用不可' : '利用状態不明'}
              </option>
            ))}
          </select>
        </label>
      )}
      {connection === 'connected' && targets.length === 0 && <p className="codex-bridge-empty">対象マシンがありません。</p>}
      {targetId && (
        <>
          <div className="codex-bridge-actions">
            <button type="button" className="codex-bridge-button" onClick={onRefreshThreads} disabled={threadsBusy && listMode === 'normal'}>
              {threadsBusy ? '読込中…' : 'thread一覧を更新'}
            </button>
            {listMode === 'normal' && nextCursor && (
              <button type="button" className="codex-bridge-button" onClick={onLoadMore} disabled={threadsBusy}>次ページ</button>
            )}
          </div>
          <CodexBridgeThreadModePicker mode={listMode} onChange={onChangeMode} />
          {threadsError && <p className="codex-bridge-error" role="alert">{threadsError}</p>}
          {!threadsLoaded && <p className="codex-bridge-empty">thread一覧は未読込です。</p>}
          {threadsLoaded && threads.length === 0 && <p className="codex-bridge-empty">
            {listMode === 'running' ? 'Bridgeが返した実行中threadはありません。' : 'この通常一覧ページにthreadはありません。'}
          </p>}
          <CodexBridgeProjectFolderFilter threads={threadsLoaded ? threads : []} selected={selected}
            currentProjectId={currentProjectId} onSelectThread={onSelectThread} watch={watch} />
          {selected && <CodexBridgeSelectedThreadDetails selected={selected} targetName={selectedTargetName}
            row={selectedListRow} status={selectedStatus} missing={selectedMissing} listError={threadsError}
            connectionError={connection === 'error'} listBusy={threadsBusy} listLoaded={threadsLoaded}
            statusBusy={statusBusy} statusError={statusError} onCheckStatus={onCheckStatus} />}
        </>
      )}
    </section>
  );
}
