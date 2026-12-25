# カクヨム → Google ドキュメント保存パイプライン

Google Apps Script (GAS) 製。カクヨムと小説家になろうの小説を全話取得し、整形済みの Google ドキュメントとして保存する。続き取得・一括更新・索引スプレッドシート生成・Web UI まで含む。会話・報告・コミットメッセージは日本語。

## 作業の型(最初に読む)

1. **相談か実装かを見分ける**。分析・提案・意見を求められている段階では実装しない。コードのロジックを変えるときは事前承認が要る(ドキュメント・テスト・承認済み方針内の軽微な修正は不要)。
2. 着手前に `git fetch origin main`。ブランチは `main` 直コミット。
3. 編集後は `/verify`(`npm test`)。新しい挙動には `tests/` に回帰テストを足す。
4. 締めは `/release`(コミット → push → `deploy.yml` → 結果確認 → 日本語で報告)。
5. 迷ったら「戻してはいけない設計判断」を先に読む。過去に OOM・画面停止・二重問い合わせで失敗した経路が書いてある。

会話が長くなって要約されても、正のデータはこのファイルとコードとテストにある。要約内の記憶より、ファイルを読み直す方を信じる。

## ファイル構成

`kaku_scraping/src/` が GAS プロジェクト(KAKU_SCRAPING)の実体で、clasp で同期している。GAS は同一プロジェクト内の全ファイルを 1 つのグローバルスコープで実行するため、ファイル間の import/export は無い。

- `Kakuyomu_to_docs.js` … 本体。取得・整形パイプライン、続き取得、キュー、索引シート。カクヨム固有の目次・本文抽出と、サイト判別(`extractWorkId` / `isNarouWorkId_` / `canonicalWorkUrl_`)もここ
- `Narou.js` … 小説家になろう固有の部品だけ(目次の取得 `loadNarouCatalog_`、本文の抽出 `extractNarouEpisodeText_`)。パイプライン本体からは `loadWorkCatalog_` / `extractEpisodeText_` が作品ID の形で振り分ける
- `WebApp.js` … Web アプリのサーバー側。`doGet` と、クライアントから `google.script.run` で呼ばれる `web*` 関数群
- `index.html` … Web UI 本体(単一ファイル。CSS/JS 込み)。`.claspignore` が `!*.html` を許可しているので同期対象
- `appsscript.json` … マニフェスト(Docs API 有効化・OAuth スコープ・`webapp` 設定)
- `Reformat_existing_docs.js` … 独立ツール。既存ドキュメントに現在の書式だけを再適用する。`TARGET_DOC_IDS` は使うたびに書き、使い終わったら空に戻す。`convertLegacyEpisodeHeadings()`(下見は `previewLegacyEpisodeHeadings()`)は、話が HEADING_3 の旧形式部分と新形式の追記部分が混在するドキュメントで、旧形式の話見出しを HEADING_4 に揃える(最初の H4 より前の H3 が対象。境目の章見出しは [NNN] の行数で見分け、数が合わなければ何もしない)。`findTocStartForDoc()` は 1 件目のドキュメントの先頭に残っている話が目次の何番目かをログに出す(公開日時順で保存した作品を、Web UI の「取得」で開始話数を指定して目次順に取り直すとき用。目次順の取得では開始話数=目次上の位置で、`[NNN]` とは一致しない)。どちらも `test_legacy_headings.js`

`.claude/settings.json` … Claude Code のプロジェクト設定。**日本語ガード**(Stop hook と、「次の一手」の箱を止める PreToolUse hook。`.claude/hooks/japanese-guard.py`。出典 minorun365/claude-code-japanese-guard を改変せず同梱、Apache-2.0。ライセンスと NOTICE は同じフォルダ)を登録している。応答が英語主体だとターンの終わりに日本語での書き直しを差し戻す(1 ターン 1 回まで)。`python3` で動く。`.claude/` は GAS に同期されない。

`kaku_scraping/tools/` は `rootDir`(`src`)の外なので GAS には同期されない。ブラウザ側で使う補助スクリプト置き場。

- `extract_antenna_list.js` … カクヨムの閲覧履歴・未読あり一覧、または小説家になろうのブックマーク一覧のページでブラウザのコンソールに貼り付けて実行し、作品一覧(URL・タイトル・未読話数・全話数・なろうはしおり)を JSON で抽出する(選択登録で使う)。Web UI の「候補から選んで登録」カードにあるブックマークレット(`index.html` の `extractSeedCandidates_()`)と**関数本体が同一**(`test_seed_extract_narou.js` が一致を検査する)。ロジックを変えたら両方直す

## 用語

- **記録** … Script Properties の `RESUME_<workId>`。作品ごとの永続状態(正のデータ)。索引シートはここから生成される表示物
- **run** … 1 回の取得実行(FETCHING→BUILD→完了)。状態は `PHASE` と `RUN_STATE_KEYS` のプロパティ群
- **一括続き取得** … 全記録をキューに積んで 1 作品ずつ続き取得すること
- **選択登録** … カクヨムの閲覧履歴・未読あり一覧、または小説家になろうのブックマーク一覧から選んだ作品をまとめて一覧に追加すること(後述)
- **話数** … 作品の総話数(記録の `total`)。**次話** … 読み残しの最前線の話番号(Web UI の列。後述)
- **フェーズ機械** … Script Property `PHASE`(FETCHING / BUILD / BATCH_NEXT / DONE)で進行段階を表し、`continuesFetch()` が現在の `PHASE` に応じた処理へ振り分ける仕組み。ユーザーとの会話では「状態機械」ではなくこの語を使う
- **蹴り(kick)** … Web UI が開始直後に `webKick()` を呼び、トリガーの発火を待たずに 1 枠目を走らせること(後述)
- **削除済みリスト** … Script Properties の `REMOVED_<workId>`。一覧から削除した(=取得を停止した)作品。再取得・再登録の前に確認を出すために使う(後述)

## 実行環境と制約(最重要)

- **無料 Gmail アカウント**の GAS。実行時間上限 6 分。`TIMEOUT_THRESHOLD_MS`(5 分)で自主中断し、時間駆動トリガー(`ensureTriggerAfter`、既定 `RETRIGGER_DELAY_MS`=30 秒。**発火には最大 1 分前後の揺れ**)で再開する多段実行方式。時間が残っていれば同一実行枠でフェーズを直結する。
- **メモリ制約が最大の敵**。1 ドキュメント最大 90 万字・数万段落。以下は全て OOM で失敗済みの経路。**絶対に戻さない**:
  - `DocumentApp.openById()` で巨大ドキュメントを開いて段落走査(約 1.7 万段落で OOM)
  - `Docs.Documents.get` で本文テキストを含む取得(`elements(textRun(content))` を fields に含めると OOM)
  - Drive テキストエクスポート全文と段落を突き合わせる方式(エクスポートは非空段落の後に空行を足すため行数と段落数が 1:1.5 でズレ、対応付け不能)
- 安全な読み出しは**構造のみ・テキストを含まない軽量取得**だけ: `Docs.Documents.get(id, {fields:'body.content(endIndex)'})`(`getDocEndCursor`)、および段落位置+見出し種別のみ(`Reformat_existing_docs.js`)。OOM の原因は「要素ごとの JS オブジェクト生成が数万個」であり、**単一の文字列**として受け取る Drive エクスポート(次話判定)は別物。
- 書き込みは**読み返さない挿入方式(BUILD)**: 挿入と整形(見出し/太字/フォント/行間/余白)を同一 `batchUpdate` で適用。インデックスは「挿入位置 + 文字オフセット」の加算のみ(■ は挿入前に除去。削除リクエストは出さない)。
- Docs API のインデックスは **UTF-16 コード単位**(JS の `.length` と一致)。cursor 加算はこれが前提。
- **ユーザーは読了した内容をドキュメント先頭側から削除して上書き保存する運用**。保存済み cursor は信用せず、追記位置・再開位置は**毎回 `getDocEndCursor` で実ファイルの終端を読み直す**。この前提を崩さない。
- Apps Script の `replaceText` は RE2 のため `\uXXXX` 表記が使えない。■ 除去は文字位置ベース。通常の JS 正規表現は問題ない。
- `DriveApp.getFilesByName` / `searchFiles` はドライブ全体検索で遅い。**必ずフォルダ限定**(`findFileInFolder` / `getTargetFolder().searchFiles`)。フォルダは `getTargetFolder()`(キャッシュ済み)を使い、`DriveApp.getFolderById(getTargetFolderId())` を直接呼ばない。
- 保存先は**スクリプトファイル自身の親フォルダ**(`getTargetFolderId()`)。索引・バッファ・成果物・索引スプレッドシートはすべてここ(Drive 上のみの実行時生成物。リポジトリには無い)。
- **`FETCH_PARALLEL`(3)と `FETCH_SLEEP_MS`(500ms)は相手サーバーへの礼儀として決めた値。速度目的で上げない**(パイプラインの所要時間を支配しているのはここだが、意図的に据え置く)。

