import { conversationIdFromPath, isConversationId } from '../shared/conversation-route.ts';
import {
  conversationAudioMuteRequestType,
  GET_CONVERSATION_AUDIO_MUTE,
  SET_CONVERSATION_AUDIO_MUTE,
  validateConversationAudioMuteValue,
  type ConversationAudioMuteValue,
} from '../shared/conversation-audio-mute-protocol.ts';
import type { SenderVerificationDiagnosticRecorder, SenderVerificationOriginState } from './sender-verification-diagnostics.ts';

export const CONVERSATION_AUDIO_MUTE_SESSION_KEY_PREFIX = 'chatPanelPlus.answerCompletionMute.session.v1:';
const CHATGPT_ORIGIN = 'https://chatgpt.com';

export interface ConversationAudioMuteSessionLike {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface ConversationAudioMuteSenderLike {
  readonly id?: string;
  readonly origin?: string;
  readonly url?: string;
  readonly frameId?: number;
  readonly documentId?: string;
  readonly tab?: { readonly id?: number; readonly url?: string };
}

interface ReadResult {
  readonly ok: true;
  readonly value: ConversationAudioMuteValue;
  readonly saved: boolean;
}

interface ErrorResult { readonly ok: false; readonly reason: 'invalid-data' | 'storage-error' | 'sender-unverified' }

function diagnosticOriginState(value: string | undefined): SenderVerificationOriginState {
  if (!value) return 'missing';
  try { return new URL(value).origin === CHATGPT_ORIGIN ? 'trusted' : 'other'; }
  catch { return 'invalid'; }
}

function trustedIdentity(sender: ConversationAudioMuteSenderLike, extensionId: string, requestedId: unknown,
  diagnostics?: SenderVerificationDiagnosticRecorder): { tabId: number; conversationId: string } | null {
  const tabId = sender.tab?.id;
  const failedConditions: string[] = [];
  const tabIdValid = Number.isSafeInteger(tabId) && (tabId ?? -1) >= 0;
  if (sender.id !== extensionId) failedConditions.push('extension-id-mismatch');
  if (sender.frameId !== 0) failedConditions.push('frame-not-top');
  if (!tabIdValid) failedConditions.push('tab-id-missing-or-invalid');
  const validRequestedId = isConversationId(requestedId);
  if (!validRequestedId) failedConditions.push('requested-route-invalid');
  if (!sender.url) failedConditions.push('sender-url-missing');
  if (!sender.tab?.url) failedConditions.push('tab-url-missing');
  let senderConversationId: string | undefined;
  let tabConversationId: string | undefined;
  try {
    if (sender.url) {
      const frameUrl = new URL(sender.url);
      if (frameUrl.origin === CHATGPT_ORIGIN) {
        const route = conversationIdFromPath(frameUrl.pathname);
        if (isConversationId(route)) senderConversationId = route;
      } else failedConditions.push('sender-url-origin-invalid');
    }
    if (sender.tab?.url) {
      const tabUrl = new URL(sender.tab.url);
      if (tabUrl.origin === CHATGPT_ORIGIN) {
        const route = conversationIdFromPath(tabUrl.pathname);
        if (isConversationId(route)) tabConversationId = route;
      } else failedConditions.push('tab-url-origin-invalid');
    }
  } catch { failedConditions.push('url-parse-failed'); }
  if (sender.url && !senderConversationId && diagnosticOriginState(sender.url) === 'trusted') {
    failedConditions.push('sender-route-invalid');
  }
  if (sender.tab?.url && !tabConversationId && diagnosticOriginState(sender.tab.url) === 'trusted') {
    failedConditions.push('tab-route-invalid');
  }
  if (sender.origin !== undefined && sender.origin !== CHATGPT_ORIGIN) failedConditions.push('sender-origin-mismatch');
  if (validRequestedId && senderConversationId !== requestedId) failedConditions.push('requested-sender-route-mismatch');
  if (validRequestedId && tabConversationId !== requestedId) failedConditions.push('requested-tab-route-mismatch');
  const identity = failedConditions.length === 0 && tabIdValid && validRequestedId
    ? { tabId: tabId!, conversationId: requestedId } : null;
  diagnostics?.record({
    kind: 'conversation-audio-mute', sender, extensionIdMatched: sender.id === extensionId, tabIdValid,
    frameIdIsTop: sender.frameId === 0, senderUrlOrigin: diagnosticOriginState(sender.url),
    tabUrlOrigin: diagnosticOriginState(sender.tab?.url),
    expectedConversationId: typeof requestedId === 'string' ? requestedId : undefined,
    senderConversationId, tabConversationId, accepted: identity !== null, failedConditions,
  });
  return identity;
}

function sessionKey(tabId: number, conversationId: string): string {
  return `${CONVERSATION_AUDIO_MUTE_SESSION_KEY_PREFIX}${tabId}.${conversationId}`;
}

export class ConversationAudioMuteStore {
  private readonly session: ConversationAudioMuteSessionLike;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(session: ConversationAudioMuteSessionLike) { this.session = session; }

  load(tabId: number, conversationId: string): Promise<ReadResult | ErrorResult> {
    const key = sessionKey(tabId, conversationId);
    return this.serial(key, async () => {
      try {
        const stored = await this.session.get(key);
        if (!(key in stored)) return { ok: true, value: { schemaVersion: 1, muted: false, revision: 0 }, saved: false };
        const value = validateConversationAudioMuteValue(stored[key]);
        return value ? { ok: true, value, saved: true } : { ok: false, reason: 'invalid-data' };
      } catch { return { ok: false, reason: 'storage-error' }; }
    });
  }

