import type { CodexBridgeReadService } from './codexbridge-read-service.ts';
import { createDefaultCodexBridgeReadService } from './codexbridge-read-service.ts';
import {
  CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH,
  CODEX_BRIDGE_WATCH_ACK_EVENTS,
  CODEX_BRIDGE_WATCH_ACK_EVENT_IDS_LIMIT,
  CODEX_BRIDGE_WATCH_CLEAR_EVENTS,
  CODEX_BRIDGE_AUTO_WATCH_GET,
  CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES,
  CODEX_BRIDGE_AUTO_WATCH_SET,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETED,
  CODEX_BRIDGE_AUTO_WATCH_COMPLETION_STATUS,
  CODEX_BRIDGE_WATCH_LIST,
  CODEX_BRIDGE_WATCH_READ,
  CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER,
  CODEX_BRIDGE_WATCH_MARK_REFLECTED,
  CODEX_BRIDGE_WATCH_START,
  CODEX_BRIDGE_WATCH_STOP,
  isCodexBridgeAutoWatchIdentity,
  isCodexBridgeAutoWatchExpectedTurns,
  isCodexBridgeWatchIdentifier,
  isCodexBridgeWatchReflectedMessage,
  type CodexBridgeWatchListData,
  type CodexBridgeWatchMessage,
  type CodexBridgeWatchResponse,
  type CodexBridgeAutoWatchStatus,
  type CodexBridgeWatchSnapshot,
  type CodexBridgeFinalAnswerResult,
  type CodexBridgeWatchOwnerMute,
  type CodexBridgeAutoWatchMessage,
} from '../shared/codexbridge-thread-monitor-protocol.ts';
import type { CodexBridgeAutoWatchRegistrationResult } from '../shared/codexbridge-thread-monitor-protocol.ts';
import { isConversationId } from '../shared/conversation-route.ts';
import {
  CODEX_BRIDGE_OWNER_IDENTITY_PING,
  codexBridgeOwnerIdentityConversationId,
} from '../shared/codexbridge-owner-identity.ts';
import { CodexBridgeAutoThreadRegistration } from './thread-monitor-auto-registration.ts';
import type { CodexBridgeSessionOwnerLeases } from './thread-monitor-owner-lease.ts';
import { McpTransportError } from './mcp-transport.ts';
import {
  CodexBridgeThreadMonitor,
  type CodexBridgeMonitorAccess,
  type CodexBridgeNotificationHandler,
  type CodexBridgeTerminalEventSavedHandler,
} from './thread-monitor.ts';
import type { CodexBridgeThreadMonitorStorage } from './thread-monitor-storage.ts';
import { isConversationNotificationsMessage, type ConversationNotificationsMessage } from '../shared/conversation-notifications-protocol.ts';
import { ChatGPTCompletionNotificationStore } from './conversation-notifications.ts';
import { handleConversationNotificationsMessage, type ConversationNotificationsHandlerResponse } from './conversation-notifications-handler.ts';
import type { SenderVerificationDiagnosticRecorder } from './sender-verification-diagnostics.ts';
import { trustedConversation, type CodexBridgeSenderLike as SenderLike,
  type CurrentDocumentConversationVerifier } from './sender-verification-identity.ts';
import {
  verifyWorkflowRootTerminal,
  workflowTerminalMessage,
  workflowTerminalProjection,
} from './workflow-root-terminal.ts';

type MonitorLike = Pick<CodexBridgeThreadMonitor, 'startWatch' | 'stopWatch' | 'listSnapshot' | 'read' | 'readEvent'
  | 'requestForegroundRefresh' | 'acknowledgeEvents' | 'clearEvents'> & Partial<Pick<CodexBridgeThreadMonitor,
    'readTerminalMessage' | 'saveTerminalMessage' | 'markTerminalMessageReflected'>>;

