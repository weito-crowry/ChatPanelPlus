import { useEffect, useRef, useState } from 'react';
import { BridgeSummaryCounter } from './BridgeSummaryCounter.tsx';
import { BridgeSummaryPopoverController } from './bridge-summary-popover-controller.ts';
import type { CodexBridgeThread } from '../shared/codexbridge-mcp-protocol.ts';
import type { CodexBridgeWatchSnapshot } from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeWatchSummary } from './codexbridge-watch-summary.ts';
import { formatRunningThreadCount, type RunningThreadSummary } from './codexbridge-running-summary.ts';
import { classifyCodexBridgeThreadActivity } from './codexbridge-thread-order.ts';
import { eventKindLabel, watchDateLabel, watchTurnStateLabel } from './codexbridge-watch-presentation.ts';
import { watchListRetryStatusLabel } from './codexbridge-watch-list-retry.ts';
import type { UnifiedConversationNotificationSnapshot } from '../shared/conversation-notifications-protocol.ts';

type Props = Readonly<{
  compact?: boolean;
  conversationId: string | null;
  watchSummary: CodexBridgeWatchSummary | null;
  connection: Readonly<{
    state: 'loading' | 'connected' | 'error'; targetId: string | null; targetName: string | null; connectionId: string | null;
  }>;
  runningSummary: RunningThreadSummary;
  notificationSnapshot?: UnifiedConversationNotificationSnapshot | null;
  notificationStatus?: 'loading' | 'ready' | 'error';
  notificationOperationBusy?: boolean;
  notificationError?: string | null;
  onAcknowledgeNotifications?: () => void;
  expanded?: boolean;
  onToggle?: () => void;
  panelRefreshStatus?: string | null;
}>;

function threadName(threads: readonly Pick<CodexBridgeThread, 'id' | 'targetId' | 'title' | 'preview'>[] | null,
  targetId: string, threadId: string): string {
  const thread = threads?.find((candidate) => candidate.targetId === targetId && candidate.id === threadId);
  return thread?.title?.trim() || thread?.preview?.trim() || '不明';
}

function runningDetail(runningSummary: RunningThreadSummary, targetId: string | null,
  connectionState: Props['connection']['state'], connectionId: string | null) {
  const count = formatRunningThreadCount(runningSummary, targetId, connectionState, connectionId);
  const threads = connectionState === 'connected' && targetId === runningSummary.targetId
    && connectionId === runningSummary.connectionId
    && ['ready', 'stale', 'unknown'].includes(runningSummary.status) ? runningSummary.threads : null;
  const empty = threads?.length === 0;
  return <>
    {!threads && <p role="status">{count.title}</p>}
    {threads && runningSummary.status === 'stale' && <p role="status">{count.title}</p>}
    {threads && runningSummary.status === 'unknown' && <p role="status">一覧の鮮度を確認できていません。件数は未確定です。</p>}
    {empty && <p role="status">実行中threadはありません。</p>}
    {threads && threads.length > 0 && <ul className="phase6-counter-list" aria-label="running_only thread一覧">
      {threads.map((thread) => {
        const activity = classifyCodexBridgeThreadActivity(thread);
        const status = activity === 'running' ? '実行中（確定）' : activity === 'estimated' ? '実行中（推定）'
          : thread.currentExecution?.state || '状態不明';
        return <li key={`${thread.targetId}:${thread.id}`}><strong>{thread.title?.trim() || thread.preview?.trim() || '不明'}</strong>
          <small>{status}</small></li>;
      })}
    </ul>}
  </>;
}

function watchDetail(summary: CodexBridgeWatchSummary | null, threads: RunningThreadSummary['threads']) {
  if (!summary || summary.status === 'loading') return <p role="status">監視一覧を取得中です。</p>;
  if (summary.status === 'error') return <p role="alert">{summary.error || '監視一覧を取得できませんでした。'}</p>;
  if (!summary.items.length) return <p role="status">監視対象はありません。</p>;
  return <ul className="phase6-counter-list" aria-label="現在の会話の監視対象一覧">
    {summary.items.map((item) => <WatchDetailItem key={`${item.connectionId}:${item.targetId}:${item.threadId}`}
      item={item} summary={summary} threads={threads} />)}
  </ul>;
}

