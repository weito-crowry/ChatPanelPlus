import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('manual panel refresh uses read-only readers and leaves completion observers intact', async () => {
  const [view, controller, list, watch, autoWatch, state, mute, listCoordinator] = await Promise.all([
    read('../src/content/PanelView.tsx'),
    read('../src/content/usePanelController.ts'),
    read('../src/content/CodexBridgeList.tsx'),
    read('../src/content/CodexBridgeWatchPanel.tsx'),
    read('../src/content/CodexBridgeAutoWatchControl.tsx'),
    read('../src/content/useConversationPanelState.ts'),
    read('../src/content/useConversationAudioMute.ts'),
    read('../src/content/codexbridge-watch-list-coordinator.ts'),
  ]);
  assert.match(view, /aria-label="表示情報を更新"[\s\S]*?onClick=\{onRefreshPanel\}/);
  assert.doesNotMatch(view, /disabled=\{refreshSnapshot\.status === 'refreshing'\}/);
  assert.match(controller, /onRefreshPanel: \(\) => \{ void refreshCoordinator\.refresh\(\); \}/);
  const bridgeReader = list.slice(list.indexOf('async function refreshTargets'), list.indexOf("useEffect(() => refreshCoordinator.register('bridge'"));
  assert.match(bridgeReader, /CODEX_BRIDGE_MCP_GET_TARGETS/);
  assert.match(bridgeReader, /loadThreads\(false, false[\s\S]*?priority: 'manual'/);
  assert.match(bridgeReader, /loadRunningSummary\(nextTargetId[\s\S]*?'manual'/);
  assert.doesNotMatch(bridgeReader, /CODEX_BRIDGE_WATCH_START|CODEX_BRIDGE_WATCH_STOP|AUTO_WATCH_SET|claimOwner/);
  const watchReaderStart = watch.indexOf("refreshCoordinator.register('watch-list'");
  const watchReaderEnd = watch.indexOf('  }), [refreshCoordinator]);', watchReaderStart);
  const watchReader = watch.slice(watchReaderStart, watchReaderEnd);
  assert.match(watchReader, /context\.mode === 'manual' \? 'manual' : 'retry'/);
  assert.doesNotMatch(watchReader, /CODEX_BRIDGE_WATCH_ACK_EVENTS|CODEX_BRIDGE_WATCH_CLEAR_EVENTS|CODEX_BRIDGE_WATCH_START/);
  assert.match(autoWatch, /refreshCoordinator\.register\('auto-watch-status'/);
  assert.match(autoWatch, /type: CODEX_BRIDGE_AUTO_WATCH_GET/);
  assert.match(autoWatch, /if \(pendingOwnerMutation\.current\) await pendingOwnerMutation\.current/);
  assert.match(autoWatch, /revisionAtRead !== ownerMutationRevision\.current\) continue/);
  assert.match(autoWatch, /pendingOwnerMutation\.current = mutation/);
  assert.match(autoWatch, /readGeneration === statusReadGeneration\.current/);
  assert.match(autoWatch, /subscribeCodexBridgeAutoWatchCompletion\(/);
  assert.match(state, /repository\.current!\.subscribe\(nextId/);
  assert.match(state, /await pending/);
  assert.doesNotMatch(state.slice(state.indexOf('async function refreshStoredState'), state.indexOf('function updateViewState')),
    /subscribe\(|update\(/);
  assert.match(mute, /await pendingOperation\.current/);
  assert.match(mute, /client\.current!\.load\(conversationId\)/);
  assert.match(watch, /runManualWatchListFollowup\(listRequests\.current,[\s\S]*?\(\) => runListRequest\(requestConversationId, kind, reportRefresh\)/);
  assert.match(watch, /false, context\.isCurrent\)/);
  assert.match(listCoordinator, /runManualFollowup<T>\(routeId: string, routeGeneration: number, run: \(\) => Promise<T \| null>,[\s\S]*?isCurrent: \(\) => boolean/);
  assert.match(list, /manualReadSuppression\.expect\(suppressionToken/);
  assert.match(list, /manualReadSuppression\.consume\(\{ conversationId, targetId, listMode \}\)/);
  assert.match(list, /manualReadSuppression\.finish\(suppressionToken\)/);
});