  set(tabId: number, conversationId: string, muted: boolean, onCommit?: (value: ConversationAudioMuteValue) => Promise<void>): Promise<ReadResult | ErrorResult> {
    const key = sessionKey(tabId, conversationId);
    return this.serial(key, async () => {
      try {
        const stored = await this.session.get(key);
        const previous = key in stored ? validateConversationAudioMuteValue(stored[key]) : { schemaVersion: 1 as const, muted: false, revision: 0 };
        if (!previous) return { ok: false, reason: 'invalid-data' };
        if (previous.muted === muted) {
          if (onCommit) await onCommit(previous);
          return { ok: true, value: previous, saved: true };
        }
        if (previous.revision >= Number.MAX_SAFE_INTEGER) return { ok: false, reason: 'invalid-data' };
        const value: ConversationAudioMuteValue = { schemaVersion: 1, muted, revision: previous.revision + 1 };
        await this.session.set({ [key]: value });
        if (onCommit) {
          try { await onCommit(value); }
          catch {
            try { if (key in stored) await this.session.set({ [key]: stored[key] }); else await this.session.remove(key); }
            catch { /* Keep the original write failure visible; callers fail closed for audio. */ }
            return { ok: false, reason: 'storage-error' };
          }
        }
        return { ok: true, value, saved: true };
      } catch { return { ok: false, reason: 'storage-error' }; }
    });
  }

  runIfUnmuted<T>(tabId: number, conversationId: string, action: () => Promise<T>): Promise<
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: 'muted' | 'unavailable' }
  > {
    const key = sessionKey(tabId, conversationId);
    return this.serial(key, async () => {
      try {
        const stored = await this.session.get(key);
        const value = key in stored ? validateConversationAudioMuteValue(stored[key]) : { schemaVersion: 1 as const, muted: false, revision: 0 };
        if (!value) return { ok: false, reason: 'unavailable' };
        if (value.muted) return { ok: false, reason: 'muted' };
        return { ok: true, value: await action() };
      } catch { return { ok: false, reason: 'unavailable' }; }
    });
  }

  runIfOwnerUnmuted<T>(tabId: number, conversationId: string, lastKnownMuted: boolean | null | undefined, action: () => Promise<T>): Promise<
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: 'muted' | 'unavailable' }
  > {
    const key = sessionKey(tabId, conversationId);
    return this.serial(key, async () => {
      try {
        const stored = await this.session.get(key);
        const value = key in stored ? validateConversationAudioMuteValue(stored[key]) : null;
        if (key in stored && !value) return { ok: false, reason: 'unavailable' };
        const muted = value?.muted ?? lastKnownMuted;
        if (muted === null || muted === undefined) return { ok: false, reason: 'unavailable' };
        if (muted) return { ok: false, reason: 'muted' };
        return { ok: true, value: await action() };
      } catch { return { ok: false, reason: 'unavailable' }; }
    });
  }

  private async serial<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.queues.set(key, current);
    await previous;
    try { return await action(); }
    finally {
      release();
      if (this.queues.get(key) === current) this.queues.delete(key);
    }
  }
}

export function createConversationAudioMuteMessageHandler(
  store: ConversationAudioMuteStore,
  extensionId: string,
  onUpdated?: (tabId: number, conversationId: string, value: ConversationAudioMuteValue) => Promise<void>,
  diagnostics?: SenderVerificationDiagnosticRecorder,
) {
  return async (message: unknown, sender: ConversationAudioMuteSenderLike): Promise<ReadResult | ErrorResult | null> => {
    const type = conversationAudioMuteRequestType(message);
    if (!type || typeof message !== 'object' || message === null || !('conversationId' in message)) return null;
    const request = message as Record<string, unknown>;
    const identity = trustedIdentity(sender, extensionId, request.conversationId, diagnostics);
    if (!identity) return { ok: false, reason: 'sender-unverified' };
    if (type === GET_CONVERSATION_AUDIO_MUTE) return store.load(identity.tabId, identity.conversationId);
    if (type !== SET_CONVERSATION_AUDIO_MUTE || typeof request.muted !== 'boolean') return null;
    return store.set(identity.tabId, identity.conversationId, request.muted,
      onUpdated ? (value) => onUpdated(identity.tabId, identity.conversationId, value) : undefined);
  };
}

export async function removeConversationAudioMuteEntriesForTab(
  session: ConversationAudioMuteSessionLike,
  tabId: number,
  onRemoving?: (conversationId: string, value: ConversationAudioMuteValue | null) => Promise<void>,
): Promise<void> {
  const entries = await session.get(null);
  const prefix = `${CONVERSATION_AUDIO_MUTE_SESSION_KEY_PREFIX}${tabId}.`;
  const keys = Object.keys(entries).filter((key) => key.startsWith(prefix));
  if (onRemoving) {
    for (const key of keys) {
      const conversationId = key.slice(prefix.length);
      if (!isConversationId(conversationId)) continue;
      await onRemoving(conversationId, validateConversationAudioMuteValue(entries[key]));
    }
  }
  if (keys.length) await session.remove(keys);
}