function WatchDetailItem({ item, summary, threads }: Readonly<{
  item: CodexBridgeWatchSnapshot;
  summary: CodexBridgeWatchSummary;
  threads: RunningThreadSummary['threads'];
}>) {
  const title = threadName(threads, item.targetId, item.threadId);
  return <li><strong>{title}</strong><small>{watchTurnStateLabel(item, item.connectionId === summary.currentConnectionId)}</small></li>;
}

function notificationDetail(snapshot: UnifiedConversationNotificationSnapshot | null, status: Props['notificationStatus'],
  threads: RunningThreadSummary['threads']) {
  if (status === 'loading') return <p role="status">未確認通知を取得中です。</p>;
  if (status === 'error' || !snapshot) return <p role="alert">未確認通知を取得できませんでした。</p>;
  const unread = snapshot.notifications.filter((notification) => !notification.acknowledgedAt);
  if (!unread.length) return <p role="status">未確認通知はありません。</p>;
  return <ul className="phase6-counter-list" aria-label="現在の会話の未確認通知">
    {unread.map((notification) => notification.source === 'chatgpt'
      ? <li key={notification.notificationId}>
        <strong>ChatGPT · {notification.title}</strong>
        <small>完了 {watchDateLabel(notification.completedAt)}</small>
      </li>
      : <li key={notification.notificationId}>
        <strong>Codex · {eventKindLabel(notification.event.status)} · {threadName(threads, notification.event.targetId, notification.event.threadId)}</strong>
        <small>終了 {watchDateLabel(notification.completedAt)}</small>
      </li>)}
  </ul>;
}

