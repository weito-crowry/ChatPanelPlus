import assert from 'node:assert/strict';
import test from 'node:test';
import { ManualReadSuppression, type AutomaticReadIdentity } from '../src/content/codexbridge-manual-read-suppression.ts';

const identity: AutomaticReadIdentity = { conversationId: 'conversation-A', targetId: 'target-A', listMode: 'running' };

test('manual refresh完了前後に同じstateの自動effectは一度だけ抑制する', () => {
  const suppression = new ManualReadSuppression();
  const token = suppression.begin();
  suppression.expect(token, identity);
  suppression.finish(token);

  assert.equal(suppression.consume(identity), true);
  assert.equal(suppression.consume({ ...identity, listMode: 'normal' }), false);
});

test('同一stateの自動effectが無かった場合も次のlistMode変更は抑制しない', () => {
  const suppression = new ManualReadSuppression();
  const token = suppression.begin();
  suppression.expect(token, identity);
  suppression.finish(token);

  assert.equal(suppression.consume({ ...identity, listMode: 'normal' }), false);
  assert.equal(suppression.consume(identity), false);
});

test('manual refreshが完了した後のroute切替は新会話の自動取得を止めない', () => {
  const suppression = new ManualReadSuppression();
  const token = suppression.begin();
  suppression.expect(token, identity);
  suppression.finish(token);

  assert.equal(suppression.consume({ ...identity, conversationId: 'conversation-B' }), false);
  assert.equal(suppression.consume(identity), false);
});

test('manualが誘発した同一identityの接続state effectだけを一度抑制する', () => {
  const suppression = new ManualReadSuppression();
  const token = suppression.begin();
  suppression.expect(token, identity);

  assert.equal(suppression.consume(identity), true);
  suppression.finish(token);
  assert.equal(suppression.consume(identity), false);
});
