import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CODEX_BRIDGE_TERMINAL_EVENT_SAVED,
  isCodexBridgeTerminalEventSavedMessage,
} from '../src/shared/codexbridge-thread-monitor-protocol.ts';
import {
  createCodexBridgeTerminalAnswerAutoReflector,
  isTerminalEventNewerThanAutoReflectEnable,
} from '../src/content/codexbridge-terminal-answer-auto-reflect.ts';
import { createCodexBridgeAutoReflectDiagnostic } from '../src/content/codexbridge-terminal-answer-auto-reflect-diagnostic.ts';
import type { EditResult } from '../src/content/editor/adapter.ts';

const event = (eventId: string, ownerConversationId = 'conversation-A') => ({
  type: CODEX_BRIDGE_TERMINAL_EVENT_SAVED,
  eventId,
  ownerConversationId,
  detectedAt: '2026-11-24T10:00:00.000Z',
});

function reflector(options: {
  read?: (eventId: string) => Promise<unknown>;
  template?: () => Promise<unknown>;
  eligible?: () => boolean;
  append?: (text: string) => EditResult;
  onResult?: (eventId: string, result: unknown) => void;
} = {}) {
  const reads: string[] = [];
  const inserted: string[] = [];
  const outcomes: Array<{ eventId: string; result: unknown }> = [];
  const waits: number[] = [];
  const instance = createCodexBridgeTerminalAnswerAutoReflector({
    isEligible: options.eligible ?? (() => true),
    async readFinalAnswer(requestedEvent) {
      reads.push(requestedEvent.eventId);
      return options.read ? options.read(requestedEvent.eventId) : {
        ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: `answer:${requestedEvent.eventId}` },
      };
    },
    readTemplate: options.template ?? (async () => '##Codex最終回答##'),
    appendAnswer(text) { inserted.push(text); return options.append?.(text) ?? { ok: true }; },
    async wait(milliseconds) { waits.push(milliseconds); },
    onResult(resultEvent, result) {
      outcomes.push({ eventId: resultEvent.eventId, result });
      options.onResult?.(resultEvent.eventId, result);
    },
  });
  return { instance, reads, inserted, outcomes, waits };
}

test('identity-only event messageを厳密に判定し、本文付き/不正messageを受け付けない', () => {
  assert.equal(isCodexBridgeTerminalEventSavedMessage(event('event-1')), true);
  assert.equal(isCodexBridgeTerminalEventSavedMessage({ ...event('event-1'), text: 'private' }), false);
  assert.equal(isCodexBridgeTerminalEventSavedMessage({ ...event(''), ownerConversationId: 'conversation-A' }), false);
});

test('ON時刻より前に保存されたeventは遅れて届いても過去eventとして反映しない', () => {
  const oldEvent = event('old-event');
  assert.equal(isTerminalEventNewerThanAutoReflectEnable(oldEvent, true, Date.parse('2026-11-24T10:00:00.001Z')), false);
  assert.equal(isTerminalEventNewerThanAutoReflectEnable(oldEvent, true, Date.parse('2026-11-24T10:00:00.000Z')), false);
  assert.equal(isTerminalEventNewerThanAutoReflectEnable({ ...oldEvent, detectedAt: '2026-11-24T10:00:00.002Z' }, true,
    Date.parse('2026-11-24T10:00:00.001Z')), true);
});

test('OFF受信eventは取得せず未反映とし、後からONや重複通知でも遡及挿入しない', async () => {
  const h = reflector();
  assert.equal(await h.instance.receive(event('event-off'), false), true);
  assert.equal(await h.instance.receive(event('event-off'), true), false);
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.inserted, []);
  assert.deepEqual(h.outcomes[0]?.result, { status: 'not-reflected', reason: 'disabled' });
});

