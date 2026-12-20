import { useEffect, useRef, useState } from 'react';
import {
  CODEX_BRIDGE_AUTO_WATCH_GET,
  CODEX_BRIDGE_AUTO_WATCH_SET,
  CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_STATUS,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY,
  isCodexBridgeWatchIdentifier,
  type CodexBridgeAutoWatchStatus,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import {
  AUTO_FAILURES,
  diagnosticStage,
  diagnosticTime,
  initialDiagnostic,
  progressStage,
  safeDiagnosticReason,
  stageLabel,
  type AutoWatchCompletionDiagnostic,
} from './codexbridge-auto-watch-diagnostics.ts';
import {
  formatRegistrationOutcomes,
  parseRegistrationOutcomes,
  registrationOutcomesHaveFailure,
} from './codexbridge-auto-watch-registration-diagnostics.ts';
import { conversationIdFromPath, isConversationId } from '../shared/conversation-route.ts';
import { codexBridgeAutoWatchFailureLabel } from './codexbridge-auto-watch-presentation.ts';
import type { PanelRefreshCoordinator, PanelRefreshReadResult } from './panel-refresh-coordinator.ts';
import { panelReadFailure, panelReadFailureFromException } from './panel-refresh-outcome.ts';
import {
  createCodexBridgeAutoWatchCandidatesMessage,
  createCodexBridgeAutoWatchCompletionMessage,
  matchCurrentCompletedAssistantMessage,
  matchCompletedAnswerAfterBridgeCandidates,
  subscribeCodexBridgeAutoWatchCompletionCheck,
  subscribeCodexBridgeAutoWatchCompletion,
} from './codexbridge-auto-watch-completion.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStatus(value: unknown): CodexBridgeAutoWatchStatus | null {
  if (!isRecord(value) || !isCodexBridgeWatchIdentifier(value.targetId)
    || !(value.connectionId === null || (isCodexBridgeWatchIdentifier(value.connectionId) && value.connectionId.length <= 96))
    || typeof value.enabled !== 'boolean' || !(value.ownerConversationId === null || isConversationId(value.ownerConversationId))
    || !['off', 'ready', 'error', 'conflict', 'recovering'].includes(String(value.state))
    || !(value.failure === null || (typeof value.failure === 'string' && AUTO_FAILURES.has(value.failure)))
    || !Number.isSafeInteger(value.watchingThreadCount) || (value.watchingThreadCount as number) < 0) return null;
  return value as unknown as CodexBridgeAutoWatchStatus;
}

