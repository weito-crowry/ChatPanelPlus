import type {
  CodexBridgeFinalAnswerResult,
  CodexBridgeTerminalEvent,
  CodexBridgeWatchSnapshot,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeThread } from '../shared/codexbridge-mcp-protocol.ts';
import { CodexBridgeAutoWatchControl } from './CodexBridgeAutoWatchControl.tsx';
import { CodexBridgeNotificationCard } from './CodexBridgeNotificationCard.tsx';
import { CodexBridgeWatchList } from './CodexBridgeWatchList.tsx';
import { CodexBridgeWatchListStatus } from './codexbridge-watch-list-status.tsx';
import type { CodexBridgeWatchListFailureReason } from './codexbridge-watch-response.ts';
import type { WatchListRetrySnapshot } from './codexbridge-watch-list-retry.ts';
import type { PanelRefreshCoordinator } from './panel-refresh-coordinator.ts';
import type { ConversationPanelWatchSelection } from '../shared/conversation-panel-state-repository.ts';
import type { UnifiedConversationNotificationSnapshot } from '../shared/conversation-notifications-protocol.ts';

export type CodexBridgeWatchPanelBodyModel = Readonly<{
  selected: ConversationPanelWatchSelection | null;
  target: Readonly<{ id: string; name: string | null }> | null;
  conversationId: string | null;
  routeGeneration: number;
  refreshCoordinator: PanelRefreshCoordinator;
  watchingThreadCount: number | null;
  selectedWatch: CodexBridgeWatchSnapshot | null;
  busyKey: string;
  listAvailable: boolean;
  startDisabledReason: string;
  startReasonId: string;
  listLoading: boolean;
  listIsCurrent: boolean;
  listFailure: CodexBridgeWatchListFailureReason | 'runtime-unavailable' | null;
  listSnapshotAt: number | null;
  retryStatus: WatchListRetrySnapshot['status'];
  retryRemainingSeconds: number | null;
  error: string;
  watchStartError: string;
  watchMessage: string;
  currentItems: readonly CodexBridgeWatchSnapshot[];
  currentEvents: readonly CodexBridgeTerminalEvent[];
  threadCandidates: readonly Pick<CodexBridgeThread, 'id' | 'targetId' | 'title'>[];
  selectedEvent: CodexBridgeTerminalEvent | null;
  bridgeEventSelection: string | null;
  currentConnectionId: string | null;
  answerBusy: boolean;
  answerMessage: string;
  eventOperationMessage: string;
  displayedAnswer: CodexBridgeFinalAnswerResult | null;
  notificationSnapshot: UnifiedConversationNotificationSnapshot | null;
  notificationStatus: 'loading' | 'ready' | 'error';
  notificationOperationBusy: boolean;
  notificationError: string | null;
}>;

type Props = Readonly<{
  model: CodexBridgeWatchPanelBodyModel;
  actions: Readonly<{
    start: () => void;
    stop: (item: CodexBridgeWatchSnapshot) => void;
    retry: () => void;
    selectWatch: (item: CodexBridgeWatchSnapshot) => void;
    acknowledge?: (snapshot: UnifiedConversationNotificationSnapshot) => Promise<boolean>;
    clear: () => void;
    selectEvent: (eventId: string) => void;
    fetchAnswer: () => void;
    copyAnswer: (event: CodexBridgeTerminalEvent, text: string) => void;
    insertAnswer: (event: CodexBridgeTerminalEvent, text: string) => void;
    threadLabel: (targetId: string, threadId: string) => string;
  }>;
}>;

