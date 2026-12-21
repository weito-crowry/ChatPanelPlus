import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const sourcePath = fileURLToPath(new URL('../src/content/CodexBridgeWatchPanel.tsx', import.meta.url));
const watchListPath = fileURLToPath(new URL('../src/content/CodexBridgeWatchList.tsx', import.meta.url));
const cardPath = fileURLToPath(new URL('../src/content/CodexBridgeNotificationCard.tsx', import.meta.url));
const stylePath = fileURLToPath(new URL('../src/content/codexbridge-watch.css', import.meta.url));
const presentationPath = fileURLToPath(new URL('../src/content/codexbridge-watch-presentation.ts', import.meta.url));
const feedbackPath = fileURLToPath(new URL('../src/content/codexbridge-watch-start-feedback.ts', import.meta.url));
const autoWatchControlPath = fileURLToPath(new URL('../src/content/CodexBridgeAutoWatchControl.tsx', import.meta.url));
const autoWatchDiagnosticsPath = fileURLToPath(new URL('../src/content/codexbridge-auto-watch-diagnostics.ts', import.meta.url));
const panelBodyPath = fileURLToPath(new URL('../src/content/CodexBridgeWatchPanelBody.tsx', import.meta.url));
const notificationHookPath = fileURLToPath(new URL('../src/content/useConversationNotifications.ts', import.meta.url));
const listStatusPath = fileURLToPath(new URL('../src/content/codexbridge-watch-list-status.tsx', import.meta.url));
const answerActionsPath = fileURLToPath(new URL('../src/content/codexbridge-watch-answer-actions.ts', import.meta.url));

test('watch UI selects terminal events and fetches only after an explicit click', async () => {
  const [source, body, card] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(panelBodyPath, 'utf8'), readFile(cardPath, 'utf8')]);
  assert.match(card, /C 通知・最終回答/);
  assert.match(card, /最終回答を取得/);
  assert.match(card, /onClick=\{onFetchAnswer\}/);
  assert.match(body, /onFetchAnswer=\{actions\.fetchAnswer\}/);
  assert.match(source, /type: CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER,[\s\S]*?eventId: event\.eventId/);
  assert.match(source, /event\.connectionId !== currentConnectionId/);
  assert.match(source, /answerGeneration\.current/);
});

