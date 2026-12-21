import type { CodexBridgeTerminalEvent, CodexBridgeFinalAnswerResult } from '../shared/codexbridge-thread-monitor-protocol.ts';
import { eventKindLabel, eventStatusLabel, finalAnswerLabel } from './codexbridge-watch-presentation.ts';
import { CodexBridgeTerminalAnswerAutoReflectControl } from './CodexBridgeTerminalAnswerAutoReflectControl.tsx';
import type { UnifiedConversationNotificationSnapshot } from '../shared/conversation-notifications-protocol.ts';
import { selectCodexNotificationEvent } from './codexbridge-notification-selection.ts';

type Props = Readonly<{
  conversationId: string | null;
  notificationStatus: 'loading' | 'ready' | 'error';
  notificationSnapshot: UnifiedConversationNotificationSnapshot | null;
  notificationOperationBusy: boolean;
  notificationError: string | null;
  selectedEvent: CodexBridgeTerminalEvent | null;
  selectedEventId: string | null;
  currentConnectionId: string | null;
  listAvailable: boolean;
  busyKey: string;
  answerBusy: boolean;
  answerMessage: string;
  operationMessage: string;
  displayedAnswer: CodexBridgeFinalAnswerResult | null;
  threadLabel: (targetId: string, threadId: string) => string;
  onAcknowledge?: (snapshot: UnifiedConversationNotificationSnapshot) => Promise<boolean>;
  onClear: () => void;
  onSelectEvent: (eventId: string) => void;
  onFetchAnswer: () => void;
  onCopyAnswer: (event: CodexBridgeTerminalEvent, text: string) => void;
  onInsertAnswer: (event: CodexBridgeTerminalEvent, text: string) => void;
}>;

function dateLabel(value: string | null): string {
  if (value === null) return '未取得';
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString('ja-JP') : '不明';
}

