import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSenderVerificationDiagnostics,
  type SenderVerificationDiagnosticEvent,
} from '../src/background/sender-verification-diagnostics.ts';
import { trustedConversation } from '../src/background/sender-verification-identity.ts';

function observation(expectedConversationId: string, senderConversationId: string, tabConversationId: string,
  documentId = 'document-secret-A') {
  return {
    kind: 'watch-list' as const,
    sender: { id: 'extension-secret', origin: 'https://chatgpt.com', url: `https://chatgpt.com/c/${senderConversationId}`,
      frameId: 0, documentId, tab: { id: 17, url: `https://chatgpt.com/c/${tabConversationId}` } },
    extensionIdMatched: true,
    tabIdValid: true,
    frameIdIsTop: true,
    senderUrlOrigin: 'trusted' as const,
    tabUrlOrigin: 'trusted' as const,
    expectedConversationId,
    senderConversationId,
    tabConversationId,
    accepted: senderConversationId === tabConversationId,
    failedConditions: senderConversationId === tabConversationId ? [] : ['sender-tab-route-mismatch'],
  };
}

test('sender diagnostics anonymize routes and document IDs while retaining A-B-A route and document identity', () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  let now = Date.parse('2026-12-20T03:00:00.000Z');
  const diagnostics = createSenderVerificationDiagnostics({
    now: () => now++, sessionLabel: 'S-test', emit: (event) => events.push(event),
  });
  diagnostics.record(observation('conversation-A', 'conversation-A', 'conversation-A'));
  diagnostics.record(observation('conversation-B', 'conversation-B', 'conversation-B'));
  diagnostics.record(observation('conversation-A', 'conversation-A', 'conversation-A'));
  diagnostics.record(observation('conversation-A', 'conversation-A', 'conversation-A'));

  assert.equal(events.length, 3);
  assert.deepEqual(events.map((event) => event.expectedRouteLabel), ['R1', 'R2', 'R1']);
  assert.deepEqual(events.map((event) => event.senderRouteLabel), ['R1', 'R2', 'R1']);
  assert.deepEqual(events.map((event) => event.documentLabel), ['D1', 'D1', 'D1']);
  assert.deepEqual(events.map((event) => event.sameDocumentAsPreviousRequest), [null, true, true]);
  assert.ok(events.every((event) => event.outcome === 'accepted' && event.frameState === 'top'
    && event.senderUrlOrigin === 'trusted' && event.tabUrlOrigin === 'trusted'));
  const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /conversation-A|conversation-B|document-secret-A|https:\/\/|extension-secret/);
  assert.ok(events.every((event) => Number.isFinite(Date.parse(event.at))));
});

test('sender diagnostics retain a mismatched expected route without changing the reported authorization outcome', () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  const diagnostics = createSenderVerificationDiagnostics({ sessionLabel: 'S-test', emit: (event) => events.push(event) });
  diagnostics.record({
    ...observation('conversation-B', 'conversation-A', 'conversation-A'),
    accepted: true,
    failedConditions: [],
  });
  assert.equal(events[0]?.outcome, 'accepted');
  assert.equal(events[0]?.senderMatchesExpectedRoute, false);
  assert.equal(events[0]?.tabMatchesExpectedRoute, false);
  assert.deepEqual(events[0]?.failedConditions, []);
});

test('watch sender verification records malformed URL state and failure without exposing raw values', () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  const diagnostics = createSenderVerificationDiagnostics({ sessionLabel: 'S-test', emit: (event) => events.push(event) });
  const identity = trustedConversation({ id: 'extension-secret', frameId: 0, url: 'not-a-url', documentId: 'document-secret-A',
    tab: { id: 17, url: 'https://chatgpt.com/c/conversation-A' } }, 'extension-secret', undefined,
  { recorder: diagnostics, expectedConversationId: 'conversation-A' });
  assert.equal(identity, null);
  assert.equal(events[0]?.outcome, 'rejected');
  assert.equal(events[0]?.senderUrlOrigin, 'invalid');
  assert.equal(events[0]?.tabUrlOrigin, 'trusted');
  assert.ok(events[0]?.failedConditions.includes('sender-url-origin-invalid'));
  assert.doesNotMatch(JSON.stringify(events), /not-a-url|conversation-A|document-secret-A|https:\/\/|extension-secret/);
});

test('sender diagnostics deduplicate unchanged observations and cap emitted records', () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  const diagnostics = createSenderVerificationDiagnostics({ maxEvents: 2, emit: (event) => events.push(event) });
  diagnostics.record(observation('conversation-A', 'conversation-A', 'conversation-A'));
  diagnostics.record(observation('conversation-A', 'conversation-A', 'conversation-A'));
  diagnostics.record(observation('conversation-B', 'conversation-B', 'conversation-B'));
  diagnostics.record(observation('conversation-C', 'conversation-C', 'conversation-C'));
  assert.equal(events.length, 2);
});
