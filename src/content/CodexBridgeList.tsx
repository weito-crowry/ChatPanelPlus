import { useEffect, useRef, useState } from 'react';
import {
  CODEX_BRIDGE_MCP_GET_STATUS,
  CODEX_BRIDGE_MCP_GET_TARGETS,
  CODEX_BRIDGE_MCP_GET_THREADS,
  type CodexBridgeTarget,
  type CodexBridgeThread,
  type CodexBridgeThreadPage,
  type CodexBridgeThreadStatus,
} from '../shared/codexbridge-mcp-protocol.ts';
import { CodexBridgeRequestTracker, mergeCodexBridgeThreads, type CodexBridgeThreadListMode } from './codexbridge-request-tracker.ts';
import { filterRunningOnlyWorkflowRoots, sortCodexBridgeThreadsByActivity } from './codexbridge-thread-order.ts';
import { CodexBridgeWatchPanel } from './CodexBridgeWatchPanel.tsx';
import { CodexBridgeThreadListPanel, type CodexBridgeConnectionState } from './CodexBridgeThreadListPanel.tsx';
import { reconcileCodexBridgeThreadSelection } from './codexbridge-thread-selection.ts';
import { codexBridgeReadErrorLabel } from './codexbridge-read-error-label.ts';
import type { RunningThreadSummary } from './codexbridge-running-summary.ts';
import { CodexBridgeRunningSummaryState } from './codexbridge-running-summary-state.ts';
import { browserCodexBridgeRunningRefreshRuntime, startCodexBridgeRunningRefresh } from './codexbridge-running-refresh.ts';
import { isReadResponse, isRecord } from './codexbridge-list-validation.ts';
import { fetchRunningThreadSummary } from './codexbridge-running-summary-loader.ts';
import { conversationIdFromPath } from '../shared/conversation-route.ts';
import { CodexBridgeTerminalRefreshCoordinator, type CodexBridgeTerminalEventSignal } from './codexbridge-terminal-refresh.ts';
import type { CodexBridgeWatchAdditionBatch } from './codexbridge-watch-addition-observer.ts';
import {
  currentCodexBridgeWatchRefreshContext, isCurrentCodexBridgeWatchRefreshContext,
  type CodexBridgeWatchRefreshContext,
} from './codexbridge-watch-refresh-context.ts';
import type { PanelRefreshReadResult } from './panel-refresh-coordinator.ts';
import { panelReadFailure, panelReadFailureFromException } from './panel-refresh-outcome.ts';
import { ManualReadSuppression } from './codexbridge-manual-read-suppression.ts';
import type { CodexBridgeListProps } from './codexbridge-list-props.ts';
import type { CodexBridgeWatchRowActions } from './codexbridge-watch-row-state.ts';

