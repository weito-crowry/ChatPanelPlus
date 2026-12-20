import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createChromeConversationStatisticsRepository } from '../shared/conversation-statistics-repository.ts';
import {
  ConversationStatisticsController,
  type ConversationStatisticsViewState,
  type StatisticsStorageError,
} from './conversation-statistics-controller.ts';
import { findComposerForm } from './conversation-statistics-send-intent.ts';
import { AnswerCompletionSoundPlayer } from './answer-completion-sound.ts';
import { createChromeSoundAssetRepository } from '../shared/answer-completion-sound-assets.ts';
import { DEFAULT_COMPLETION_SOUND_ID } from '../shared/answer-completion-sound-definitions.ts';
import { DEFAULT_ANSWER_COMPLETION_SOUND_VOLUME_PERCENT } from '../shared/answer-completion-sound-volume.ts';
import { routeAnswerCompletionSound } from './answer-completion-output-device-route.ts';
import { dispatchAnswerCompletionNotifications } from './answer-completion-notifications.ts';
import type { OffscreenPlaybackResult } from '../shared/answer-completion-output-device-protocol.ts';
import {
  publishCodexBridgeAutoWatchCompletion,
  publishCodexBridgeAutoWatchCompletionCheck,
} from './codexbridge-auto-watch-completion.ts';
import { conversationIdFromPath } from '../shared/conversation-route.ts';
import { CONVERSATION_NOTIFICATIONS_REGISTER } from '../shared/conversation-notifications-protocol.ts';
import { registerChatGPTCompletionNotification } from './chatgpt-completion-notification-registration.ts';
import { TabCompletionIndicator } from './tab-completion-indicator.ts';
import { calculateStatisticsPopoverPlacement, type StatisticsPopoverPlacement } from './conversation-statistics-popover-position.ts';

const EMPTY_STATE: ConversationStatisticsViewState = {
  conversationId: null,
  aggregate: { turns: 0, inputChars: 0, outputChars: 0, totalChars: 0, partial: true },
  loading: false,
  recounting: false,
  historyScan: { scanning: false, cancelRequested: false, direction: null, steps: 0, turnKeysSeen: 0, newlyMeasuredTurns: 0, outcome: null },
  saving: false,
  unsaved: false,
  error: null,
};

const STORAGE_ERROR_TEXT: Record<StatisticsStorageError, string> = {
  'corrupt-data': '保存データが破損しています。現在の表示範囲は再集計できますが、保存データは置き換えません。',
  'unsupported-version': '保存データの形式に対応していません。',
  'storage-failed': '統計データの保存または読み込みに失敗しました。',
  'dom-failed': '現在の会話DOMから統計を取得できませんでした。',
};

function formatCount(value: number): string { return new Intl.NumberFormat('ja-JP').format(value); }

function syncUnreadNotificationTitle(indicator: TabCompletionIndicator, summaryConversationId: string | null, count: number | null): void {
  const routeConversationId = conversationIdFromPath(window.location.pathname);
  indicator.setUnreadNotificationCount(routeConversationId,
    summaryConversationId === routeConversationId ? count : null);
}

function soundOutputErrorMessage(reason: string): string {
  if (reason === 'partial-output') return '一部の選択先だけで回答完了音を再生しました。';
  if (reason === 'mute-unavailable') return '会話別ミュート状態を確認できません。確認できるまで回答完了音を再生しません。';
  if (reason === 'device-unavailable') return '選択した出力デバイスが見つかりません。Optionsで接続状態を確認してください。既定の出力へは切り替えていません。';
  if (reason === 'permission-denied') return '選択した出力デバイスの利用が拒否されました。Optionsでデバイスを再選択してください。';
  if (reason === 'corrupt-selection') return '出力デバイス設定を読み取れません。Optionsで出力先を選び直してください。';
  if (reason === 'storage-failed') return '出力デバイス設定を読み取れませんでした。既定の出力へは切り替えていません。';
  if (reason === 'sink-failed') return '選択した出力デバイスへ切り替えられませんでした。既定の出力へは切り替えていません。';
  return '指定した出力デバイスで回答完了音を再生できませんでした。Optionsで状態を確認してください。';
}

function scanMessage(state: ConversationStatisticsViewState): string | null {
  const scan = state.historyScan;
  const count = formatCount(scan.newlyMeasuredTurns);
  if (scan.scanning) return `過去履歴を集計中... ${formatCount(state.aggregate.turns)} Turns（${formatCount(scan.turnKeysSeen)}件確認）`;
  if (scan.outcome === 'completed') return `走査を完了しました。新たに${count}ターンを計測しました。全履歴を取得できた保証はありません。`;
  if (scan.outcome === 'partial') return `部分取得で走査を終了しました。新たに${count}ターンを計測しました。`;
  if (scan.outcome === 'cancelled') return `中止しました。取得済みの統計は保持されます。新たに${count}ターンを計測しました。`;
  if (scan.outcome === 'error') return `走査中にエラーが発生しました。取得済みの統計は保持されます。`;
  return null;
}

