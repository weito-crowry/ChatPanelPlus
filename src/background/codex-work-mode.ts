import { isConversationId } from '../shared/conversation-route.ts';
import { trustedConversation, type CurrentDocumentConversationVerifier } from './sender-verification-identity.ts';
import {
  CODEX_WORK_MODE_GET,
  CODEX_WORK_MODE_SET,
  CODEX_WORK_MODE_UPDATED,
  codexWorkModeRequestType,
} from '../shared/codex-work-mode-protocol.ts';
import {
  validateCodexWorkMode,
  type CodexWorkModeReadResult,
  type CodexWorkModeValue,
} from '../shared/codex-work-mode-repository.ts';

export const CODEX_WORK_MODE_SESSION_KEY_PREFIX = 'chatPanelPlus.codexWorkMode.session.v1:';

export interface CodexWorkModeSessionStorageLike {
  get(keys: string | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface CodexWorkModeMessageSenderLike {
  readonly id?: string;
  readonly origin?: string;
  readonly url?: string;
  readonly frameId?: number;
  readonly documentId?: string;
  readonly tab?: { readonly id?: number; readonly url?: string };
}

export type CodexWorkModeMessageHandler = (
  message: unknown,
  sender: CodexWorkModeMessageSenderLike,
) => Promise<unknown | null>;

type NotifyTab = (tabId: number, message: unknown) => void | Promise<unknown>;

function sessionKey(tabId: number, conversationId: string): string {
  return `${CODEX_WORK_MODE_SESSION_KEY_PREFIX}${tabId}.${conversationId}`;
}

export function createCodexWorkModeMessageHandler(
  session: CodexWorkModeSessionStorageLike,
  extensionId: string,
  notifyTab?: NotifyTab,
  verifyCurrentDocument?: CurrentDocumentConversationVerifier,
): CodexWorkModeMessageHandler {
  return async (message, sender) => {
    const requestType = codexWorkModeRequestType(message);
    if (!requestType || typeof message !== 'object' || message === null || !('conversationId' in message)) return null;
    const request = message as Record<string, unknown>;
    const conversationId = request.conversationId;
    if (!isConversationId(conversationId)) return null;
    const identity = await trustedConversation(sender, extensionId, conversationId, verifyCurrentDocument);
    if (!identity) return null;
    const tabId = identity.tabId;
    const key = sessionKey(tabId, conversationId);

    if (requestType === CODEX_WORK_MODE_GET) {
      try {
        const stored = await session.get(key);
        if (!(key in stored)) return { ok: true, value: { schemaVersion: 1, enabled: false }, saved: false };
        const validated = validateCodexWorkMode(stored[key]);
        return validated.ok ? { ...validated, saved: true } : validated;
      } catch {
        return { ok: false, reason: 'storage-error' };
      }
    }

    if (requestType !== CODEX_WORK_MODE_SET || typeof request.enabled !== 'boolean') return null;
    const value: CodexWorkModeValue = { schemaVersion: 1, enabled: request.enabled };
    try {
      await session.set({ [key]: value });
    } catch {
      return { ok: false, reason: 'storage-error' };
    }
    const updated: CodexWorkModeReadResult = { ok: true, value, saved: true };
    try {
      void Promise.resolve(notifyTab?.(tabId, { type: CODEX_WORK_MODE_UPDATED, conversationId, result: updated })).catch(() => undefined);
    } catch {
      // A missing content-script receiver does not undo a completed session write.
    }
    return { ok: true, value };
  };
}

export async function removeCodexWorkModeEntriesForTab(
  session: CodexWorkModeSessionStorageLike,
  tabId: number,
): Promise<void> {
  try {
    const entries = await session.get(null);
    const prefix = `${CODEX_WORK_MODE_SESSION_KEY_PREFIX}${tabId}.`;
    const keys = Object.keys(entries).filter((key) => key.startsWith(prefix));
    if (keys.length) await session.remove(keys);
  } catch {
    // Tab closure is best-effort cleanup; session storage still expires with the browser session.
  }
}