type ConnectionState = CodexBridgeConnectionState;
export function CodexBridgeList({
  foregroundEnabled = true,
  conversationId = null,
  bridgeWatchSelection = null,
  bridgeEventSelection = null,
  onSummaryChange,
  notificationSnapshot = null,
  notificationStatus = 'loading',
  notificationOperationBusy = false,
  notificationError = null,
  onAcknowledgeNotifications,
  onClearNotifications,
  onRunningSummaryChange,
  onSelectBridgeWatch = () => {},
  onSelectBridgeEvent = () => {},
  onConnectionChange,
  currentProjectId = null,
  refreshCoordinator,
}: CodexBridgeListProps) {
  const [connection, setConnection] = useState<ConnectionState>('loading');
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [connectionMessage, setConnectionMessage] = useState('対象マシンを確認しています。');
  const [targets, setTargets] = useState<readonly CodexBridgeTarget[]>([]);
  const [targetId, setTargetId] = useState('');
  const [threads, setThreads] = useState<readonly CodexBridgeThread[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [threadsLoaded, setThreadsLoaded] = useState(false);
  const [threadsBusy, setThreadsBusy] = useState(false);
  const [threadsError, setThreadsError] = useState('');
  const [listMode, setListMode] = useState<CodexBridgeThreadListMode>('running');
  const [watchFeedbackResetToken, setWatchFeedbackResetToken] = useState(0);
  const [selected, setSelected] = useState<CodexBridgeThread | null>(null);
  const [selectedMissing, setSelectedMissing] = useState(false);
  const [status, setStatus] = useState<CodexBridgeThreadStatus | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState('');
  const terminalContext = useRef({ connection, mode: listMode, threadsBusy: false });
  const selectedRef = useRef<CodexBridgeThread | null>(null);
  const targetIdRef = useRef('');
  const currentCursor = useRef<string | null>(null);
  const targetListGeneration = useRef(0);
  const runningSummaryState = useRef(new CodexBridgeRunningSummaryState()).current;
  const terminalRefresh = useRef(new CodexBridgeTerminalRefreshCoordinator());
  const [manualReadSuppression] = useState(() => new ManualReadSuppression());
  const requestTracker = useRef<CodexBridgeRequestTracker | null>(null);
  const routeIdentity = useRef({ conversationId, generation: 0 });
  const watchSnapshot = useRef<Readonly<{ ownerConversationId: string; connectionId: string | null;
    generation: number; routeGeneration: number }> | null>(null);
  if (!requestTracker.current) requestTracker.current = new CodexBridgeRequestTracker();
  if (routeIdentity.current.conversationId !== conversationId) {
    routeIdentity.current = { conversationId, generation: routeIdentity.current.generation + 1 };
    requestTracker.current.invalidateThreads();
    terminalRefresh.current.clearPending();
    runningSummaryState.generation += 1;
  }
  function updateSelected(thread: CodexBridgeThread | null) { selectedRef.current = thread; setSelected(thread); }
  function reportRunningSummary(summary: RunningThreadSummary) {
    runningSummaryState.summary = summary;
    onRunningSummaryChange?.(summary);
  }

  function retainStaleRunningSummary(requestedTargetId: string, reason: string) {
    reportRunningSummary(runningSummaryState.fail(requestedTargetId, runningSummaryState.connectionId, reason));
  }
  function updateConnection(next: ConnectionState) { terminalContext.current.connection = next; setConnection(next); }
  function setConnectionIdentity(next: string | null) { if (runningSummaryState.setConnectionId(next)) setConnectionId(next); }
  function updateThreadsBusy(busy: boolean) { terminalContext.current.threadsBusy = busy; setThreadsBusy(busy); }
  function resetThreadList() { currentCursor.current = null; setThreads([]); setNextCursor(null); setThreadsLoaded(false); updateThreadsBusy(false); setThreadsError(''); }

  function currentWatchRefreshContext(): CodexBridgeWatchRefreshContext | null {
    return currentCodexBridgeWatchRefreshContext(watchSnapshot.current, targetIdRef.current, terminalContext.current.mode);
  }
  function isWatchRefreshContextCurrent(context: CodexBridgeWatchRefreshContext): boolean {
    return isCurrentCodexBridgeWatchRefreshContext(context, watchSnapshot.current, targetIdRef.current,
      terminalContext.current.mode, terminalContext.current.connection === 'connected',
      conversationId === context.ownerConversationId && conversationIdFromPath(window.location.pathname) === context.ownerConversationId);
  }

  function invalidateRunningSummary(status: RunningThreadSummary['status'], targetId = targetIdRef.current || null, failureReason?: string) {
    reportRunningSummary(runningSummaryState.invalidate(targetId, status === 'loading' ? undefined : failureReason ?? 'unknown-error'));
  }

  function invalidateThreadData(failureReason = 'unknown-error') {
    requestTracker.current?.invalidateThreads();
    requestTracker.current?.invalidateStatus();
    terminalRefresh.current.clearPending();
    resetThreadList();
    setStatus(null);
    setStatusBusy(false);
    setThreadsError('');
    setStatusError('');
    setSelectedMissing(Boolean(selectedRef.current));
    invalidateRunningSummary('error', targetIdRef.current || null, failureReason);
  }

  async function refreshTargets(manual = false, isCurrent: () => boolean = () => true): Promise<PanelRefreshReadResult> {
    const generation = ++targetListGeneration.current;
    const suppressionToken = manual ? manualReadSuppression.begin() : null;
    terminalRefresh.current.clearPending(); updateConnection('loading');
    invalidateRunningSummary('loading');
    setConnectionMessage('対象マシンを確認しています。');
    try {
      const response: unknown = await chrome.runtime.sendMessage({ type: CODEX_BRIDGE_MCP_GET_TARGETS });
      if (generation !== targetListGeneration.current || !isCurrent()) return { skipped: true };
      if (!isReadResponse<readonly CodexBridgeTarget[]>(response) || !response.ok || !Array.isArray(response.data)) {
        setConnectionIdentity(isReadResponse(response) && typeof response.connectionId === 'string'
          ? response.connectionId : null);
        updateConnection('error');
        setConnectionMessage(isReadResponse(response) && !response.ok
          ? codexBridgeReadErrorLabel(response.reason)
          : 'Bridgeから不正な応答が返りました。');
        const failure = isReadResponse(response) && !response.ok ? response.reason : 'invalid-response';
        invalidateThreadData(failure);
        return panelReadFailure(failure);
      }
      const nextConnectionId = typeof response.connectionId === 'string' ? response.connectionId : null;
      if (nextConnectionId !== runningSummaryState.connectionId) {
        setConnectionIdentity(nextConnectionId);
        invalidateThreadData('connection-changed');
      }
      const availableTargets = response.data;
      const activeTargetId = targetIdRef.current;
      const nextTargetId = availableTargets.some((target) => target.id === activeTargetId)
        ? activeTargetId
        : availableTargets[0]?.id ?? '';
      if (suppressionToken !== null) manualReadSuppression.expect(suppressionToken,
        { conversationId, targetId: nextTargetId, listMode: terminalContext.current.mode });
      setTargets(availableTargets);
      updateConnection('connected');
      setConnectionMessage('Bridgeへ接続しています。');
      if (nextTargetId !== activeTargetId) {
        targetIdRef.current = nextTargetId;
        requestTracker.current?.selectTarget(nextTargetId);
        invalidateRunningSummary('loading', nextTargetId || null);
        setTargetId(nextTargetId);
        resetThreadList();
        updateSelected(null);
        setSelectedMissing(false);
        setStatus(null);
        setStatusBusy(false);
        setStatusError('');
      }
      if (!manual) return { ok: true };
      if (!nextTargetId) return { ok: true };
      const threadResult = await loadThreads(false, false, undefined,
        { refresh: 'force', priority: 'manual' }, isCurrent);
      if (!isCurrent()) return { skipped: true };
      if ('skipped' in threadResult) return threadResult;
      if (!threadResult.ok) return threadResult;
      if (terminalContext.current.mode === 'normal') {
        const summaryResult = await loadRunningSummary(nextTargetId, undefined, 'manual', true, isCurrent);
        if (!isCurrent()) return { skipped: true };
        if ('skipped' in summaryResult) return summaryResult;
        if (!summaryResult.ok) return summaryResult;
      }
      return { ok: true };
    } catch (error) {
      const failure = panelReadFailureFromException(error);
      if (generation === targetListGeneration.current) {
        setConnectionIdentity(null);
        updateConnection('error');
        setConnectionMessage('Bridgeへ接続できません。');
        invalidateThreadData('reason' in failure ? failure.reason : 'runtime-unavailable');
      }
      return 'skipped' in failure || failure.ok
        ? panelReadFailure('runtime-unavailable')
        : failure;
    } finally { if (suppressionToken !== null) manualReadSuppression.finish(suppressionToken); }
  }

  useEffect(() => refreshCoordinator.register('bridge', async (context) => {
    if (!context.isCurrent() || context.routeIdentity !== conversationId) return { skipped: true };
    const result = await refreshTargets(true, context.isCurrent);
    return context.isCurrent() ? result : { skipped: true };
  }), [refreshCoordinator, conversationId]);

  useEffect(() => {
    void refreshTargets();
  }, []);

  useEffect(() => {
    const targetName = targets.find((target) => target.id === targetId)?.name?.trim() || null;
    onConnectionChange?.({ state: connection, targetId: targetId || null, targetName,
      connectionId: runningSummaryState.connectionId });
  }, [connection, connectionId, onConnectionChange, targetId, targets]);

  async function loadThreads(loadMore: boolean, resetWatchFeedback = true, refreshContext?: CodexBridgeWatchRefreshContext,
    runningRefresh?: Readonly<{ refresh: 'auto' | 'force'; priority: 'foreground' | 'background' | 'manual' }>,
    refreshGuard: () => boolean = () => true): Promise<PanelRefreshReadResult> {
    const requestedTargetId = targetIdRef.current;
    if (!requestedTargetId || (terminalContext.current.threadsBusy && runningRefresh?.priority !== 'manual')
      || (refreshContext && !isWatchRefreshContextCurrent(refreshContext))
      || (loadMore && (terminalContext.current.mode !== 'normal' || !nextCursor)) || !refreshGuard()) return { skipped: true };
    if (resetWatchFeedback) setWatchFeedbackResetToken((current) => current + 1);
    const requestedCursor = loadMore ? nextCursor
      : runningRefresh?.priority === 'manual' && terminalContext.current.mode === 'normal' ? currentCursor.current : null;
    const request = requestTracker.current!.beginThreads(requestedTargetId, requestedCursor);
    if (!requestTracker.current!.isCurrentThreads(request)) return { skipped: true };
    const preserveList = !loadMore && runningRefresh !== undefined;
    if (terminalContext.current.mode === 'running' && !loadMore) {
      invalidateRunningSummary('loading', requestedTargetId);
    }
    updateThreadsBusy(true);
    setThreadsError('');
    if (!loadMore && !preserveList) {
      setThreads([]);
      setNextCursor(null);
      setThreadsLoaded(false);
      setSelectedMissing(Boolean(selectedRef.current));
      setStatus(null);
      setStatusError('');
    }
    try {
      const response: unknown = await chrome.runtime.sendMessage({
        type: CODEX_BRIDGE_MCP_GET_THREADS,
        targetId: requestedTargetId,
        ...(terminalContext.current.mode === 'running' ? { runningOnly: true } : {}),
        ...(runningRefresh ? { priority: runningRefresh.priority,
          ...(terminalContext.current.mode === 'running' ? { refresh: runningRefresh.refresh } : {}) } : {}),
        ...(requestedCursor ? { cursor: requestedCursor } : {}),
      });
      if (!requestTracker.current!.isCurrentThreads(request) || (refreshContext && !isWatchRefreshContextCurrent(refreshContext))
        || !refreshGuard()) return { skipped: true };
      if (!isReadResponse<CodexBridgeThreadPage>(response) || !response.ok
        || !isRecord(response.data) || !Array.isArray(response.data.threads)
        || !(response.data.nextCursor === null || typeof response.data.nextCursor === 'string')) {
        setThreadsError(isReadResponse(response) && !response.ok
          ? codexBridgeReadErrorLabel(response.reason)
          : 'Bridgeから不正な応答が返りました。');
        if (request.mode === 'running' && !loadMore) {
          const reason = isReadResponse(response) && !response.ok ? response.reason : null;
          const responseConnectionId = isReadResponse(response) && response.runningSnapshot
            ? response.runningSnapshot.connectionId : runningSummaryState.connectionId;
          reportRunningSummary(runningSummaryState.fail(requestedTargetId, responseConnectionId,
            reason ?? 'invalid-response'));
        }
        return isReadResponse(response) && !response.ok
          ? panelReadFailure(response.reason) : panelReadFailure('invalid-response');
      }
      const responseConnectionId = request.mode === 'running' && response.runningSnapshot
        ? response.runningSnapshot.connectionId : runningSummaryState.connectionId;
      if (request.mode === 'running' && responseConnectionId !== runningSummaryState.connectionId) return { skipped: true };
      if (!requestTracker.current!.setNextCursor(request, response.data.nextCursor)) return { skipped: true };
      const pageThreads = request.mode === 'running' ? filterRunningOnlyWorkflowRoots(response.data.threads) : response.data.threads;
      const updated = loadMore ? mergeCodexBridgeThreads(threads, pageThreads) : [...pageThreads];
      setThreads(updated);
      setNextCursor(response.data.nextCursor); currentCursor.current = requestedCursor;
      setThreadsLoaded(true);
      if (request.mode === 'running' && !loadMore) {
        const freshness = response.runningSnapshot?.freshness;
        reportRunningSummary({ targetId: requestedTargetId, connectionId: responseConnectionId, threads: updated,
          status: freshness === 'fresh' ? 'ready' : freshness === 'stale' ? 'stale' : 'unknown',
          observedAt: response.runningSnapshot?.observedAt, failureReason: response.runningSnapshot?.reason ?? undefined });
      }
      const selectionUpdate = reconcileCodexBridgeThreadSelection(selectedRef.current, updated, loadMore);
      if (selectionUpdate) { updateSelected(selectionUpdate.thread); setSelectedMissing(selectionUpdate.missing); }
      return { ok: true };
    } catch (error) {
      if (requestTracker.current!.isCurrentThreads(request) && (!refreshContext || isWatchRefreshContextCurrent(refreshContext))
        && refreshGuard()) {
        setThreadsError('Bridgeへ接続できません。');
        if (request.mode === 'running' && !loadMore) {
          const failure = panelReadFailureFromException(error);
          retainStaleRunningSummary(requestedTargetId,
            'reason' in failure ? failure.reason : 'runtime-unavailable');
        }
      }
      return refreshGuard() ? panelReadFailureFromException(error) : { skipped: true };
    } finally {
      if (requestTracker.current!.isLatestThreads(request)) {
        updateThreadsBusy(false);
        const context = currentWatchRefreshContext();
        if (terminalRefresh.current.finishRunningRequest(requestedTargetId, {
          ownerConversationId: context?.ownerConversationId ?? null, connectionId: context?.connectionId ?? null,
          targetId: targetIdRef.current || null, mode: terminalContext.current.mode,
          connected: terminalContext.current.connection === 'connected',
          routeCurrent: Boolean(conversationId && conversationIdFromPath(window.location.pathname) === conversationId), threadsBusy: false,
        }) && context) void loadThreads(false, false, context);
      }
    }
  }

  async function loadRunningSummary(requestedTargetId: string, refreshContext?: CodexBridgeWatchRefreshContext,
    priority: 'foreground' | 'background' | 'manual' = 'foreground', force = false,
    refreshGuard: () => boolean = () => true): Promise<PanelRefreshReadResult> {
    if ((refreshContext && !isWatchRefreshContextCurrent(refreshContext)) || !refreshGuard()) return { skipped: true };
    const requestedConnectionId = runningSummaryState.connectionId;
    const generation = runningSummaryState.begin(requestedTargetId);
    reportRunningSummary(runningSummaryState.summary);
    const result = await fetchRunningThreadSummary(requestedTargetId, priority, force,
      (message) => chrome.runtime.sendMessage(message), () => runningSummaryState.isCurrent(generation, requestedTargetId,
        requestedConnectionId)
      && targetIdRef.current === requestedTargetId && (!refreshContext || isWatchRefreshContextCurrent(refreshContext)) && refreshGuard(),
      requestedConnectionId);
    if (!result) return { skipped: true };
    if (!runningSummaryState.complete(generation, requestedTargetId, result)) return { skipped: true };
    reportRunningSummary(runningSummaryState.summary);
    if (result.status === 'unsupported') return { ok: false, retryable: false, reason: 'running-only-unsupported' };
    if (result.status === 'error' || result.status === 'stale' || result.status === 'unknown') {
      return panelReadFailure(result.failureReason ?? `running-${result.status}`);
    }
    return { ok: true };
  }

  function handleTerminalEvents(events: readonly CodexBridgeTerminalEventSignal[]) {
    const requestedTargetId = targetIdRef.current || null;
    const context = currentWatchRefreshContext();
    const action = terminalRefresh.current.observe(events, {
      ownerConversationId: context?.ownerConversationId ?? null, connectionId: context?.connectionId ?? null,
      targetId: requestedTargetId, mode: terminalContext.current.mode, connected: terminalContext.current.connection === 'connected',
      routeCurrent: Boolean(conversationId && conversationIdFromPath(window.location.pathname) === conversationId),
      threadsBusy: terminalContext.current.threadsBusy,
    });
    if (action === 'threads' && context) void loadThreads(false, false, context);
    else if (action === 'summary' && requestedTargetId && context) void loadRunningSummary(requestedTargetId, context);
  }

  function handleWatchAdditions(batch: CodexBridgeWatchAdditionBatch) {
    if (batch.ownerConversationId !== conversationId || conversationIdFromPath(window.location.pathname) !== batch.ownerConversationId) return;
    const previous = watchSnapshot.current;
    const routeGeneration = routeIdentity.current.generation;
    const changed = Boolean(previous && (previous.ownerConversationId !== batch.ownerConversationId
      || previous.connectionId !== batch.connectionId || previous.routeGeneration !== routeGeneration));
    if (changed) {
      terminalRefresh.current.clearPending();
      runningSummaryState.generation += 1;
      reportRunningSummary({ targetId: targetIdRef.current || null, threads: null, status: 'error' });
    }
    watchSnapshot.current = { ownerConversationId: batch.ownerConversationId, connectionId: batch.connectionId,
      generation: (previous?.generation ?? 0) + Number(changed), routeGeneration };
    const context = currentWatchRefreshContext();
    const action = terminalRefresh.current.observeWatchAdditions(batch.additions, {
      ownerConversationId: batch.ownerConversationId, connectionId: batch.connectionId,
      targetId: targetIdRef.current || null, mode: terminalContext.current.mode,
      connected: terminalContext.current.connection === 'connected', routeCurrent: true,
      threadsBusy: terminalContext.current.threadsBusy,
    });
    if (action === 'threads' && context) void loadThreads(false, false, context);
    else if (action === 'summary' && context) void loadRunningSummary(context.targetId, context);
  }

  function changeListMode(mode: CodexBridgeThreadListMode) {
    if (mode === listMode) return;
    requestTracker.current?.selectMode(mode);
    terminalContext.current.mode = mode; terminalRefresh.current.clearPending();
    runningSummaryState.generation += 1; setListMode(mode);
    resetThreadList();
    setSelectedMissing(Boolean(selectedRef.current));
    setStatus(null);
    setStatusBusy(false);
    setStatusError('');
    if (mode === 'running') invalidateRunningSummary('loading');
  }

  useEffect(() => {
    if (connection !== 'connected' || !targetId) return;
    if (manualReadSuppression.consume({ conversationId, targetId, listMode })) return;
    void loadThreads(false);
    if (listMode === 'normal') void loadRunningSummary(targetId);
  }, [connection, connectionId, targetId, listMode, conversationId]);

  useEffect(() => startCodexBridgeRunningRefresh({ runtime: browserCodexBridgeRunningRefreshRuntime,
    enabled: connection === 'connected' && Boolean(targetId), foregroundEnabled, now: Date.now,
    onRefresh: (priority) => listMode === 'running'
      ? void loadThreads(false, false, undefined, { refresh: 'auto', priority })
      : void loadRunningSummary(targetIdRef.current, undefined, priority),
  }), [connection, targetId, listMode, foregroundEnabled, conversationId]);

  async function checkSelectedStatus() {
    if (!selected || statusBusy) return;
    const requested = selected;
    const request = requestTracker.current!.beginStatus(requested.targetId, requested.id);
    setStatusBusy(true);
    setStatusError('');
    setStatus(null);
    try {
      const response: unknown = await chrome.runtime.sendMessage({
        type: CODEX_BRIDGE_MCP_GET_STATUS,
        targetId: requested.targetId,
        threadId: requested.id,
      });
      if (!requestTracker.current!.isCurrentStatus(request)) return;
      if (!isReadResponse<CodexBridgeThreadStatus>(response) || !response.ok
        || !isRecord(response.data) || response.data.targetId !== requested.targetId
        || response.data.threadId !== requested.id) {
        setStatusError(isReadResponse(response) && !response.ok
          ? codexBridgeReadErrorLabel(response.reason)
          : 'Bridgeから不正な応答が返りました。');
        return;
      }
      setStatus(response.data);
    } catch {
      if (requestTracker.current!.isCurrentStatus(request)) setStatusError('Bridgeへ接続できません。');
    } finally {
      if (requestTracker.current!.isCurrentStatus(request)) setStatusBusy(false);
    }
  }

  const selectedStatus = selected && status?.targetId === selected.targetId && status.threadId === selected.id ? status : null;
  const selectedTarget = selected ? targets.find((target) => target.id === selected.targetId) : null;
  const selectedListRow = selected && threadsLoaded && !selectedMissing ? selected : null;
  const displayedThreads = sortCodexBridgeThreadsByActivity(threads);
  const renderThreadList = (watch: CodexBridgeWatchRowActions) => <CodexBridgeThreadListPanel
    model={{ connection, connectionMessage, targets, targetId, threads: displayedThreads, nextCursor, threadsLoaded,
      threadsBusy, threadsError, listMode, selected, selectedMissing, selectedStatus, selectedTargetName: selectedTarget?.name ?? null,
      selectedListRow, statusBusy, statusError, watch }}
    currentProjectId={currentProjectId}
    onRefreshTargets={() => { void refreshTargets(); }}
    onTargetChange={(value) => {
      targetIdRef.current = value;
      requestTracker.current?.selectTarget(value); terminalRefresh.current.clearPending();
      invalidateRunningSummary('loading', value || null);
      setTargetId(value);
      resetThreadList();
      updateSelected(null);
      setSelectedMissing(false);
      setStatus(null);
      setStatusBusy(false);
      setStatusError('');
    }}
    onRefreshThreads={() => {
      void loadThreads(false, true, undefined, { refresh: 'force', priority: 'manual' });
      if (listMode === 'normal') void loadRunningSummary(targetIdRef.current, undefined, 'manual', true);
    }}
    onLoadMore={() => { void loadThreads(true); }}
    onChangeMode={changeListMode}
    onSelectThread={(thread) => {
      requestTracker.current?.selectThread(thread.targetId, thread.id);
      updateSelected(thread);
      setSelectedMissing(false);
      setStatus(null);
      setStatusBusy(false);
      setStatusError('');
    }}
    onCheckStatus={() => { void checkSelectedStatus(); }}
  />;
  return (
    <section className="codex-bridge phase6-bridge-columns" aria-label="CodexBridge詳細">
      <CodexBridgeWatchPanel
        renderThreadList={renderThreadList}
        selected={selected ? { targetId: selected.targetId, threadId: selected.id } : null}
        target={targets.find((target) => target.id === targetId) ?? null}
        watchFeedbackResetToken={watchFeedbackResetToken}
        foregroundEnabled={foregroundEnabled}
        conversationId={conversationId}
        routeGeneration={routeIdentity.current.generation}
        bridgeWatchSelection={bridgeWatchSelection}
        bridgeEventSelection={bridgeEventSelection}
        onSelectBridgeWatch={onSelectBridgeWatch}
        onSelectBridgeEvent={onSelectBridgeEvent}
        threadCandidates={threads}
        onSummaryChange={onSummaryChange}
        notificationSnapshot={notificationSnapshot}
        notificationStatus={notificationStatus}
        notificationOperationBusy={notificationOperationBusy}
        notificationError={notificationError}
        onAcknowledgeNotifications={onAcknowledgeNotifications}
        onClearNotifications={onClearNotifications}
        onTerminalEvents={handleTerminalEvents}
        onWatchAdditions={handleWatchAdditions}
        refreshCoordinator={refreshCoordinator}
      />
    </section>
  );
}