## アーキテクチャ

フェーズ機械 `FETCHING → BUILD → (BATCH_NEXT →) DONE`。ディスパッチャは `continuesFetch()`(LockService で多重実行防止)。

- **FETCHING**(`runFetchPhase`): 目次から全話 URL を集め、`UrlFetchApp.fetchAll` で `FETCH_PARALLEL` 件ずつ取得。`EPISODES_PER_BUFFER`(50)話ごとにバッファ `__kakuyomu_buf_<workId>_NNNN.txt` へ書き出す。タイトル行は `■ <話タイトル> [通し番号]`(最低 3 桁ゼロ詰め、4 桁以上は自動拡張。`ep.no` に絶対話数)。
- **BUILD**(`runBuildPhase`): バッファごとに `parseBufferForBuild` で ■ 除去・空行除去・字下げ正規化したクリーンテキストと見出し位置を作り、`insertCleanIntoDoc` が 1 回の `batchUpdate` で挿入+整形。`parsed.clean` は先頭・末尾に改行を持たないので、**同一ドキュメント内でバッファをまたぐ時は `needSep`(Script Property `BUILD_NEED_SEP`、タイムアウト再開をまたいで永続)で区切りの `\n` を 1 つ補う**(無いと前バッファ末尾と次の見出しが同一段落に連結する)。`MAX_DOC_CHARS`(90 万)超過で新規分冊(`HEADER_GUARD_CHARS` でヘッダのみ分冊の無限ループを防止)。最後にフッター(取得記録)を挿入。再開時は必ず実終端を読み直す。
- **続き取得**(`prepareContinuation`): 記録の `lastEpisodeId` を現目次と照合して差分だけ取得(無ければ話数フォールバック)。既存末尾ドキュメントへ追記。追記境界に `\n\n` を先に挿入する。**目次順の作品(下記)は別経路**(`prepareTocContinuation_`)。
- **目次順の取得**(カクヨムの新規作品。記録の `order:'toc'`): 作者が推敲で話を入れ替えたり途中に挿入したりしても、手直し無しで取りこぼし・重複が起きないようにする仕組み(2026-10)。**取得順・通し番号を目次(`tableOfContentsV2`)の順にする**(`loadWorkCatalog_` が 1 ページ目の目次から各話に `toc`(位置)を付け、`orderEpisodesByToc_` で並べる。目次に無い話は後ろに公開日時順)。**作品ごとに取得済みの話 ID の一覧を保存先フォルダの `__kakuyomu_seen_<workId>.json` に持つ**(ドキュメントに書いた順の配列。話数が多いと Script Properties に入れるには大きいため。`loadSeenIds_` / `saveSeenIds_`。バッファの掃除 `cleanupBufferFiles` の対象外)。続き取得は**目次にあって一覧に無い話をすべて**取る: 入れ替えられただけの話は取り直さず、**途中に挿入された話はドキュメント末尾に追記**する(追記しかできないため。番号は目次上の位置。フッターの「今回追記」は `CONT_RANGES` で `2、6` のように飛び飛びに出す)。章の見出しは、一覧の末尾(=ドキュメント末尾)の話の章を「続いている章」として判定する。一覧は `prepareFetch`(開始話数より前を読み飛ばしとして入れる)・`seedResumeRecordAt_`(先頭 `readCount` 話)で作り、`finishRun` が今回の話を足す。**一覧が無い・記録の `seenCount` より少ない(書き込み失敗)ときは、`lastEpisodeId` までを取得済みとみなして補う**(重複させないことを優先。その場合だけ挿入の取りこぼしがありうる)。**対象はこの仕組みを入れた後に初回取得・選択登録・既存ドキュメントの指定なしの「一覧に追加」をしたカクヨムの作品だけ**(`orderModeForNewWork_`)。印の無い記録(保存済みの作品、なろう、既存ドキュメントを紐付けた登録、索引シートから復元した記録)は従来どおり公開日時順・`lastEpisodeId` 起点。なろうは話 ID が位置そのもので固定 ID が無いため対象外(ユーザー判断。問題が出ていない)。保存済みのドキュメントには一切手を加えない。
- **一括続き取得**(`startContinuationAll` / `webStartContinuationAll`): 全記録をキューに積み 1 作品ずつ完走→次へ。新着なしはスキップ。記録が 1 件も無ければ索引シートから復元(`rebuildRecordsFromSheet`)してから回す。**開始側は `startBatch_` でキュー・`BATCH_TOTAL`・`PHASE_BATCH_NEXT` を立てて即座に返すだけ**で、新着確認(目次取得)はしない。確認〜取得は `continuesFetch` の `BATCH_NEXT` 分岐が `batchStartNext(props, startTime)` で行う。返り値は 3 値: `BATCH_STARTED`(新着ありの作品で run 状態をセット済み→そのまま `runFetchPhase`)/ `BATCH_EXHAUSTED`(キューを使い切った→`finishBatch_` して DONE)/ `BATCH_DEFERRED`(確認の途中で `TIMEOUT_THRESHOLD_MS` 超過。トリガー張り直し済みで `PHASE` は `BATCH_NEXT` のまま。次の実行枠で続きから確認)。キューは 1 作品取り出すごとに保存するので、中断してもやり直しにならない。`finishBatch_` は結果 1 行(`一括続き取得 完了（HH:MM）: 確認 N 作品・新着あり M 作品（計 L 話）`。選択登録ぶんがあれば`・登録 K 作品`、問題があれば`・問題あり N 作品`を足す)を `BATCH_RESULT` に残し、`BATCH_KEYS`(`BATCH_RESULT` 以外の `BATCH_*`)を消す。
- **毎日の自動更新**(2026-11): 毎朝 `DAILY_UPDATE_HOUR`:`DAILY_UPDATE_MINUTE`(08:42 JST)に一括続き取得(`startContinuationAll`。取得中なら順番待ちに積むだけ)を始める。**GAS の毎日トリガーは指定した分の ±15 分の幅で発火する**ため 2 段構え: ① 毎日トリガー `dailyUpdateWake` を実行時刻より前(8 時台・`nearMinute(DAILY_WAKE_MINUTE=15)`=8:00〜8:30 頃・`inTimezone('Asia/Tokyo')`)に置き、② 起きたら `scheduleDailyRun_` が実行時刻までの残りで一回きりのトリガー `dailyUpdateRun` を `after()` で張る(揺れ 1 分前後。既に過ぎていればその場で実行)。JST の日付は UTC+9 の計算で求める(スクリプトのタイムゾーン設定に頼らない)。**関数名が `continuesFetch` と別なので、取得処理の `deleteTrigger` / `ensureTriggerAfter`(`continuesFetch` だけを消す)では消えない**。この前提を崩さない(`deleteTrigger` を全トリガー削除にしない)。ON/OFF は Web UI「設定・その他」(`webToggleDailyUpdate`)または GAS エディタの `enableDailyUpdate` / `disableDailyUpdate`(二重に張らないよう先に消してから張る。OFF は張りかけの一回きりのトリガーも消すが、進行中の取得は止めない)。**ON にするまで何も動かない**。表示用に `DAILY_UPDATE`(`'1'`=ON)と `DAILY_LAST_RUN`(前回の開始時刻)を持つ(`webGetState` の `daily`)。`test_daily_update.js` で検証している。
- **止まったままにしない仕組み**(2026-12): 取得は「次のトリガーが続きを実行する」ことで進むので、例外や 6 分の打ち切りで次を張れずに終わると `PHASE` が実行中のまま永久に止まり、以後の自動更新も順番待ちに積むだけになっていた。① `continuesFetch` の最初に**保険のトリガー**(`RUN_WATCHDOG_MS`=7 分後)を張る(正常に終われば次の予約に置き換わるか完了時に消える)、② 例外は `recoverFromRunError_` が捕まえて 1 分・5 分・15 分後(`RUN_RETRY_DELAYS_MS`)に再試行、③ 同じ場所(`runSignature_`)で `RUN_MAX_ATTEMPTS`(4)回失敗したら `abandonRun_` がその作品を諦めて次へ。回数は `RUN_GUARD` に**開始時に**数える(打ち切りで終わった回も入る)。④ 最後の備えとして、順番待ちに積む操作(毎日の自動更新を含む)が、`RUN_BEAT`(最後に動き出した時刻)から `RUN_STALL_MS`(30 分)以上たっていればトリガーを張り直す(`reviveIfStalled_`。発火済みの一回きりトリガーは一覧に残ることがあるので、トリガーの有無では判断しない)。`ensureTriggerAfter` は新しいものを張ってから古いものを消す。
- **二重追記・取りこぼしの防止**(BUILD、2026-12): ① 再開時に実終端が保存 cursor より「次のバッファ(またはフッター)とちょうど同じ長さ」だけ後ろなら、書き込みは済んで進捗の保存だけできていないとみなして読み飛ばす。② 進捗の保存(`persistBuild`)→ バッファの削除、の順。バッファが見つからない・保存できないのは異常なので**飛ばさず例外にしてやり直す**。③ BUILD の途中で諦めるときは `savePartialBuild_` が書けたバッファまでを記録する(記録しないと次の続き取得で二重に追記される)。1 つも書けていなければ、その run で作った空のドキュメントをゴミ箱へ。
- **本文を取れない話**(2026-12): 以前は「（本文取得失敗）」と書いて取得済みにしていたので、二度と取り直されなかった。いまはその場で 2 回再試行(`EPISODE_RETRY_WAITS_MS`)し、駄目なら**その手前で区切って**書き込み・記録する(`truncatedRunProps_`。最初の話からなら何も書かず `finishBlockedRun_`)。次の続き取得はその話から始まる。記録の `failed`(`{id, days, date}`)で日数を数え、**別々の日に `EPISODE_FAIL_MAX_DAYS`(3)回取れなければ**失敗の表記を入れて先へ進む(以降がずっと届かなくなるのを避ける。同じ日に何度試しても 1 日)。目次順の続き取得では到達話数を前回より手前に戻さない。ページは読めたが文章の無い話(挿絵だけ等)は `EPISODE_EMPTY_TEXT`(「（本文なし）」)で、失敗とは区別する。
- **問題の知らせ方**(2026-12): 目次を確認できなかった作品を「新着なし」と混同しない。`prepareContinuation` 等は失敗の理由を `_prepareIssue` に残し(返り値は従来どおり true/false)、一括処理では `addBatchIssue_` が `BATCH_REPORT` に件数を数え、`finishBatch_` が結果の 1 行(`・問題あり N 作品`)に載せる。**一括・自動更新の結果に作品名は出さない**(作品数と合計話数だけ。ユーザー指定。どの作品かは一覧の印と実行ログで見る)。記録には `issue`(`{text, since}`)の印を付け(`setRecordIssue_`。話数・最終更新には触らない)、次に確認できたら自動で外れる。Web UI は一覧の作品名の下に出す。単発の取得での問題は `BATCH_RESULT` に 1 行残す(`reportRunIssue_`)。**毎日の自動更新の結果**(新着の作品数・合計話数・問題のあった作品数)は `DAILY_REPORT` に残し、画面上部に出す(`renderDailyReport`。手動の一括では上書きしない。次の自動更新が実行中で結果がまだ無い間は「実行中」とだけ出す)。空欄のまま先へ進んだ話(`RUN_SKIPPED`)も、次の確認まで一覧の印にする。目次の取得は一時的な失敗なら 1 回だけ取り直す(`fetchTocHtml_`)。以上は `test_recovery.js` / `test_daily_report_ui.js` で検証している。
- **選択登録**(`webSeedSelected`): カクヨムの閲覧履歴・未読あり一覧(`kaku_scraping/tools/extract_antenna_list.js` をブラウザのコンソールで実行して抽出)から選んだ作品をまとめて一覧に追加する。**一括続き取得と全く同じキュー(`BATCH_QUEUE`/`PHASE_BATCH_NEXT`/`batchStartNext`)を、要素の `mode:'seed'` で使い回す**(新しい状態機械を作らない)。`batchStartNext` は `mode:'seed'` のエントリを見つけると `seedResumeRecordAt_(url, [], readCount)` で目次だけ取得して記録を保存し(本文取得はしない)、run 状態はセットせず次のキュー項目へ進む(`fetch`/`cont` と違い `BATCH_STARTED` を返さない)。`readCount`(そこまでは取得済みとして記録する話数。カクヨム側の「全話数 − 未読話数」)を渡すと既読分を続き取得の対象から外せる。索引シートの更新は 1 件ごとではなく `finishBatch_` で 1 回だけ行う。`startBatch_` の第 3 引数 `kind`(`'cont'`(既定) / `'seed'`)は `BATCH_KIND` に入り、Web UI の進捗文言だけに使う。
- **自動キューイング**: run は単一スロットで同時実行不可。`startFetch` / `startContinuation` / `startContinuationAll` / `webSeedSelected` は実行中なら**エラーにせず `enqueueWork_` または `pushBatchQueue_` でキュー末尾に積む**(`BATCH_MODE='1'` を立て、`BATCH_TOTAL` も積んだ件数だけ増やす)。完了時は `finishRun` のバッチ分岐が次を取り出す。キュー要素は `{url, mode:'fetch'|'cont'|'seed', startEpisode?, endEpisode?, readCount?}`。旧形式(workId 文字列)も `normalizeQueueEntry_` が続き取得として受理する。`prepareFetch` / `prepareContinuation` は run 状態をセットして true を返すだけで、起動(`continuesFetch` かトリガー)は呼び出し側が行う。
- **完了処理**(`finishRun`): バッファ掃除 → 記録保存 → サイズキャッシュ無効化 → 索引シート再生成 → run 状態クリア → バッチなら次へ(残り 60 秒以上なら同一枠で `batchStartNext` を直結、足りなければトリガーに回す。直結の結果が `BATCH_DEFERRED` ならそのまま return、`BATCH_EXHAUSTED` なら `finishBatch_` して DONE)。`clearRunState` は `PHASE` を消さない(下記の再発防止を参照)が、それでもバッチを続ける場合は `batchStartNext` を呼ぶ前に必ず `PHASE_BATCH_NEXT` を明示的に立てる(表示上の phase 文言を正しくするため)。
- **索引シート**(`updateIndexSpreadsheet`): 全記録から毎回再生成。列は「短縮作品名 / 作品タイトル / 話数 / ファイル数 / 最終更新 / 元URL / ファイル1..N」。短縮作品名は表示専用で、復元(`parseIndexSheetRow_`)には使わない。**列を増減させたら必ず `parseIndexSheetRow_` の列番号も直す**。並び順は `compareWorksForDisplay_`(索引・Web UI 共通。最終更新降順 → タイトル → 作品ID。`updatedAt` は分単位なので同値が普通に起き、タイブレークが無いと行が入れ替わる)。ID は `INDEX_SHEET_ID`、タブ名は `INDEX_SHEET_TAB_NAME`。索引シートは**記録の復旧手段**(`rebuildRecordsFromSheet` / `syncResumeRecordsFromSheet`)でもあるので廃止しない。
- **削除済みリスト**(`REMOVED_<workId>`): 一覧から削除した作品を覚えておき、再取得・再登録の前に確認を出す(既読の作品を取り直さないため)。値は `{title,url,total,docIds,removedAt}`(`total` は削除時点の取得済み話数)。**`RESUME_` と `REMOVED_` に同じ作品が同時に載ることはない**: 削除(`clearResumeRecord`、および `syncResumeRecordsFromSheet` でシートから行が消えた作品)で `markRemoved_` → `RESUME_` を消す、の順に移し、**`saveResumeRecord` が保存のたびに `REMOVED_` を消す**(再登録・再取得の完了で自動的に外れる。取得中はまだ残る)。確認は Web の入口だけ: `webStartFetch`(初回取得のみ。続き取得は一覧にある作品が対象なので不要)・`webSeedResumeRecord`・`webSeedSelected` が、削除済みの作品を含むと処理を始める前に `{ok:false, needConfirm:true, message}`(`removedConfirm_`)を返す。**順番待ちに積む前に確認する**(積んだ後では聞けない)。クライアントの `call()` が `confirm(message)` し、OK なら同じ関数を**引数の末尾に `confirmed=true` を足して**呼び直す(そのため確認を返す `web*` には省略可能な引数も全部渡す)。GAS エディタからの `startFetch` / `seedResumeRecord` はログに警告(`logRemovedWarning_`)を出すだけで続行する。手動で外すのは `webForgetRemoved`。過去の削除ぶんは遡って記録しない(この機能を入れた時点から空で始める)。索引スプレッドシートの「削除済み」タブ(`REMOVED_SHEET_TAB_NAME`、`writeRemovedSheet_`)は `updateIndexSpreadsheet` が毎回作り直す表示専用で、復元には使わない。書き込みに失敗しても索引本体の更新は済ませる(try/catch)。
- **サイト対応(カクヨム / 小説家になろう)**: パイプライン(FETCHING / BUILD / 続き取得 / キュー / 索引 / 次話 / 削除済み)はサイト共通で、サイトごとに違うのは**作品ID・目次・本文抽出の 3 点だけ**。作品ID の形で判別する(カクヨムは数字、なろうは Nコード `n\d+[a-z]+` を小文字に揃えたもの。`RESUME_<workId>` 等のキーでも衝突しない)。`loadWorkCatalog_(url, workId)` と `extractEpisodeText_(html, workId)` の先頭で `isNarouWorkId_` なら `Narou.js` に回す。なろうは記録・run 状態に残す URL を `canonicalWorkUrl_` で目次の URL(`https://ncode.syosetu.com/<ncode>/`)に揃える(話のページの URL を入力されても作品単位で扱うため。カクヨムは入力どおり)。R18(`novel18.syosetu.com`)は `extractWorkId` が認識しないので対象外。なろうの構造(2026-10 の実物で確認): 目次は `?p=N` で 1 ページ 100 話、最終ページ番号は `c-pager__item--last` のリンク、各話は `<a href="/<ncode>/<話番号>/" class="p-eplist__subtitle">`、作品タイトルは `<h1 class="p-novel__title">`。本文は `js-novel-text p-novel__text`(前書き `--preface`・後書き `--afterword`)で、**前書き・後書きは `NAROU_PART_SEPARATOR` の区切り線を挟んで本文の前後に置く**。ルビは `<rp>` 付きなので既存の `stripHtmlTags` で「漢字（かな）」になる。短編(目次が無く本文が作品ページにある)は ID `'short'` の 1 話として扱う。目次の途中のページが取れなければ `null`(部分的な一覧で続き取得の起点を誤らないため)。話の ID は話番号なので、作者が途中の話を削除すると `lastEpisodeId` の照合がずれうる(記録の話数フォールバックに任せる既知の割り切り)。取得間隔はカクヨムと同じ `FETCH_PARALLEL` / `FETCH_SLEEP_MS`、目次のページ送りは両サイト共通の `TOC_PAGE_SLEEP_MS`(800ms)。失敗が出るようなら**なろうだけ**間隔を空ける方針(ユーザー合意済み)。「候補から選んで登録」もなろうのブックマーク一覧に対応済み(下の Web UI の項)。
- **章タイトルの表示**(カクヨム・なろう共通): 目次から各話の所属する章を読み、章が変わる最初の話の直前に章の見出し(HEADING_3)を 1 行入れる。話の見出しは HEADING_4。**読み取り**: カクヨムは Work の `tableOfContentsV2`(章ごとのグループ。`chapter` は章に属さない話のグループで null、`episodeUnions` が話の並び。`extractKakuyomuChapters_`)を話 ID で引く。なろうは目次の `<div class="p-eplist__chapter-title">` が章の最初の話の直前に置かれ次の章タイトルまで続く(`extractNarouEpisodes_`)。**なろうの目次は複数ページで、章がページをまたぐと次のページ先頭に章タイトルが出ない**ので `loadNarouCatalog_` が前ページ末尾の章を引き継ぐ。目次の各話は `chapter`(所属する章名。無ければ `''`)を持つ。**見出しを出す条件**(`buildRunEpisodes_`): 直前に現れた章と違う章に属する話。**章なし(`chapter` が空)の話は見出しを出さず、章の続きも途切れさせない**(保存済みのカクヨムの作品は取得を公開日時順にしており目次順とずれることがある。実作品では先頭の章なしの 1 話が公開日時順で 12 番目になっていた。ずれても同じ章の見出しが二重に出ない。新規の作品は目次順)。**話の順序・通し番号は変えない**(変えると保存済みの `[NNN]` とずれる)。run 状態(`EPISODES`)には、見出しを出す話にだけ `ch` を持たせる(全話に持たせない)。初回取得(`fresh`)は最初の話が属する章の見出しを出し、**続き取得は直前までの話から現在の章を割り出す**(章の途中からなら繰り返さない。記録に章の項目は足さない)。**同名でも省略しない**(なろうの「プロローグ」は章と話の見出しが続けて出る)。バッファには章を `□ 章名`、話を `■ 話名 [NNN]` の行で書き、`parseBufferForBuild` が `□`→level 3 / `■`→level 4 に振り分け、`insertCleanIntoDoc` が `HEADING_<level>` を当てる(定数 `CHAPTER_HEADING_LEVEL` / `EPISODE_HEADING_LEVEL`)。**本文の行頭が `□` `■` だと見出しに誤認する**(`■` は以前からの制約。`□` を加えても同程度)。次話判定は行末の `[NNN]` だけを見るので、章の行・見出しレベルの影響を受けない。既知の割り切り: ① 保存済みドキュメントには遡らない(続き取得で追記する分から章が入る。章の途中から追記した場合、その章の見出しは古い部分に無い)、② カクヨムの章の階層(level)は見ない(2 段の章がある作品では内側の章名だけが出る。1 段のみ確認)、③ 分冊で新しいドキュメントに移ったとき、章の途中なら見出しは繰り返さない、④ Web UI の一覧には章を出さない。
- **ファイル名短縮**(`shortenTitleForFileName_`): `createBuildDoc` が Drive の**ファイル名にのみ**使う。本文見出し・記録・索引・フッターは常に正タイトル。ルールベース: ①「本題 〜サブタイトル〜」を除去(`〜` U+301C と `～` U+FF5E は別コードポイント。両対応)、②`【】［］（）` の注記を除去、③ `SHORT_FILENAME_MAX_LEN`(30)超なら読点区切り、無ければ機械的トリミング+「…」。既知の制約(不自然な切れ方・一意性低下)は許容済み。ON/OFF は Script Property `SHORT_FILENAME`(既定 ON)。

