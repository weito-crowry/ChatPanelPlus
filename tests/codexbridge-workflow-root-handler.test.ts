import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_WATCH_MARK_REFLECTED,
  CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER,
  CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX,
  CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX,
  type CodexBridgeTerminalEvent,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import { createCodexBridgeThreadMonitorMessageHandler } from '../src/background/codexbridge-thread-monitor.ts';
import { McpTransportError } from '../src/background/mcp-transport.ts';
import type { CodexBridgeThreadStatus } from '../src/shared/codexbridge-mcp-protocol.ts';

const workflowId = '6d7b83f6-227f-430f-92ef-0aca0feefdcb';
const runId = 'run-0123456789abcdef0123456789abcdef';
const threadId = `${CODEX_BRIDGE_WORKFLOW_ROOT_THREAD_PREFIX}${workflowId}`;
const turnId = `${CODEX_BRIDGE_WORKFLOW_ROOT_TURN_PREFIX}${runId}`;
const conversationId = 'test';

function terminalEvent(): CodexBridgeTerminalEvent {
  return {
    eventId: 'event-root', watchId: 'watch-root', connectionId: 'connection-A', targetId: 'target-root',
    threadId, turnId, status: 'completed', taskKind: 'workflow_root', workflowId, runId,
    workflowLifecycle: 'succeeded', businessStatus: 'READY_FOR_REVIEW',
    terminalEvidenceSource: 'persisted_workflow_run', detectedAt: '2026-12-19T00:00:00.000Z',
    notificationState: 'played', notificationReason: null, ownerTabId: 4, ownerConversationId: conversationId,
    ownerMuted: false, ownerMuteRevision: 0,
  };
}

function terminalStatus(): CodexBridgeThreadStatus {
  const currentExecution = {
    threadId, turnId, taskKind: 'workflow_root', workflowId, runId,
    workflowLifecycle: 'succeeded', businessStatus: 'READY_FOR_REVIEW',
    terminalVerified: true, terminalEvidenceSource: 'persisted_workflow_run',
    state: 'completed', evidence: 'persisted', reason: null,
    observedAt: null, needsAttention: false,
  };
  const lastTurn = {
    turnId, status: 'completed', category: null, evidence: 'persisted',
    terminalVerified: true, terminalEvidenceSource: 'persisted_workflow_run',
    reason: null, observedAt: null, needsAttention: false,
  };
  return {
    targetId: 'target-root', threadId, responseThreadId: threadId, turnId, state: 'completed',
    terminalVerified: true, terminalEvidenceSource: 'persisted_workflow_run',
    latestAgentMessage: 'Recovered after restart 🙂', currentExecution, lastTurn, needsAttention: false,
  } as unknown as CodexBridgeThreadStatus;
}

function makeHandler(options: {
  cached?: string | null;
  status?: CodexBridgeThreadStatus;
  connectionId?: string | null;
  readStatus?: boolean;
  statusFailure?: boolean;
  readFinalAnswer?: boolean;
} = {}) {
  const event = terminalEvent();
  let statusReads = 0;
  let finalAnswerReads = 0;
  let cacheSaves = 0;
  let reflectedMarks = 0;
  let accessReads = 0;
  let cached = options.cached ?? null;
  const monitor = {
    async startWatch() { return { ok: false as const, reason: 'connection-unavailable' as const }; },
    async stopWatch() { return false; },
    async list() { return []; },
    async listEvents() { return [event]; },
    async listSnapshot() { return { items: [], events: [event] }; },
    async read() { return null; },
    async readEvent(eventId: string) { return eventId === event.eventId ? event : null; },
    requestForegroundRefresh() {},
    async acknowledgeEvents() { return true; },
    async clearEvents() { return true; },
    async readTerminalMessage() { return cached; },
    async saveTerminalMessage(_event: CodexBridgeTerminalEvent, text: string) { cacheSaves += 1; cached = text; return true; },
    async markTerminalMessageReflected() { reflectedMarks += 1; return true; },
  };
  const handle = createCodexBridgeThreadMonitorMessageHandler({
    extensionId: 'test-extension', monitor,
    async resolveAccess() {
      accessReads += 1;
      return {
        connectionId: options.connectionId === undefined ? event.connectionId : options.connectionId,
        ...(options.readStatus ? { async readStatus() {
          statusReads += 1;
          if (options.statusFailure) throw new McpTransportError('disconnected');
          return options.status ?? terminalStatus();
        } } : {}),
        ...(options.readFinalAnswer ? { async readFinalAnswer() {
          finalAnswerReads += 1;
          return { status: 'retrieved' as const, text: 'ordinary', completeness: 'confirmed' as const };
        } } : {}),
      };
    },
    async loadOwnerMute() { return { ok: true as const, muted: false, revision: 0 }; },
  });
  return {
    handle, event,
    get counts() { return { statusReads, finalAnswerReads, cacheSaves, reflectedMarks, accessReads }; },
    get cached() { return cached; },
  };
}

