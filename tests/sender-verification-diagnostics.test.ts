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

test('watch sender verification records malformed URL state and failure without exposing raw values', async () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  const diagnostics = createSenderVerificationDiagnostics({ sessionLabel: 'S-test', emit: (event) => events.push(event) });
  const identity = await trustedConversation({ id: 'extension-secret', frameId: 0, url: 'not-a-url', documentId: 'document-secret-A',
    tab: { id: 17, url: 'https://chatgpt.com/c/conversation-A' } }, 'extension-secret', undefined,
  undefined, { recorder: diagnostics, expectedConversationId: 'conversation-A' });
  assert.equal(identity, null);
  assert.equal(events[0]?.outcome, 'rejected');
  assert.equal(events[0]?.senderUrlOrigin, 'invalid');
  assert.equal(events[0]?.tabUrlOrigin, 'trusted');
  assert.ok(events[0]?.failedConditions.includes('sender-url-origin-invalid'));
  assert.doesNotMatch(JSON.stringify(events), /not-a-url|conversation-A|document-secret-A|https:\/\/|extension-secret/);
});

test('SPAのsender.url旧routeは同じdocumentのnonce pingと現在tab・期待IDで確認すれば許可する', async () => {
  const events: SenderVerificationDiagnosticEvent[] = [];
  const diagnostics = createSenderVerificationDiagnostics({ sessionLabel: 'S-test', emit: (event) => events.push(event) });
  const sender = { id: 'extension-secret', origin: 'https://chatgpt.com', frameId: 0, documentId: 'document-secret-A',
    url: 'https://chatgpt.com/c/conversation-A', tab: { id: 17, url: 'https://chatgpt.com/c/conversation-B' } };
  let ping: unknown[] = [];
  const identity = await trustedConversation(sender, 'extension-secret', 'conversation-B', async (...args) => {
    ping = args;
    return true;
  }, { recorder: diagnostics, expectedConversationId: 'conversation-B' });
  assert.deepEqual(identity, { tabId: 17, conversationId: 'conversation-B' });
  assert.deepEqual(ping, [17, 'conversation-B', 'document-secret-A']);
  assert.equal(events[0]?.senderMatchesExpectedRoute, false);
  assert.equal(events[0]?.tabMatchesExpectedRoute, true);
  assert.equal(events[0]?.senderMatchesTabRoute, false);
  assert.equal(events[0]?.documentCheck, 'confirmed');
  assert.deepEqual(events[0]?.failedConditions, []);
  assert.doesNotMatch(JSON.stringify(events), /conversation-A|conversation-B|document-secret-A|https:\/\//);
});

test('senderがtab/期待routeと食い違う、別document、iframe、untrusted originは拒否する', async () => {
  const verify = async (_tabId: number, _conversationId: string, documentId: string) => documentId === 'current-document';
  const base = { id: 'extension-secret', origin: 'https://chatgpt.com', frameId: 0,
    url: 'https://chatgpt.com/c/conversation-A', tab: { id: 17, url: 'https://chatgpt.com/c/conversation-B' } };
  assert.equal(await trustedConversation({ ...base, documentId: 'old-document' }, 'extension-secret',
    'conversation-B', verify), null, 'sender.route old cannot be confirmed by a different document');
  assert.equal(await trustedConversation({ ...base, documentId: 'current-document' }, 'extension-secret',
    'conversation-A', verify), null, 'tab route is authoritative');
  assert.equal(await trustedConversation({ ...base, documentId: 'current-document', frameId: 2 }, 'extension-secret',
    'conversation-B', verify), null, 'iframe is rejected');
  assert.equal(await trustedConversation({ ...base, documentId: 'current-document', url: 'https://evil.invalid/c/conversation-A' },
    'extension-secret', 'conversation-B', verify), null, 'trusted origin remains mandatory');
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