export function CodexBridgeNotificationCard({
  conversationId, notificationStatus, notificationSnapshot, notificationOperationBusy, notificationError,
  selectedEvent, selectedEventId, currentConnectionId, listAvailable, busyKey, answerBusy, answerMessage,
  operationMessage, displayedAnswer, threadLabel, onAcknowledge, onClear, onSelectEvent, onFetchAnswer, onCopyAnswer, onInsertAnswer,
}: Props) {
  const snapshot = notificationSnapshot?.conversationId === conversationId ? notificationSnapshot : null;
  const notifications = snapshot?.notifications ?? [];
  return (
    <section className="phase6-card phase6-card-c" aria-label="通知・最終回答">
      <div className="codex-bridge-event-heading">
        <h2>C 通知・最終回答</h2>
        <div className="codex-bridge-notification-actions">
          <button type="button" className="codex-bridge-button"
            onClick={() => { if (snapshot && onAcknowledge) void onAcknowledge(snapshot); }}
            disabled={notificationStatus !== 'ready' || notificationOperationBusy || busyKey !== ''
              || !onAcknowledge || !notifications.some((notification) => !notification.acknowledgedAt)}>
            {notificationOperationBusy ? '確認中…' : '未確認通知を確認'}
          </button>
          <button type="button" className="codex-bridge-button" onClick={onClear}
            disabled={notificationStatus !== 'ready' || busyKey !== '' || notifications.length === 0}>
            {busyKey === 'clear' ? '削除中…' : '通知をクリア'}
          </button>
        </div>
      </div>
      <CodexBridgeTerminalAnswerAutoReflectControl conversationId={conversationId} />
      {operationMessage && <p className="codex-bridge-note" role="status">{operationMessage}</p>}
      {notificationStatus === 'error' && <p className="codex-bridge-error" role="alert">会話通知snapshotを取得できませんでした。再取得後に一覧を更新します。</p>}
      {notificationError && notificationStatus === 'ready' && <p className="codex-bridge-error" role="alert">{notificationError}</p>}
      {notificationStatus === 'loading' && <p className="codex-bridge-note" role="status">通知snapshotを取得しています。</p>}
      {notificationStatus === 'ready' && snapshot && notifications.length === 0
        && <p className="codex-bridge-empty">この会話の通知はありません。</p>}
      {notificationStatus === 'ready' && !snapshot
        && <p className="codex-bridge-empty">現在の会話の通知を確認できません。</p>}
      {notifications.length > 0 && <ul className="codex-bridge-event-list" aria-label="会話通知一覧">
        {notifications.map((notification) => notification.source === 'chatgpt'
          ? <li className="codex-bridge-event-item" key={notification.notificationId}>
            <div className="codex-bridge-notification-content">
              <strong>ChatGPT · {notification.title}</strong>
              <small>完了: {dateLabel(notification.completedAt)}</small>
              <small>{notification.acknowledgedAt ? 'ユーザー確認済み' : '未確認の回答完了通知'}</small>
            </div>
          </li>
          : <li key={notification.notificationId} className="codex-bridge-event-item">
            <button type="button" className="codex-bridge-event-select" aria-pressed={notification.event.eventId === selectedEventId}
              onClick={() => selectCodexNotificationEvent(notification, onSelectEvent)}
              disabled={!listAvailable || notification.event.connectionId !== currentConnectionId}>
              <strong>Codex · {eventKindLabel(notification.event.status)} · {threadLabel(notification.event.targetId, notification.event.threadId)}</strong>
              <small>検出: {dateLabel(notification.completedAt)}</small>
              <small>{notification.acknowledgedAt ? 'ユーザー確認済み' : '未確認の終了通知'}</small>
            </button>
            <details className="phase6-technical-details">
              <summary>技術情報</summary>
              <small>event ID: {notification.event.eventId} · turn ID: {notification.event.turnId}</small>
              <small>thread ID: {notification.event.threadId} · target ID: {notification.event.targetId}</small>
              <small>状態: {eventStatusLabel(notification.event)}{notification.event.notificationReason ? ` · ${notification.event.notificationReason}` : ''}</small>
              {notification.event.connectionId !== currentConnectionId && <small>イベント発生時と現在の接続先が異なります。</small>}
            </details>
          </li>)}
      </ul>}
      {selectedEvent && <div className="codex-bridge-final-answer">
        <strong>選択中: {eventKindLabel(selectedEvent.status)} · {dateLabel(selectedEvent.detectedAt)}</strong>
        <details className="phase6-technical-details">
          <summary>技術情報</summary>
          <small>event ID: {selectedEvent.eventId} · turn ID: {selectedEvent.turnId} · thread ID: {selectedEvent.threadId}</small>
        </details>
        <button type="button" className="codex-bridge-button" onClick={onFetchAnswer}
          disabled={!listAvailable || answerBusy || selectedEvent.connectionId !== currentConnectionId}>
          {answerBusy ? '最終回答を取得中…' : '最終回答を取得'}
        </button>
        {selectedEvent.connectionId !== currentConnectionId && <p className="codex-bridge-note">イベント発生時のBridge接続先と現在の接続先が一致しません。</p>}
        {displayedAnswer && <>
          <p className="codex-bridge-note" role="status">{finalAnswerLabel(displayedAnswer)}</p>
          {displayedAnswer.status === 'retrieved' && <>
            {displayedAnswer.completeness === 'unconfirmed' &&
              <p className="codex-bridge-note">Bridge応答には切詰め情報がないため、取得本文の完全性は確認できません。</p>}
            <div className="codex-bridge-answer-actions">
              <button type="button" className="codex-bridge-button" onMouseDown={(event) => event.preventDefault()}
                onClick={() => { void onCopyAnswer(selectedEvent, displayedAnswer.text); }} disabled={!listAvailable}>コピー</button>
              <button type="button" className="codex-bridge-button" onMouseDown={(event) => event.preventDefault()}
                onClick={() => onInsertAnswer(selectedEvent, displayedAnswer.text)} disabled={!listAvailable}>ChatGPT入力欄へ挿入</button>
            </div>
            <pre className="codex-bridge-answer-text">{displayedAnswer.text}</pre>
          </>}
        </>}
        {answerMessage && <p className="codex-bridge-note" role="status">{answerMessage}</p>}
      </div>}
    </section>
  );
}
