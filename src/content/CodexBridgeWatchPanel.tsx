import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import {
  CODEX_BRIDGE_THREAD_MONITOR_FOREGROUND_MS,
  CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER,
  type CodexBridgeWatchSnapshot,
  type CodexBridgeTerminalEvent,
  type CodexBridgeFinalAnswerResult,
  type CodexBridgeWatchListData,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeThread } from '../shared/codexbridge-mcp-protocol.ts';
import { conversationIdFromPath } from '../shared/conversation-route.ts';
import type { ConversationPanelWatchSelection } from '../shared/conversation-panel-state-repository.ts';
import {
  countCurrentOwnerTargetWatches, filterOwnedWatchData, watchStartDisabledReason,
} from './codexbridge-watch-presentation.ts';
import { codexBridgeWatchThreadLabel } from './codexbridge-thread-presentation.ts';
import { CodexBridgeWatchPanelBody, type CodexBridgeWatchPanelBodyModel } from './CodexBridgeWatchPanelBody.tsx';
import { CodexBridgeWatchStartFeedback, currentCodexBridgeWatchStartIdentity } from './codexbridge-watch-start-feedback.ts';
import { stopOwnedCodexBridgeWatch } from './codexbridge-watch-actions.ts';
import { runActionWatchListFollowup, runManualWatchListFollowup, WatchListRequestCoordinator, type WatchListRequestKind } from './codexbridge-watch-list-coordinator.ts';
import {
  parseCodexBridgeFinalAnswer,
  type CodexBridgeWatchListFailureReason,
} from './codexbridge-watch-response.ts';
import { copyCodexBridgeAnswer, insertCodexBridgeAnswer } from './codexbridge-watch-answer-actions.ts';
import { shouldRetainWatchListAfterFailure } from './codexbridge-watch-list-state.ts';
import { requestCodexBridgeWatchList } from './codexbridge-watch-list-request.ts';
import { useCodexBridgeWatchListRetry } from './useCodexBridgeWatchListRetry.ts';
import { initialWatchListRetrySnapshot, type WatchListRetrySnapshot } from './codexbridge-watch-list-retry.ts';
import { CodexBridgeTerminalEventObserver } from './codexbridge-terminal-event-observer.ts';
import type { CodexBridgeTerminalEventSignal } from './codexbridge-terminal-refresh.ts';
import { collectCodexBridgeWatchAdditionBatch, CodexBridgeWatchAdditionObserver, type CodexBridgeWatchAdditionBatch, type CodexBridgeWatchAdditionSignal } from './codexbridge-watch-addition-observer.ts';
import { subscribeCodexBridgeWatchStorageChanges } from './codexbridge-watch-storage-listener.ts';
import { useCodexBridgeWatchSummary } from './useCodexBridgeWatchSummary.ts';
import type { CodexBridgeWatchSummary } from './codexbridge-watch-summary.ts';
import type { CodexBridgeWatchRowActions } from './codexbridge-watch-row-state.ts';
import { startCodexBridgeWatchRow } from './codexbridge-watch-row-start.ts';
import type { PanelRefreshCoordinator, PanelRefreshReadResult } from './panel-refresh-coordinator.ts';
import { panelReadFailure } from './panel-refresh-outcome.ts';
import type { UnifiedConversationNotificationSnapshot } from '../shared/conversation-notifications-protocol.ts';
type SelectedThread = Readonly<{ targetId: string; threadId: string }>;
const NO_WATCH_ITEMS: readonly CodexBridgeWatchSnapshot[] = [];
const NO_WATCH_EVENTS: readonly CodexBridgeTerminalEvent[] = [];
type Props = Readonly<{
  selected: SelectedThread | null;
  target: Readonly<{ id: string; name: string }> | null;
  watchFeedbackResetToken?: number;
  foregroundEnabled: boolean;
  conversationId: string | null;
  routeGeneration: number;
  threadCandidates?: readonly Pick<CodexBridgeThread, 'id' | 'targetId' | 'title'>[];
  bridgeWatchSelection: ConversationPanelWatchSelection | null;
  bridgeEventSelection: string | null;
  onSelectBridgeWatch: (selection: ConversationPanelWatchSelection | null) => void;
  onSelectBridgeEvent: (eventId: string | null) => void;
  onSummaryChange?: (summary: CodexBridgeWatchSummary | null) => void;
  notificationSnapshot?: UnifiedConversationNotificationSnapshot | null;
  notificationStatus?: 'loading' | 'ready' | 'error';
  notificationOperationBusy?: boolean;
  notificationError?: string | null;
  onAcknowledgeNotifications?: (snapshot: UnifiedConversationNotificationSnapshot) => Promise<boolean>;
  onClearNotifications?: (snapshot: UnifiedConversationNotificationSnapshot) => Promise<boolean>;
  onTerminalEvents?: (events: readonly CodexBridgeTerminalEventSignal[]) => void;
  onWatchAdditions?: (batch: CodexBridgeWatchAdditionBatch) => void;
  refreshCoordinator: PanelRefreshCoordinator;
  renderThreadList: (watch: CodexBridgeWatchRowActions) => ReactNode;
}>;
export function CodexBridgeWatchPanel({
  selected, target, watchFeedbackResetToken = 0, foregroundEnabled, conversationId, routeGeneration, bridgeWatchSelection, bridgeEventSelection,
  threadCandidates = [], onSelectBridgeWatch, onSelectBridgeEvent, onSummaryChange, onTerminalEvents, onWatchAdditions,
  notificationSnapshot = null, notificationStatus = 'loading', notificationOperationBusy = false,
  notificationError = null, onAcknowledgeNotifications, onClearNotifications, refreshCoordinator,
  renderThreadList,
}: Props) {
  const [items, setItems] = useState<readonly CodexBridgeWatchSnapshot[]>([]);
  const [events, setEvents] = useState<readonly CodexBridgeTerminalEvent[]>([]);
  const [currentConnectionId, setCurrentConnectionId] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listFailure, setListFailure] = useState<CodexBridgeWatchListFailureReason | 'runtime-unavailable' | null>(null);
  const [listFailureConversationId, setListFailureConversationId] = useState<string | null>(null);
  const [listConversationId, setListConversationId] = useState<string | null>(null);
  const [listSnapshotAt, setListSnapshotAt] = useState<number | null>(null);
  const [retrySnapshot, setRetrySnapshot] = useState<WatchListRetrySnapshot>(() => initialWatchListRetrySnapshot(conversationId, routeGeneration));
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState('');
  const [watchStartError, setWatchStartError] = useState('');
  const [watchMessage, setWatchMessage] = useState('');
  const [answer, setAnswer] = useState<Readonly<{ eventId: string; result: CodexBridgeFinalAnswerResult }> | null>(null);
  const [answerBusy, setAnswerBusy] = useState(false);
  const [answerMessage, setAnswerMessage] = useState('');
  const [eventOperationMessage, setEventOperationMessage] = useState('');
  const listRequests = useRef(new WatchListRequestCoordinator());
  const terminalEventObserver = useRef(new CodexBridgeTerminalEventObserver());
  const watchAdditionObserver = useRef(new CodexBridgeWatchAdditionObserver());
  const pendingStorageAdditions = useRef(new Map<string, CodexBridgeWatchAdditionSignal>());
  const answerGeneration = useRef(0);
  const clearInFlight = useRef(false);
  const watchStartFeedback = useRef(new CodexBridgeWatchStartFeedback());
  const watchStartInFlight = useRef<string | null>(null);
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const routeGenerationRef = useRef(routeGeneration);
  routeGenerationRef.current = routeGeneration;
  const targetRef = useRef(target);
  targetRef.current = target;
  const currentConnectionIdRef = useRef(currentConnectionId);
  currentConnectionIdRef.current = currentConnectionId;
  const threadCandidatesRef = useRef(threadCandidates);
  threadCandidatesRef.current = threadCandidates;
  const terminalEventsCallbackRef = useRef(onTerminalEvents);
  terminalEventsCallbackRef.current = onTerminalEvents;
  const watchAdditionsCallbackRef = useRef(onWatchAdditions);
  watchAdditionsCallbackRef.current = onWatchAdditions;
  const watchSelectionRef = useRef(bridgeWatchSelection);
  watchSelectionRef.current = bridgeWatchSelection;
  const eventSelectionRef = useRef(bridgeEventSelection);
  eventSelectionRef.current = bridgeEventSelection;
  const watchSelectionCallbackRef = useRef(onSelectBridgeWatch);
  watchSelectionCallbackRef.current = onSelectBridgeWatch;
  const eventSelectionCallbackRef = useRef(onSelectBridgeEvent);
  eventSelectionCallbackRef.current = onSelectBridgeEvent;
  const listIsCurrent = Boolean(conversationId && listConversationId === conversationId);
  const listAvailable = Boolean(listIsCurrent && !listLoading && !listFailure && currentConnectionId);
  const answerActionIdentity = useRef<{ listAvailable: boolean; connectionId: string | null }>({ listAvailable: false, connectionId: null });
  answerActionIdentity.current = { listAvailable, connectionId: currentConnectionId };
  const currentItems = listIsCurrent ? items : NO_WATCH_ITEMS;
  const currentEvents = listIsCurrent ? events : NO_WATCH_EVENTS;
  const autoWatchCount = countCurrentOwnerTargetWatches({ items: currentItems, ownerConversationId: conversationId,
    connectionId: currentConnectionId, targetId: target?.id ?? null, snapshotIsCurrent: listIsCurrent, listFailure: listFailure !== null });
  const retryRemainingSeconds = useCodexBridgeWatchListRetry(retrySnapshot, listRequests.current, conversationId, routeGeneration,
    () => { void refreshList('retry'); }, false);
  useCodexBridgeWatchSummary({ conversationId, listConversationId, listLoading, listFailure, listFailureConversationId,
    currentConnectionId, items: currentItems, events: currentEvents, operationBusy: busyKey !== '', notificationError,
    listSnapshotAt, retryStatus: retrySnapshot.status, retryRemainingSeconds }, onSummaryChange);

  const currentWatchStartIdentity = (thread: Readonly<{ targetId: string; threadId: string }>) =>
    currentCodexBridgeWatchStartIdentity(thread, conversationIdRef.current, currentConnectionIdRef.current);
  const publishRetrySnapshot = () => setRetrySnapshot(listRequests.current.getRetrySnapshot());
  function setListData(data: CodexBridgeWatchListData, ownerConversationId: string) {
    const connectionChanged = listConversationId === ownerConversationId && currentConnectionId !== data.currentConnectionId;
    if (connectionChanged) {
      answerGeneration.current += 1;
      setAnswer(null); setAnswerBusy(false); setAnswerMessage('');
      watchSelectionCallbackRef.current(null); eventSelectionCallbackRef.current(null);
    }
    const owned = filterOwnedWatchData(data, ownerConversationId);
    watchAdditionsCallbackRef.current?.(collectCodexBridgeWatchAdditionBatch(watchAdditionObserver.current,
      pendingStorageAdditions.current, ownerConversationId, data.currentConnectionId, owned.items));
    const newEvents = terminalEventObserver.current.observeSuccessfulSnapshot(ownerConversationId, data.currentConnectionId, owned.events);
    if (newEvents.length) terminalEventsCallbackRef.current?.(newEvents.map(({ connectionId, eventId, targetId }) => ({ connectionId, eventId, targetId })));
    setItems(owned.items);
    setEvents(owned.events);
    setListConversationId(ownerConversationId);
    const watchSelection = watchSelectionRef.current;
    if (watchSelection && !owned.items.some((item) => item.connectionId === watchSelection.connectionId
      && item.targetId === watchSelection.targetId && item.threadId === watchSelection.threadId)) {
      watchSelectionCallbackRef.current(null);
    }
    const eventSelection = eventSelectionRef.current;
    if (eventSelection && !owned.events.some((event) => event.eventId === eventSelection)) {
      eventSelectionCallbackRef.current(null);
    }
    setAnswer((current) => !connectionChanged && current && owned.events.some((event) => event.eventId === current.eventId) ? current : null);
    setCurrentConnectionId(data.currentConnectionId);
    setListSnapshotAt(Date.now());
    setListFailureConversationId(null);
  }

  function reportListFailure(reason: CodexBridgeWatchListFailureReason, ownerConversationId: string) {
    if (!shouldRetainWatchListAfterFailure(reason, listConversationId, ownerConversationId)) {
      setItems([]); setEvents([]); setListConversationId(null); setListSnapshotAt(null);
    }
    setCurrentConnectionId(null); setListFailure(reason); setListFailureConversationId(ownerConversationId);
  }

  async function refreshList(kind: WatchListRequestKind = 'storage', clearStartError = false, reportRefresh = true, isCurrent: () => boolean = () => true): Promise<boolean | null> {
    const requestConversationId = conversationIdRef.current;
    if (!requestConversationId) { setListLoading(false); return null; } if (clearStartError) setWatchStartError('');
    if (kind === 'manual' && !reportRefresh) return runManualWatchListFollowup(listRequests.current,
      requestConversationId, routeGenerationRef.current, () => runListRequest(requestConversationId, kind, reportRefresh),
      () => { publishRetrySnapshot(); if (listRequests.current.takePendingStorageRefresh()) void refreshList('storage'); }, isCurrent);
    if (kind === 'action') return runActionWatchListFollowup(listRequests.current, requestConversationId, routeGenerationRef.current,
      () => runListRequest(requestConversationId, kind, reportRefresh),
      () => { publishRetrySnapshot(); if (listRequests.current.takePendingStorageRefresh()) void refreshList('storage'); }, isCurrent);
    return runListRequest(requestConversationId, kind, reportRefresh);
  }
  async function runListRequest(requestConversationId: string, kind: WatchListRequestKind,
    reportRefresh: boolean): Promise<boolean | null> {
    const coordinator = listRequests.current;
    const token = coordinator.begin(requestConversationId, kind, routeGenerationRef.current);
    publishRetrySnapshot();
    if (!token) return null;
    const showLoading = token.kind === 'initial' || token.kind === 'manual';
    if (showLoading) setListLoading(true); let failureReason: CodexBridgeWatchListFailureReason = 'invalid-response';
    if (conversationIdFromPath(window.location.pathname) !== requestConversationId) {
      reportListFailure('sender-unverified', requestConversationId);
      coordinator.finish(token, false, 'sender-unverified');
      publishRetrySnapshot();
      setListLoading(false);
      if (reportRefresh) refreshCoordinator.report('watch-list', panelReadFailure('sender-unverified'));
      return false;
    }
    let succeeded = false;
    try {
      const parsed = await requestCodexBridgeWatchList(token.kind, requestConversationId,
        (type, conversationId) => chrome.runtime.sendMessage({ type, conversationId }));
      if (!coordinator.isCurrent(token) || conversationIdRef.current !== requestConversationId
        || routeGenerationRef.current !== token.routeGeneration
        || conversationIdFromPath(window.location.pathname) !== requestConversationId) return false;
      if (!parsed.ok) {
        failureReason = parsed.reason;
        reportListFailure(failureReason, requestConversationId);
        return false;
      }
      setListFailureConversationId(null);
      setListFailure(null);
      setListData(parsed.data, requestConversationId);
      succeeded = true;
    } catch {
      failureReason = 'runtime-unavailable';
      if (coordinator.isCurrent(token) && conversationIdRef.current === requestConversationId
        && routeGenerationRef.current === token.routeGeneration
        && conversationIdFromPath(window.location.pathname) === requestConversationId) reportListFailure(failureReason, requestConversationId);
    } finally {
      if (coordinator.isCurrent(token) && conversationIdRef.current === requestConversationId
        && routeGenerationRef.current === token.routeGeneration) {
        if (conversationIdFromPath(window.location.pathname) !== requestConversationId) {
          reportListFailure('sender-unverified', requestConversationId);
          succeeded = false; failureReason = 'sender-unverified';
        }
        const finished = coordinator.finish(token, succeeded, failureReason); publishRetrySnapshot();
        if (reportRefresh) refreshCoordinator.report('watch-list', succeeded ? { ok: true } : panelReadFailure(failureReason));
        setListLoading(false); if (finished && coordinator.takePendingStorageRefresh()) void refreshList('storage');
      }
    }
    return succeeded;
  }

  useEffect(() => refreshCoordinator.register('watch-list', async (context): Promise<PanelRefreshReadResult> => {
    if (!context.isCurrent() || !context.routeIdentity || context.routeIdentity !== conversationIdRef.current) return { skipped: true };
    const succeeded = await refreshList(context.mode === 'manual' ? 'manual' : 'retry', false, false, context.isCurrent);
    if (!context.isCurrent()) return { skipped: true };
    if (succeeded === null) return panelReadFailure('runtime-unavailable');
    if (succeeded) return { ok: true };
    const retryState = listRequests.current.getRetrySnapshot();
    const reason = retryState.failureReason ?? 'runtime-unavailable';
    return retryState.status === 'terminal_failure'
      ? { ok: false, retryable: false, reason }
      : panelReadFailure(reason);
  }), [refreshCoordinator]);

  useEffect(() => {
    watchStartFeedback.current.invalidate();
    listRequests.current.setRoute(conversationId, routeGeneration); publishRetrySnapshot();
    answerGeneration.current += 1;
    setItems([]);
    setEvents([]);
    setCurrentConnectionId(null);
    setListLoading(Boolean(conversationId));
    setListFailure(null);
    setListFailureConversationId(null);
    setListConversationId(null);
    setListSnapshotAt(null);
    setRetrySnapshot(listRequests.current.getRetrySnapshot());
    setAnswer(null);
    setAnswerBusy(false);
    setAnswerMessage('');
    setEventOperationMessage('');
    setError('');
    setWatchMessage('');
    setBusyKey('');
    if (conversationId) void refreshList('initial');
  }, [conversationId, routeGeneration]);

  useEffect(() => () => {
    listRequests.current.setRoute(null, routeGenerationRef.current + 1);
  }, []);

  useEffect(() => {
    watchStartFeedback.current.invalidate();
    setWatchStartError('');
    setWatchMessage('');
  }, [conversationId, target?.id, currentConnectionId]);
  useEffect(() => {
    setWatchStartError('');
    setWatchMessage('');
  }, [watchFeedbackResetToken]);
  useEffect(() => {
    return subscribeCodexBridgeWatchStorageChanges({
      getOwnerConversationId: () => conversationIdRef.current,
      getPathname: () => window.location.pathname,
      observer: watchAdditionObserver.current,
      pending: pendingStorageAdditions.current,
      refresh: () => { void refreshList('storage'); },
    });
  }, []);
  useEffect(() => {
    if (!conversationId || listConversationId !== conversationId
      || conversationIdFromPath(window.location.pathname) !== conversationId) return;
    if (bridgeWatchSelection && !currentItems.some((item) => item.ownerConversationId === conversationId
      && item.connectionId === bridgeWatchSelection.connectionId && item.targetId === bridgeWatchSelection.targetId
      && item.threadId === bridgeWatchSelection.threadId)) watchSelectionCallbackRef.current(null);
    if (bridgeEventSelection && !currentEvents.some((event) => event.ownerConversationId === conversationId
      && event.eventId === bridgeEventSelection)) eventSelectionCallbackRef.current(null);
  }, [conversationId, listConversationId, currentItems, currentEvents, bridgeWatchSelection, bridgeEventSelection]);
  useEffect(() => {
    if (!foregroundEnabled) return;
    const isForeground = () => document.visibilityState === 'visible' && document.hasFocus();
    const refreshForeground = () => { if (isForeground()) void refreshList('foreground'); };
    const timer = window.setInterval(refreshForeground, CODEX_BRIDGE_THREAD_MONITOR_FOREGROUND_MS);
    document.addEventListener('visibilitychange', refreshForeground);
    window.addEventListener('focus', refreshForeground);
    refreshForeground();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshForeground);
      window.removeEventListener('focus', refreshForeground);
    };
  }, [foregroundEnabled]);

  function startWatch(thread: Readonly<{ id: string; targetId: string }>) {
    const ownerConversationId = conversationIdRef.current;
    void startCodexBridgeWatchRow({
      thread, conversationId: ownerConversationId, connectionId: currentConnectionIdRef.current,
      currentTargetId: targetRef.current?.id ?? null,
      candidateIsCurrent: threadCandidatesRef.current.some((candidate) => candidate.targetId === thread.targetId && candidate.id === thread.id),
      listConversationId, listLoading, listFailed: listFailure !== null, busy: busyKey !== '',
      alreadyWatching: currentItems.some((item) => item.ownerConversationId === ownerConversationId
        && item.connectionId === currentConnectionIdRef.current && item.targetId === thread.targetId && item.threadId === thread.id),
      routeIsCurrent: Boolean(ownerConversationId && conversationIdFromPath(window.location.pathname) === ownerConversationId),
      getCurrentIdentity: () => currentWatchStartIdentity({ targetId: thread.targetId, threadId: thread.id }),
      isContextCurrent: () => targetRef.current?.id === thread.targetId
        && threadCandidatesRef.current.some((candidate) => candidate.targetId === thread.targetId && candidate.id === thread.id)
        && conversationIdFromPath(window.location.pathname) === ownerConversationId,
      feedback: watchStartFeedback.current, inFlight: watchStartInFlight,
      sendMessage: (message) => chrome.runtime.sendMessage(message),
      refreshList: async () => { await refreshList('action'); },
      setBusyKey, clearBusyKey: (key) => setBusyKey((current) => current === key ? '' : current),
      setError: setWatchStartError, setMessage: setWatchMessage,
    });
  }

  async function stopWatch(item: CodexBridgeWatchSnapshot) {
    if (!listAvailable || item.connectionId !== currentConnectionId) return;
    await stopOwnedCodexBridgeWatch({ item, getConversationId: () => conversationIdRef.current,
      getPathname: () => window.location.pathname, sendMessage: (message) => chrome.runtime.sendMessage(message),
      refreshList: async () => { await refreshList('action'); }, setBusyKey, setError });
  }
  function selectWatch(item: CodexBridgeWatchSnapshot) {
    const ownerConversationId = conversationIdRef.current;
    if (!listAvailable || item.connectionId !== currentConnectionId || !ownerConversationId || item.ownerConversationId !== ownerConversationId
      || conversationIdFromPath(window.location.pathname) !== ownerConversationId) return;
    watchSelectionCallbackRef.current({ connectionId: item.connectionId, targetId: item.targetId, threadId: item.threadId });
  }
  function selectEvent(eventId: string) {
    const ownerConversationId = conversationIdRef.current;
    if (!listAvailable || !ownerConversationId || conversationIdFromPath(window.location.pathname) !== ownerConversationId
      || !currentEvents.some((event) => event.eventId === eventId && event.ownerConversationId === ownerConversationId)) return;
    if (!currentEvents.some((event) => event.eventId === eventId && event.connectionId === currentConnectionId)) return;
    answerGeneration.current += 1;
    eventSelectionCallbackRef.current(eventId);
    setAnswer(null);
    setAnswerBusy(false);
    setAnswerMessage('');
    setEventOperationMessage('');
  }
  async function fetchSelectedAnswer() {
    const event = currentEvents.find((candidate) => candidate.eventId === bridgeEventSelection);
    const currentConversationId = conversationIdRef.current;
    if (!listAvailable || !event || !currentConversationId || event.ownerConversationId !== currentConversationId
      || conversationIdFromPath(window.location.pathname) !== currentConversationId) return;
    if (event.connectionId !== currentConnectionId) {
      setAnswer({ eventId: event.eventId, result: { status: 'failed', reason: 'connection-changed' } });
      setAnswerMessage('');
      return;
    }
    const generation = ++answerGeneration.current;
    setAnswerBusy(true);
    setAnswer(null);
    setAnswerMessage('');
    try {
      const response: unknown = await chrome.runtime.sendMessage({
        type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER,
        eventId: event.eventId,
        conversationId: currentConversationId,
      });
      if (generation !== answerGeneration.current || eventSelectionRef.current !== event.eventId
        || conversationIdRef.current !== currentConversationId
        || conversationIdFromPath(window.location.pathname) !== event.ownerConversationId) return;
      const result = parseCodexBridgeFinalAnswer(response);
      setAnswer({ eventId: event.eventId, result: result ?? { status: 'failed', reason: 'protocol-error' } });
    } catch {
      if (generation === answerGeneration.current && eventSelectionRef.current === event.eventId) {
        setAnswer({ eventId: event.eventId, result: { status: 'failed', reason: 'unknown-error' } });
      }
    } finally {
      if (generation === answerGeneration.current) setAnswerBusy(false);
    }
  }

  async function clearVisibleEvents() {
    const ownerConversationId = conversationIdRef.current;
    const snapshot = notificationSnapshot?.conversationId === ownerConversationId ? notificationSnapshot : null;
    if (!snapshot || notificationStatus !== 'ready' || !onClearNotifications || !ownerConversationId
      || conversationIdFromPath(window.location.pathname) !== ownerConversationId || busyKey || clearInFlight.current) return;
    const notificationCount = snapshot.notifications.length;
    if (!notificationCount || !window.confirm(`現在の会話に属する通知 ${notificationCount} 件を履歴から削除します。監視登録は残ります。`)) return;
    clearInFlight.current = true;
    setBusyKey('clear');
    setError('');
    setEventOperationMessage('');
    answerGeneration.current += 1;
    const isCurrent = () => conversationIdRef.current === ownerConversationId
      && conversationIdFromPath(window.location.pathname) === ownerConversationId;
    try {
      const cleared = await onClearNotifications(snapshot);
      if (!isCurrent()) return;
      await refreshList('action');
      if (!isCurrent()) return;
      if (cleared) {
        setEventOperationMessage(`現在の会話の通知 ${notificationCount} 件を履歴から削除しました。監視登録は残っています。`);
        setAnswer(null);
        setAnswerBusy(false);
        setAnswerMessage('');
        if (bridgeEventSelection) eventSelectionCallbackRef.current(null);
      } else {
        setError('通知削除の一部が完了しませんでした。最新snapshotを再取得しました。');
      }
    } finally { clearInFlight.current = false; setBusyKey(''); }
  }

  const answerActionOptions = { isCurrent: (event: CodexBridgeTerminalEvent) => answerActionIdentity.current.listAvailable
    && conversationIdRef.current === event.ownerConversationId
    && conversationIdFromPath(window.location.pathname) === event.ownerConversationId
    && answerActionIdentity.current.connectionId === event.connectionId, setMessage: setAnswerMessage };
  const copyAnswer = (event: CodexBridgeTerminalEvent, text: string) => copyCodexBridgeAnswer(event, text, answerActionOptions);
  const insertAnswer = (event: CodexBridgeTerminalEvent, text: string) => insertCodexBridgeAnswer(event, text, answerActionOptions);
  const selectedWatch = selected && currentItems.find((item) => item.connectionId === currentConnectionId
    && item.targetId === selected.targetId && item.threadId === selected.threadId);
  const selectedEvent = currentEvents.find((event) => event.eventId === bridgeEventSelection
    && event.ownerConversationId === conversationId) ?? null;
  const displayedAnswer = answer && selectedEvent && answer.eventId === selectedEvent.eventId ? answer.result : null;
  const routeConversationValid = Boolean(conversationId && conversationIdFromPath(window.location.pathname) === conversationId);
  const startDisabledReason = watchStartDisabledReason({
    busy: busyKey !== '', conversationValid: routeConversationValid, loading: listLoading || !listIsCurrent,
    listFailure: listFailure !== null, connectionId: currentConnectionId,
  });
  const threadList = renderThreadList({ connectionId: currentConnectionId, ownerConversationId: conversationId,
    items: currentItems, busyKey, disabledReason: startDisabledReason, start: (thread) => { void startWatch(thread); } });
  if (!routeConversationValid) return (
    <>
      {threadList}
      <section className="codex-bridge-watch phase6-card phase6-card-b" aria-label="選択スレッド・監視中">
        <div className="codex-bridge-heading"><h2>B 選択スレッド・監視中</h2><span>—</span></div>
        <small role="status">会話IDを確認できないため、監視情報を表示・変更していません。</small>
      </section>
    </>
  );
  const viewModel: CodexBridgeWatchPanelBodyModel = {
    selected: bridgeWatchSelection, target, conversationId, routeGeneration, refreshCoordinator, watchingThreadCount: autoWatchCount,
    selectedWatch: selectedWatch ?? null, busyKey, listAvailable, listLoading, listIsCurrent,
    listFailure, listSnapshotAt, retryStatus: retrySnapshot.status, retryRemainingSeconds, error, watchStartError, watchMessage,
    currentItems, currentEvents, threadCandidates, selectedEvent, bridgeEventSelection, currentConnectionId, answerBusy,
    answerMessage, eventOperationMessage, displayedAnswer, notificationSnapshot, notificationStatus, notificationOperationBusy,
    notificationError,
  };
  return <>
    {threadList}
    <CodexBridgeWatchPanelBody model={viewModel} actions={{
    stop: (item) => { void stopWatch(item); },
    retry: () => { void refreshList('manual', true); },
    selectWatch,
    acknowledge: onAcknowledgeNotifications,
    clear: () => { void clearVisibleEvents(); },
    selectEvent,
    fetchAnswer: () => { void fetchSelectedAnswer(); },
    copyAnswer,
    insertAnswer,
    threadLabel: (targetId, threadId) => codexBridgeWatchThreadLabel(threadCandidates, targetId, threadId, false),
    }} />
  </>;
}