test('確定取得本文は一度だけ追記し、本文を状態結果へ含めない', async () => {
  const h = reflector();
  assert.equal(await h.instance.receive(event('event-1'), true), true);
  assert.equal(await h.instance.receive(event('event-1'), true), false);
  assert.deepEqual(h.reads, ['event-1']);
  assert.deepEqual(h.inserted, ['answer:event-1']);
  assert.deepEqual(h.outcomes[0]?.result, { status: 'reflected' });
});

test('複数tokenを一度だけ置換し、最終回答内のtokenとreplace特殊文字を文字列のまま保つ', async () => {
  const template = '先頭 $&\r\n##Codex最終回答##\n##Codex最終回答##\r\n$1 ';
  const answer = '回答 ##Codex最終回答## $& $1\r\n**Markdown** ';
  const h = reflector({
    template: async () => template,
    read: async () => ({ ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: answer } }),
  });
  await h.instance.receive(event('template'), true);
  assert.deepEqual(h.inserted, [`先頭 $&\r\n${answer}\n${answer}\r\n$1 `]);
});

test('append直前の最新templateを使い、設定read失敗・不正時は未反映で可視failureにする', async () => {
  let template = '古い ##Codex最終回答##';
  let release!: (value: unknown) => void;
  const answer = new Promise<unknown>((resolve) => { release = resolve; });
  const pending = reflector({ template: async () => template,
    read: async () => answer });
  const work = pending.instance.receive(event('latest-template'), true);
  await Promise.resolve();
  template = '新しい\n##Codex最終回答##';
  release({ ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: '回答' } });
  await work;
  assert.deepEqual(pending.inserted, ['新しい\n回答']);

  for (const [eventId, load] of [
    ['template-load-failed', async () => { throw new Error('storage unavailable'); }],
    ['template-malformed', async () => null],
    ['template-missing-token', async () => '固定文のみ'],
    ['template-too-large', async () => `##Codex最終回答##${'x'.repeat(8_192)}`],
  ] as const) {
    const unavailable = reflector({ template: load });
    await unavailable.instance.receive(event(eventId), true);
    assert.deepEqual(unavailable.inserted, [], eventId);
    assert.deepEqual(unavailable.outcomes[0]?.result, { status: 'not-reflected', reason: 'template-unavailable' }, eventId);
  }
});

test('pendingは最大2回retryし、未確定・不完全・恒久取得失敗は挿入しない', async () => {
  const pending = reflector({ read: async () => ({ ok: true, data: { status: 'pending' } }) });
  await pending.instance.receive(event('pending'), true);
  assert.equal(pending.reads.length, 3);
  assert.deepEqual(pending.waits, [250, 500]);
  assert.deepEqual(pending.inserted, []);
  assert.deepEqual(pending.outcomes[0]?.result, { status: 'not-reflected', reason: 'pending' });

  for (const [eventId, data] of [
    ['unconfirmed', { status: 'retrieved', completeness: 'unconfirmed', text: 'no' }],
    ['incomplete', { status: 'incomplete', reason: 'multiple_final_answers', completeness: 'unconfirmed' }],
    ['terminal-conflict', { status: 'incomplete', reason: 'terminal_status_conflict', completeness: 'unconfirmed' }],
    ['failed', { status: 'failed', reason: 'connection-changed' }],
    ['protocol-error', { status: 'failed', reason: 'protocol-error' }],
    ['no-answer', { status: 'no-final-answer', completeness: 'unconfirmed' }],
  ] as const) {
    const h = reflector({ read: async () => ({ ok: true, data }) });
    await h.instance.receive(event(eventId), true);
    assert.deepEqual(h.inserted, [], eventId);
    assert.equal(h.reads.length, 1, eventId);
    assert.deepEqual(h.waits, [], eventId);
  }
});

