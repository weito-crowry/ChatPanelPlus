import assert from 'node:assert/strict';
import test from 'node:test';
import {
  registerChatGPTCompletionNotification,
  type CompletionRegistrationFailure,
} from '../src/content/chatgpt-completion-notification-registration.ts';
import { CONVERSATION_NOTIFICATIONS_REGISTER } from '../src/shared/conversation-notifications-protocol.ts';

function registrationMessage() {
  return Object.freeze({ type: CONVERSATION_NOTIFICATIONS_REGISTER, conversationId: 'conversation-a',
    turnKey: 'turn-a', assistantMessageId: 'assistant-a', completedAt: '2026-12-20T00:00:00.000Z' });
}

test('完了通知のruntime/storage失敗は同じidentityで最大3回だけ再試行する', async () => {
  const message = registrationMessage();
  const sent: unknown[] = [];
  const delays: number[] = [];
  let attempt = 0;
  const saved = await registerChatGPTCompletionNotification(async (request) => {
    sent.push(request);
    attempt += 1;
    if (attempt === 1) throw new Error('runtime transient detail');
    if (attempt === 2) return { ok: false, reason: 'storage-error' };
    return { ok: true, data: { registered: true } };
  }, message, {
    isCurrent: () => true,
    wait: async (milliseconds) => { delays.push(milliseconds); },
    onFailure: () => assert.fail('成功時に失敗診断しない'),
  });

  assert.equal(saved, true);
  assert.equal(sent.length, 3);
  assert.ok(sent.every((request) => request === message));
  assert.deepEqual(delays, [250, 1_000]);
});

test('会話切替後は再送せず、identityを含めない診断だけを一度出す', async () => {
  let current = true;
  let sends = 0;
  const diagnostics: Array<{ reason: CompletionRegistrationFailure; attempts: number }> = [];
  const saved = await registerChatGPTCompletionNotification(async () => {
    sends += 1;
    return { ok: false, reason: 'storage-error' };
  }, registrationMessage(), {
    isCurrent: () => current,
    wait: async () => { current = false; },
    onFailure: (reason, attempts) => diagnostics.push({ reason, attempts }),
  });

  assert.equal(saved, false);
  assert.equal(sends, 1);
  assert.deepEqual(diagnostics, [{ reason: 'conversation-changed', attempts: 1 }]);
});

test('一時失敗が続いても再試行上限で止め、失敗理由と回数を診断する', async () => {
  let sends = 0;
  let diagnostic: { reason: CompletionRegistrationFailure; attempts: number } | null = null;
  const saved = await registerChatGPTCompletionNotification(async () => {
    sends += 1;
    throw new Error('runtime transient detail');
  }, registrationMessage(), {
    isCurrent: () => true,
    wait: async () => {},
    onFailure: (reason, attempts) => { diagnostic = { reason, attempts }; },
  });

  assert.equal(saved, false);
  assert.equal(sends, 3);
  assert.deepEqual(diagnostic, { reason: 'runtime-error', attempts: 3 });
});

test('duplicate registration is successful, while permanent protocol rejection is not retried', async () => {
  let sends = 0;
  const success = await registerChatGPTCompletionNotification(async () => {
    sends += 1;
    return { ok: true, data: { registered: false } };
  }, registrationMessage(), { isCurrent: () => true, wait: async () => {}, onFailure: () => assert.fail() });
  assert.equal(success, true);
  assert.equal(sends, 1);

  let rejectedSends = 0;
  const rejected = await registerChatGPTCompletionNotification(async () => {
    rejectedSends += 1;
    return { ok: false, reason: 'invalid-request' };
  }, registrationMessage(), {
    isCurrent: () => true, wait: async () => {}, onFailure: (reason, attempts) => {
      assert.equal(reason, 'protocol-error');
      assert.equal(attempts, 1);
    },
  });
  assert.equal(rejected, false);
  assert.equal(rejectedSends, 1);
});