export function BridgeSummaryBar({ compact = false, conversationId, watchSummary, connection, runningSummary,
  notificationSnapshot = null, notificationStatus = 'loading', notificationOperationBusy = false,
  notificationError = null, onAcknowledgeNotifications,
  expanded = false, onToggle, panelRefreshStatus = null }: Props) {
  const [openCounter, setOpenCounter] = useState<string | null>(null);
  const popoverControllerRef = useRef<BridgeSummaryPopoverController | null>(null);
  if (!popoverControllerRef.current) popoverControllerRef.current = new BridgeSummaryPopoverController(setOpenCounter);
  const popoverController = popoverControllerRef.current;
  useEffect(() => () => popoverController.dispose(), [popoverController]);

  const runningCount = formatRunningThreadCount(runningSummary, connection.targetId, connection.state, connection.connectionId);
  const targetName = connection.targetName?.trim();
  const connectionLabel = connection.state === 'loading' ? '接続状況を確認中'
    : connection.state === 'error' ? '接続できません'
      : targetName ? `接続中（${targetName}）` : '接続中（対象なし）';
  const currentSummary = conversationId && watchSummary?.conversationId === conversationId ? watchSummary : null;
  const watchingCount = currentSummary?.status === 'ready' ? currentSummary.watchingCount ?? '—' : '—';
  const currentNotifications = notificationSnapshot?.conversationId === conversationId ? notificationSnapshot : null;
  const notificationCount = notificationStatus === 'ready' && currentNotifications ? currentNotifications.unreadCount : '—';
  const notificationDisabled = notificationStatus !== 'ready' || !currentNotifications || currentNotifications.unreadCount === 0
    || notificationOperationBusy || !onAcknowledgeNotifications;
  const notificationDescription = 'クリックすると、現在の会話のChatGPT回答とCodex通知の未確認snapshotを確認済みにします。履歴は保持されます。';
  const watchRetryStatus = currentSummary?.status === 'error'
    ? watchListRetryStatusLabel(currentSummary.retryStatus, currentSummary.retryRemainingSeconds) : null;
  const runningKey = `${connection.connectionId ?? 'none'}:${connection.targetId ?? 'none'}:${runningSummary.targetId ?? 'none'}`;
  const currentRunningThreads = connection.connectionId === runningSummary.connectionId
    && connection.targetId === runningSummary.targetId ? runningSummary.threads : null;
  const watchKey = conversationId ?? 'no-conversation';

  return (
    <section className={`phase6-bridge-bar${compact ? ' is-compact' : ''}`} aria-label="CodexBridge">
      <div className={`phase6-bridge-status is-${connection.state}`}>
        <span className="phase6-bridge-status-dot" aria-hidden="true" />
        <strong>CodexBridge</strong>
        <span className="phase6-bridge-connection">{connectionLabel}</span>
      </div>
      <div className="phase6-bridge-counters" role="group" aria-label="CodexBridge件数">
        <BridgeSummaryCounter key={runningKey} label="実行中" value={runningCount.value} description={runningCount.title}
          open={openCounter === 'running'} onFocus={() => popoverController.focus('running')}
          onBlur={(focusInsidePopover) => popoverController.blur('running', focusInsidePopover)}
          onPointerEnter={() => popoverController.pointerEnter('running')}
          onPointerLeave={() => popoverController.pointerLeave('running')}
          onRequestClose={() => popoverController.close('running')}>
          {runningDetail(runningSummary, connection.targetId, connection.state, connection.connectionId)}
        </BridgeSummaryCounter>
        <BridgeSummaryCounter key={`watch:${watchKey}`} label="監視中" value={watchingCount}
          description="現在の会話から登録した監視対象と最新状態です。" open={openCounter === 'watch'}
          onFocus={() => popoverController.focus('watch')}
          onBlur={(focusInsidePopover) => popoverController.blur('watch', focusInsidePopover)}
          onPointerEnter={() => popoverController.pointerEnter('watch')}
          onPointerLeave={() => popoverController.pointerLeave('watch')}
          onRequestClose={() => popoverController.close('watch')}>
          {watchDetail(currentSummary, currentRunningThreads)}
        </BridgeSummaryCounter>
        <BridgeSummaryCounter key={`notification:${watchKey}`} label="通知" value={notificationCount} description={notificationDescription}
          onActivate={onAcknowledgeNotifications} disabled={notificationDisabled} open={openCounter === 'notification'}
          onFocus={() => popoverController.focus('notification')}
          onBlur={(focusInsidePopover) => popoverController.blur('notification', focusInsidePopover)}
          onPointerEnter={() => popoverController.pointerEnter('notification')}
          onPointerLeave={() => popoverController.pointerLeave('notification')}
          onRequestClose={() => popoverController.close('notification')}>
          {notificationDetail(currentNotifications, notificationStatus, currentRunningThreads)}
        </BridgeSummaryCounter>
      </div>
      {!compact && onToggle && (
        <button type="button" className="phase6-details-toggle" aria-expanded={expanded}
          aria-controls="panel-bridge-details" onClick={onToggle}>
          {expanded ? '詳細を閉じる' : '詳細を表示'} <span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span>
        </button>
      )}
      {!compact && <p className="phase6-bridge-note" role="note">
        {!conversationId ? '会話ID確認後に監視・通知件数を表示します。'
          : currentSummary?.status === 'ready' && notificationStatus === 'ready' ? '監視中・通知は現在の会話の件数です。実行中は選択対象のBridge結果です。'
            : currentSummary?.status === 'error' ? '会話別の監視・通知件数を取得できません。'
              : notificationStatus === 'error' ? '会話別の通知件数を取得できません。'
                : '会話別の監視・通知件数を確認しています。'}
      </p>}
      {compact && watchRetryStatus && <p className="phase6-bridge-note" role="status">監視一覧: {watchRetryStatus}</p>}
      {compact && panelRefreshStatus && <p className="phase6-bridge-note" role="status">{panelRefreshStatus}</p>}
      {(currentSummary?.error || notificationError || (notificationStatus === 'error' && conversationId))
        && <p className="phase6-bridge-ack-error" role="alert">{notificationError || currentSummary?.error || '通知snapshotを取得できませんでした。'}</p>}
    </section>
  );
}