test('temporary Bridge read failures retry at most twice and a recovered answer is appended once', async () => {
  for (const [eventId, failure] of [
    ['timeout', { status: 'failed', reason: 'timeout' }],
    ['disconnected', { status: 'failed', reason: 'disconnected' }],
    ['storage-unavailable', { status: 'unavailable', reason: 'storage_unavailable' }],
    ['remote-unavailable', { status: 'unavailable', reason: 'remote_target_unavailable' }],
  ] as const) {
    let attempts = 0;
    const h = reflector({ read: async () => {
      attempts += 1;
      return { ok: true, data: attempts === 1 ? failure : {
        status: 'retrieved', completeness: 'confirmed', text: `answer:${eventId}`,
      } };
    } });

    assert.equal(await h.instance.receive(event(eventId), true), true);
    assert.equal(await h.instance.receive(event(eventId), true), false);
    assert.equal(h.reads.length, 2, eventId);
    assert.deepEqual(h.waits, [250], eventId);
    assert.deepEqual(h.inserted, [`answer:${eventId}`], eventId);
    assert.deepEqual(h.outcomes, [{ eventId, result: { status: 'reflected' } }], eventId);
  }

  let attempts = 0;
  const interruptedRead = reflector({ read: async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('temporary runtime response loss');
    return { ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: 'answer:recovered-runtime' } };
  } });
  await interruptedRead.instance.receive(event('recovered-runtime'), true);
  assert.equal(interruptedRead.reads.length, 2);
  assert.deepEqual(interruptedRead.waits, [250]);
  assert.deepEqual(interruptedRead.inserted, ['answer:recovered-runtime']);
});

test('persistent temporary Bridge read failure stops after the existing retry limit without inserting', async () => {
  const h = reflector({ read: async () => ({ ok: true, data: { status: 'failed', reason: 'http-error' } }) });
  await h.instance.receive(event('persistent-http-error'), true);

  assert.equal(h.reads.length, 3);
  assert.deepEqual(h.waits, [250, 500]);
  assert.deepEqual(h.inserted, []);
  assert.deepEqual(h.outcomes[0]?.result, { status: 'not-reflected', reason: 'retrieval-failed' });
});

test('取得中に会話route/設定が変われば挿入せず、同一会話の複数eventは順番に処理する', async () => {
  const eligible = false;
  const changed = reflector({ eligible: () => eligible });
  await changed.instance.receive(event('route-changed'), true);
  assert.deepEqual(changed.inserted, []);
  assert.deepEqual(changed.outcomes[0]?.result, { status: 'not-reflected', reason: 'route-or-setting-changed' });

  let release!: (value: unknown) => void;
  const firstAnswer = new Promise<unknown>((resolve) => { release = resolve; });
  const serialized = reflector({
    read: async (eventId) => eventId === 'first'
      ? firstAnswer
      : { ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: 'second-answer' } },
  });
  const first = serialized.instance.receive(event('first'), true);
  const second = serialized.instance.receive(event('second'), true);
  await Promise.resolve();
  assert.deepEqual(serialized.reads, ['first']);
  release({ ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: 'first-answer' } });
  await Promise.all([first, second]);
  assert.deepEqual(serialized.reads, ['first', 'second']);
  assert.deepEqual(serialized.inserted, ['first-answer', 'second-answer']);
});

test('C37取得応答後、挿入前にrouteまたは設定が変化していれば下書きを変更しない', async () => {
  let eligible = true;
  const h = reflector({
    eligible: () => eligible,
    read: async () => {
      eligible = false;
      return { ok: true, data: { status: 'retrieved', completeness: 'confirmed', text: 'answer' } };
    },
  });
  await h.instance.receive(event('changed-during-read'), true);
  assert.deepEqual(h.inserted, []);
  assert.deepEqual(h.outcomes[0]?.result, { status: 'not-reflected', reason: 'route-or-setting-changed' });
});

test('別conversation ownerのeventは取得・template読込・追記をしない', async () => {
  let templateReads = 0;
  const h = reflector({ eligible: () => false, template: async () => { templateReads += 1; return '##Codex最終回答##'; } });
  await h.instance.receive(event('foreign-owner', 'conversation-B'), true);
  assert.deepEqual(h.reads, []);
  assert.equal(templateReads, 0);
  assert.deepEqual(h.inserted, []);
  assert.deepEqual(h.outcomes[0]?.result, { status: 'not-reflected', reason: 'route-or-setting-changed' });
});