export interface ConversationStatisticsProps {
  readonly conversationId?: string | null;
  readonly notificationConversationId?: string | null;
  readonly unreadNotificationCount?: number | null;
  readonly conversationMuted?: boolean;
  readonly conversationMuteLoaded?: boolean;
  readonly conversationMutePending?: boolean;
  readonly conversationMuteRevision?: number;
  readonly getConversationMuteSnapshot?: () => { readonly muted: boolean; readonly revision: number };
  readonly answerCompletionSoundEnabled?: boolean;
  readonly answerCompletionSoundId?: string;
  readonly answerCompletionSoundVolumePercent?: number;
  readonly onToggleConversationMute?: (muted: boolean) => Promise<void>;
}

export function ConversationStatistics({
  conversationId = null,
  notificationConversationId = null,
  unreadNotificationCount = null,
  conversationMuted = false,
  conversationMuteLoaded = false,
  conversationMutePending = false,
  conversationMuteRevision = 0,
  getConversationMuteSnapshot,
  answerCompletionSoundEnabled = false,
  answerCompletionSoundId = DEFAULT_COMPLETION_SOUND_ID,
  answerCompletionSoundVolumePercent = DEFAULT_ANSWER_COMPLETION_SOUND_VOLUME_PERCENT,
  onToggleConversationMute,
}: ConversationStatisticsProps) {
  const [state, setState] = useState(EMPTY_STATE);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [placement, setPlacement] = useState<StatisticsPopoverPlacement | null>(null);
  const controller = useRef<ConversationStatisticsController | null>(null);
  const tabCompletionIndicator = useRef<TabCompletionIndicator | null>(null);
  const soundPlayer = useRef<AnswerCompletionSoundPlayer | null>(null);
  const soundEnabled = useRef(answerCompletionSoundEnabled);
  soundEnabled.current = answerCompletionSoundEnabled;
  const soundId = useRef(answerCompletionSoundId);
  soundId.current = answerCompletionSoundId;
  const soundVolumePercent = useRef(answerCompletionSoundVolumePercent);
  soundVolumePercent.current = answerCompletionSoundVolumePercent;
  const conversationMutedRef = useRef(conversationMuted);
  conversationMutedRef.current = conversationMuted;
  const conversationMuteRevisionRef = useRef(conversationMuteRevision);
  conversationMuteRevisionRef.current = conversationMuteRevision;
  const getMuteSnapshotRef = useRef(getConversationMuteSnapshot);
  getMuteSnapshotRef.current = getConversationMuteSnapshot;
  const [playbackError, setPlaybackError] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const assetRepository = createChromeSoundAssetRepository();
    const player = new AnswerCompletionSoundPlayer(document, undefined, async (id) => {
      const result = await assetRepository.loadAssets();
      return result.ok ? result.assets.find((asset) => asset.id === id) : undefined;
    });
    soundPlayer.current = player;
    player.setSoundId(soundId.current);
    player.setVolumePercent(soundVolumePercent.current);
    player.setEnabled(soundEnabled.current);
    const indicator = new TabCompletionIndicator({ document, window });
    tabCompletionIndicator.current = indicator;
    syncUnreadNotificationTitle(indicator, notificationConversationId, unreadNotificationCount);
    const active = new ConversationStatisticsController({
      document,
      window,
      repository: createChromeConversationStatisticsRepository(),
      onState: setState,
      onAnswerCompletionChecked: (eventDetected, reason, eventConversationId) => {
        publishCodexBridgeAutoWatchCompletionCheck(
          window.location.pathname, eventConversationId, eventDetected, reason,
        );
      },
      onAnswerCompleted: (event, eventConversationId) => {
        if (eventConversationId && conversationIdFromPath(window.location.pathname) === eventConversationId) {
          void registerChatGPTCompletionNotification((message) => chrome.runtime.sendMessage(message), {
              type: CONVERSATION_NOTIFICATIONS_REGISTER,
              conversationId: eventConversationId,
              turnKey: event.turnKey,
              assistantMessageId: event.assistantMessageId,
              completedAt: new Date().toISOString(),
            }, {
              isCurrent: () => conversationIdFromPath(window.location.pathname) === eventConversationId,
              onFailure: (reason, attempts) => console.warn('[ChatPanelPlus] ChatGPT回答完了通知の保存に失敗しました。', { reason, attempts }),
            });
        }
        try {
          const autoWatchResult = publishCodexBridgeAutoWatchCompletion(
            window.location.pathname, event, eventConversationId,
          );
          if (autoWatchResult.status === 'skipped' && autoWatchResult.reason !== 'duplicate-event') {
            console.debug('[ChatPanelPlus] 回答完了時の自動監視登録をスキップしました:', autoWatchResult.reason);
          }
        } catch {
          console.debug('[ChatPanelPlus] 回答完了時の自動監視登録を判定できませんでした。');
        }
        dispatchAnswerCompletionNotifications({
          notifyTab: () => tabCompletionIndicator.current?.onAnswerCompleted(),
          soundEnabled: soundEnabled.current,
          soundVolumePercent: soundVolumePercent.current,
          playSound: () => {
            const currentId = conversationIdFromPath(window.location.pathname);
            const muteSnapshot = getMuteSnapshotRef.current?.() ?? {
              muted: conversationMutedRef.current, revision: conversationMuteRevisionRef.current,
            };
            if (eventConversationId && currentId !== eventConversationId) return;
            if (eventConversationId && muteSnapshot.muted) return;
            const muteRevisionAtRequest = muteSnapshot.revision;
            const sound = {
              soundId: soundId.current,
              volumePercent: soundVolumePercent.current,
              ...(eventConversationId ? { conversationId: eventConversationId } : {}),
            };
            void routeAnswerCompletionSound(chrome.runtime, sound, () => {
              const latestMuteSnapshot = getMuteSnapshotRef.current?.() ?? {
                muted: conversationMutedRef.current, revision: conversationMuteRevisionRef.current,
              };
              if (eventConversationId && (conversationIdFromPath(window.location.pathname) !== eventConversationId
                || latestMuteSnapshot.muted || latestMuteSnapshot.revision !== muteRevisionAtRequest)) return;
              setPlaybackError('');
              player.play();
            }, (reason, playback?: OffscreenPlaybackResult) => {
              const message = soundOutputErrorMessage(reason);
              setPlaybackError(playback ? `${message}（${playback.succeededCount}/${playback.outputCount}台で再生）` : message);
            });
          },
        });
      },
    });
    controller.current = active;
    active.start();
    return () => {
      active.stop();
      indicator.dispose();
      if (tabCompletionIndicator.current === indicator) tabCompletionIndicator.current = null;
      player.dispose();
      soundPlayer.current = null;
      controller.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (tabCompletionIndicator.current) syncUnreadNotificationTitle(tabCompletionIndicator.current,
      notificationConversationId, unreadNotificationCount);
  }, [notificationConversationId, unreadNotificationCount]);

  useEffect(() => {
    soundPlayer.current?.setEnabled(answerCompletionSoundEnabled);
  }, [answerCompletionSoundEnabled]);

  useEffect(() => {
    soundPlayer.current?.setSoundId(answerCompletionSoundId);
  }, [answerCompletionSoundId]);

  useEffect(() => {
    soundPlayer.current?.setVolumePercent(answerCompletionSoundVolumePercent);
  }, [answerCompletionSoundVolumePercent]);

  useLayoutEffect(() => {
    if (!detailsOpen) {
      setPlacement(null);
      return;
    }
    const reposition = () => {
      const triggerRect = trigger.current?.getBoundingClientRect();
      if (!triggerRect || !popover.current) return;
      const composerRect = findComposerForm(document)?.getBoundingClientRect() ?? null;
      setPlacement(calculateStatisticsPopoverPlacement(triggerRect, window.innerWidth, window.innerHeight, composerRect));
    };
    reposition();
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
    };
  }, [detailsOpen]);

  const totalLabel = state.aggregate.partial ? '集計済み総文字数' : '総文字数';
  const tooltip = `${totalLabel}：${formatCount(state.aggregate.totalChars)}文字`;
  const defaultStatus = state.loading
    ? '統計を読み込み中です。'
    : state.recounting
      ? '再集計中です。'
      : !state.conversationId
        ? '会話を開くと統計を表示します。'
        : state.aggregate.turns === 0 && state.aggregate.partial
          ? '計測済みの統計はありません。過去の発言は再集計できます。'
          : state.aggregate.partial
            ? '部分計測です。Turnsは保存済みの計測済みTurn Key数です。未読込の履歴を含まない可能性があります。'
            : 'Turnsはこの会話で計測したユニークTurn Keyの累積です。';
  const status = scanMessage(state) ?? defaultStatus;
  const scanDisabled = !state.conversationId || state.loading || state.recounting
    || (state.historyScan.scanning && state.historyScan.cancelRequested);
  const speakerMuted = !answerCompletionSoundEnabled || conversationMuted;
  const conversationMuteLabel = conversationMuteLoaded ? (conversationMuted ? 'ON' : 'OFF') : '未確認';
  const speakerStatus = `全体の回答完了音は${answerCompletionSoundEnabled ? 'ON' : 'OFF'}です。このタブ・会話のミュートは${conversationMuteLabel}です。`;
  const muteAction = conversationMuted ? '解除' : '設定';
  const conversationSpeakerLabel = `${speakerStatus}${conversationId
    ? conversationMuteLoaded ? `クリックするとこのタブ・会話のミュートを${muteAction}します。` : 'ミュート状態を確認しています。'
    : '会話IDが不明のため変更できません。'}`;
  const conversationSpeakerTitle = `${speakerStatus}${!answerCompletionSoundEnabled
    ? '全体音声はOptionsの設定画面で変更できます。'
    : ''}${conversationId
      ? `クリックでこのタブ・会話のミュートを${muteAction}します。`
      : '会話IDが不明のため変更できません。'}`;

  return (
    <section className="conversation-statistics" aria-label="会話統計">
      <button
        type="button"
        className="statistics-conversation-mute-toggle"
        aria-label={conversationSpeakerLabel}
        aria-pressed={conversationMuted}
        title={conversationSpeakerTitle}
        disabled={!conversationId || !conversationMuteLoaded || conversationMutePending || !onToggleConversationMute}
        onClick={() => { void onToggleConversationMute?.(!conversationMuted); }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 9v6h4l5 4V5L8 9H4z" />
          {speakerMuted ? <path d="m16 9 5 6m0-6-5 6" /> : <path d="M16 9a5 5 0 0 1 0 6M18.5 6.5a8.5 8.5 0 0 1 0 11" />}
        </svg>
      </button>
      <button
        ref={trigger}
        type="button"
        className="statistics-trigger"
        aria-haspopup="dialog"
        aria-expanded={detailsOpen}
        aria-controls="chatpanel-statistics-details"
        title={tooltip}
        onClick={() => setDetailsOpen((open) => !open)}
      >
        <svg className="statistics-turns-icon" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M3 3h14v14H3zM6 13V9m4 4V6m4 7v-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {formatCount(state.aggregate.turns)} Turns
      </button>
      {playbackError && <p className="statistics-sound-error" role="alert">{playbackError}</p>}
      {detailsOpen && (
        <div
          ref={popover}
          className="statistics-popover"
          id="chatpanel-statistics-details"
          role="dialog"
          aria-label="会話統計の詳細"
          style={placement ? { top: placement.top, left: placement.left, width: placement.width, maxHeight: placement.maxHeight } : undefined}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            event.stopPropagation();
            setDetailsOpen(false);
          }}
        >
          <div className="statistics-popover-heading">
            <strong>会話統計</strong>
            <button type="button" className="statistics-close" aria-label="統計の詳細を閉じる" onClick={() => setDetailsOpen(false)}>×</button>
          </div>
          <div className="statistics-popover-body">
            <dl className="statistics-values">
              <div><dt>Turns</dt><dd>{formatCount(state.aggregate.turns)}</dd></div>
              <div><dt>INPUT文字数</dt><dd>{formatCount(state.aggregate.inputChars)}</dd></div>
              <div><dt>OUTPUT文字数</dt><dd>{formatCount(state.aggregate.outputChars)}</dd></div>
              <div><dt>{totalLabel}</dt><dd>{formatCount(state.aggregate.totalChars)}</dd></div>
            </dl>
            <p className="statistics-status" role="status">{status}</p>
            {state.error && <p className="statistics-error" role="alert">{STORAGE_ERROR_TEXT[state.error]}</p>}
            {state.saving && <p className="statistics-status">保存中です。</p>}
            {state.unsaved && !state.saving && <p className="statistics-error">未保存の統計があります。</p>}
          </div>
          <div className="statistics-actions">
            <button
              type="button"
              className="statistics-action"
              disabled={!state.conversationId || state.loading || state.recounting || state.historyScan.scanning}
              onClick={() => { void controller.current?.recount(); }}
            >再集計</button>
            <button
              type="button"
              className="statistics-action"
              disabled={scanDisabled}
              onClick={() => {
                if (state.historyScan.scanning) controller.current?.cancelHistoryScan();
                else void controller.current?.scanAllHistory();
              }}
            >{state.historyScan.scanning ? '中止' : '全履歴を集計'}</button>
          </div>
        </div>
      )}
    </section>
  );
}