export function CodexBridgeAutoWatchControl({ targetId, targetName, conversationId, routeGeneration, watchingThreadCount,
  refreshCoordinator }: Readonly<{
  targetId: string | null;
  targetName: string | null;
  conversationId: string | null;
  routeGeneration: number;
  watchingThreadCount: number | null;
  refreshCoordinator: PanelRefreshCoordinator;
}>) {
  const [status, setStatus] = useState<CodexBridgeAutoWatchStatus | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [diagnostic, setDiagnostic] = useState<AutoWatchCompletionDiagnostic | null>(null);
  const generation = useRef(0);
  const lastRefreshOutcome = useRef<PanelRefreshReadResult>({ skipped: true });
  const statusReadGeneration = useRef(0);
  const ownerMutationRevision = useRef(0);
  const pendingOwnerMutation = useRef<Promise<void> | null>(null);
  const identity = useRef({ targetId, conversationId, routeGeneration });
  identity.current = { targetId, conversationId, routeGeneration };
  const [retryClock, setRetryClock] = useState(Date.now());
  const diagnosticRun = useRef(0);
  const activeJob = useRef<Readonly<{ targetId: string; connectionId: string; conversationId: string; turnKey: string;
    assistantMessageId: string; correlationId: string; run: number; scope: number; token: number }> | null>(null);
  const jobStatusReader = useRef<() => void>(() => {});
  const diagnosticScope = useRef({ targetId, conversationId, routeGeneration, version: 0 });
  if (diagnosticScope.current.targetId !== targetId || diagnosticScope.current.conversationId !== conversationId
    || diagnosticScope.current.routeGeneration !== routeGeneration) {
    diagnosticScope.current = { targetId, conversationId, routeGeneration, version: diagnosticScope.current.version + 1 };
  }
  const currentDiagnostic = diagnostic?.scope === diagnosticScope.current.version ? diagnostic : null;
  const routeValid = Boolean(conversationId && conversationIdFromPath(window.location.pathname) === conversationId);
  const statusIsCurrent = Boolean(status && status.targetId === targetId
    && (status.ownerConversationId === conversationId || status.state === 'conflict'));
  const currentStatus = statusIsCurrent ? status : null;

  useEffect(() => {
    if (!currentDiagnostic || (currentDiagnostic.candidates.nextRetryAt == null
      && currentDiagnostic.registration.nextRetryAt == null)) return;
    const interval = window.setInterval(() => setRetryClock(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [currentDiagnostic?.candidates.nextRetryAt, currentDiagnostic?.registration.nextRetryAt]);

  async function refresh(expectedTarget = targetId, expectedConversation = conversationId,
    token = generation.current, reportResult = true, isCurrent: () => boolean = () => true): Promise<CodexBridgeAutoWatchStatus | null> {
    const readGeneration = ++statusReadGeneration.current;
    const finish = (result: PanelRefreshReadResult) => {
      lastRefreshOutcome.current = result;
      if (reportResult) refreshCoordinator.report('auto-watch-status', result);
    };
    const isCurrentRead = () => readGeneration === statusReadGeneration.current && token === generation.current
      && identity.current.targetId === expectedTarget && identity.current.conversationId === expectedConversation && isCurrent();
    if (!expectedTarget || !expectedConversation || !isCurrent()) { finish({ skipped: true }); return null; }
    if (conversationIdFromPath(window.location.pathname) !== expectedConversation) {
      setStatus(null);
      setFailure('sender-unverified');
      finish(panelReadFailure('sender-unverified'));
      return null;
    }
    try {
      while (true) {
        if (pendingOwnerMutation.current) await pendingOwnerMutation.current;
        if (!isCurrentRead()) { finish({ skipped: true }); return null; }
        if (conversationIdFromPath(window.location.pathname) !== expectedConversation) {
          setStatus(null); setFailure('sender-unverified'); finish(panelReadFailure('sender-unverified')); return null;
        }
        const revisionAtRead = ownerMutationRevision.current;
        let response: unknown;
        try {
          response = await chrome.runtime.sendMessage({
            type: CODEX_BRIDGE_AUTO_WATCH_GET, targetId: expectedTarget, conversationId: expectedConversation,
          });
        } catch (error) {
          if (!isCurrentRead()) { finish({ skipped: true }); return null; }
          if (revisionAtRead !== ownerMutationRevision.current) continue;
          throw error;
        }
        if (!isCurrentRead()) { finish({ skipped: true }); return null; }
        if (revisionAtRead !== ownerMutationRevision.current) continue;
        if (conversationIdFromPath(window.location.pathname) !== expectedConversation) {
          setStatus(null); setFailure('sender-unverified'); finish(panelReadFailure('sender-unverified')); return null;
        }
        if (!isRecord(response) || response.ok !== true) {
          setStatus(null);
          const reason = isRecord(response) && typeof response.reason === 'string' ? response.reason : 'runtime-unavailable';
          setFailure(reason);
          finish(panelReadFailure(reason));
          return null;
        }
        const parsed = parseStatus(response.data);
        if (!parsed || parsed.targetId !== expectedTarget) {
          setStatus(null); setFailure('protocol-error'); finish(panelReadFailure('protocol-error')); return null;
        }
        setStatus(parsed); setFailure(null);
        finish(parsed.failure === 'storage-error' || parsed.state === 'recovering'
          ? panelReadFailure(parsed.failure ?? 'owner-recovering') : { ok: true });
        return parsed;
      }
    } catch (error) {
      const outcome = panelReadFailureFromException(error);
      if (token === generation.current && identity.current.targetId === expectedTarget
        && identity.current.conversationId === expectedConversation && isCurrent()) {
        setStatus(null); setFailure('reason' in outcome ? outcome.reason : 'runtime-unavailable');
      }
      finish(outcome);
      return null;
    }
  }

  useEffect(() => {
    const token = ++generation.current;
    diagnosticRun.current += 1;
    setDiagnostic(null);
    setStatus(null); setFailure(null); setBusy(false);
    let disposed = false;
    const completionRetryControllers = new Set<AbortController>();
    const unregisterRefresh = refreshCoordinator.register('auto-watch-status', async (context) => {
      if (!context.isCurrent() || context.routeIdentity !== conversationId) return { skipped: true };
      await refresh(targetId, conversationId, token, false, context.isCurrent);
      return context.isCurrent() ? lastRefreshOutcome.current : { skipped: true };
    });
    const refreshWithRetry = async () => {
      await refresh(targetId, conversationId, token, false);
      if (!disposed) refreshCoordinator.report('auto-watch-status', lastRefreshOutcome.current);
    };
    void refreshWithRetry();
    const unsubscribeCheck = subscribeCodexBridgeAutoWatchCompletionCheck((check) => {
      if (!conversationId || conversationIdFromPath(window.location.pathname) !== conversationId) return;
      const scope = diagnosticScope.current.version;
      const run = ++diagnosticRun.current;
      setDiagnostic(initialDiagnostic(check, scope, run));
    });
    const unsubscribeCompletion = subscribeCodexBridgeAutoWatchCompletion((notice) => {
      const current = identity.current;
      if (!current.conversationId || notice.conversationId !== current.conversationId
        || conversationIdFromPath(window.location.pathname) !== current.conversationId) return;
      const scope = diagnosticScope.current.version;
      const run = ++diagnosticRun.current;
      const requestToken = generation.current;
      const expectedTarget = current.targetId;
      const expectedConversation = current.conversationId;
      const expectedRouteGeneration = current.routeGeneration;
      const completionRetryController = new AbortController();
      completionRetryControllers.add(completionRetryController);
      const isCurrentRoute = () => scope === diagnosticScope.current.version
        && requestToken === generation.current && identity.current.targetId === expectedTarget
        && identity.current.conversationId === expectedConversation
        && identity.current.routeGeneration === expectedRouteGeneration
        && Boolean(expectedConversation && window.location.pathname === notice.pathname
          && conversationIdFromPath(window.location.pathname) === expectedConversation);
      const isCurrentRun = () => run === diagnosticRun.current && isCurrentRoute();
      const updateDiagnostic = (updates: Partial<AutoWatchCompletionDiagnostic>) => {
        if (!isCurrentRun()) return;
        setDiagnostic((previous) => previous?.scope === scope && previous.run === run
          ? { ...previous, ...updates } : previous);
      };
      const readCompletionJobStatus = async () => {
        const job = activeJob.current;
        if (!job || job.run !== run || job.scope !== scope || !isCurrentRun()) return;
        try {
          const response: unknown = await chrome.runtime.sendMessage({ type: CODEX_BRIDGE_AUTO_WATCH_COMPLETION_STATUS,
            targetId: job.targetId, candidateConnectionId: job.connectionId, conversationId: job.conversationId,
            turnKey: job.turnKey, assistantMessageId: job.assistantMessageId, correlationId: job.correlationId });
          if (!isCurrentRun() || activeJob.current !== job || !isRecord(response) || response.ok !== true
            || !isRecord(response.data)) return;
          const data = response.data;
          const state = data.jobStatus;
          const count = data.registeredCount;
          if (!['pending', 'running', 'retry_wait', 'complete', 'cancelled', 'expired'].includes(String(state))
            || !Number.isSafeInteger(count) || (count as number) < 0 || data.correlationId !== job.correlationId) return;
          const outcomes = parseRegistrationOutcomes(data.outcomes);
          const stage = ['candidate-request', 'queue-wait', 'owner-recheck', 'target-check', 'running-snapshot',
            'connection-recheck', 'watch-start', 'persistence'].includes(String(data.stage)) ? String(data.stage) : null;
          const elapsed = Number.isSafeInteger(data.elapsedMs) && (data.elapsedMs as number) >= 0
            ? `${data.elapsedMs}ms` : null;
          const lastFailure = typeof data.lastFailure === 'string' ? safeDiagnosticReason(data.lastFailure) : null;
          const details = [outcomes?.length ? formatRegistrationOutcomes(outcomes) : null,
            stage ? `stage:${stage}` : null, elapsed ? `elapsed:${elapsed}` : null, `corr:${job.correlationId}`]
            .filter(Boolean).join(' · ') || null;
          if (state === 'pending' || state === 'running' || state === 'retry_wait') {
            updateDiagnostic({ registration: diagnosticStage('pending', count as number,
              state === 'retry_wait' ? lastFailure ?? 'runtime-unavailable' : null,
              state === 'retry_wait' ? `受付済み・失敗${Number(data.attempt) || 0}回` : '受付済み・登録処理中',
              Number.isSafeInteger(data.nextRetryAt) ? data.nextRetryAt as number : null) });
          } else if ((count as number) > 0) updateDiagnostic({ registration: diagnosticStage('ok', count as number, null, details) });
          else if (state === 'expired') updateDiagnostic({ registration: diagnosticStage('failed', 0, 'completion-job-expired', details) });
          else if (outcomes?.length) updateDiagnostic({ registration: diagnosticStage(
            registrationOutcomesHaveFailure(outcomes) ? 'failed' : 'skipped', 0,
            safeDiagnosticReason(outcomes[0]!.reason) ?? 'no-thread-registered', details) });
          else updateDiagnostic({ registration: diagnosticStage('skipped', 0, 'no-thread-registered') });
        } catch { /* Status reads are local diagnostics and can be retried on the next storage change. */ }
      };
      jobStatusReader.current = () => { void readCompletionJobStatus(); };
      setDiagnostic({
        scope, run, checkedAt: Date.now(), eventDetected: true, eventReason: null,
        candidates: diagnosticStage('pending'), match: diagnosticStage('pending'), registration: diagnosticStage('not-run'),
      });
      const expectedPathname = notice.pathname;
      const request = createCodexBridgeAutoWatchCandidatesMessage(
        current.targetId, current.conversationId, expectedPathname, notice,
      );
      if (!request || !expectedTarget || !expectedConversation) {
        updateDiagnostic({ candidates: diagnosticStage('skipped', null,
          current.targetId ? 'invalid-route' : 'target-unavailable') });
        return;
      }
      void (async () => {
        let stage: 'match' | 'registration' = 'match';
        try {
          const match = await matchCompletedAnswerAfterBridgeCandidates(
            () => chrome.runtime.sendMessage(request),
            () => isCurrentRoute()
              ? { document, pathname: window.location.pathname, targetId: expectedTarget, conversationId: expectedConversation,
                routeGeneration: expectedRouteGeneration }
              : null,
            expectedTarget, expectedConversation, notice,
            (progress) => {
              if (progress.stage === 'candidates') updateDiagnostic({ candidates: progressStage(progress) });
              else updateDiagnostic({ match: progressStage(progress) });
            },
            expectedPathname,
            { detectedAt: notice.detectedAt, isCurrent: isCurrentRoute, routeGeneration: expectedRouteGeneration,
              correlationId: notice.correlationId, signal: completionRetryController.signal },
          );
          if (!isCurrentRoute()) return;
          if (match.status === 'failed') { if (isCurrentRun()) setFailure(match.reason); return; }
          if (match.status !== 'ready') {
            if (match.reason !== 'invalid-route' && match.reason !== 'no-running-candidates' && match.reason !== 'no-matching-ids') {
              console.debug('[ChatPanelPlus] 回答完了時の自動監視登録をスキップしました:', match.reason);
            }
            return;
          }
          const currentMatch = matchCurrentCompletedAssistantMessage(
            isCurrentRoute()
              ? { document, pathname: window.location.pathname, targetId: expectedTarget, conversationId: expectedConversation,
                routeGeneration: expectedRouteGeneration }
              : null,
            expectedTarget, expectedConversation, expectedPathname, notice,
            match.candidateThreads ?? match.candidateThreadIds,
          );
          if (currentMatch.status !== 'ready') {
            updateDiagnostic({ match: diagnosticStage('skipped', null, safeDiagnosticReason(currentMatch.reason)) });
            return;
          }
          const fixedTurns = new Map(match.expectedTurns.map((item) => [item.threadId, item.turnId]));
          const currentTurns = currentMatch.expectedTurns ?? [];
          const currentIds = new Set(currentMatch.threadIds);
          if (currentMatch.threadIds.length !== match.threadIds.length || currentTurns.length !== match.expectedTurns.length
            || match.threadIds.some((id) => !currentIds.has(id))
            || currentTurns.some((item) => fixedTurns.get(item.threadId) !== item.turnId)) {
            updateDiagnostic({ match: diagnosticStage('skipped', null, 'candidate-selection-changed') });
            return;
          }
          updateDiagnostic({ match: diagnosticStage('ok', match.threadIds.length) });
          const message = createCodexBridgeAutoWatchCompletionMessage(
            expectedTarget, match.connectionId, expectedConversation, expectedPathname, notice, match.threadIds,
            match.expectedTurns, match.generation,
          );
          if (!message) {
            updateDiagnostic({ registration: diagnosticStage('skipped', null, 'invalid-request') });
            return;
          }
          stage = 'registration';
          updateDiagnostic({ registration: diagnosticStage('pending') });
          if (isCurrentRun()) activeJob.current = { targetId: expectedTarget, connectionId: match.connectionId, conversationId: expectedConversation,
            turnKey: notice.turnKey, assistantMessageId: notice.assistantMessageId, correlationId: notice.correlationId, run, scope, token: requestToken };
          const response: unknown = await chrome.runtime.sendMessage(message);
          if (!isCurrentRoute()) return;
          if (response === undefined || !isRecord(response) || response.ok !== true) {
            const reason = safeDiagnosticReason(isRecord(response) && typeof response.reason === 'string'
              ? response.reason : 'runtime-unavailable') ?? 'runtime-unavailable';
            if (isCurrentRun()) setFailure(reason);
            updateDiagnostic({ registration: diagnosticStage('failed', null, reason) });
            return;
          }
          const data = isRecord(response.data) ? response.data : null;
          if (data?.accepted !== true) {
            if (isCurrentRun()) setFailure('protocol-error');
            updateDiagnostic({ registration: diagnosticStage('failed', null, 'protocol-error') });
            return;
          }
          await refresh(expectedTarget, expectedConversation, requestToken);
          if (isCurrentRun()) await readCompletionJobStatus();
        } catch {
          if (!isCurrentRun()) return;
          setFailure('runtime-unavailable');
          updateDiagnostic(stage === 'registration'
            ? { registration: diagnosticStage('failed', null, 'runtime-unavailable') }
            : { match: diagnosticStage('failed', null, 'runtime-unavailable') });
        } finally { completionRetryControllers.delete(completionRetryController); }
      })();
    });
    const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[CODEX_BRIDGE_AUTO_WATCH_STORAGE_KEY]) {
        void refreshWithRetry();
      }
      if (area === 'local' && changes[CODEX_BRIDGE_AUTO_WATCH_COMPLETION_JOBS_STORAGE_KEY]) jobStatusReader.current();
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    return () => {
      disposed = true;
      unregisterRefresh();
      for (const controller of completionRetryControllers) controller.abort();
      completionRetryControllers.clear();
      ++generation.current;
      ++diagnosticRun.current;
      if (activeJob.current?.scope === diagnosticScope.current.version || activeJob.current?.token === token) activeJob.current = null;
      jobStatusReader.current = () => {};
      unsubscribeCheck();
      unsubscribeCompletion();
      chrome.storage.onChanged.removeListener(onStorageChanged);
    };
  }, [targetId, conversationId, routeGeneration, refreshCoordinator]);

  async function toggle() {
    if (!targetId || !conversationId || !routeValid || busy || pendingOwnerMutation.current || !statusIsCurrent) return;
    const expectedTarget = targetId;
    const expectedConversation = conversationId;
    const token = generation.current;
    let resolveMutation!: () => void;
    const mutation = new Promise<void>((resolve) => { resolveMutation = resolve; });
    pendingOwnerMutation.current = mutation;
    ownerMutationRevision.current += 1;
    ++diagnosticRun.current;
    setDiagnostic(null);
    setBusy(true); setFailure(null);
    try {
      const response: unknown = await chrome.runtime.sendMessage({
        type: CODEX_BRIDGE_AUTO_WATCH_SET, targetId: expectedTarget, conversationId: expectedConversation,
        enabled: !currentStatus?.enabled,
      });
      if (token !== generation.current || identity.current.targetId !== expectedTarget || identity.current.conversationId !== expectedConversation
        || conversationIdFromPath(window.location.pathname) !== expectedConversation) return;
      if (!isRecord(response) || response.ok !== true) {
        setFailure(isRecord(response) && typeof response.reason === 'string' ? response.reason : 'runtime-unavailable');
        return;
      }
      const parsed = parseStatus(response.data);
      if (!parsed || parsed.targetId !== expectedTarget) { setFailure('protocol-error'); return; }
      setStatus(parsed);
    } catch {
      if (token === generation.current && identity.current.targetId === expectedTarget
        && identity.current.conversationId === expectedConversation) setFailure('runtime-unavailable');
    }
    finally {
      if (pendingOwnerMutation.current === mutation) pendingOwnerMutation.current = null;
      resolveMutation();
      if (token === generation.current && identity.current.targetId === expectedTarget
        && identity.current.conversationId === expectedConversation) setBusy(false);
    }
  }

  const visibleFailure = failure ?? currentStatus?.failure ?? null;
  const stateLabel = !currentStatus ? '状態を確認できません' : currentStatus.state === 'conflict'
    ? currentStatus.enabled ? '有効・別タブが実行中' : '別タブがwatchを実行中'
    : currentStatus.state === 'recovering' ? 'owner再確認中・自動復帰待ち'
      : currentStatus.enabled ? currentStatus.state === 'error' ? '有効・登録エラー' : '有効' : 'OFF';
  const displayedOwner = currentStatus?.ownerConversationId ?? conversationId;
  const ownerLabel = currentStatus?.state === 'conflict' ? '別タブで実行中（このtabは処理しません）'
    : currentStatus?.state === 'recovering' ? '確認応答待ち（状態を自動再確認します）'
      : displayedOwner ?? '確認できません';
  const diagnosticSummary = currentDiagnostic
    ? `${diagnosticTime(currentDiagnostic.checkedAt)} · ${currentDiagnostic.eventDetected ? 'イベント検出' : 'イベント未検出'}`
    : '未実行';
  return (
    <div className="codex-bridge-auto-watch" aria-label="回答完了時の自動監視登録">
      <strong>回答完了時の自動監視登録</strong>
      <p className="codex-bridge-note">状態: {stateLabel} · 対象マシン: {targetName || targetId || '未選択'}</p>
      <p className="codex-bridge-note">owner ChatGPT会話: {ownerLabel}</p>
      {currentStatus?.enabled && <p className="codex-bridge-note">
        この会話の監視: {watchingThreadCount === null ? '未確認' : `${watchingThreadCount}件`}
      </p>}
      <button type="button" className="codex-bridge-button" onClick={() => { void toggle(); }}
        disabled={!routeValid || !targetId || busy || !statusIsCurrent}>
        {busy ? '更新中…' : currentStatus?.enabled ? 'この会話全体の自動登録をOFF' : 'この会話全体の自動登録をON'}
      </button>
      {visibleFailure && <p className="codex-bridge-error" role="status">{codexBridgeAutoWatchFailureLabel(visibleFailure)}</p>}
      {currentStatus?.enabled && <details className="phase6-technical-details">
        <summary>直近の回答完了時照合: {diagnosticSummary}</summary>
        {currentDiagnostic ? <>
          <span>イベント: {currentDiagnostic.eventDetected ? '検出' : '未検出'}
            {currentDiagnostic.eventReason ? `（${currentDiagnostic.eventReason}）` : ''}</span>
          <span>Bridge候補取得: {stageLabel(currentDiagnostic.candidates, retryClock)}</span>
          <span>本文照合: {stageLabel(currentDiagnostic.match, retryClock)}</span>
          <span>監視登録: {stageLabel(currentDiagnostic.registration, retryClock)}</span>
        </> : <span>この会話で回答完了イベントはまだありません。</span>}
      </details>}
      <small className="codex-bridge-note">ON中は回答完了時、その回答本文にあるThread IDまたは実行中Turn IDから、Bridgeがliveと返したthreadを登録します。照合したthreadとlive turnの組は登録直前にも再確認します。完了前に終了した短命タスクは登録しません。OFFでも既存watchと通知履歴は残ります。</small>
      {!routeValid && <small className="codex-bridge-note">会話routeを確認できないため、設定を表示・変更していません。</small>}
    </div>
  );
}