test('template読込中のowner route変更では取得済み回答も挿入しない', async () => {
  let eligible = true;
  let release!: (value: unknown) => void;
  const pendingTemplate = new Promise<unknown>((resolve) => { release = resolve; });
  const h = reflector({ eligible: () => eligible, template: async () => pendingTemplate });
  const work = h.instance.receive(event('owner-change-during-template'), true);
  await Promise.resolve();
  await Promise.resolve();
  eligible = false;
  release('##Codex最終回答##');
  await work;
  assert.deepEqual(h.inserted, []);
  assert.deepEqual(h.outcomes[0]?.result, { status: 'not-reflected', reason: 'route-or-setting-changed' });
});

test('C47挿入失敗は編集理由を保持し、同じeventで追記を再試行しない', async () => {
  for (const failure of [
    'selection-invalid', 'edit-rejected', 'composer-changed', 'edit-unconfirmed', 'unexpected-error',
  ] as const) {
    const h = reflector({ append: () => ({ ok: false, reason: failure }) });
    assert.equal(await h.instance.receive(event(`failure:${failure}`), true), true);
    assert.deepEqual(h.outcomes[0]?.result, {
      status: 'not-reflected', reason: 'insertion-failed', insertionFailure: failure,
    }, failure);
    assert.equal(h.inserted.length, 1, failure);
    assert.deepEqual(h.waits, [], failure);
  }
});

test('追記関数例外は例外内容を残さずappend-threwとして一度だけ報告する', async () => {
  const h = reflector({ append: () => { throw new Error('private answer text'); } });
  assert.equal(await h.instance.receive(event('append-threw'), true), true);
  assert.deepEqual(h.outcomes[0]?.result, {
    status: 'not-reflected', reason: 'insertion-failed', insertionFailure: 'append-threw',
  });
  assert.equal(JSON.stringify(h.outcomes).includes('private answer text'), false);
  assert.equal(h.inserted.length, 1);
});

test('処理中の予期しない例外をretrieval-failedへ誤分類せず、内容を出さない', async () => {
  const h = reflector({ eligible: () => { throw new Error('private route detail'); } });
  assert.equal(await h.instance.receive(event('processing-threw'), true), true);
  assert.deepEqual(h.outcomes[0]?.result, {
    status: 'not-reflected', reason: 'unexpected-error', stage: 'processing',
  });
  assert.deepEqual(h.reads, []);
  assert.equal(JSON.stringify(h.outcomes).includes('private route detail'), false);
});

test('結果UIのcallback例外は挿入結果を変えず、eventを二重報告しない', async () => {
  let callbackCount = 0;
  const h = reflector({ onResult: () => { callbackCount += 1; throw new Error('callback failed'); } });
  assert.equal(await h.instance.receive(event('result-callback-threw'), true), true);
  assert.equal(callbackCount, 1);
  assert.deepEqual(h.inserted, ['answer:result-callback-threw']);
});

test('永続診断は時刻と分類だけを含み、eventや回答本文を含まない', () => {
  const diagnostic = createCodexBridgeAutoReflectDiagnostic({
    status: 'not-reflected', reason: 'insertion-failed', insertionFailure: 'edit-unconfirmed',
  }, 1_800_000_000_000);
  assert.deepEqual(diagnostic, {
    schemaVersion: 1,
    recordedAt: 1_800_000_000_000,
    status: 'not-reflected',
    reason: 'insertion-failed',
    insertionFailure: 'edit-unconfirmed',
  });
  assert.equal(JSON.stringify(diagnostic).includes('eventId'), false);
  assert.equal(JSON.stringify(diagnostic).includes('conversationId'), false);
  assert.equal(JSON.stringify(diagnostic).includes('text'), false);
});