## Web UI(唯一の操作インターフェース)

操作パネル(スプレッドシート版)は廃止済み。`doGet` が `index.html` を返し、クライアントは `google.script.run` で `WebApp.js` の `web*` 関数を呼ぶ。**取得ロジック本体には手を入れず**、既存部品の組み合わせで実装する。

- **即応起動**: `webStart*`(`webSeedSelected` 含む)は run 状態をセットして `ensureTriggerAfter(WEB_KICKOFF_DELAY_MS)` で短い遅延のトリガーを張り、即座に返す。一括続き取得・選択登録も同じで、**新着確認・目次取得をリクエスト内で行わない**(戻してはいけない設計判断を参照)。ただし GAS の `after()` トリガーは指定値に関わらず発火まで 1 分前後かかるので、**1 枠目はクライアントが蹴る**: `webStart*` が実際に開始したとき(キューに積んだだけのときは付けない)は `kick: true` を返し、`call()` の成功ハンドラが**ボタンを無効化しない別リクエスト**で `webKick()`(中身は `continuesFetch()`)を呼ぶ。トリガーは保険としてそのまま張る。両方動いても `LockService` が排他し、後から来た方は読み飛ばすか次のフェーズを拾う。蹴りの失敗はログに出すだけ(トリガーが引き継ぐ)。
- **状態行の文言**(`render`): 待機中 / `PHASE=BATCH_NEXT` の間は `running.batchKind` で分岐(`新着を確認中… k / N 作品` / `作品を登録中… k / N 作品`)/ `実行中: 作品名（PHASE） d / t 話（k / N 作品目）`(一括続き取得の中の 1 作品。単発取得では末尾の括弧が付かない。選択登録は `runFetchPhase` に遷移しないのでこの表示にはならない)。`lastBatchResult`(`BATCH_RESULT`)は**開いている間に値が変わったときだけ**ログ欄に 1 行出す(`seenBatchResult`。開いた時点の値は前回の結果なので出さない)。
- **候補から選んで登録**(「候補から選んで登録」カード): 抽出はブックマークレット(`javascript:` リンク)で行う。`index.html` の `extractSeedCandidates_()` はカクヨムの閲覧履歴・未読あり一覧、または小説家になろうのブックマーク一覧のページで動く抽出ロジックそのもので(`location.hostname` が `syosetu.com` ならなろう、それ以外はカクヨムの処理)、この画面自身では呼ばない(呼んでも対象要素が無く「0 件」の警告が出るだけで無害)。ソースを `toString()` で取り出すので**外側の変数・関数を参照しない**(補助関数は中に入れ子で置く)。**なろう**: ブックマークの 1 件(`li.p-up-bookmark-item`)から、URL(タイトルのリンクの Nコード → 目次の URL)・全文タイトル(一覧の表示は「…」で切れるので登録解除ボタンの `data-title`)・全話数(`全Nエピソード`。短編は 1)・しおり(`p-icon--siori` の後の `ep.N`)・未読(`p-up-bookmark-item__unread-num`。`未読はありません` は 0)を、HTML 文字列への正規表現で読む(いま開いているページと、読み込んだ残りのページを同じ関数で処理するため)。ブックマークは 1 ページ 30〜50 件なので、**ページ送りの「最後のページ」のリンクから総ページ数を読み、いま開いている以外のページを `fetch`(同じサイト・ログイン状態のまま・1 秒間隔)で読み込んで重複を除いて結合する**(URL はそのリンクを開いている一覧の URL で解決して `p` だけ差し替える。カテゴリ・更新チェック中の一覧でも同じ)。読み込めなかったページがあっても取れたぶんは出し、ページ番号を添える。**新しいタブは非同期の読み込みより前(クリック直後)に開く**(後で開くとポップアップとしてブロックされる)。なろうの処理は Promise を返すので、`buildSeedBookmarklet_()` は **`void (...)()` で包む**(javascript: URL の評価結果が undefined 以外だと、ブラウザがその文字列でページを置き換えるため)。`buildSeedBookmarklet_()` が `extractSeedCandidates_.toString()` から `javascript:` リンクを組み立て、ページ読み込み時に `#seedBookmarklet` の `href` と `#seedBookmarkletUrl`(手動でブックマークを作る人が貼り付ける用のテキストエリア)へセットする(手書きで文字列をエスケープしない。`Function.prototype.toString()` が正確なソースを返すことに依存)。ユーザーはこのリンクをブックマークバーへドラッグし、カクヨムのページで押すと**新しいタブが開き、全選択済みの `<textarea>` に JSON(`{url,title,unread,total}[]`)が入った状態**になる(`window.open('', '_blank')` + `document.createElement('textarea')`。`window.prompt` は使わない。長い文字列だと環境によって表示・コピーの途中で切れることがあり、貼り付け先で `JSON.parse` に失敗する不具合があったため。ポップアップがブロックされた場合のみ `window.prompt` にフォールバックする)。**この画面でリンクをクリックしても `javascript:` は実行されない**(GAS の Web アプリは iframe の中で動くため)。クリックを握りつぶすと「押しても何も起きない」状態になって故障と区別が付かないので、`runBookmarkletHere()` が同じ関数をその場で呼んで結果(通常は「0 件」の警告)を見せ、`return false` で遷移だけ止める。抽出関数は全体が try/catch で包まれ、例外時も 0 件時も必ず `alert` を出す(`javascript:` URI の実行エラーは画面のどこにも出ないため)。同じロジックを `kaku_scraping/tools/extract_antenna_list.js` にも重複して置いている(コンソールに直接貼り付けたい場合用。**ロジックを変えたら両方直す**)。出力 JSON をテキストエリアに貼り付けて「読み込み」を押すと、`doParseSeed` が `seedCandidates`(workId → 候補)を**丸ごと置き換える**(積み上げ・マージはしない。画面に出るのは常に直近に読み込んだJSONの内容だけ)。貼り付け欄を空にして「読み込み」を押す、または空配列 `[]` を貼り付けると、置き換え先が0件になるので結果的に候補一覧が空になる(ログの文言だけ「クリアしました」/「取り込める候補がありませんでした」で分けている。複数ページぶんまとめたいときは、貼り付ける側でJSONを結合してから1回で貼り付ける)。**置き換えのたびにチェック状態・開始話数の手動指定もリセットされる**(workId をまたいだ保持はしない)。一覧では未読・全話数・登録済みかどうかに加えて**開始話数**(そこから続き取得を始める話数)の入力欄を表示する。初期値は自動計算(`seedAutoStartEpisode_`。なろうは**しおりを挟んだ話**(読みかけの話を含めて取り直す。しおりが無ければ空欄)、カクヨムは全話数 − 未読話数 + 1。未読・全話数が不明なら空欄)だが、**そのまま数値を書き換えて任意の話数を指定できる**(`c.startEpisode` に保持。空欄に戻すと自動計算に戻る)。チェックした行だけ「選択した作品を登録」で `webSeedSelected([{url, readCount}])` に渡す。**選択登録は目次を読んで記録を保存するだけで、本文もドキュメントも作らない**(`docIds:[]` のまま保存される)。実際にドキュメントを作るには、登録後に一覧タブで対象作品の「続き取得」(または「一括続き取得」)を別途実行する必要がある。続き取得側は `docIds` が空でも正しく新規ドキュメントを作成する(`resolveBuildTarget_` が「追記できる既存ドキュメントが無い→新規作成」に倒れる。`test_seed_selected.js` の「登録後は続き取得の対象になる」セクションで実地確認済み)。渡す `readCount`(`seedEffectiveReadCount_` が算出。開始話数の手動指定があればそれを優先し、無ければ自動計算値、どちらも無ければ省略してサーバー側で「全話取得済み」扱いにする)。候補の照合キー(`extractWorkIdFromUrl_`)はサーバーの `extractWorkId` と同じ規則(カクヨムは数字、なろうは Nコードを小文字に揃える)で、サーバーへ渡す URL は `seedWorkUrl_` で作品ページ(なろうは目次)の形に揃える。カクヨム・なろうから渡ってくる `title` 等の外部由来テキストも `textContent` で描画する(他の一覧と同じ XSS 対策)。
- **デプロイ**: `deploy.yml` は `clasp push` のみでデプロイ版数を更新しない。**テストデプロイの `/dev` URL は常に最新コード**で動くので、この運用では `/dev` を使う。`/exec` を使うには `clasp deploy` の追加が要る。マニフェストの `webapp` 設定と `HtmlService` は追加スコープ不要(再認可不要)。
- **XSS**: 作品タイトル等の外部由来テキストは必ず `textContent` で描画する。`innerHTML` に流し込まない。
- **一覧の列幅(Firefox 対策)**: 「ドキュメント」列の分冊リンクは `white-space: nowrap` なので、**リンクの間に必ず空白(テキストノード)を挟む**(`renderTable`)。隙間なく並べると Firefox はリンクの境目でも折り返さず、分冊の多い作品(5 冊など)のリンク全体が 1 行の塊になって列の最小幅が広がり、「作品」列が 1〜2 文字幅に潰れた(Chrome は境目で折り返すので気づきにくい。2026-11)。あわせてサイト表示 `.site-tag` は途中で折り返さず、広い画面(641px 以上)では作品名の列 `td.title-cell` に下限幅を付ける(スマホ幅では付けない。横にはみ出すため)。**スマホ幅(640px 以下)ではドキュメント列と最終更新列を隠す(`.hide-sp`)代わりに、作品名の下に同じ分冊リンクを出す**(`.docs-sp.show-sp`。広い画面では隠す。リンクの組み立ては `appendDocLinks` で列と共用。iOS で開くとドキュメントへのリンクが見えなかった。2026-11)。`test_docs_link_wrap.js` で検証している。
- **先頭へ／末尾へ の固定ボタン**(右下の `.scroll-nav`、`scrollToEdge`): GAS の Web アプリは iframe の中で動くため、マウスジェスチャ拡張が外枠をスクロールしようとして効かない環境があった(Home / End キーは効く=ページ自体は正常。2026-10)。その代替として iframe 内の `window` を `scrollTo` する。**`<button>` にしない**(`setBusy()` が処理中に全 `<button>` を無効化するため、`<a role="button">` で作る)。`onclick` は `return scrollToEdge(..)` で `false` を返し、`href="#"` のジャンプを止める。`test_scroll_buttons.js` で検証している。
- **ポーリングは取得操作を実行している間だけ**(`scheduleNextRefresh`): `webGetState` の応答で `running.active` が true の間だけ `POLL_MS`(7 秒)後の次回を予約する自走方式。**待機中は次回を予約せず完全に止まる**。再開のきっかけはボタン操作(`call()` 成功時の `refresh()`)・「今すぐ更新」・ページ再読み込み。失敗時は状態不明なので `POLL_MS` 後に 1 回再試行。Web UI の外(GAS エディタ)から開始した run には、リロードかボタン操作まで気づかない(許容済み)。
- **バックグラウンドタブ対策**(`visibilitychange`): ブラウザは非表示タブのタイマーを間引くため、実行中に離席すると完了に気づけないまま止まる。**タブが隠れた瞬間に `running.active` だった場合だけ**、再表示時に `refresh()` を 1 回実行して追いつく。待機中のタブ切り替えでは何も起きない(無条件に `refresh()` すると、離席中に完了した作品の次話・サイズ問い合わせがタブを見せるたびにまとめて走る)。
- **並び替え・絞り込みはクライアント側だけで完結**(`renderTable` / `compareWorks`)。設定は `view` に保持し自動更新で失われない。同値時はタイトル・作品IDでタイブレーク。`total` は文字列で来るので `Number()` してから比較する。「未読のみ表示」(`#unreadOnly`)は**画面を開いた時点で ON**(`checked`。2026-11 から既定。`autocomplete="off"` で Firefox の再読み込み時のフォーム状態復元に負けないようにしている)。`readingEp[workId] === 'latest'` の作品を除外するだけで、判定中(未取得)の作品は除外しない(読み込み直後は全件が出て、次話の判定が届くにつれて「最新」の作品が消えていく)。
- **「一覧」「候補から選んで登録」「削除済み」はタブ切り替え**: 候補一覧が画面下部にあって参照しづらかったため、カード(`#tabPanel-works` / `#tabPanel-seed` / `#tabPanel-removed`。`TAB_NAMES`)をタブ化した。`activeTab`(クライアント側変数)を `setActiveTab(tab)` で切り替え、`renderTabs()` が `.tab-btn` の `active` クラス付け替えと対象パネルの `hidden` を同期する。**`render()` からは触らない**(自動更新のたびに選択タブへ戻ると使いにくいため、ポーリングと無関係に保持する)。タブ見出しの件数(`#tabWorksCount` / `#tabSeedCount` / `#tabRemovedCount`)は `renderTable()` / `renderSeedList()` / `renderRemovedList()` がそれぞれ自分の描画のついでに更新する。削除済みタブは `webGetState` の `removed` を描画するだけ(サーバーは呼ばない)。候補一覧では削除済みの作品の状態欄に「削除済み(日付・N 話まで取得済み)」と出し、`doSelectUnreadSeed` では選ばない(手動でチェックすれば登録時に確認が出る)。状態行・ログ・「取得」「設定・その他」カードはタブの外(常時表示)。

