import { conversationIdFromPath, isConversationId } from '../shared/conversation-route.ts';
import type { SenderVerificationDiagnosticRecorder, SenderVerificationOriginState } from './sender-verification-diagnostics.ts';

const CHATGPT_ORIGIN = 'https://chatgpt.com';

export type CodexBridgeSenderLike = Readonly<{
  id?: string;
  origin?: string;
  url?: string;
  frameId?: number;
  documentId?: string;
  tab?: { id?: number; url?: string };
}>;

function pageOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

function diagnosticOriginState(value: string | undefined): SenderVerificationOriginState {
  if (!value) return 'missing';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return 'other';
    return url.origin === CHATGPT_ORIGIN ? 'trusted' : 'other';
  }
  catch { return 'invalid'; }
}

export function trustedConversation(sender: CodexBridgeSenderLike, extensionId: string,
  requestedConversationId?: string,
  diagnostic?: Readonly<{ recorder: SenderVerificationDiagnosticRecorder; expectedConversationId?: string }>):
  { tabId: number; conversationId: string } | null {
  const failedConditions: string[] = [];
  const tabId = sender.tab?.id;
  const tabIdValid = Number.isSafeInteger(tabId) && (tabId ?? -1) >= 0;
  if (sender.id !== extensionId) failedConditions.push('extension-id-mismatch');
  if (!tabIdValid) failedConditions.push('tab-id-missing-or-invalid');
  if (sender.frameId !== 0) failedConditions.push('frame-not-top');
  const senderUrlOrigin = pageOrigin(sender.url);
  const tabUrlOrigin = pageOrigin(sender.tab?.url);
  if (senderUrlOrigin !== CHATGPT_ORIGIN) failedConditions.push(sender.url ? 'sender-url-origin-invalid' : 'sender-url-missing');
  if (tabUrlOrigin !== CHATGPT_ORIGIN) failedConditions.push(sender.tab?.url ? 'tab-url-origin-invalid' : 'tab-url-missing');
  if (sender.origin !== undefined && sender.origin !== CHATGPT_ORIGIN) failedConditions.push('sender-origin-mismatch');
  let senderConversationId: string | undefined;
  let tabConversationId: string | undefined;
  try {
    if (senderUrlOrigin === CHATGPT_ORIGIN) {
      const route = conversationIdFromPath(new URL(sender.url!).pathname);
      if (isConversationId(route)) senderConversationId = route;
    }
    if (tabUrlOrigin === CHATGPT_ORIGIN) {
      const route = conversationIdFromPath(new URL(sender.tab!.url!).pathname);
      if (isConversationId(route)) tabConversationId = route;
    }
  } catch { /* Invalid URLs are represented by route/origin states below. */ }
  if (!senderConversationId) failedConditions.push('sender-route-invalid');
  if (!tabConversationId) failedConditions.push('tab-route-invalid');
  if (senderConversationId && tabConversationId && senderConversationId !== tabConversationId) {
    failedConditions.push('sender-tab-route-mismatch');
  }
  if (requestedConversationId !== undefined && requestedConversationId !== senderConversationId) {
    failedConditions.push('requested-route-mismatch');
  }
  const identity = failedConditions.length === 0 && tabIdValid && senderConversationId
    ? { tabId: tabId as number, conversationId: senderConversationId } : null;
  diagnostic?.recorder.record({
    kind: 'watch-list', sender, extensionIdMatched: sender.id === extensionId, tabIdValid,
    frameIdIsTop: sender.frameId === 0, senderUrlOrigin: diagnosticOriginState(sender.url),
    tabUrlOrigin: diagnosticOriginState(sender.tab?.url), expectedConversationId: diagnostic.expectedConversationId,
    senderConversationId, tabConversationId, accepted: identity !== null, failedConditions,
  });
  return identity;
}
