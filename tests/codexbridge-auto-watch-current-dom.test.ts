import assert from 'node:assert/strict';
import test from 'node:test';
import {
  matchCompletedAnswerAfterBridgeCandidates,
  matchCurrentCompletedAssistantMessage,
} from '../src/content/codexbridge-auto-watch-completion.ts';
import { harness as statisticsHarness, turn, FakeElement } from './conversation-statistics-controller-fixture.ts';

const THREAD_A = '01a207cf-52ab-7900-a91d-3288982ab221';
const THREAD_B = '01a207d0-12ab-7c00-a911-3288982ab222';
const TURN_A = '01a20fc8-e85f-7333-9501-cac4e67cd7dd';
const TURN_B = '01a20fc9-e85f-7333-9501-cac4e67cd7de';
const notice = { conversationId: 'owner', turnKey: 'completed-turn', assistantMessageId: 'assistant-id' };

function candidateResponse() {
  return { ok: true, data: { connectionId: 'connection-A', generation: 1,
    threads: [{ threadId: THREAD_A, turnId: TURN_A }, { threadId: THREAD_B, turnId: TURN_B }] } };
}

function readySummary(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('status' in value) || value.status !== 'ready') return value;
  const result = value as Record<string, unknown>;
  return { status: result.status, connectionId: result.connectionId, threadIds: result.threadIds,
    candidateThreadIds: result.candidateThreadIds };
}

function progressSummary(value: readonly unknown[]): unknown[] {
  return value.map((entry) => typeof entry === 'object' && entry !== null
    ? Object.fromEntries(Object.entries(entry).filter(([key]) => ['stage', 'status', 'count', 'reason'].includes(key))) : entry);
}

function getPage(h: ReturnType<typeof statisticsHarness>) {
  return { document: h.document as unknown as Document, pathname: h.window.location.pathname,
    targetId: 'target-1', conversationId: 'owner' };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('Bridge応答待ちにmainとturnが差し替わっても現在DOMの同じassistant回答から照合する', async () => {
  const h = statisticsHarness('/c/owner');
  h.document.root.append(turn(notice.turnKey, '質問', `ID ${THREAD_A}`, notice.assistantMessageId));
  const candidates = deferred<unknown>();
  const matching = matchCompletedAnswerAfterBridgeCandidates(() => candidates.promise, () => getPage(h),
    'target-1', 'owner', notice);

  const replacementMain = new FakeElement('main');
  replacementMain.append(turn(notice.turnKey, '質問', `ID ${THREAD_A}`, notice.assistantMessageId));
  replacementMain.setOwnerDocument(h.document);
  h.document.root = replacementMain;
  candidates.resolve(candidateResponse());

  assert.deepEqual(readySummary(await matching), { status: 'ready', connectionId: 'connection-A', threadIds: [THREAD_A],
    candidateThreadIds: [THREAD_A, THREAD_B] });
});

test('Bridge応答待ちに非ID部分の本文が変わっても現在本文に完全一致IDがあれば照合する', async () => {
  const h = statisticsHarness('/c/owner');
  const currentTurn = turn(notice.turnKey, '質問', `初期回答 ${THREAD_A}`, notice.assistantMessageId);
  h.document.root.append(currentTurn);
  const candidates = deferred<unknown>();
  const matching = matchCompletedAnswerAfterBridgeCandidates(() => candidates.promise, () => getPage(h),
    'target-1', 'owner', notice);

  currentTurn.querySelectorAll('[data-dil-message-id]')[0]!.text = `更新後の回答内容。対象ID: ${THREAD_A}`;
  candidates.resolve(candidateResponse());

  assert.deepEqual(readySummary(await matching), { status: 'ready', connectionId: 'connection-A', threadIds: [THREAD_A],
    candidateThreadIds: [THREAD_A, THREAD_B] });
});

test('event loop中のturn再描画・再配置と非本文UI挿入を挟んでも現在DOMから照合する', async () => {
  const h = statisticsHarness('/c/owner');
  h.document.root.append(turn(notice.turnKey, '質問', `ID ${THREAD_A}`, notice.assistantMessageId));
  const candidates = deferred<unknown>();
  const matching = matchCompletedAnswerAfterBridgeCandidates(() => candidates.promise, () => getPage(h),
    'target-1', 'owner', notice);

  await new Promise<void>((resolve) => setImmediate(() => {
    const section = new FakeElement('section');
    section.append(turn(notice.turnKey, '質問', `再描画後の回答 ${THREAD_A}`, notice.assistantMessageId));
    h.document.root.replaceChildren(section);
    h.document.root.append(new FakeElement('div', { role: 'toolbar' }, '回答の操作'));
    candidates.resolve(candidateResponse());
    resolve();
  }));

  assert.deepEqual(readySummary(await matching), { status: 'ready', connectionId: 'connection-A', threadIds: [THREAD_A],
    candidateThreadIds: [THREAD_A, THREAD_B] });
});

test('登録要求直前の再照合は最新本文からBridge候補の一致IDを選ぶ', async () => {
  const h = statisticsHarness('/c/owner');
  const currentTurn = turn(notice.turnKey, '質問', `初回の回答 ${THREAD_A}`, notice.assistantMessageId);
  h.document.root.append(currentTurn);
  const matching = await matchCompletedAnswerAfterBridgeCandidates(async () => ({
    ...candidateResponse(),
  }), () => getPage(h), 'target-1', 'owner', notice);
  assert.equal(matching.status, 'ready');
  if (matching.status !== 'ready') return;

  currentTurn.querySelectorAll('[data-dil-message-id]')[0]!.text = `最終表示の本文 ${THREAD_B}`;
  assert.deepEqual(matchCurrentCompletedAssistantMessage(getPage(h), 'target-1', 'owner', '/c/owner', notice,
    matching.candidateThreads!), { status: 'ready', threadIds: [THREAD_B], expectedTurns: [{ threadId: THREAD_B, turnId: TURN_B }] });
});

test('Bridgeのlive thread-turn組を使い、回答本文のTurn IDだけから対応threadを選ぶ', async () => {
  const h = statisticsHarness('/c/owner');
  h.document.root.append(turn(notice.turnKey, '質問', `実行中 Turn ID: ${TURN_A}`, notice.assistantMessageId));
  const progress: unknown[] = [];
  const result = await matchCompletedAnswerAfterBridgeCandidates(async () => ({
    ok: true,
    data: { connectionId: 'connection-A', generation: 1, threads: [{ threadId: THREAD_A, turnId: TURN_A }] },
  }), () => getPage(h), 'target-1', 'owner', notice, (item) => progress.push(item));

  assert.deepEqual(result, {
    status: 'ready', connectionId: 'connection-A', generation: 1, threadIds: [THREAD_A], candidateThreadIds: [THREAD_A],
    candidateThreads: [{ threadId: THREAD_A, turnId: TURN_A }],
    expectedTurns: [{ threadId: THREAD_A, turnId: TURN_A }],
  });
  assert.deepEqual(progressSummary(progress), [
    { stage: 'candidates', status: 'ok', count: 1 },
    { stage: 'match', status: 'ok', count: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(progress), new RegExp(`${THREAD_A}|${TURN_A}`));
});