### ドキュメントサイズ表示(参考値)

- `webGetDocSizes(docIds)` は `webGetState` とは別経路。クライアントは `docSizes`(docId→バイト数)を持ち、`hasOwnProperty` で「未取得」と「0 バイト判明」を区別する。**サイズ 0 は削除済み・アクセス不可**の意味で、その docId のリンクは出さない。分冊番号は `docIds` 配列の位置で採番するので、途中の分冊が消えても番号はズレない。
- サーバーは `CacheService`(`DOC_SIZE_CACHE_SEC`=1 時間)に加え、**`finishRun` が該当 docId のキャッシュを `invalidateDocSizeCache_` で明示的に消す**。これが無いと取得完了直後に古い値が返る。
- 更新のトリガーは 2 つ。`maybeFetchSizes`(未取得の docId をまとめて取得。主に再読込時)と `refreshChangedWorks`(作品ごとの `updatedAt` を `knownUpdatedAt` と比較し、**変化した作品の全 docId** を取り直す)。

### 次話表示

- 定義: ユーザーは読了分を先頭から削除する運用なので、**先頭に残っている最初の `[NNN]`** が今読んでいる(または次に読む)話。見出しが 1 つも残っていなければ `'latest'`(画面上「最新」= 未読なし)。
- `webGetReadingProgress({workId: [docId,...]}, cachedOnly?)` → `{progress: {workId: 話数|'latest'}, sizes: {docId: バイト数}, pending: [workId]}`。判定できなかった作品は `progress` にキーを入れない(クライアントは未取得扱いで次回再試行)。`sizes` は保存先フォルダの一覧で分かった全冊ぶん(フォルダの外のドキュメントは判定の過程で開いたぶんだけ)。`cachedOnly` なら本文を読まず、覚えている判定だけで答えて、本文を読む必要がある作品を `pending` に入れる。
- **読み込みの高速化(2026-11)**: ① ドキュメントのサイズ・最終更新・ゴミ箱かどうかは、保存先フォルダの一覧を Drive API(`files.list`、`UrlFetchApp` + `ScriptApp.getOAuthToken()`。追加スコープ不要)で **1 回**取ってまとめて知る(`listFolderDocMeta_`。以前は 1 冊ごとに DriveApp で 4 回問い合わせていた)。一覧に無い冊(フォルダの外・一覧の取得失敗)だけ `fileMetaById_` で 1 冊ずつ見る。フォルダ ID は `CacheService`(`target_folder_id`)に覚える。② 覚えている判定は `getAll` で 1 回で読み、書き込みも `putAll`。③ 本文の先頭を読む必要がある冊は全作品ぶんを集めて `fetchDocHeadTexts_` が `UrlFetchApp.fetchAll` で `PROGRESS_FETCH_PARALLEL`(10)冊ずつ並行に読む(相手は Google ドライブなので `FETCH_PARALLEL` の取り決めとは無関係。`fetchAll` が失敗した組は 1 冊ずつ読み直す)。分冊の何冊目まで見るかは前の冊の結果で決まるので、「読む → 進める」を必要な回数繰り返す。④ クライアントは画面を開いた直後、**全作品を 1 回で `cachedOnly` で問い合わせ**(`maybeFetchProgress`)、`pending` の作品だけを `PROGRESS_CHUNK`(10)件ずつ改めて問い合わせる。⑤ 索引シートへのリンクは `webGetState` の `links` に同梱(以前の `webGetLinks` は廃止)。`test_progress2.js` / `test_ui_progress2.js` で検証している。
- 判定は `fetchDocHeadText_` / `fetchDocHeadTexts_` が Drive export エンドポイントを **HTTP Range 付き**で叩き、先頭 `PROGRESS_SCAN_CHARS`(2 万字)だけを `EPISODE_TAG_RE`(行末アンカー。本文中の `[123]` を拾わない)で探す。Range が無視され 200 が返っても先頭を切り出して使い、ログに残す。認証は既存の `writeFileContent` と同じ `ScriptApp.getOAuthToken()` + `UrlFetchApp`(追加スコープ不要)。
- キャッシュは docId ごとに 1 件(`progress_<docId>`、TTL `PROGRESS_CACHE_SEC`=6 時間)。値は `{stamp: '<最終更新ms>_<サイズ>', ep}` で、**印が一致したときだけ使い、違えば読み直す**(読み進めて先頭を削除すると最終更新が変わる)。**取得で書き込んだときは `finishRun` が `invalidateProgressCache_` で明示的に消す**。更新から `PROGRESS_FRESH_MS`(5 分)以内の判定結果はキャッシュしない(Drive 側の反映待ちで古い中身が返る窓を固定しないため)。
- **6 時間を超えて覚える保存ファイル**(2026-11): CacheService は最長 6 時間で消え、朝 09:00 頃・夜 21:00 頃に開く使い方では毎回ほぼ全冊を読み直していたため、判定結果を保存先フォルダの `__kakuyomu_progress.json`(`PROGRESS_STORE_FILE_NAME`。`{docId: [印, 話数 or '', 保存時刻ms]}`)にも残す。**時間では捨てない**(印が一致する限り正しいため。朝の自動更新で追記された作品は `finishRun` の無効化で、読み進めた冊は印の変化で、その冊だけ読み直す)。CacheService に無いときだけ 1 回の問い合わせにつき 1 回ファイルを読み、見つかった判定は CacheService に入れ直す。ファイル ID は Script Property `PROGRESS_STORE_ID`。書き込みは並行する問い合わせで上書きし合わないよう `LockService.getUserLock()`(取得処理の `getScriptLock` とは別)の中で読み直してから足し、ロックが取れなければ見送る(次に読み直すだけ)。`PROGRESS_STORE_KEEP_DAYS`(30 日)より前に保存した項目は書き込みのついでに捨てる(削除したドキュメントのぶんが溜まらないように)。`invalidateProgressCache_` はここからも消す。壊れていれば空として扱い書き直す。`test_progress2.js` で検証している。
- クライアントは作品ごとの問い合わせ通し番号 `epSeq` を持ち、**同じ作品への問い合わせが重なったら最後に出した方の応答だけを `readingEp` に反映する**(ページ読込時の「最新」が、一括取得後の再問い合わせより遅れて返って上書きするのを防ぐ)。
- 分冊は古い順に見て、削除済み・見出し無しは飛ばして次へ。全て無ければ `'latest'`。
- クライアントは `readingEp` を持つ(問い合わせ方は上の④)。
- 既知の割り切り: ① 1 話が 2 万字超だと窓の外で「最新」と誤表示、② 読みかけの話は見出しごと消えているので表示は +1 側に寄る、③ 読書によるドキュメント削除は `updatedAt` を動かさないので、**読み進めた結果の反映はページ再読込時**。