test('C欄は共通snapshotのChatGPT・Codex通知を1つの一覧に表示し、同じCodex event選択・ACKを保つ', async () => {
  const [body, card] = await Promise.all([readFile(panelBodyPath, 'utf8'), readFile(cardPath, 'utf8')]);
  assert.match(body, /notificationSnapshot=\{model\.notificationSnapshot\}/);
  assert.doesNotMatch(body, /events=\{notificationEvents\}|notifications=\{/);
  assert.match(card, /notificationSnapshot\?\.conversationId === conversationId/);
  assert.match(card, /snapshot\?\.notifications \?\? \[\]/);
  assert.match(card, /aria-label="会話通知一覧"/);
  assert.match(card, /notifications\.map\(\(notification\)/);
  assert.match(card, /selectCodexNotificationEvent\(notification, onSelectEvent\)/);
  assert.match(card, /onAcknowledge\(snapshot\)/);
});

test('自動監視の技術情報は直近照合の理由・件数・時刻だけを表示し保存しない', async () => {
  const [source, diagnostics] = await Promise.all([
    readFile(autoWatchControlPath, 'utf8'), readFile(autoWatchDiagnosticsPath, 'utf8'),
  ]);
  assert.match(source, /直近の回答完了時照合/);
  assert.match(source, /phase6-technical-details/);
  assert.match(source, /subscribeCodexBridgeAutoWatchCompletionCheck/);
  assert.match(diagnostics, /count: number \| null/);
  assert.match(source, /registeredCount|registration\.count/);
  assert.match(source, /diagnosticScope\.current\.targetId !== targetId \|\| diagnosticScope\.current\.conversationId !== conversationId/);
  assert.match(source, /diagnostic\?\.scope === diagnosticScope\.current\.version/);
  assert.doesNotMatch(source, /chrome\.storage\.local\.set/);
  assert.match(source, /refreshCoordinator\.register\('auto-watch-status'/);
  assert.match(source, /refreshCoordinator\.report\('auto-watch-status', lastRefreshOutcome\.current\)/);
  assert.doesNotMatch(source, /setTimeout\(\(\) => \{ void refreshWithRetry\(\); \}/);
  assert.doesNotMatch(source, /console\.(?:log|debug)\([^\n]*(?:turnKey|assistantMessageId|threadIds|text)/);
});

test('copy and insertion are independent user actions and the answer is rendered as text', async () => {
  const [source, card, actions] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(cardPath, 'utf8'), readFile(answerActionsPath, 'utf8')]);
  assert.match(card, /onClick=\{\(\) => \{ void onCopyAnswer\(selectedEvent, displayedAnswer\.text\); \}\}/);
  assert.match(card, /onClick=\{\(\) => onInsertAnswer\(selectedEvent, displayedAnswer\.text\)\}/);
  assert.match(actions, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(actions, /await navigator\.clipboard\.writeText\(text\);\s*if \(!options\.isCurrent\(event\)\) return/);
  assert.match(actions, /insertAtCaret\(text, environment, snapshot\)/);
  assert.match(card, /<pre className="codex-bridge-answer-text">\{displayedAnswer\.text\}<\/pre>/);
  assert.doesNotMatch(card, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(source, /CODEX_BRIDGE_WATCH_READ_FINAL_ANSWER[\s\S]{0,300}CODEX_BRIDGE_MCP_GET_STATUS/);
});

test('answer retrieval leaves the composer draft untouched and never sends automatically', async () => {
  const [source, card, actions] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(cardPath, 'utf8'), readFile(answerActionsPath, 'utf8')]);
  const retrieval = source.slice(source.indexOf('async function fetchSelectedAnswer'), source.indexOf('async function clearVisibleEvents'));
  assert.doesNotMatch(retrieval, /insertAtCaret|clearComposer|requestSubmit|\.submit\(/);
  assert.doesNotMatch(card, /type="submit"/);
  assert.match(card, /onClick=\{\(\) => onInsertAnswer\(selectedEvent, displayedAnswer\.text\)\}/);
  assert.match(actions, /insertAtCaret\(text, environment, snapshot\)/);
});

test('conversation owner is required for watch data, final-answer actions, and ACK; raw shared storage is never rendered', async () => {
  const source = await readFile(sourcePath, 'utf8');
  assert.match(source, /conversationIdFromPath\(window\.location\.pathname\) !== requestConversationId/);
  assert.match(source, /conversationIdFromPath\(window\.location\.pathname\) !== event\.ownerConversationId/);
  assert.match(source, /notificationSnapshot\?\.conversationId === ownerConversationId/);
  assert.match(source, /onAcknowledgeNotifications/);
  assert.match(source, /filterOwnedWatchData\(data, ownerConversationId\)/);
  assert.match(source, /useCodexBridgeWatchSummary\(/);
  assert.doesNotMatch(source, /acceptStoredItems|setEvents\(.*newValue/);
});

test('通知クリアは確認後、現在会話の共通snapshotだけを削除して監視を残す', async () => {
  const [source, card] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(cardPath, 'utf8')]);
  assert.match(card, /通知をクリア/);
  assert.match(card, /onClick=\{onClear\}/);
  assert.match(source, /監視登録は残ります/);
  assert.match(source, /notificationSnapshot\?\.conversationId === ownerConversationId/);
  assert.match(source, /window\.confirm\(`現在の会話に属する通知/);
  assert.match(source, /onClearNotifications\(snapshot\)/);
  assert.match(card, /notificationStatus !== 'ready' \|\| notificationOperationBusy \|\| busyKey !== ''/);
  assert.match(card, /!notifications\.some\(\(notification\) => !notification\.acknowledgedAt\)/);
  assert.match(source, /clearInFlight\.current/);
  assert.match(source, /setEventOperationMessage\(`現在の会話の通知/);
});

test('C欄ACKはクリック時の共通snapshotを渡し、bounded batchで別会話・新着を除外する', async () => {
  const [source, card, hook, body] = await Promise.all([
    readFile(sourcePath, 'utf8'), readFile(cardPath, 'utf8'), readFile(notificationHookPath, 'utf8'),
    readFile(panelBodyPath, 'utf8'),
  ]);
  assert.match(source, /notificationSnapshot\?\.conversationId === ownerConversationId/);
  assert.match(source, /conversationIdFromPath\(window\.location\.pathname\) !== ownerConversationId/);
  assert.match(body, /onAcknowledge=\{actions\.acknowledge\}/);
  assert.match(card, /onAcknowledge\(snapshot\)/);
  const acknowledgeButtonStart = card.indexOf('onClick={() => { if (snapshot && onAcknowledge)');
  assert.notEqual(acknowledgeButtonStart, -1);
  const acknowledgeButton = card.slice(acknowledgeButtonStart, card.indexOf('</button>', acknowledgeButtonStart));
  assert.doesNotMatch(acknowledgeButton, /listAvailable/);
  assert.match(hook, /acknowledgeSnapshot: useCallback\(\(snapshot\?: UnifiedConversationNotificationSnapshot\) => applySnapshotOperation\('ack', snapshot\)/);
  assert.match(hook, /snapshot\.notifications\.filter\(\(item\) => !item\.acknowledgedAt\)/);
  assert.match(hook, /chatGPTNotificationIds\.slice\(batch \* 128/);
  assert.match(hook, /codexEventIds\.slice\(batch \* 128/);
  assert.match(hook, /refreshCoordinator\.current!\.request\(conversationId, async \(isLatest\)/);
  assert.match(hook, /setState\(\(current\) => beginConversationNotificationRefresh\(current, conversationId\)\)/);
  assert.match(hook, /refreshCoordinator\.current!\.invalidate\(conversationId\)/);
  assert.ok(hook.indexOf('requestId.current += 1;', hook.indexOf('const applySnapshotOperation'))
    < hook.indexOf('type: operation === \'ack\' ? CONVERSATION_NOTIFICATIONS_ACK'));
  assert.match(hook, /await refresh\(\);\s*if \(!complete/);
});

test('watch and event selection are conversation-owned persisted props and only owner items can select', async () => {
  const source = await readFile(sourcePath, 'utf8');
  assert.match(source, /bridgeWatchSelection: ConversationPanelWatchSelection \| null/);
  assert.match(source, /bridgeEventSelection: string \| null/);
  assert.match(source, /item\.ownerConversationId !== ownerConversationId/);
  assert.match(source, /event\.ownerConversationId === conversationId/);
  assert.match(source, /onSelectBridgeWatch/);
  assert.match(source, /onSelectBridgeEvent/);
});

test('B distinguishes a held terminal status and exposes transition and execution reasons', async () => {
  const source = await readFile(watchListPath, 'utf8');
  assert.match(source, /watchTurnStateLabel\(item, sameConnection\)/);
  assert.match(source, /terminalHoldReasonLabel\(item\.terminalHoldReason\)/);
  assert.match(source, /状態遷移: \{item\.turnChange\}/);
  assert.match(source, /reason: \{item\.currentExecutionReason \?\? '不明'\}/);
});

test('別会話のwatch再登録成功を通知し、過去eventは元ownerのまま扱う', async () => {
  const [source, start] = await Promise.all([readFile(sourcePath, 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-row-start.ts', import.meta.url)), 'utf8')]);
  assert.match(start, /response\.data\.transferred === true/);
  assert.match(start, /監視登録をこの会話へ移管しました。過去の通知は元の会話に残ります。/);
  assert.match(source, /ownerConversationId !== ownerConversationId/);
  assert.doesNotMatch(source, /別会話の登録元で監視中です/);
});

test('Aの各thread行から正しいidentityで監視を開始し、Bは状態と解除を表示する', async () => {
  const [list, watch, body, filter, start] = await Promise.all([readFile(fileURLToPath(new URL('../src/content/CodexBridgeList.tsx', import.meta.url)), 'utf8'),
    readFile(sourcePath, 'utf8'), readFile(panelBodyPath, 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/CodexBridgeProjectFolderFilter.tsx', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-row-start.ts', import.meta.url)), 'utf8')]);
  assert.match(list, /renderThreadList=\{renderThreadList\}/);
  assert.match(list, /CODEX_BRIDGE_MCP_GET_THREADS/);
  assert.match(list, /setWatchFeedbackResetToken\(\(current\) => current \+ 1\)/);
  assert.match(list, /watchFeedbackResetToken=\{watchFeedbackResetToken\}/);
  assert.match(watch, /startCodexBridgeWatchRow\(/);
  assert.match(start, /type: CODEX_BRIDGE_WATCH_START, targetId: thread\.targetId,[\s\S]*?threadId: thread\.id, conversationId, connectionId/);
  assert.match(start, /input\.feedback\.isCurrent\(ticket, input\.getCurrentIdentity\(\)\)/);
  assert.match(watch, /watchStartInFlight = useRef/);
  assert.match(start, /input\.inFlight\.current/);
  assert.match(filter, /codexBridgeWatchRowState\(/);
  assert.match(filter, /onClick=\{\(\) => watch\.start\(thread\)\}/);
  assert.match(filter, /登録中…/);
  assert.match(filter, /監視済み/);
  assert.doesNotMatch(body, /選択threadの監視を開始/);
  assert.match(body, /選択threadの監視を解除/);
});

test('接続・owner・thread identityの変更で旧エラーを整理し、開始不可理由と取得失敗を明示する', async () => {
  const [source, body, presentation, listStatus, start] = await Promise.all([
    readFile(sourcePath, 'utf8'), readFile(panelBodyPath, 'utf8'), readFile(presentationPath, 'utf8'), readFile(listStatusPath, 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-row-start.ts', import.meta.url)), 'utf8'),
  ]);
  assert.match(source, /watchStartFeedback\.current\.invalidate\(\);\s*setWatchStartError\(''\);\s*setWatchMessage\(''\);\s*\}, \[conversationId, target\?\.id, currentConnectionId\]\)/);
  assert.match(source, /setWatchStartError\(''\);\s*setWatchMessage\(''\);\s*\}, \[watchFeedbackResetToken\]\)/);
  assert.match(source, /refreshList\(kind: WatchListRequestKind = 'storage', clearStartError = false,[\s\S]*?reportRefresh = true,[\s\S]*?isCurrent: \(\) => boolean/);
  assert.match(source, /if \(clearStartError\) setWatchStartError\(''\)/);
  assert.match(source, /refreshList\('manual', true\)/);
  assert.match(start, /input\.feedback\.recordFailure\(ticket, input\.getCurrentIdentity\(\)\)/);
  assert.match(await readFile(feedbackPath, 'utf8'), /if \(reason === 'invalid-request'\) return/);
  assert.match(start, /input\.feedback\.isCurrent\(ticket, input\.getCurrentIdentity\(\)\)/);
  const foregroundRefresh = source.slice(source.indexOf('const refreshForeground'), source.indexOf('const timer'));
  assert.doesNotMatch(foregroundRefresh, /setWatchStartError/);
  assert.match(body, /model\.watchStartError && <p className="codex-bridge-error" role="alert">/);
  assert.doesNotMatch(body, /model\.startDisabledReason|model\.startReasonId/);
  assert.match(presentation, /監視一覧を確認できません/);
  assert.match(presentation, /Bridge接続IDが未取得です/);
  assert.match(presentation, /会話IDを確認できません/);
  assert.match(body, /<CodexBridgeWatchListStatus failure=\{model\.listFailure\}/);
  assert.match(listStatus, /watchListFailureLabel\(failure\)/);
  assert.match(listStatus, /onClick=\{onRetry\}>再試行/);
  assert.match(listStatus, /保存済み一覧を表示中/);
  assert.match(listStatus, /一覧と通知件数は未取得です/);
});

test('B監視一覧は要求を調停・timeoutし、未取得/失敗を空一覧として表示しない', async () => {
  const [source, body, coordinator, response, request, retry, start] = await Promise.all([
    readFile(sourcePath, 'utf8'),
    readFile(panelBodyPath, 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-list-coordinator.ts', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-response.ts', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-list-request.ts', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/useCodexBridgeWatchListRetry.ts', import.meta.url)), 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/codexbridge-watch-row-start.ts', import.meta.url)), 'utf8'),
  ]);
  assert.match(source, /new WatchListRequestCoordinator\(\)/);
  assert.match(source, /refreshList\('initial'\)/);
  assert.match(source, /refreshList\('foreground'\)/);
  assert.match(source, /refreshList\('storage'\)/);
  assert.match(source, /requestCodexBridgeWatchList\(token\.kind/);
  assert.match(source, /coordinator\.finish\(token, succeeded, failureReason\)/);
  assert.match(source, /routeGenerationRef\.current !== token\.routeGeneration/);
  assert.match(request, /kind === 'foreground' \|\| kind === 'manual'/);
  assert.match(request, /sendWatchListRequestWithTimeout/);
  assert.match(retry, /scheduleWatchListRetry/);
  assert.match(retry, /window\.setInterval\(update, 1_000\)/);
  assert.match(start, /!conversationId \|\| !connectionId[\s\S]*?input\.listConversationId !== conversationId \|\| input\.listLoading \|\| input\.listFailed/);
  assert.match(body, /model\.currentItems\.length === 0 && model\.listIsCurrent && !model\.listLoading && !model\.listFailure/);
  assert.match(body, /model\.listIsCurrent && !model\.listFailure \? `\$\{model\.currentItems\.length\}件` : '—'/);
  assert.match(source, /listFailureConversationId/);
  assert.match(source, /shouldRetainWatchListAfterFailure\(reason, listConversationId, ownerConversationId\)/);
  assert.match(source, /setCurrentConnectionId\(null\); setListFailure\(reason\)/);
  assert.match(source, /listAvailable = Boolean\(listIsCurrent && !listLoading && !listFailure && currentConnectionId\)/);
  assert.match(source, /listSnapshotAt/);
  assert.match(coordinator, /CODEX_BRIDGE_WATCH_LIST_TIMEOUT_MS = 25_000/);
  assert.match(coordinator, /this\.nextRetryAt !== null/);
  assert.match(coordinator, /this\.retryAttempt \+= 1/);
  assert.match(coordinator, /this\.active/);
  assert.match(response, /'sender-unverified' \| 'invalid-request' \| 'context-invalidated'[\s\S]*?'runtime-unavailable' \| 'permission-required'/);
  assert.match(source, /refreshCoordinator\.register\('watch-list'/);
  assert.match(source, /context\.mode === 'manual' \? 'manual' : 'retry'/);
  assert.match(source, /useCodexBridgeWatchListRetry\([\s\S]*?false\)/);
});

test('retained or connection-mismatched data cannot launch stale operations', async () => {
  const [source, watchList, card, answers] = await Promise.all([
    readFile(sourcePath, 'utf8'), readFile(watchListPath, 'utf8'), readFile(cardPath, 'utf8'), readFile(answerActionsPath, 'utf8'),
  ]);
  assert.match(source, /if \(!listAvailable \|\| item\.connectionId !== currentConnectionId\) return/);
  assert.match(watchList, /disabled=\{!actionsAvailable \|\| !sameConnection\}/);
  assert.match(card, /disabled=\{notificationStatus !== 'ready' \|\| busyKey !== '' \|\| notifications\.length === 0\}/);
  assert.match(card, /会話通知snapshotを取得できませんでした/);
  assert.match(card, /disabled=\{!listAvailable \|\| answerBusy/);
  assert.match(card, /disabled=\{!listAvailable\}/);
  assert.match(answers, /if \(!options\.isCurrent\(event\)\) return/);
  assert.match(source, /event\.connectionId === currentConnectionId/);
});

test('retrieved body completeness is labeled and Markdown whitespace remains visible', async () => {
  const [card, styles, presentation] = await Promise.all([
    readFile(cardPath, 'utf8'), readFile(stylePath, 'utf8'), readFile(presentationPath, 'utf8'),
  ]);
  assert.match(presentation, /完全性は未確認です/);
  assert.match(card, /displayedAnswer\.completeness === 'unconfirmed'/);
  assert.match(card, /Bridge応答には切詰め情報がない/);
  assert.match(styles, /\.codex-bridge-answer-text[^{]*\{[^}]*white-space:\s*pre-wrap/s);
});

test('C欄はタイトル・日時・確認状態を縦に並べ、確認操作と自動反映説明を狭幅でも分ける', async () => {
  const [card, styles, phaseStyles] = await Promise.all([
    readFile(cardPath, 'utf8'), readFile(stylePath, 'utf8'),
    readFile(fileURLToPath(new URL('../src/content/panel-phase6.css', import.meta.url)), 'utf8'),
  ]);
  assert.match(card, /className="codex-bridge-notification-actions"/);
  assert.match(card, /className="codex-bridge-notification-content"/);
  assert.match(styles, /\.codex-bridge-notification-content\s*\{[^}]*display:\s*grid/s);
  assert.match(phaseStyles, /\.codex-bridge-auto-reflect-control label\s*\{[^}]*gap:\s*8px/s);
  assert.match(phaseStyles, /\.codex-bridge-auto-reflect-control > small\s*\{[^}]*margin-left:\s*22px/s);
  assert.match(phaseStyles, /\.codex-bridge-notification-actions\s*\{[^}]*flex-wrap:\s*wrap/s);
});
