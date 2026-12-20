import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { type ResolvedButton } from '../shared/default-ui';
import { createChromeSettingsRepository, type SettingsRepository } from '../shared/settings-repository';
import { DEFAULT_SETTINGS, type ExtensionSettings } from '../shared/settings';
import { DEFAULT_ANSWER_COMPLETION_SOUND_VOLUME_PERCENT } from '../shared/answer-completion-sound-volume.ts';
import { captureSelectionForPaste, clearComposer, insertAtBeginning, insertAtCaret, replaceCurrentSelection, type SelectionSnapshot } from './editor/adapter';
import { ClipboardPasteController, requiresManualPasteDialog, type ClipboardPasteResult } from './clipboard';
import { debugPasteStrategy } from './clipboard-debug';
import { pasteFromClipboard, replaceCurrentSelectionWithHTML } from './editor/experimental-insertion';
import type { ClipboardMetric, ClipboardMetricReporter } from './clipboard-metrics.ts';
import { dispatchPanelButton } from './panel-button-actions';
import {
  createPanelPresentation,
  createPanelViewModel,
  formatJstTimestamp,
  pasteResultErrorReason,
  type PanelViewModel,
  type PanelViewState,
} from './panel-view';
import type { ResolvedTab } from '../shared/default-ui';
import { useConversationPanelState } from './useConversationPanelState.ts';
import { useConversationAudioMute } from './useConversationAudioMute.ts';
import type { ConversationPanelWatchSelection } from '../shared/conversation-panel-state-repository.ts';
import { conversationIdFromPath } from '../shared/conversation-route.ts';
import { PanelRefreshCoordinator, type PanelRefreshReaderContext, type PanelRefreshSnapshot } from './panel-refresh-coordinator.ts';
import { panelReadFailure } from './panel-refresh-outcome.ts';

const ERROR_MESSAGES: Record<string, string> = {
  'editor-not-found': '入力欄が見つかりません。',
  'editor-hidden': '入力欄を確認できません。',
  'editor-disabled': '入力欄が編集できません。',
  'selection-invalid': '選択位置を確認できません。',
  'edit-rejected': '入力欄への反映に失敗しました。',
  'edit-unconfirmed': '貼り付け結果を確認できません。二重挿入を避けるため、入力欄を確認してください。',
  'attachment-unconfirmed': '添付状態を確認できません。Composerの添付欄を確認してください。二重貼り付けは行わないでください。',
  'composer-changed': '入力欄が切り替わりました。もう一度操作してください。',
  'complex-content': '添付を含む入力欄はクリアできません。',
  'ime-composing': '日本語入力の変換中です。変換を確定してから再操作してください。',
  'unexpected-error': '入力欄の操作に失敗しました。',
};

function createClipboardMetricReporter(): ClipboardMetricReporter | undefined {
  // 開発用計測はURLに ?cppDebugClipboard=1 を付けた場合だけ有効にする。
  if (typeof window === 'undefined' || new URLSearchParams(window.location.search).get('cppDebugClipboard') !== '1') return undefined;
  let metrics: ClipboardMetric[] = [];
  return (metric) => {
    metrics.push(metric);
    if (metric.stage === 'complete') {
      console.info('[ChatPanelPlus clipboard]', metrics);
      metrics = [];
    }
  };
}

export interface PanelControllerState {
  readonly model: PanelViewModel;
  readonly currentViewState: PanelViewState;
  readonly activeTab: ResolvedTab | undefined;
  readonly activeButtons: readonly ResolvedButton[];
  readonly minimized: boolean;
  readonly conversationId: string | null;
  readonly bridgeExpanded: boolean;
  readonly bridgeWatchSelection: ConversationPanelWatchSelection | null;
  readonly bridgeEventSelection: string | null;
  readonly conversationMuted: boolean;
  readonly muteLoaded: boolean;
  readonly mutePending: boolean;
  readonly muteRevision: number;
  readonly getConversationMuteSnapshot: () => { readonly muted: boolean; readonly revision: number };
  readonly error: string;
  readonly refreshCoordinator: PanelRefreshCoordinator;
  readonly refreshSnapshot: PanelRefreshSnapshot;
  readonly onRefreshPanel: () => void;
  readonly answerCompletionSoundEnabled: boolean;
  readonly answerCompletionSoundId: string;
  readonly answerCompletionSoundVolumePercent: number;
  readonly manualPasteOpen: boolean;
  readonly manualPasteText: string;
  readonly onButtonPointerDown: (buttonId: ResolvedButton['id']) => void;
  readonly onButtonClick: (button: ResolvedButton, isPointerClick: boolean) => void;
  readonly onSelectTab: (tabId: ResolvedTab['id']) => void;
  readonly onToggleMinimized: () => void;
  readonly onToggleBridgeExpanded: () => void;
  readonly onSelectBridgeWatch: (selection: ConversationPanelWatchSelection | null) => void;
  readonly onSelectBridgeEvent: (eventId: string | null) => void;
  readonly onToggleConversationMute: (muted: boolean) => Promise<void>;
  readonly onOpenSettings: () => void;
  readonly onManualPasteTextChange: (value: string) => void;
  readonly onSubmitManualPaste: () => void;
  readonly onCancelManualPaste: () => void;
}

