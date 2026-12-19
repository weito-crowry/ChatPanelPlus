import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldRetainWatchListAfterFailure } from '../src/content/codexbridge-watch-list-state.ts';

test('failed list requests retain only the last snapshot for the same verified conversation', () => {
  assert.equal(shouldRetainWatchListAfterFailure('timeout', 'conversation-a', 'conversation-a'), true);
  assert.equal(shouldRetainWatchListAfterFailure('storage-error', 'conversation-a', 'conversation-b'), false);
  assert.equal(shouldRetainWatchListAfterFailure('sender-unverified', 'conversation-a', 'conversation-a'), false);
  assert.equal(shouldRetainWatchListAfterFailure('timeout', null, 'conversation-a'), false);
});
