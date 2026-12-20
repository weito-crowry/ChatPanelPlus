import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const read = (path) => readFile(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

test('3 counters share summary snapshots in normal and compact bars; hover adds no Bridge request', async () => {
  const [bar, counter, controller, panel, list, watch, notificationHook] = await Promise.all([
    read('../src/content/BridgeSummaryBar.tsx'), read('../src/content/BridgeSummaryCounter.tsx'),
    read('../src/content/bridge-summary-popover-controller.ts'),
    read('../src/content/PanelView.tsx'), read('../src/content/CodexBridgeList.tsx'),
    read('../src/content/CodexBridgeWatchPanel.tsx'), read('../src/content/useConversationNotifications.ts'),
  ]);
  assert.equal([...bar.matchAll(/<BridgeSummaryCounter\b/g)].length, 3);
  assert.match(panel, /<BridgeSummaryBar compact[\s\S]*?watchSummary=\{currentBridgeSummary\}/);
  assert.match(panel, /<BridgeSummaryBar conversationId=\{routeConversationId\}[\s\S]*?watchSummary=\{currentBridgeSummary\}/);
  assert.match(panel, /notificationSnapshot=\{currentNotificationSnapshot\}/);
  assert.match(panel, /onAcknowledgeNotifications=\{\(\) => \{ void notifications\.acknowledgeSnapshot\(\); \}\}/);
  assert.match(panel, /onAcknowledgeNotifications=\{notifications\.acknowledgeSnapshot\}/);
  assert.match(list, /notificationSnapshot=\{notificationSnapshot\}/);
  assert.match(list, /onAcknowledgeNotifications=\{onAcknowledgeNotifications\}/);
  assert.match(watch, /onClearNotifications/);
  assert.match(watch, /onAcknowledgeNotifications/);
  assert.match(notificationHook, /CONVERSATION_NOTIFICATIONS_ACK/);
  assert.doesNotMatch(counter, /chrome\.runtime\.sendMessage|CODEX_BRIDGE_MCP_GET_THREADS|CODEX_BRIDGE_WATCH_LIST/);
  assert.match(controller, /HOVER_OPEN_DELAY_MS\s*=\s*200/);
  assert.match(bar, /new BridgeSummaryPopoverController/);
  assert.match(bar, /openCounter === 'running'/);
  assert.match(bar, /openCounter === 'watch'/);
  assert.match(bar, /openCounter === 'notification'/);
  assert.match(counter, /onFocus/);
  assert.match(counter, /onPointerEnter/);
  assert.match(counter, /Escape/);
  assert.match(counter, /onPointerLeave=\{onPointerLeave\}/);
  assert.doesNotMatch(counter, /openTimer|closeTimer/);
  assert.match(counter, /onClick=\{\(\) => \{ if \(!disabled\) onActivate\(\); \}\}/);
  assert.match(counter, /new ResizeObserver\(reposition\)/);
  assert.match(counter, /visibility: 'hidden'/);
  assert.match(counter, /createPortal/);
  assert.doesNotMatch(bar, /title=\{/);
});

test('通知counterは0・loading・operation中に無効、detailとcounterはowner-scoped snapshot由来', async () => {
  const [bar, watch, summary, presentation, card] = await Promise.all([
    read('../src/content/BridgeSummaryBar.tsx'), read('../src/content/CodexBridgeWatchPanel.tsx'),
    read('../src/content/codexbridge-watch-summary.ts'), read('../src/content/codexbridge-watch-presentation.ts'),
    read('../src/content/CodexBridgeNotificationCard.tsx'),
  ]);
  assert.match(bar, /notificationStatus === 'ready' && currentNotifications/);
  assert.match(bar, /currentNotifications\.unreadCount === 0/);
  assert.match(bar, /notificationOperationBusy/);
  assert.match(bar, /notificationStatus === 'error'/);
  assert.match(watch, /onAcknowledgeNotifications/);
  assert.match(watch, /notificationOperationBusy/);
  assert.match(watch, /onClearNotifications/);
  assert.match(watch, /notificationSnapshot\?\.conversationId === ownerConversationId/);
  assert.match(watch, /CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER/);
  assert.match(presentation, /groupUnacknowledgedCodexBridgeEvents/);
  assert.match(summary, /input\.listConversationId !== conversationId/);
  assert.match(card, /onAcknowledge/);
  assert.match(card, /onAcknowledge\(notificationSnapshot\)/);
  assert.match(card, /!notifications\.some\(\(notification\) => !notification\.acknowledgedAt\)/);
  assert.match(card, /onClear/);
});

test('popoverはviewport内固定配置・内部scrollを使いShadow DOMのoverflowを越える', async () => {
  const [counter, styles, view] = await Promise.all([
    read('../src/content/BridgeSummaryCounter.tsx'), read('../src/content/panel-phase6.css'),
    read('../src/content/PanelView.tsx'),
  ]);
  assert.match(counter, /calculateBridgeSummaryPopoverPlacement/);
  assert.match(counter, /getRootNode\(\)/);
  assert.match(styles, /\.phase6-counter-popover\s*\{[^}]*position:\s*fixed/s);
  assert.match(styles, /\.phase6-counter-popover-body\s*\{[^}]*overflow:\s*auto/s);
  assert.match(styles, /max-height:\s*min\(360px,\s*calc\(100dvh\s*-\s*24px\)\)/);
  assert.match(view, /foregroundEnabled=\{!currentViewState\.minimized\}/);
  assert.match(view, /hidden=\{!bridgeExpanded\}/);
});

test('共通通知件数だけがタイトル●を制御し、回答完了faviconは独立維持する', async () => {
  const [stats, indicator, panel, notificationHook] = await Promise.all([
    read('../src/content/ConversationStatistics.tsx'), read('../src/content/tab-completion-indicator.ts'),
    read('../src/content/PanelView.tsx'),
    read('../src/content/useConversationNotifications.ts'),
  ]);
  assert.match(panel, /unreadNotificationCount/);
  assert.match(stats, /setUnreadNotificationCount\(/);
  assert.match(indicator, /answerUnread/);
  assert.match(indicator, /notificationUnread/);
  assert.doesNotMatch(indicator, /answerUnread \|\| this\.notificationUnread/);
  assert.match(indicator, /onVisibilityChange[\s\S]*?clearAnswerUnreadState/);
  assert.match(indicator, /if \(this\.answerUnread\) this\.ensureAttentionIcon/);
  assert.match(notificationHook, /CONVERSATION_NOTIFICATIONS_GET/);
  assert.match(stats, /CONVERSATION_NOTIFICATIONS_REGISTER/);
});