export function usePanelController(): PanelControllerState {
  const repository = useRef<SettingsRepository | null>(null);
  if (!repository.current) repository.current = createChromeSettingsRepository();
  const refreshCoordinatorRef = useRef<PanelRefreshCoordinator | null>(null);
  if (!refreshCoordinatorRef.current) refreshCoordinatorRef.current = new PanelRefreshCoordinator();
  const refreshCoordinator = refreshCoordinatorRef.current;
  const routeIdentity = conversationIdFromPath(window.location.pathname);
  useLayoutEffect(() => {
    refreshCoordinator.setRoute(routeIdentity);
    return () => refreshCoordinator.invalidate();
  }, [refreshCoordinator, routeIdentity]);
  useEffect(() => {
    const onWake = () => refreshCoordinator.wake();
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') onWake(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('pageshow', onWake);
    };
  }, [refreshCoordinator]);
  const refreshSnapshot = useSyncExternalStore(refreshCoordinator.subscribe, refreshCoordinator.getSnapshot,
    refreshCoordinator.getSnapshot);
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const model = createPanelViewModel(settings);
  const conversationPanel = useConversationPanelState(model.tabs, refreshCoordinator);
  const conversationMute = useConversationAudioMute(conversationPanel.conversationId, refreshCoordinator);
  const [error, setError] = useState('');
  const [manualPasteOpen, setManualPasteOpen] = useState(false);
  const [manualPasteText, setManualPasteText] = useState('');
  const pointerSnapshot = useRef<{ buttonId: ResolvedButton['id']; snapshot: SelectionSnapshot } | null>(null);
  const activePasteSnapshot = useRef<SelectionSnapshot | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const pasteController = useRef<ClipboardPasteController | null>(null);
  if (!pasteController.current) {
    const onMetric = createClipboardMetricReporter();
    pasteController.current = new ClipboardPasteController({
      clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
      captureSelection: captureSelectionForPaste,
      insert: (text, snapshot, reportMetric) => replaceCurrentSelection(
        text,
        undefined,
        snapshot ?? captureSelectionForPaste(),
        reportMetric,
      ),
      insertHTML: (text, snapshot, reportMetric) => replaceCurrentSelectionWithHTML(
        text,
        undefined,
        snapshot ?? captureSelectionForPaste(),
        reportMetric,
      ),
      paste: (snapshot, reportMetric) => pasteFromClipboard(
        undefined,
        snapshot ?? captureSelectionForPaste(),
        reportMetric,
      ),
      onMetric,
    });
  }
  const presentation = createPanelPresentation(model, conversationPanel.viewState);
  const { currentViewState, activeTab, activeButtons } = presentation;

  useEffect(() => {
    const repo = repository.current!;
    let active = true;
    let configRevision = 0;
    const readSettings = async (context?: PanelRefreshReaderContext) => {
      const revisionAtRead = configRevision;
      const settingsResult = await repo.loadSettings();
      if (!active || (context && !context.isCurrent())) return { skipped: true } as const;
      if (!settingsResult.ok) return panelReadFailure(settingsResult.reason === 'corrupt-settings' ? 'invalid-settings' : 'storage-error');
      if (configRevision === revisionAtRead) setSettings(settingsResult.settings);
      return { ok: true } as const;
    };
    const unregisterRefresh = refreshCoordinator.register('settings', readSettings);
    const unsubscribeSettings = repo.subscribeSettings((next) => {
      configRevision += 1;
      setSettings(next);
    });
    void readSettings().then((result) => {
      if (!active || 'skipped' in result) return;
      refreshCoordinator.report('settings', result);
    });

    return () => {
      active = false;
      unregisterRefresh();
      unsubscribeSettings();
    };
  }, [refreshCoordinator]);

  function showResult(result: ReturnType<typeof insertAtBeginning>) {
    setError(result.ok ? '' : ERROR_MESSAGES[result.reason] ?? '入力欄の操作に失敗しました。');
  }

  function showPasteResult(result: ClipboardPasteResult) {
    const errorReason = pasteResultErrorReason(result);
    setError(errorReason ? ERROR_MESSAGES[errorReason] ?? '入力欄の操作に失敗しました。' : '');
    if (requiresManualPasteDialog(result)) {
      setManualPasteOpen(true);
      setManualPasteText('');
    }
  }

  async function beginPaste(snapshot: SelectionSnapshot | null = null) {
    if (!pasteController.current) return;
    const activeSnapshot = snapshot ?? captureSelectionForPaste();
    activePasteSnapshot.current = activeSnapshot;
    returnFocus.current = activeSnapshot.editor ?? document.activeElement as HTMLElement | null;
    showPasteResult(await pasteController.current.start(activeSnapshot, debugPasteStrategy(window.location.search)));
    if (!pasteController.current.isBusy) activePasteSnapshot.current = null;
  }

  function dispatchButton(button: ResolvedButton, isPointerClick: boolean) {
    const pointerCapture = pointerSnapshot.current;
    pointerSnapshot.current = null;
    const snapshot = isPointerClick && pointerCapture?.buttonId === button.id ? pointerCapture.snapshot : null;
    dispatchPanelButton(button, {
      insert: (text, insertionMode) => showResult(insertionMode === 'caret'
        ? insertAtCaret(text, undefined, snapshot ?? captureSelectionForPaste())
        : insertAtBeginning(text)),
      insertJst: () => showResult(insertAtBeginning(formatJstTimestamp())),
      paste: () => { void beginPaste(snapshot); },
      clear: () => showResult(clearComposer()),
    });
  }

  function captureSelectionPointer(buttonId: ResolvedButton['id']) {
    pointerSnapshot.current = { buttonId, snapshot: captureSelectionForPaste() };
  }

  function finishManualPaste(result: ClipboardPasteResult) {
    showPasteResult(result);
    setManualPasteOpen(false);
    setManualPasteText('');
    activePasteSnapshot.current = null;
    const target = returnFocus.current;
    returnFocus.current = null;
    target?.focus();
  }

  function cancelManualPaste() {
    pasteController.current?.cancel();
    finishManualPaste({ kind: 'cancelled' });
  }

  async function submitManualPaste() {
    const result = await pasteController.current?.insertManual(manualPasteText) ?? { kind: 'busy' };
    finishManualPaste(result);
  }

  return {
    model,
    currentViewState,
    activeTab,
    activeButtons,
    minimized: currentViewState.minimized,
    conversationId: conversationPanel.conversationId,
    bridgeExpanded: conversationPanel.bridgeExpanded,
    bridgeWatchSelection: conversationPanel.bridgeWatchSelection,
    bridgeEventSelection: conversationPanel.bridgeEventSelection,
    conversationMuted: conversationMute.muted,
    muteLoaded: conversationMute.loaded,
    mutePending: conversationMute.pending,
    muteRevision: conversationMute.revision,
    getConversationMuteSnapshot: conversationMute.getSnapshot,
    error: error || conversationPanel.error || conversationMute.error,
    refreshCoordinator,
    refreshSnapshot,
    onRefreshPanel: () => { void refreshCoordinator.refresh(); },
    answerCompletionSoundEnabled: settings.answerCompletionSoundEnabled === true,
    answerCompletionSoundId: settings.answerCompletionSoundId ?? 'tone-660',
    answerCompletionSoundVolumePercent: settings.answerCompletionSoundVolumePercent ?? DEFAULT_ANSWER_COMPLETION_SOUND_VOLUME_PERCENT,
    manualPasteOpen,
    manualPasteText,
    onButtonPointerDown: captureSelectionPointer,
    onButtonClick: dispatchButton,
    onSelectTab: conversationPanel.onSelectTab,
    onToggleMinimized: conversationPanel.onToggleMinimized,
    onToggleBridgeExpanded: conversationPanel.onToggleBridgeExpanded,
    onSelectBridgeWatch: conversationPanel.onSelectBridgeWatch,
    onSelectBridgeEvent: conversationPanel.onSelectBridgeEvent,
    onToggleConversationMute: conversationMute.onToggle,
    onOpenSettings: () => { void chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' }); },
    onManualPasteTextChange: setManualPasteText,
    onSubmitManualPaste: () => { void submitManualPaste(); },
    onCancelManualPaste: cancelManualPaste,
  };
}
