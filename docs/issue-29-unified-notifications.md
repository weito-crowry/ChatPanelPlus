# Issue #29: 共通通知管理

対象: GitHub [weito-crowry/ChatPanelPlus #29](https://github.com/weito-crowry/ChatPanelPlus/issues/29)、TaskHub #850、設計添付 #43 revision 1。

## 実装設計と差分

- Service Workerに会話IDでowner確認した共通通知snapshot APIを追加した。C欄、通常/最小化bar、hover内訳、タイトルは同じsnapshotの通知を参照する。
- ChatGPT回答完了は`conversationId + assistantMessageId`を通知identityとして`chrome.storage.local`へ保存する。turnKeyもsource identity情報として保持し、回答本文は保存しない。初回描画・履歴読込ではなく、既存Trackerが実際の完了遷移を確定した場合だけ登録する。
- 保存済みChatGPT通知のidentityをACK/clear後も残す。ACKは完了時刻付きで履歴を保持し、clearは表示履歴から隠す。どちらも同じidentityの再配送で未確認通知を復活させない。
- Codex通知は既存のthread monitor storageだけを正本として参照する。別の共通イベント保存を作らない。Codexは`connectionId/targetId/threadId`の一意数、ChatGPTは未確認assistant message数を合算する。
- 件数クリックは取得時点の未確認notification IDsだけをACKする。個別ACK/clearの途中で新着しても対象IDsへ加えない。clearは確認とは別操作で、表示snapshot内の履歴だけを削除する。複数batchや片側失敗は個別成功状態を返し、最新snapshotを再取得する。
- sender、会話owner、現在Documentの検証は既存のCodexBridge handlerを通す。Bridge接続状態・音声設定・mute状態はChatGPT通知の永続化条件にしない。
- タイトルの`● `は共通未確認数が正数の間だけ一つ表示し、同会話の読込エラー中は前回の確定数を保持する。focus/visibilitychangeは●を消さない。回答完了faviconの点滅とfocus時解除は既存の独立動作として維持する。
- 既存manifestの権限は変更していない。既存音声個別設定・出力先、Codex通知のowner/watch/最終回答処理、Workflow/autowatch処理は維持する。

## 通常Chrome実機受入

### ユーザー実機受入報告

状態: **ユーザー報告 10/10 PASS**。これはユーザーによる通常Chrome実機受入の報告であり、CodexはChrome上で再観測していない。

1. ChatGPT回答完了で件数が増加 — **PASS**
2. Codex通知が共通件数へ合算 — **PASS**
3. 未確認通知にタイトル`●`が表示 — **PASS**
4. 別タブへ移動して戻っても通知が保持 — **PASS**
5. 件数クリックでACK — **PASS**
6. C欄からACK — **PASS**
7. ACK後も確認済み履歴を保持 — **PASS**
8. clear操作で履歴を削除 — **PASS**
9. F5後も通知状態を保持 — **PASS**
10. 別会話の通知が混入しない — **PASS**

上記10項目に含まれない下記の詳細条件は、この報告では未確認のため**NOT_RUN**。上記PASSを細分化した未報告ケースへ拡張しない。

- foreground/backgroundそれぞれの完了、音声OFF・会話別mute、Bridge切断中の動作
- 同一Codex threadの複数turn集計、ACK/clear中の新着、部分失敗時の処理
- 同じ会話を開いた複数タブ間の一覧・hover・最小化表示同期
- worker再開、SPA遷移中の遅延応答、サイトtitle変更、clear後の同一identity再配送
- Codexの監視・自動登録・最終回答操作、音声出力先、faviconの回帰

### 受入手順と追加条件

登録済みロード先を通常Chromeで確認する。拡張再読み込み・ChatGPT F5後に、本文やmessage IDを記録へ残さない。

1. Bridge接続中にChatGPT回答をforeground tabとbackground tabでそれぞれ完了させる。各完了でC欄にChatGPT回答完了と時刻が追加され、件数とタイトル●が増えることを確認する。音声OFF・会話muteでも視覚通知が保存されることを確認する。
2. Codex通知のみ、ChatGPT通知のみ、混在を確認する。同じCodex threadの複数turnは通知履歴に表示し、未確認件数は一thread分であることを確認する。Bridge切断中にも保存済みChatGPT一覧・件数・ACK・clearが操作できることを確認する。
3. 通知counterを押して、その時点の現在会話snapshotだけがACKされることを確認する。focus切替では件数も●も変化しない。ACK後は履歴が残り、clear操作でのみ履歴が消える。
4. ACK/clearの処理中に新しいChatGPT回答またはCodex終了を発生させる。snapshot後の新着が未確認のまま残ること、別会話やwatch状態が変わらないことを確認する。可能なら一方の保存操作失敗時に部分結果・再集計・可視エラーを確認する。
5. 同じ会話を複数タブで開き、完了通知・ACK・clearを片方で発生させる。両タブの一覧・件数・hover・最小化表示・タイトル●が同期することを確認する。
6. reload、拡張worker再開、ChatGPT F5、会話SPA切替、サイトtitle更新を確認する。初期描画済み過去回答が新着にならず、旧会話の遅延応答が混入せず、clear後の同一identity再配送でも復活しないことを確認する。
7. Codex個別音声設定・複数出力・会話別mute、監視状態、Codex最終回答取得/コピー/反映とfavicon動作に回帰がないことを確認する。

上記のユーザー報告範囲外を確認した場合は、実際に観測した項目だけPASS/FAIL/NOT_RUNで追記する。
