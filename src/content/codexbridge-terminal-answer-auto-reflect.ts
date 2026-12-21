import {
  isCodexBridgeTerminalEventSavedMessage,
  type CodexBridgeFinalAnswerResult,
  type CodexBridgeTerminalEventSavedMessage,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import {
  isValidCodexBridgeTerminalAnswerTemplate,
  renderCodexBridgeTerminalAnswerTemplate,
} from '../shared/codexbridge-terminal-answer-template.ts';
import { parseCodexBridgeFinalAnswer } from './codexbridge-watch-response.ts';
import type { EditFailureReason, EditResult } from './editor/adapter.ts';

export type CodexBridgeAutoReflectInsertionFailure = EditFailureReason | 'append-threw';

export type CodexBridgeAutoReflectResult = Readonly<{ status: 'reflected' }> | Readonly<{
  status: 'not-reflected';
  reason: 'disabled' | 'route-or-setting-changed' | 'pending' | 'no-final-answer' | 'unconfirmed'
    | 'incomplete' | 'retrieval-failed' | 'empty-answer' | 'editor-not-found' | 'ime-composing'
    | 'complex-content' | 'template-unavailable';
}> | Readonly<{
  status: 'not-reflected';
  reason: 'insertion-failed';
  insertionFailure: CodexBridgeAutoReflectInsertionFailure;
}> | Readonly<{
  status: 'not-reflected';
  reason: 'unexpected-error';
  stage: 'processing';
}>;

export type CodexBridgeAutoReflectDependencies = Readonly<{
  isEligible: (event: CodexBridgeTerminalEventSavedMessage) => boolean;
  readFinalAnswer: (event: CodexBridgeTerminalEventSavedMessage) => Promise<unknown>;
  readTemplate: () => Promise<unknown>;
  appendAnswer: (text: string) => EditResult;
  wait: (milliseconds: number) => Promise<void>;
  onResult: (event: CodexBridgeTerminalEventSavedMessage, result: CodexBridgeAutoReflectResult) => void;
}>;

const FINAL_ANSWER_READ_RETRY_DELAYS = [250, 500] as const;
const RETRYABLE_FINAL_ANSWER_FAILURE_REASONS = new Set([
  'timeout', 'disconnected', 'http-error', 'storage_unavailable', 'remote_target_unavailable',
]);

function isRetryableFinalAnswerRead(answer: Exclude<CodexBridgeFinalAnswerResult, { status: 'pending' }>): boolean {
  return (answer.status === 'failed' || answer.status === 'unavailable')
    && RETRYABLE_FINAL_ANSWER_FAILURE_REASONS.has(answer.reason);
}

export function isTerminalEventNewerThanAutoReflectEnable(
  event: Pick<CodexBridgeTerminalEventSavedMessage, 'detectedAt'>,
  enabled: boolean,
  enabledAt: number | null,
): boolean {
  const detectedAt = Date.parse(event.detectedAt);
  return enabled && Number.isSafeInteger(enabledAt) && detectedAt > (enabledAt as number);
}

export function createCodexBridgeTerminalAnswerAutoReflector(dependencies: CodexBridgeAutoReflectDependencies) {
  const seen = new Set<string>();
  const conversationTails = new Map<string, Promise<void>>();

  function report(event: CodexBridgeTerminalEventSavedMessage, result: CodexBridgeAutoReflectResult): void {
    try { dependencies.onResult(event, result); } catch { /* Result reporting must not change insertion outcome. */ }
  }

  async function process(event: CodexBridgeTerminalEventSavedMessage, enabledAtReceipt: boolean): Promise<void> {
    const reportResult = (result: CodexBridgeAutoReflectResult) => report(event, result);
    if (!enabledAtReceipt) { reportResult({ status: 'not-reflected', reason: 'disabled' }); return; }
    for (let attempt = 0; attempt <= FINAL_ANSWER_READ_RETRY_DELAYS.length; attempt += 1) {
      if (!dependencies.isEligible(event)) { reportResult({ status: 'not-reflected', reason: 'route-or-setting-changed' }); return; }
      let response: unknown;
      try { response = await dependencies.readFinalAnswer(event); }
      catch {
        const delay = FINAL_ANSWER_READ_RETRY_DELAYS[attempt];
        if (delay !== undefined) {
          await dependencies.wait(delay);
          continue;
        }
        reportResult({ status: 'not-reflected', reason: 'retrieval-failed' });
        return;
      }
      if (!dependencies.isEligible(event)) { reportResult({ status: 'not-reflected', reason: 'route-or-setting-changed' }); return; }
      const answer = parseCodexBridgeFinalAnswer(response);
      if (!answer) { reportResult({ status: 'not-reflected', reason: 'retrieval-failed' }); return; }
      if (answer.status === 'pending' || isRetryableFinalAnswerRead(answer)) {
        const delay = FINAL_ANSWER_READ_RETRY_DELAYS[attempt];
        if (delay !== undefined) {
          await dependencies.wait(delay);
          continue;
        }
        reportResult({ status: 'not-reflected', reason: answer.status === 'pending' ? 'pending' : 'retrieval-failed' });
        return;
      }
      if (answer.status === 'no-final-answer') { reportResult({ status: 'not-reflected', reason: 'no-final-answer' }); return; }
      if (answer.status === 'incomplete') { reportResult({ status: 'not-reflected', reason: 'incomplete' }); return; }
      if (answer.status === 'unavailable' || answer.status === 'failed') {
        reportResult({ status: 'not-reflected', reason: 'retrieval-failed' }); return;
      }
      if (answer.completeness !== 'confirmed') { reportResult({ status: 'not-reflected', reason: 'unconfirmed' }); return; }
      if (!answer.text) { reportResult({ status: 'not-reflected', reason: 'empty-answer' }); return; }
      if (!dependencies.isEligible(event)) { reportResult({ status: 'not-reflected', reason: 'route-or-setting-changed' }); return; }
      let template: unknown;
      try { template = await dependencies.readTemplate(); }
      catch { reportResult({ status: 'not-reflected', reason: 'template-unavailable' }); return; }
      if (!isValidCodexBridgeTerminalAnswerTemplate(template)) {
        reportResult({ status: 'not-reflected', reason: 'template-unavailable' }); return;
      }
      if (!dependencies.isEligible(event)) { reportResult({ status: 'not-reflected', reason: 'route-or-setting-changed' }); return; }
      const rendered = renderCodexBridgeTerminalAnswerTemplate(template, answer.text);
      let insertion: EditResult;
      try { insertion = dependencies.appendAnswer(rendered); }
      catch {
        reportResult({ status: 'not-reflected', reason: 'insertion-failed', insertionFailure: 'append-threw' });
        return;
      }
      if (insertion.ok) { reportResult({ status: 'reflected' }); return; }
      if (insertion.reason === 'editor-not-found' || insertion.reason === 'editor-hidden' || insertion.reason === 'editor-disabled') {
        reportResult({ status: 'not-reflected', reason: 'editor-not-found' }); return;
      }
      if (insertion.reason === 'ime-composing') { reportResult({ status: 'not-reflected', reason: 'ime-composing' }); return; }
      if (insertion.reason === 'complex-content') { reportResult({ status: 'not-reflected', reason: 'complex-content' }); return; }
      reportResult({ status: 'not-reflected', reason: 'insertion-failed', insertionFailure: insertion.reason });
      return;
    }
  }

  function receive(value: unknown, enabledAtReceipt: boolean): Promise<boolean> {
    if (!isCodexBridgeTerminalEventSavedMessage(value) || seen.has(value.eventId)) return Promise.resolve(false);
    seen.add(value.eventId);
    const event = value;
    const previous = conversationTails.get(event.ownerConversationId) ?? Promise.resolve();
    const task = previous.then(() => process(event, enabledAtReceipt));
    const tail = task.then(() => undefined, () => undefined);
    conversationTails.set(event.ownerConversationId, tail);
    void tail.finally(() => {
      if (conversationTails.get(event.ownerConversationId) === tail) conversationTails.delete(event.ownerConversationId);
    });
    return task.then(() => true, () => {
      report(event, { status: 'not-reflected', reason: 'unexpected-error', stage: 'processing' });
      return true;
    });
  }

  return { receive };
}