### サイズと次話の問い合わせ順序(dedup)

`render()` は `refreshChangedWorks` → `maybeFetchProgress` → `maybeFetchSizes` の順で呼ぶ。`maybeFetchSizes` は次話問い合わせが進行中(`pendingEpIds`)の作品を除外し、`fetchProgressChunk` が `sizes` を `docSizes` に反映した上で不足分だけ `webGetDocSizes` に回す(同じファイルを二重に開かない)。**ただし `refreshChangedWorks` の `fetchSizes` は dedup 対象にしない**(常に全 docId を明示的に呼ぶ)。次話判定は見出しが見つかった時点で打ち切るため、今回追記された後ろの分冊が `sizes` に含まれず、サイズが更新されない不具合が再発する(フォルダの一覧で全冊のサイズが返るようになった後も、一覧が取れなかったとき・フォルダの外の冊は同じなので維持する)。`fetchProgressChunk` は `pending` で問い合わせ直す作品を `webGetDocSizes` への不足分から除く(問い合わせ直しの応答でサイズが返るため)。

## データモデル(Script Properties)

- `RUN_STATE_KEYS` のキー … 実行中の一時状態。`clearRunState` で消える(`PHASE` は含まない。下記の再発防止を参照)。
- `PHASE` … 実行中の進行段階(`FETCHING`/`BUILD`/`BATCH_NEXT`/`DONE`)。`clearRunState` では消えない。本当に消す(=待機中に戻す)のは `resetAll` と、`continuesFetch` が `PHASE_DONE` を見て後始末するときだけ。
- `RESUME_<workId>` … 記録 `{title,url,total,lastEpisodeId,docIds,lastCursor,updatedAt}`(問題のある作品はさらに `issue` `{text,since}` と `failed` `{id,days,date}`。目次順の作品はさらに `order:'toc'` と `seenCount`(取得済み一覧の件数)。取得済み一覧の本体は保存先フォルダの `__kakuyomu_seen_<workId>.json`)。`lastCursor` は参考値で位置決定には使わない。`updatedAt` は `'yyyy-MM-dd HH:mm'`(分単位)。
- `BATCH_MODE` / `BATCH_QUEUE` … 順番待ちキュー(RUN_STATE_KEYS 外。作品完了で消えない)。
- `BATCH_KIND` … 進行中の一括処理の種別(`'cont'`=一括続き取得 / `'seed'`=選択登録)。Web UI の進捗文言の分岐にのみ使う(処理そのものは `mode` がキュー要素ごとに持つので、混在しても実害はない)。
- `BATCH_TOTAL` / `BATCH_FETCHED` / `BATCH_SEEDED` … 一括の進捗。`BATCH_TOTAL` は積んだ作品の総数(表示の分母。`webClearQueue` で取り消した分は減らす)、`BATCH_FETCHED` は新着ありで取得に入った回数、`BATCH_SEEDED` は選択登録で記録を保存できた回数。確認済み件数は保存せず `BATCH_TOTAL − キュー長` で求める(`webGetState` の `batchDone`)。`finishBatch_` / `resetAll` が消す。
- `BATCH_REPORT` / `DAILY_REPORT` … 進行中の一括の集計(新着の作品数・合計話数・問題のあった作品数。`finishBatch_` が消す)と、前回の自動更新の結果(次の自動更新まで残る)。
- `RUN_GUARD` / `RUN_FAILED` / `RUN_SKIPPED` / `RUN_BEAT` … 同じ場所での失敗回数・手前で区切った理由・空欄のまま進んだ話(以上は `RUN_STATE_KEYS`)・最後に動き出した時刻(消さない)。
- `BATCH_RESULT` … 直近の一括の結果 1 行(単発の取得で問題があったときもここ)。消さない(Web UI は開いている間に値が変わったときだけログに出す)。
- `INDEX_SHEET_ID` … 索引スプレッドシートの ID。
- `SHORT_FILENAME` … ファイル名短縮の ON/OFF(`'0'` で OFF。未設定は ON)。
- `REMOVED_<workId>` … 削除済みリスト `{title,url,total,docIds,removedAt}`(上記)。`resetAll` では消えない。
- `DAILY_UPDATE` / `DAILY_LAST_RUN` … 毎日の自動更新の ON(`'1'`)と前回の開始時刻(`'yyyy-MM-dd HH:mm'`)。表示用で、実体はトリガー(`dailyUpdateWake` / `dailyUpdateRun`)。`resetAll` では消えない。
- `PROGRESS_STORE_ID` … 次話の判定結果の保存ファイル(`__kakuyomu_progress.json`)の ID。消えても名前で探し直す。