const trustedSender = {
  id: 'test-extension', origin: 'https://chatgpt.com', frameId: 0,
  url: 'https://chatgpt.com/c/test', tab: { id: 4, url: 'https://chatgpt.com/c/test' },
};

test('cache hit serves exact message while Bridge is offline without attempting a status read', async () => {
  const h = makeHandler({ cached: 'cached terminal 🙂', readStatus: true, statusFailure: true });
  assert.deepEqual(await h.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: h.event.eventId, conversationId }, trustedSender), {
    ok: true, data: { status: 'retrieved', text: 'cached terminal 🙂', completeness: 'confirmed' },
  });
  assert.equal(h.counts.statusReads, 0);
  assert.equal(h.counts.finalAnswerReads, 0);
  assert.equal(h.counts.accessReads, 2);
});

test('cache miss re-fetches status, verifies the same Workflow and Run, returns latest message and repopulates cache', async () => {
  const h = makeHandler({ readStatus: true });
  assert.deepEqual(await h.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: h.event.eventId, conversationId }, trustedSender), {
    ok: true, data: { status: 'retrieved', text: 'Recovered after restart 🙂', completeness: 'confirmed' },
  });
  assert.equal(h.counts.statusReads, 1);
  assert.equal(h.counts.finalAnswerReads, 0);
  assert.equal(h.counts.cacheSaves, 1);
  assert.equal(h.cached, 'Recovered after restart 🙂');
});

test('cache miss preserves the existing Bridge transport failure result without touching the event', async () => {
  const h = makeHandler({ readStatus: true, statusFailure: true });
  assert.deepEqual(await h.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: h.event.eventId, conversationId }, trustedSender), {
    ok: true, data: { status: 'failed', reason: 'disconnected' },
  });
  assert.equal(h.counts.statusReads, 1);
  assert.equal(h.counts.cacheSaves, 0);
  assert.equal(h.counts.accessReads, 2);
});

test('cache miss rejects an event or owner identity mismatch and changed connection', async () => {
  const wrongRun = terminalStatus();
  const currentExecution = { ...wrongRun.currentExecution!, runId: 'run-abcdef0123456789abcdef0123456789' };
  const mismatch = makeHandler({ readStatus: true, status: { ...wrongRun, currentExecution } });
  assert.deepEqual(await mismatch.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: mismatch.event.eventId, conversationId }, trustedSender), {
    ok: true, data: { status: 'failed', reason: 'protocol-error' },
  });
  assert.equal(mismatch.counts.cacheSaves, 0);

  const changed = makeHandler({ cached: 'must not disclose', connectionId: 'connection-B' });
  assert.deepEqual(await changed.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: changed.event.eventId, conversationId }, trustedSender), {
    ok: true, data: { status: 'failed', reason: 'connection-changed' },
  });
  const otherOwner = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  const ownerBound = makeHandler({ cached: 'must not disclose' });
  assert.deepEqual(await ownerBound.handle({ type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER, eventId: ownerBound.event.eventId,
    conversationId: 'other' }, otherOwner), {
    ok: true, data: { status: 'failed', reason: 'event-not-found' },
  });
  assert.equal(ownerBound.counts.statusReads, 0);
});

test('a stale persisted message cannot be marked reflected by a different owner', async () => {
  const h = makeHandler({ cached: 'answer' });
  assert.deepEqual(await h.handle({ type: CODEX_BRIDGE_WATCH_MARK_REFLECTED, eventId: h.event.eventId, conversationId }, trustedSender), {
    ok: true, data: { marked: true },
  });
  const otherOwner = { ...trustedSender, url: 'https://chatgpt.com/c/other', tab: { id: 8, url: 'https://chatgpt.com/c/other' } };
  assert.deepEqual(await h.handle({ type: CODEX_BRIDGE_WATCH_MARK_REFLECTED, eventId: h.event.eventId,
    conversationId: 'other' }, otherOwner), {
    ok: true, data: { marked: false },
  });
  assert.equal(h.counts.reflectedMarks, 1);
});
