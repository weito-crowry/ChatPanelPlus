import type { ConversationNotificationsMessage } from '../shared/conversation-notifications-protocol.ts';

type RegistrationMessage = Extract<ConversationNotificationsMessage, { type: 'CONVERSATION_NOTIFICATIONS_REGISTER' }>;
export type CompletionRegistrationFailure = 'runtime-error' | 'storage-error' | 'protocol-error' | 'conversation-changed';

type Options = Readonly<{
  isCurrent: () => boolean;
  wait?: (milliseconds: number) => Promise<void>;
  onFailure: (reason: CompletionRegistrationFailure, attempts: number) => void;
}>;

const RETRY_DELAYS_MS = [250, 1_000] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function waitForRetry(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function failure(options: Options, reason: CompletionRegistrationFailure, attempts: number): false {
  try { options.onFailure(reason, attempts); } catch { /* Diagnostics must not affect notification side effects. */ }
  return false;
}

export async function registerChatGPTCompletionNotification(
  sendMessage: (message: RegistrationMessage) => Promise<unknown>,
  message: RegistrationMessage,
  options: Options,
): Promise<boolean> {
  let lastFailure: CompletionRegistrationFailure = 'runtime-error';
  for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt += 1) {
    try { if (!options.isCurrent()) return failure(options, 'conversation-changed', attempt - 1); }
    catch { return failure(options, 'conversation-changed', attempt - 1); }
    try {
      const response = await sendMessage(message);
      if (isRecord(response) && response.ok === true && isRecord(response.data)
        && typeof response.data.registered === 'boolean') return true;
      if (!isRecord(response) || response.ok !== false || response.reason !== 'storage-error') {
        return failure(options, 'protocol-error', attempt);
      }
      lastFailure = 'storage-error';
    } catch {
      lastFailure = 'runtime-error';
    }
    if (attempt < RETRY_DELAYS_MS.length + 1) {
      try { await (options.wait ?? waitForRetry)(RETRY_DELAYS_MS[attempt - 1]!); }
      catch { lastFailure = 'runtime-error'; }
    }
  }
  return failure(options, lastFailure, RETRY_DELAYS_MS.length + 1);
}
