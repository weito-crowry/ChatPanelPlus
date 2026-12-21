import {
  CODEX_BRIDGE_WATCH_START,
  type CodexBridgeWatchMessage,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeThread } from '../shared/codexbridge-mcp-protocol.ts';
import {
  CodexBridgeWatchStartFeedback,
  codexBridgeWatchStartFailureLabel,
  type CodexBridgeWatchStartIdentity,
} from './codexbridge-watch-start-feedback.ts';
import { codexBridgeWatchStartOperationKey } from './codexbridge-watch-row-state.ts';
import { isRecord } from './codexbridge-watch-response.ts';

export async function startCodexBridgeWatchRow(input: Readonly<{
  thread: Pick<CodexBridgeThread, 'id' | 'targetId'>;
  conversationId: string | null;
  connectionId: string | null;
  currentTargetId: string | null;
  candidateIsCurrent: boolean;
  listConversationId: string | null;
  listLoading: boolean;
  listFailed: boolean;
  busy: boolean;
  alreadyWatching: boolean;
  routeIsCurrent: boolean;
  getCurrentIdentity: () => CodexBridgeWatchStartIdentity | null;
  isContextCurrent: () => boolean;
  feedback: CodexBridgeWatchStartFeedback;
  inFlight: { current: string | null };
  sendMessage: (message: Extract<CodexBridgeWatchMessage, { type: typeof CODEX_BRIDGE_WATCH_START }>) => Promise<unknown>;
  refreshList: () => Promise<unknown>;
  setBusyKey: (key: string) => void;
  clearBusyKey: (key: string) => void;
  setError: (message: string) => void;
  setMessage: (message: string) => void;
}>): Promise<void> {
  const { thread, conversationId, connectionId } = input;
  if (!conversationId || !connectionId || input.currentTargetId !== thread.targetId || !input.candidateIsCurrent
    || input.listConversationId !== conversationId || input.listLoading || input.listFailed || input.busy
    || input.inFlight.current || input.alreadyWatching || !input.routeIsCurrent) return;

  const identity = { conversationId, connectionId, targetId: thread.targetId, threadId: thread.id };
  const key = codexBridgeWatchStartOperationKey({ ...identity, ownerConversationId: conversationId });
  const ticket = input.feedback.begin(identity);
  const isCurrent = () => input.feedback.isCurrent(ticket, input.getCurrentIdentity()) && input.isContextCurrent();
  input.inFlight.current = key;
  input.setBusyKey(key);
  input.setError('');
  input.setMessage('');
  try {
    const response: unknown = await input.sendMessage({ type: CODEX_BRIDGE_WATCH_START, targetId: thread.targetId,
      threadId: thread.id, conversationId, connectionId });
    if (!isCurrent()) return;
    if (!isRecord(response) || response.ok !== true) {
      const reason = response && isRecord(response) ? response.reason : null;
      if (input.feedback.recordFailure(ticket, input.getCurrentIdentity())) {
        input.setError(codexBridgeWatchStartFailureLabel(reason));
      }
      return;
    }
    if (isRecord(response.data) && response.data.transferred === true) {
      input.setError('');
      input.setMessage('監視登録をこの会話へ移管しました。過去の通知は元の会話に残ります。');
    } else input.setError('');
    await input.refreshList();
  } catch {
    if (isCurrent() && input.feedback.recordFailure(ticket, input.getCurrentIdentity())) {
      input.setError('監視開始: 拡張機能から応答がありません。');
    }
  } finally {
    if (input.inFlight.current === key) input.inFlight.current = null;
    input.clearBusyKey(key);
  }
}