## 書式仕様

- フォント `BIZ UDGothic`(`FONT_FAMILY`)。等幅で U+3000 を全角幅で描画できることが選定理由。`M PLUS 1 Code` は U+3000 の幅が崩れるので不採用。Docs は Google Fonts のみ。
- 行間 1.0(`LINE_SPACING_PCT`=100)、段落後余白 0.5 行(`PARA_SPACE_BELOW_LINES` × `BODY_FONT_SIZE_PT`=11pt)。
- 空段落は作らない(原文の空行は除去、段落間は単一改行)。
- 字下げ: 行頭に空白がある本文行は全角 1 字(U+3000)に正規化。空白の無い行(会話文)はそのまま。
- 見出し: 先頭段落 = HEADING_2(ドキュメント名)、**章タイトル = HEADING_3、各話タイトル = HEADING_4**(章の無い作品の話も HEADING_4。2026-10 に話を HEADING_3 から変更。**保存済みのドキュメントは書き換えない**ので、古い部分は話が HEADING_3 のまま同じドキュメントに混在しうる)。いずれも bold + weight 700(全文フォント適用で太字が消えるため明示上書きが必須)。話タイトル末尾に ` [NNN]`。

## ユーザー向け関数(GAS エディタから実行可)

`startFetch(url?, startEpisode?, endEpisode?)` / `startContinuation(url?)` / `startContinuationAll` / `seedResumeRecord(url?, existingDocIds?)`(一覧に追加) / `clearResumeRecord(url?)`(一覧から削除。ドキュメントは残る。削除済みリストに記録) / `syncResumeRecordsFromSheet`(索引シートの行を正として差分同期。既存作品の記録は触らない) / `rebuildRecordsFromSheet`(索引シートから全面復元。既存記録も上書き) / `checkResume(url?)` / `listResumeRecords` / `rebuildIndex` / `checkProgress` / `resetAll`(run 状態のみ消す) / `enableDailyUpdate` / `disableDailyUpdate`(毎日 08:42 の自動更新の ON/OFF)。URL 省略時は `KAKUYOMU_URL` にフォールバック。`START_EPISODE` / `END_EPISODE`(0=無制限)は初回取得のデバッグ用。