export function CodexBridgeWatchPanelBody({ model, actions }: Props) {
  const notificationEvents = model.notificationSnapshot?.notifications
    .filter((notification) => notification.source === 'codex').map((notification) => notification.event) ?? [];
  return (
    <>
      <section className="codex-bridge-watch phase6-card phase6-card-b" aria-label="選択スレッド・監視中">
        <div className="codex-bridge-heading">
          <h2>B 選択スレッド・監視中</h2>
          <span>{model.listIsCurrent && !model.listFailure ? `${model.currentItems.length}件` : '—'}</span>
        </div>
        <CodexBridgeAutoWatchControl targetId={model.target?.id ?? null} targetName={model.target?.name ?? null}
          conversationId={model.conversationId} routeGeneration={model.routeGeneration}
          watchingThreadCount={model.watchingThreadCount} refreshCoordinator={model.refreshCoordinator} />
        {model.selectedWatch
          ? <button type="button" className="codex-bridge-button" onClick={() => actions.stop(model.selectedWatch!)}
            disabled={!model.listAvailable || model.busyKey !== ''}>
            {model.busyKey === `stop:${model.selectedWatch.watchId}` ? '解除中…' : '選択threadの監視を解除'}
          </button>
          : <>
            <button type="button" className="codex-bridge-button" onClick={actions.start}
              disabled={model.startDisabledReason !== ''} aria-describedby={model.startDisabledReason ? model.startReasonId : undefined}
              title={model.startDisabledReason || '選択threadの監視を開始'}>
              {model.busyKey.startsWith('start:') ? '登録中…' : '選択threadの監視を開始'}
            </button>
            {model.startDisabledReason && <small id={model.startReasonId} className="codex-bridge-note" role="status">
              {model.startDisabledReason}
            </small>}
          </>}
        {model.listLoading && <p className="codex-bridge-empty" role="status">監視一覧を読み込み中…</p>}
        <CodexBridgeWatchListStatus failure={model.listFailure} hasSnapshot={model.listIsCurrent}
          lastSuccessAt={model.listSnapshotAt} connectionKnown={Boolean(model.currentConnectionId)} loading={model.listLoading}
          retryStatus={model.retryStatus} retryRemainingSeconds={model.retryRemainingSeconds} onRetry={actions.retry} />
        {model.error && <p className="codex-bridge-error" role="alert">{model.error}</p>}
        {model.watchStartError && <p className="codex-bridge-error" role="alert">{model.watchStartError}</p>}
        {model.watchMessage && <p className="codex-bridge-note" role="status">{model.watchMessage}</p>}
        {model.currentItems.length === 0 && model.listIsCurrent && !model.listLoading && !model.listFailure
          && <p className="codex-bridge-empty">監視対象はありません。threadを選んで明示的に開始してください。</p>}
        {model.currentItems.length > 0 && <CodexBridgeWatchList items={model.currentItems}
          currentConnectionId={model.currentConnectionId} selection={model.selected} threadCandidates={model.threadCandidates}
          busyKey={model.busyKey} actionsAvailable={model.listAvailable} onSelect={actions.selectWatch} onStop={actions.stop} />}
      </section>
      <CodexBridgeNotificationCard conversationId={model.conversationId} events={notificationEvents}
        notifications={model.notificationSnapshot?.notifications ?? []}
        notificationStatus={model.notificationStatus}
        notificationSnapshot={model.notificationSnapshot} notificationOperationBusy={model.notificationOperationBusy}
        notificationError={model.notificationError}
        selectedEvent={model.selectedEvent} selectedEventId={model.bridgeEventSelection}
        currentConnectionId={model.currentConnectionId} listAvailable={model.listAvailable}
        busyKey={model.busyKey}
        answerBusy={model.answerBusy} answerMessage={model.answerMessage} operationMessage={model.eventOperationMessage}
        displayedAnswer={model.displayedAnswer} threadLabel={actions.threadLabel}
        onAcknowledge={actions.acknowledge} onClear={actions.clear} onSelectEvent={actions.selectEvent}
        onFetchAnswer={actions.fetchAnswer} onCopyAnswer={actions.copyAnswer} onInsertAnswer={actions.insertAnswer} />
    </>
  );
}