export type CodexBridgeThreadMonitorHandlerOptions = Readonly<{
  extensionId: string;
  monitor: MonitorLike;
  resolveAccess: () => Promise<CodexBridgeMonitorAccess>;
  loadOwnerMute: (tabId: number, conversationId: string) => Promise<
    | { readonly ok: true; readonly muted: boolean; readonly revision: number }
    | { readonly ok: false }
  >;
  autoRegistration?: Pick<CodexBridgeAutoThreadRegistration, 'getStatus' | 'setEnabled' | 'getRunningCandidates'
    | 'registerCompletedAnswer' | 'stopWatch'> & Partial<Pick<CodexBridgeAutoThreadRegistration,
      'claimOwner' | 'registerCompletedAnswerWithDiagnostics' | 'acceptCompletionJob' | 'getCompletionJobStatus'>>;
  senderVerificationDiagnostics?: SenderVerificationDiagnosticRecorder;
  verifyCurrentDocument?: CurrentDocumentConversationVerifier;
  conversationNotifications?: ChatGPTCompletionNotificationStore;
}>;

type OwnerIdentityTabs = Readonly<{
  get(tabId: number): Promise<unknown>;
  sendMessage(tabId: number, message: unknown, options: { frameId: 0 } | { documentId: string }): Promise<unknown>;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function ownerTabMatchesConversation(
  tabs: OwnerIdentityTabs,
  tabId: number,
  conversationId: string,
  timeoutMs = 1_000,
): Promise<boolean> {
  const identity = await readOwnerTabIdentity(tabs, tabId, timeoutMs);
  return identity.kind === 'identity' && identity.conversationId === conversationId;
}

export type OwnerTabIdentityResult = Readonly<{ kind: 'identity'; conversationId: string }>
  | Readonly<{ kind: 'closed' | 'unknown' }>;

export async function readOwnerTabIdentity(
  tabs: OwnerIdentityTabs,
  tabId: number,
  timeoutMs: number,
  documentId?: string,
): Promise<OwnerTabIdentityResult> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return { kind: 'unknown' };
  const nonce = crypto.randomUUID();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      tabs.sendMessage(tabId, { type: CODEX_BRIDGE_OWNER_IDENTITY_PING, nonce },
        documentId ? { documentId } : { frameId: 0 }),
      new Promise<null>((resolve) => { timeoutId = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (response === null) return await ownerTabAfterMissingReply(tabs, tabId);
    const actualConversationId = codexBridgeOwnerIdentityConversationId(response, nonce);
    return actualConversationId ? { kind: 'identity', conversationId: actualConversationId } : { kind: 'unknown' };
  } catch {
    return ownerTabAfterMissingReply(tabs, tabId);
  }
  finally { if (timeoutId !== undefined) clearTimeout(timeoutId); }
}

async function ownerTabAfterMissingReply(
  tabs: Readonly<{ get(tabId: number): Promise<unknown> }>, tabId: number,
): Promise<OwnerTabIdentityResult> {
  try {
    await tabs.get(tabId);
    return { kind: 'unknown' };
  } catch { return { kind: 'closed' }; }
}

export async function ownerTabCanBeRebound(
  tabs: OwnerIdentityTabs,
  tabId: number,
  conversationId: string,
  timeoutMs = 1_000,
): Promise<boolean> {
  if (!Number.isSafeInteger(tabId) || tabId < 0 || !isConversationId(conversationId)) return false;
  const identity = await readOwnerTabIdentity(tabs, tabId, timeoutMs);
  return identity.kind === 'closed' || (identity.kind === 'identity' && identity.conversationId !== conversationId);
}

function matchesTargetThread(targetId: string, threadId: string): boolean {
  const separator = threadId.indexOf('::');
  return separator < 0 || threadId.slice(0, separator) === targetId;
}

function isMessage(value: unknown): value is CodexBridgeWatchMessage | CodexBridgeAutoWatchMessage | ConversationNotificationsMessage {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (isConversationNotificationsMessage(value)) return true;
  const keys = Object.keys(value);
  if ((value.type === CODEX_BRIDGE_AUTO_WATCH_GET || value.type === CODEX_BRIDGE_AUTO_WATCH_SET)
    && keys.includes('targetId') && keys.includes('conversationId') && isCodexBridgeWatchIdentifier(value.targetId)
    && isConversationId(value.conversationId)
    && (value.type === CODEX_BRIDGE_AUTO_WATCH_GET
      ? keys.length === 3 : keys.length === 4 && typeof value.enabled === 'boolean')) return true;
  if (value.type === CODEX_BRIDGE_AUTO_WATCH_COMPLETED) {
    return keys.length === 11 && isCodexBridgeWatchIdentifier(value.targetId) && value.targetId.length <= 512
      && isCodexBridgeWatchIdentifier(value.candidateConnectionId) && value.candidateConnectionId.length <= 96
      && Number.isSafeInteger(value.candidateGeneration) && (value.candidateGeneration as number) >= 0
      && typeof value.correlationId === 'string' && /^[\w-]{1,96}$/.test(value.correlationId)
      && Number.isSafeInteger(value.detectedAt) && (value.detectedAt as number) <= Date.now()
      && isConversationId(value.conversationId)
      && isCodexBridgeAutoWatchIdentity(value.turnKey) && isCodexBridgeAutoWatchIdentity(value.assistantMessageId)
      && Array.isArray(value.threadIds) && value.threadIds.length > 0 && value.threadIds.length <= 32
      && Array.from(value.threadIds).every((id) => isCodexBridgeWatchIdentifier(id) && id.length <= 512)
      && new Set(value.threadIds).size === value.threadIds.length
      && Array.isArray(value.expectedTurns) && value.expectedTurns.length === value.threadIds.length
      && isCodexBridgeAutoWatchExpectedTurns(value.expectedTurns, value.threadIds as string[]);
  }
  if (value.type === CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES) {
    return keys.length === 7 && isCodexBridgeWatchIdentifier(value.targetId) && value.targetId.length <= 512
      && isConversationId(value.conversationId)
      && isCodexBridgeAutoWatchIdentity(value.turnKey) && isCodexBridgeAutoWatchIdentity(value.assistantMessageId)
      && typeof value.correlationId === 'string' && /^[\w-]{1,96}$/.test(value.correlationId)
      && Number.isSafeInteger(value.detectedAt) && (value.detectedAt as number) <= Date.now();
  }
  if (value.type === CODEX_BRIDGE_AUTO_WATCH_COMPLETION_STATUS) {
    return keys.length === 7 && isCodexBridgeWatchIdentifier(value.targetId) && value.targetId.length <= 512
      && isCodexBridgeWatchIdentifier(value.candidateConnectionId) && value.candidateConnectionId.length <= 96
      && isConversationId(value.conversationId) && isCodexBridgeAutoWatchIdentity(value.turnKey)
      && isCodexBridgeAutoWatchIdentity(value.assistantMessageId)
      && typeof value.correlationId === 'string' && /^[\w-]{1,96}$/.test(value.correlationId);
  }
  if (value.type === CODEX_BRIDGE_WATCH_START) {
    const hasConnectionId = 'connectionId' in value;
    return (hasConnectionId ? keys.length === 5 : keys.length === 4)
      && keys.includes('targetId') && keys.includes('threadId') && keys.includes('conversationId')
      && isCodexBridgeWatchIdentifier(value.targetId) && isCodexBridgeWatchIdentifier(value.threadId)
      && (!hasConnectionId || (isCodexBridgeWatchIdentifier(value.connectionId) && value.connectionId.length <= 96))
      && isConversationId(value.conversationId)
      && matchesTargetThread(value.targetId, value.threadId);
  }
  if (value.type === CODEX_BRIDGE_WATCH_STOP || value.type === CODEX_BRIDGE_WATCH_READ) {
    return keys.length === 5 && keys.includes('connectionId') && keys.includes('targetId') && keys.includes('threadId')
      && isConversationId(value.conversationId)
      && isCodexBridgeWatchIdentifier(value.connectionId) && value.connectionId.length <= 96
      && isCodexBridgeWatchIdentifier(value.targetId) && isCodexBridgeWatchIdentifier(value.threadId)
      && matchesTargetThread(value.targetId, value.threadId);
  }
  if (value.type === CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER) {
    return keys.length === 3 && isCodexBridgeWatchIdentifier(value.eventId) && value.eventId.length <= 96
      && isConversationId(value.conversationId);
  }
  if (value.type === CODEX_BRIDGE_WATCH_MARK_REFLECTED) return isCodexBridgeWatchReflectedMessage(value);
  if (value.type === CODEX_BRIDGE_WATCH_ACK_EVENTS || value.type === CODEX_BRIDGE_WATCH_CLEAR_EVENTS) {
    return keys.length === 3 && isConversationId(value.conversationId) && Array.isArray(value.eventIds)
      && value.eventIds.length > 0 && value.eventIds.length <= CODEX_BRIDGE_WATCH_ACK_EVENT_IDS_LIMIT
      && value.eventIds.every((eventId) => isCodexBridgeWatchIdentifier(eventId) && eventId.length <= 96);
  }
  if (value.type === CODEX_BRIDGE_WATCH_LIST || value.type === CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH) {
    return keys.length === 2 && isConversationId(value.conversationId);
  }
  return false;
}

function summarize(items: readonly CodexBridgeWatchSnapshot[], events: CodexBridgeWatchListData['events']) {
  const unacknowledged = new Set<string>();
  for (const event of events) {
    if (!event.acknowledgedAt) unacknowledged.add(`${event.connectionId}\u0000${event.targetId}\u0000${event.threadId}`);
  }
  return { watchingCount: items.length, unacknowledgedThreadCount: unacknowledged.size };
}

async function resolvedAccess(resolveAccess: () => Promise<CodexBridgeMonitorAccess>): Promise<CodexBridgeMonitorAccess> {
  try { return await resolveAccess(); }
  catch { return { connectionId: null }; }
}

function currentConnectionId(access: CodexBridgeMonitorAccess): string | null {
  try { return access.isCurrent && !access.isCurrent() ? null : access.connectionId; }
  catch { return null; }
}

function finalAnswerFailure(error: unknown): CodexBridgeFinalAnswerResult {
  if (error instanceof McpTransportError) {
    if (error.code === 'response-too-large') {
      return { status: 'incomplete', reason: 'history-too-large', completeness: 'unconfirmed' };
    }
    switch (error.code) {
      case 'running-only-unsupported': return { status: 'failed', reason: 'readonly-tool-unavailable' };
      case 'invalid-endpoint': case 'read-queue-full': case 'storage-error': case 'unknown-error':
        return { status: 'failed', reason: 'unknown-error' };
      default: return { status: 'failed', reason: error.code };
    }
  }
  return { status: 'failed', reason: 'unknown-error' };
}

export function createCodexBridgeThreadMonitorMessageHandler(options: CodexBridgeThreadMonitorHandlerOptions) {
  return async (message: unknown, sender: SenderLike): Promise<
    | CodexBridgeWatchResponse<Readonly<{ item: CodexBridgeWatchSnapshot; created: boolean; transferred: boolean }>>
    | CodexBridgeWatchResponse<Readonly<{ removed: boolean }>>
    | CodexBridgeWatchResponse<CodexBridgeWatchListData>
    | CodexBridgeWatchResponse<CodexBridgeAutoWatchStatus>
    | CodexBridgeWatchResponse<Readonly<{ connectionId: string | null; generation: number | null;
      threads: readonly { threadId: string; turnId: string }[] }>>
    | CodexBridgeWatchResponse<CodexBridgeAutoWatchRegistrationResult>
    | CodexBridgeWatchResponse<CodexBridgeWatchSnapshot | null>
    | CodexBridgeWatchResponse<CodexBridgeWatchListData>
    | CodexBridgeWatchResponse<CodexBridgeFinalAnswerResult>
    | CodexBridgeWatchResponse<Readonly<{ marked: boolean }>>
    | CodexBridgeWatchResponse<Readonly<{ acknowledged: boolean }>>
    | CodexBridgeWatchResponse<Readonly<{ cleared: boolean }>>
    | ConversationNotificationsHandlerResponse
    | null
  > => {
    if (!isMessage(message)) return { ok: false, reason: 'invalid-request' };
    const requestedConversationId = message.conversationId;
    const listDiagnosticMessage = message.type === CODEX_BRIDGE_WATCH_LIST || message.type === CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH
      ? message : null;
    const identity = await trustedConversation(sender, options.extensionId, requestedConversationId,
      options.verifyCurrentDocument,
      listDiagnosticMessage && options.senderVerificationDiagnostics
        ? { recorder: options.senderVerificationDiagnostics, expectedConversationId: listDiagnosticMessage.conversationId }
        : undefined);
    if (!identity) return { ok: false, reason: 'sender-unverified' };
    try {
      if (isConversationNotificationsMessage(message)) {
        return handleConversationNotificationsMessage(message, identity.conversationId,
          options.monitor as Parameters<typeof handleConversationNotificationsMessage>[2], options.conversationNotifications);
      }
      if (message.type === CODEX_BRIDGE_AUTO_WATCH_GET) {
        if (!options.autoRegistration) return { ok: false, reason: 'storage-error' };
        return { ok: true, data: await options.autoRegistration.getStatus(message.targetId, identity.conversationId, identity.tabId) };
      }
      if (message.type === CODEX_BRIDGE_AUTO_WATCH_SET) {
        if (!options.autoRegistration) return { ok: false, reason: 'storage-error' };
        const result = await options.autoRegistration.setEnabled(message.targetId, identity.tabId, identity.conversationId, message.enabled);
        return result.ok ? { ok: true, data: result.status } : { ok: false, reason: result.reason };
      }
      if (message.type === CODEX_BRIDGE_AUTO_WATCH_GET_RUNNING_CANDIDATES) {
        if (!options.autoRegistration) return { ok: true, data: { connectionId: null, generation: null, threads: [] } };
        return options.autoRegistration.getRunningCandidates(message.targetId, identity.tabId, identity.conversationId,
          message.turnKey, message.assistantMessageId);
      }
      if (message.type === CODEX_BRIDGE_AUTO_WATCH_COMPLETED) {
        if (!options.autoRegistration) return { ok: false, reason: 'storage-error' };
        if (options.autoRegistration.acceptCompletionJob) {
          const data = await options.autoRegistration.acceptCompletionJob({ targetId: message.targetId,
            connectionId: message.candidateConnectionId, generation: message.candidateGeneration, ownerTabId: identity.tabId,
            ownerConversationId: identity.conversationId, conversationId: identity.conversationId, turnKey: message.turnKey,
            assistantMessageId: message.assistantMessageId, correlationId: message.correlationId,
            detectedAt: message.detectedAt, threadIds: message.threadIds, expectedTurns: message.expectedTurns });
          return data.accepted ? { ok: true, data } : { ok: false, reason: data.outcomes[0]?.reason ?? 'storage-error' };
        }
        if (options.autoRegistration.registerCompletedAnswerWithDiagnostics) {
          const data = await options.autoRegistration.registerCompletedAnswerWithDiagnostics(message.targetId,
            message.candidateConnectionId, identity.tabId, identity.conversationId, message.turnKey,
            message.assistantMessageId, message.threadIds, message.expectedTurns);
          return { ok: true, data: { ...data, accepted: true, jobStatus: 'complete' as const } };
        }
        const registeredCount = await options.autoRegistration.registerCompletedAnswer(message.targetId,
          message.candidateConnectionId, identity.tabId, identity.conversationId, message.turnKey,
          message.assistantMessageId, message.threadIds, message.expectedTurns);
        return { ok: true, data: { registeredCount, outcomes: [], accepted: true, jobStatus: 'complete' as const } };
      }
      if (message.type === CODEX_BRIDGE_AUTO_WATCH_COMPLETION_STATUS) {
        const data = await options.autoRegistration?.getCompletionJobStatus?.({ targetId: message.targetId,
          connectionId: message.candidateConnectionId, ownerConversationId: identity.conversationId,
          turnKey: message.turnKey, assistantMessageId: message.assistantMessageId });
        return data ? { ok: true, data } : { ok: false, reason: 'completion-job-not-found' };
      }
      if (message.type === CODEX_BRIDGE_WATCH_START) {
        const ownerClaim = await options.autoRegistration?.claimOwner?.(message.targetId, identity.conversationId, identity.tabId);
        if (ownerClaim === 'other-tab') return { ok: false, reason: 'auto-owner-conflict' };
        if (ownerClaim === 'recovering') return { ok: false, reason: 'owner-recovering' };
        if (ownerClaim === 'storage-error') return { ok: false, reason: 'storage-error' };
        const mute = await options.loadOwnerMute(identity.tabId, identity.conversationId);
        if (!mute.ok) return { ok: false, reason: 'storage-error' };
        const owner: CodexBridgeWatchOwnerMute = {
          ownerTabId: identity.tabId, ownerConversationId: identity.conversationId,
          ownerMuted: mute.muted, ownerMuteRevision: mute.revision,
        };
        const result = await options.monitor.startWatch(message.targetId, message.threadId, owner,
          message.connectionId ? { expectedConnectionId: message.connectionId } : undefined);
        if (!result.ok) return result;
        return { ok: true, data: { item: result.item, created: result.created, transferred: result.transferred } };
      }
      if (message.type === CODEX_BRIDGE_WATCH_STOP) {
        const removed = options.autoRegistration
          ? await options.autoRegistration.stopWatch(message.connectionId, message.targetId, message.threadId, identity.conversationId)
          : await options.monitor.stopWatch(message.connectionId, message.targetId, message.threadId, identity.conversationId);
        return { ok: true, data: { removed } };
      }
      if (message.type === CODEX_BRIDGE_WATCH_READ) {
        const item = await options.monitor.read(message.connectionId, message.targetId, message.threadId);
        return { ok: true, data: item?.ownerConversationId === identity.conversationId ? item : null };
      }
      if (message.type === CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER) {
        const event = await options.monitor.readEvent(message.eventId, identity.conversationId);
        if (!event || event.ownerConversationId !== identity.conversationId) {
          return { ok: true, data: { status: 'failed', reason: 'event-not-found' } };
        }
        if (!matchesTargetThread(event.targetId, event.threadId)) {
          return { ok: true, data: { status: 'failed', reason: 'event-not-found' } };
        }
        let access: CodexBridgeMonitorAccess;
        try { access = await options.resolveAccess(); } catch { access = { connectionId: null }; }
        if (!access.connectionId || access.connectionId !== event.connectionId) {
          return { ok: true, data: { status: 'failed', reason: 'connection-changed' } };
        }
        let result: CodexBridgeFinalAnswerResult;
        if (event.taskKind === 'workflow_root') {
          try {
            let cached: string | null = null;
            try { cached = await options.monitor.readTerminalMessage?.(event) ?? null; } catch { /* A missing cache falls back to Bridge status. */ }
            if (cached !== null) {
              result = { status: 'retrieved', text: cached, completeness: 'confirmed' };
            } else if (!access.readStatus) {
              result = { status: 'failed', reason: 'readonly-tool-unavailable' };
            } else {
              const status = await access.readStatus(event.targetId, event.threadId, 'manual');
              const verified = verifyWorkflowRootTerminal(workflowTerminalProjection(status), event.threadId, event.turnId);
              if (!verified || verified.status !== event.status || verified.workflowId !== event.workflowId
                || verified.runId !== event.runId || verified.workflowLifecycle !== event.workflowLifecycle
                || verified.businessStatus !== (event.businessStatus ?? null)
                || verified.terminalEvidenceSource !== event.terminalEvidenceSource) {
                result = { status: 'failed', reason: 'protocol-error' };
              } else {
                const text = workflowTerminalMessage(status, verified);
                result = { status: 'retrieved', text, completeness: 'confirmed' };
                try { await options.monitor.saveTerminalMessage?.(event, text); } catch { /* Retrieval remains usable if cache persistence fails. */ }
              }
            }
          } catch (error) {
            result = finalAnswerFailure(error);
          }
        } else if (!access.readFinalAnswer) {
          const reason = access.failure === 'permission-required' ? 'permission-required'
            : access.failure === 'settings-unavailable' ? 'settings-unavailable' : 'readonly-tool-unavailable';
          result = { status: 'failed', reason };
        } else {
          try {
            result = await access.readFinalAnswer(event.targetId, event.threadId, event.turnId);
          } catch (error) {
            result = finalAnswerFailure(error);
          }
        }
        const [stillCurrent, stillSaved] = await Promise.all([
          options.resolveAccess().catch(() => ({ connectionId: null })), options.monitor.readEvent(event.eventId, identity.conversationId),
        ]);
        if (stillCurrent.connectionId !== event.connectionId || (access.generation !== undefined
          && stillCurrent.generation !== access.generation)) return { ok: true, data: { status: 'failed', reason: 'connection-changed' } };
        if (!stillSaved || stillSaved.connectionId !== event.connectionId || stillSaved.targetId !== event.targetId
          || stillSaved.threadId !== event.threadId || stillSaved.turnId !== event.turnId || stillSaved.status !== event.status) {
          return { ok: true, data: { status: 'failed', reason: 'event-not-found' } };
        }
        return { ok: true, data: result };
      }
      if (message.type === CODEX_BRIDGE_WATCH_MARK_REFLECTED) {
        const event = await options.monitor.readEvent(message.eventId, identity.conversationId);
        const marked = event && event.ownerConversationId === identity.conversationId
          && event.taskKind === 'workflow_root' && options.monitor.markTerminalMessageReflected
          ? await options.monitor.markTerminalMessageReflected(event) : false;
        return { ok: true, data: { marked } };
      }
      if (message.type === CODEX_BRIDGE_WATCH_ACK_EVENTS) {
        if (message.conversationId !== identity.conversationId) return { ok: false, reason: 'invalid-request' };
        const acknowledged = await options.monitor.acknowledgeEvents(identity.conversationId, message.eventIds, new Date().toISOString());
        return acknowledged ? { ok: true, data: { acknowledged: true } } : { ok: false, reason: 'invalid-request' };
      }
      if (message.type === CODEX_BRIDGE_WATCH_CLEAR_EVENTS) {
        if (message.conversationId !== identity.conversationId) return { ok: false, reason: 'invalid-request' };
        const cleared = await options.monitor.clearEvents(identity.conversationId, message.eventIds);
        return cleared ? { ok: true, data: { cleared: true } } : { ok: false, reason: 'invalid-request' };
      }
      if (message.type === CODEX_BRIDGE_WATCH_FOREGROUND_REFRESH) {
        options.monitor.requestForegroundRefresh();
      }
      const [snapshot, access] = await Promise.all([
        options.monitor.listSnapshot(identity.conversationId),
        resolvedAccess(options.resolveAccess),
      ]);
      const connectionId = currentConnectionId(access);
      const { items: ownedItems, events: ownedEvents } = snapshot;
      return { ok: true, data: {
        ownerConversationId: identity.conversationId, items: ownedItems, events: ownedEvents, currentConnectionId: connectionId,
        summary: summarize(ownedItems, ownedEvents),
      } };
    } catch {
      return { ok: false, reason: 'storage-error' };
    }
  };
}

export function createDefaultCodexBridgeThreadMonitor(
  extensionId: string,
  notification?: CodexBridgeNotificationHandler,
  loadOwnerMute: CodexBridgeThreadMonitorHandlerOptions['loadOwnerMute'] = async () => ({ ok: false }),
  onTerminalEventSaved?: CodexBridgeTerminalEventSavedHandler,
  ownerLeases?: Pick<CodexBridgeSessionOwnerLeases, 'claim' | 'release'>,
  onOwnerClaim?: (identity: import('./thread-monitor-owner-lease.ts').CodexBridgeOwnerIdentity, tabId: number) => Promise<void>,
  storage?: CodexBridgeThreadMonitorStorage,
  readService: CodexBridgeReadService = createDefaultCodexBridgeReadService(),
  senderVerificationDiagnostics?: SenderVerificationDiagnosticRecorder,
) {
  const resolveAccess = () => readService.resolveAccess();

  const monitor = new CodexBridgeThreadMonitor(chrome.storage.local, chrome.alarms, resolveAccess,
    { notification, onTerminalEventSaved, storage });
  const autoRegistration = new CodexBridgeAutoThreadRegistration(
    chrome.storage.local, chrome.alarms, monitor, resolveAccess, loadOwnerMute,
    (tabId, conversationId) => ownerTabMatchesConversation(chrome.tabs, tabId, conversationId),
    (tabId, conversationId) => ownerTabCanBeRebound(chrome.tabs, tabId, conversationId),
    ownerLeases,
    onOwnerClaim,
  );
  const conversationNotifications = new ChatGPTCompletionNotificationStore(chrome.storage.local);
  const handleMessage = createCodexBridgeThreadMonitorMessageHandler({
    extensionId, monitor, resolveAccess, loadOwnerMute, autoRegistration, senderVerificationDiagnostics,
    conversationNotifications,
    verifyCurrentDocument: async (tabId, conversationId, documentId) => {
      const identity = await readOwnerTabIdentity(chrome.tabs, tabId, 1_000, documentId);
      return identity.kind === 'identity' && identity.conversationId === conversationId;
    },
  });
  return { monitor, autoRegistration, handleMessage };
}