## 開発ワークフロー

- **相談と実装を分ける**: ユーザーが分析・提案・意見を求めている段階では実装に進まない。現状・方針・トレードオフを提示し、明示的な許可を得てから着手する。**コードのロジックに関わる変更は事前承認が必要**。ドキュメント更新と、承認済み方針の範囲内の軽微な修正は確認不要。
- **作業前に `git fetch origin main` で最新を取り込む**(`sync-from-gas.yml` が毎日 GAS 側の編集を取り込み、コミットを作ることがある)。ブランチは `main` に直接コミットする運用。
- **検証**(`/verify`): GAS はローカル実行不可。編集後は必ず `npm test`(`tests/run.js`。全 `.js` と `index.html` の `<script>` 部の `node --check` + `tests/test_*.js` の模擬実行)を通す。模擬実行は Node の `vm` に `tests/harness/gas-mock.js`(GAS API)/ `tests/harness/dom-mock.js`(DOM)でソースを読み込む方式。**新しい挙動には `tests/` に回帰テストを足す**(戻してはいけない設計判断との対応表は `.claude/skills/verify/SKILL.md`)。使い捨ての実験だけスクラッチ領域に置く。`tests/` と `.claude/` は clasp の `rootDir` 外なので GAS には同期されない。実機確認はユーザーが `/dev` を再読み込みして行う。
- **反映の手順**(`/release`): コミット → `git push -u origin main` → GitHub Actions `deploy.yml` を `workflow_dispatch` で起動(`clasp push`)→ 実行結果が success であることを確認。`kaku_scraping/src` を変えた push では必ずトリガーする(ドキュメント・テストだけなら不要)。完了後にユーザーへ「何を変えたか・どう検証したか・何を確認してほしいか」を簡潔に報告する。手順の詳細(使う MCP ツール名、失敗時の見方)は `.claude/skills/release/SKILL.md`。
- 削除した定数・関数・フェーズ名は**残存参照を grep で確認**する。コメントも実装と食い違わせない(過去に旧列構成・旧フォント名の記述が残って事故のもとになった)。
- マニフェスト(`appsscript.json`)を変えたら再認可が必要になる旨をユーザーに伝える。

