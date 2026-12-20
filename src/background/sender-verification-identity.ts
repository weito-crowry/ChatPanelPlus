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

export type CurrentDocumentConversationVerifier = (tabId: number, conversationId: string,
  documentId: string) => Promise<boolean>;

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

export async function trustedConversation(sender: CodexBridgeSenderLike, extensionId: string,
  requestedConversationId: string | undefined,
  verifyCurrentDocument?: CurrentDocumentConversationVerifier,
  diagnostic?: Readonly<{ recorder: SenderVerificationDiagnosticRecorder; expectedConversationId?: string;
    kind?: 'watch-list' | 'conversation-audio-mute' }>):
  Promise<{ tabId: number; conversationId: string } | null> {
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
  if (!tabConversationId) failedConditions.push('tab-route-invalid');
  if (!isConversationId(requestedConversationId)) failedConditions.push('requested-route-invalid');
  if (isConversationId(requestedConversationId) && tabConversationId !== requestedConversationId) {
    failedConditions.push('requested-tab-route-mismatch');
  }
  let documentCheck: 'not-needed' | 'confirmed' | 'rejected' | 'unavailable' = 'not-needed';
  if (senderConversationId !== requestedConversationId) {
    if (!tabIdValid || !isConversationId(requestedConversationId) || tabConversationId !== requestedConversationId) {
      failedConditions.push('sender-tab-route-mismatch');
    } else if (failedConditions.length > 0) {
      documentCheck = 'not-needed';
    } else if (!sender.documentId || !verifyCurrentDocument) {
      documentCheck = 'unavailable';
      failedConditions.push('sender-route-document-unverifiable');
    } else {
      try {
        const verified = await verifyCurrentDocument(tabId as number, requestedConversationId, sender.documentId);
        documentCheck = verified ? 'confirmed' : 'rejected';
        if (!verified) failedConditions.push('sender-route-document-mismatch');
      } catch {
        documentCheck = 'unavailable';
        failedConditions.push('sender-route-document-unverifiable');
      }
    }
  }
  const baseValid = failedConditions.length === 0 && tabIdValid && isConversationId(requestedConversationId);
  const identity = baseValid ? { tabId: tabId as number, conversationId: requestedConversationId } : null;
  diagnostic?.recorder.record({
    kind: diagnostic?.kind ?? 'watch-list', sender, extensionIdMatched: sender.id === extensionId, tabIdValid,
    frameIdIsTop: sender.frameId === 0, senderUrlOrigin: diagnosticOriginState(sender.url),
    tabUrlOrigin: diagnosticOriginState(sender.tab?.url), expectedConversationId: diagnostic?.expectedConversationId,
    senderConversationId, tabConversationId, documentCheck, accepted: identity !== null, failedConditions,
  });
  return identity;
}
