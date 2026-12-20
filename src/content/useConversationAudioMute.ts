import { useEffect, useRef, useState } from 'react';
import { createChromeConversationAudioMuteClient, type ConversationAudioMuteClient, type ConversationAudioMuteLoadResult } from '../shared/conversation-audio-mute-client.ts';
import { conversationIdFromPath } from '../shared/conversation-route.ts';
import { PanelRefreshCoordinator, type PanelRefreshReaderContext, type PanelRefreshReadResult } from './panel-refresh-coordinator.ts';
import { panelReadFailure } from './panel-refresh-outcome.ts';

function loadFailureMessage(reason: string): string {
  if (reason === 'sender-unverified') return '会話URLの確認が一時的に一致していません。権限を変えずに自動再試行します。';
  if (reason === 'runtime-unavailable') return '背景応答を確認できません。自動再試行を待っています。';
  if (reason === 'context-invalidated') return '拡張機能の実行環境が無効です。拡張機能とChatGPTページを再読み込みしてください。';
  if (reason === 'invalid-response') return 'ミュート状態の応答を確認できません。再読み込みを試す前に手動更新してください。';
  return '保存領域からミュート状態を読み込めませんでした。';
}

function failureResult(result: ConversationAudioMuteLoadResult): PanelRefreshReadResult {
  return result.ok ? { ok: true } : panelReadFailure(result.reason);
}

export interface ConversationAudioMuteController {
  readonly muted: boolean;
  readonly loaded: boolean;
  readonly pending: boolean;
  readonly error: string;
  readonly revision: number;
  readonly getSnapshot: () => { readonly muted: boolean; readonly revision: number };
  readonly onToggle: (muted: boolean) => Promise<void>;
}

export function useConversationAudioMute(conversationId: string | null,
  refreshCoordinator: PanelRefreshCoordinator): ConversationAudioMuteController {
  const client = useRef<ConversationAudioMuteClient | null>(null);
  if (!client.current) client.current = createChromeConversationAudioMuteClient();
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const generation = useRef(0);
  const revision = useRef(0);
  const mutedRef = useRef(false);
  const pendingRef = useRef(false);
  const pendingOperation = useRef<Promise<void> | null>(null);
  const activeLoad = useRef<Promise<PanelRefreshReadResult> | null>(null);
  const [muted, setMuted] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const currentGeneration = ++generation.current;
    revision.current += 1;
    mutedRef.current = false;
    pendingRef.current = false;
    pendingOperation.current = null;
    activeLoad.current = null;
    setMuted(false);
    setLoaded(false);
    setPending(false);
    setError('');
    if (!conversationId) return;

    const load = (context?: PanelRefreshReaderContext): Promise<PanelRefreshReadResult> => {
      if (context && (!context.isCurrent() || context.routeIdentity !== conversationId)) return Promise.resolve({ skipped: true });
      if (activeLoad.current) return activeLoad.current;
      const run = async (): Promise<PanelRefreshReadResult> => {
        if (pendingOperation.current) await pendingOperation.current;
        if (context && (!context.isCurrent() || context.routeIdentity !== conversationId)) return { skipped: true };
        if (generation.current !== currentGeneration || conversationIdRef.current !== conversationId) return { skipped: true };
        if (conversationIdFromPath(window.location.pathname) !== conversationId) {
          setError(loadFailureMessage('sender-unverified'));
          setLoaded(false);
          return panelReadFailure('sender-unverified');
        }
        let readRevision = revision.current;
        while (true) {
          const result = await client.current!.load(conversationId);
          if (context && (!context.isCurrent() || context.routeIdentity !== conversationId)) return { skipped: true };
          if (generation.current !== currentGeneration || conversationIdRef.current !== conversationId) return { skipped: true };
          if (conversationIdFromPath(window.location.pathname) !== conversationId) {
            setError(loadFailureMessage('sender-unverified'));
            setLoaded(false);
            return panelReadFailure('sender-unverified');
          }
          if (revision.current !== readRevision || pendingOperation.current) {
            if (pendingOperation.current) await pendingOperation.current;
            if (generation.current !== currentGeneration || conversationIdRef.current !== conversationId) return { skipped: true };
            readRevision = revision.current;
            continue;
          }
          if (!result.ok) {
            setError(loadFailureMessage(result.reason));
            if (result.reason === 'sender-unverified' || result.reason === 'context-invalidated') setLoaded(false);
            return failureResult(result);
          }
          revision.current += 1;
          mutedRef.current = result.value.muted;
          setMuted(result.value.muted);
          setLoaded(true);
          setError('');
          return { ok: true };
        }
      };
      const promise = run();
      activeLoad.current = promise;
      void promise.finally(() => { if (activeLoad.current === promise) activeLoad.current = null; });
      return promise;
    };

    const unregisterRefresh = refreshCoordinator.register('mute', (context) => load(context));
    void load().then((result) => {
      if (generation.current === currentGeneration && conversationIdRef.current === conversationId
        && refreshCoordinator.getSnapshot().routeIdentity === conversationId && !('skipped' in result)) {
        refreshCoordinator.report('mute', result);
      }
    });
    return () => {
      unregisterRefresh();
      generation.current += 1;
    };
  }, [conversationId, refreshCoordinator]);

  async function onToggle(nextMuted: boolean): Promise<void> {
    const id = conversationIdRef.current;
    if (!id || !loaded || pendingRef.current || mutedRef.current === nextMuted) return;
    const currentGeneration = generation.current;
    const previous = mutedRef.current;
    revision.current += 1;
    mutedRef.current = nextMuted;
    pendingRef.current = true;
    setMuted(nextMuted);
    setPending(true);
    setError('');
    const operation = client.current!.setMuted(id, nextMuted).then((result) => {
      if (generation.current !== currentGeneration || conversationIdRef.current !== id) return result;
      pendingRef.current = false;
      setPending(false);
      if (!result.ok) {
        revision.current += 1;
        mutedRef.current = previous;
        setMuted(previous);
        setError(result.reason === 'sender-unverified'
          ? '会話URLの確認が一時的に一致していません。ミュート設定は変更されていません。'
          : result.reason === 'runtime-unavailable'
            ? '背景応答がありません。ミュート設定は変更されていません。'
            : result.reason === 'context-invalidated'
              ? loadFailureMessage('context-invalidated')
              : 'ミュート状態を保存できませんでした。');
        refreshCoordinator.report('mute', panelReadFailure(result.reason));
        return result;
      }
      revision.current += 1;
      mutedRef.current = result.value.muted;
      setMuted(result.value.muted);
      refreshCoordinator.report('mute', { ok: true });
      return result;
    });
    const trackedOperation = operation.then(() => {});
    pendingOperation.current = trackedOperation;
    await operation;
    if (pendingOperation.current === trackedOperation) pendingOperation.current = null;
  }

  return {
    muted,
    loaded,
    pending,
    error,
    revision: revision.current,
    getSnapshot: () => ({ muted: mutedRef.current, revision: revision.current }),
    onToggle,
  };
}