## 戻してはいけない設計判断(過去の不具合の再発防止)

- OOM 経路(上記「実行環境と制約」)。Docs API で本文を読む案は形を変えても却下。
- Web UI の完了検知に `running.active` の true→false エッジ検出を使わない。バックグラウンドタブでは遷移の瞬間を取りこぼして二度と検出できない。**`updatedAt` の差分検出**(`refreshChangedWorks`)が正。
- `refreshChangedWorks` のサイズ取得を次話側の dedup に巻き込まない(上記)。
- **次話キャッシュの印をファイルサイズだけにしない**。Google ドキュメントは Docs API で書き込んだ直後、Drive 上の `getSize()` が古い値のまま残ることがあり、全話読了時に覚えた「見出し無し」が追記後も返り続けて、新着を取得したのに「最新」と表示された(2026-09)。印は最終更新+サイズ、取得完了時は `finishRun` で明示的に無効化、更新直後はキャッシュしない。`test_progress2.js` / `test_ui_progress2.js` で検証している。
- 待機中の常時ポーリングを復活させない。`visibilitychange` で無条件に `refresh()` しない。
- **`batchStartNext` を呼ぶ前に `PHASE` を空のままにしない**。この関数は目次取得(ネットワーク・新着無しの作品は読み飛ばすので長い)を伴い、その間 `PHASE` が無いと `isRunActive_` が false → Web UI が「待機中」と判断してポーリングを永久に止める。`finishRun` のバッチ分岐は呼ぶ直前に、開始側(`startContinuationAll` / `webStartContinuationAll`)は `startBatch_` の中で `PHASE_BATCH_NEXT` を立てている(2026-09 の「取得状況が画面更新されない」不具合の原因)。
- **`clearRunState` は `PHASE` を deleteProperty しない**(`RUN_STATE_KEYS` に含めない)。`clearRunState` の呼び出し側は直後にほぼ必ず新しい `PHASE` を `setProperties` で立て直すが、`PropertiesService` はキーごとに別々の API 呼び出しになるため、`PHASE` も一緒に消してしまうと削除〜再設定の間に `PHASE` が一瞬存在しない窓ができる。この窓に別の Web リクエスト(`webGetState` のポーリング)が重なると `isRunActive_` が false と誤判定され、Web UI が「待機中」と誤解してポーリングを永久に止める(一度止まると手動更新まで戻らないため、「順番待ちは残っているのに待機中のまま画面が固まる」不具合として表面化する。2026-09、選択登録の一括処理を長時間回した際に発見)。本当に `PHASE` ごと消したい箇所(`resetAll`。次に新しい `PHASE` を立てない唯一の経路)は呼び出し側で明示的に `deleteProperty('PHASE')` する。`test_active_gap.js` で `clearRunState` 後も `PHASE` が残ることを検証している。
- **`batchStartNext` の `mode:'fetch'`/`'cont'` 分岐は `prepareFetch`/`prepareContinuation` を try/catch で包む**(`'seed'` 分岐は元から包んでいた)。ネットワークエラー等でここが素の例外を投げると `continuesFetch()` 全体が異常終了し、`ensureTriggerAfter()` に届かないまま次のトリガーが張られず、一括処理がキューを残したまま完全に停止する。1 件失敗しても丸ごと止めず、ログに残して次のキュー項目へ進む。`test_batch_resilience.js` で検証している。
- **Web リクエストの中で新着確認(目次取得)をしない**。`webStartContinuationAll` が `batchStartNext` を直接呼んでいた頃は、全作品に新着が無いと応答が数分返らず、その間ボタンはグレーアウト・表示は「待機中」のまま止まった。確認は必ず `continuesFetch` の `BATCH_NEXT` 分岐(トリガー実行)で行い、リクエストは `startBatch_` + `ensureTriggerAfter` で即座に返す。
- `refresh()` の成功ハンドラでは**次回の予約を `render()` より先に行う**。逆順にすると描画中の 1 回の例外でポーリングが二度と再開しない。
- `FETCH_PARALLEL` / `FETCH_SLEEP_MS` を速度目的で変えない。
- **`continuesFetch` の外へ例外を出さない・保険のトリガーを張る前に取得処理へ入らない**(止まったまま復帰できなくなる)。`RUN_GUARD` は正常に終わったら必ず消す(残すと、毎朝同じ場所から始まる作品を「失敗続き」と数えてしまう)。
- **本文を取れない話を「（本文取得失敗）」のまま取得済みにしない**(3 日続いた場合を除く)。バッファが無いときに読み飛ばさない。
- **`stripHtmlTags` でサロゲートを全部消さない**。以前は `[\uD800-\uDFFF]` を丸ごと除いていて「𠮷」「𩸽」や絵文字が消えていた。除くのは対になっていない片割れだけ。
- 索引スプレッドシートを廃止しない(記録の復旧手段)。
- 一括続き取得中に作品ごとの索引再生成をまとめる案(`finishRun` の `updateIndexSpreadsheet` をバッチ末尾に寄せる)は未採用。採用するなら再提案から。

## 既知の注意・保留事項

- ルビ(振り仮名)は `<rp>` 付きなら `stripHtmlTags` で「漢字（かな）」になる(なろうは実物で確認済み。カクヨムの実物では未確認)。傍点は失われる。
- 縦書き HTML 出力(Noto Serif JP)の構想が過去にあった(Docs 出力とは別系統)。
- `INDEX_DOC_ID`(旧 Doc 索引)と `CONTROL_PANEL_SHEET_ID`(旧操作パネル)のプロパティは無害な残骸。
- 操作パネル廃止の残置物: Drive 上の「【操作パネル】カクヨム取得コンソール」スプレッドシートと、それに紐づく installable な `onPanelOpen` トリガー。ハンドラ関数が無いため**そのファイルを開くとエラー**になる。トリガーを GAS エディタの「トリガー」画面から削除するか、ファイルごとゴミ箱へ。
- `checkBufferContent()` はどこからも呼ばれないデバッグ用関数(エディタから手動実行する想定で残置)。
