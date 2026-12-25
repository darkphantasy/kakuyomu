// ==========================================
// Web アプリ（取得インターフェース）
//   doGet で index.html を返し、クライアント側から google.script.run で
//   下記の web* 関数を呼ぶ。取得ロジック本体には手を入れず、既存の部品
//   （isRunActive_ / enqueueWork_ / prepareFetch / prepareContinuation /
//   batchStartNext / ensureTriggerAfter）を組み合わせている。
//
//   起動は「run 状態をセット → 短い遅延でトリガーを張る」だけにして即座に返す。
//   実際の取得はトリガー実行（continuesFetch）が担うため、ボタンは待たされない。
//
// ■ デプロイ手順（初回のみ）
//   GAS エディタ右上「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
//     実行するユーザー: 自分 ／ アクセスできるユーザー: 自分のみ
//   ※ 本番URL(/exec)はデプロイ版数に固定されるため、コード更新のたびに
//     デプロイし直す必要がある。「テストデプロイ」の /dev URL は常に最新
//     コードで動くので、clasp push だけで反映したい場合はそちらを使う。
// ==========================================

const WEB_KICKOFF_DELAY_MS = 1000;   // Web UI から起動する際のトリガー遅延
const URL_NOT_RECOGNIZED_MESSAGE =
  '作品URLとして認識できません（カクヨム https://kakuyomu.jp/works/... または 小説家になろう https://ncode.syosetu.com/n.../ の形式。R18 作品は対象外です）。';
const DOC_SIZE_CACHE_SEC   = 3600;   // ドキュメントサイズのキャッシュ保持時間（1時間）
const DOC_SIZE_CACHE_PREFIX = 'docsize_';

// 次話の判定（読了ぶんを先頭から削除する運用が前提。後述の webGetReadingProgress）
const PROGRESS_SCAN_CHARS   = 20000;                    // ドキュメント先頭から何字ぶんを見るか
const PROGRESS_SCAN_BYTES   = PROGRESS_SCAN_CHARS * 3;  // UTF-8 の日本語は1字3バイト
const PROGRESS_CACHE_SEC    = 21600;                    // CacheService の上限（6時間）。それより長くはファイルに残す（下記）
const PROGRESS_CACHE_PREFIX = 'progress_';
const PROGRESS_FRESH_MS     = 5 * 60 * 1000;            // 更新からこの時間内の判定結果はキャッシュしない
const PROGRESS_LATEST       = 'latest';                 // 「未読なし・最新話まで読了」を表す返り値
// 見出しは「<話タイトル> [NNN]」という1行。行末に寄せて本文中の [123] を拾わないようにする。
const EPISODE_TAG_RE        = /^.*\[(\d{3,})\]\s*$/m;

function doGet(e) {
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('カクヨム取得コンソール')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ==========================================
// 画面表示用の現在状態をまとめて返す（定期ポーリングで呼ばれる）
// ==========================================
function webGetState() {
  const props = PropertiesService.getScriptProperties();
  const all   = props.getProperties();

  const works = loadResumeRecords_(all)
    .map(({ workId, rec }) => {
      const title = rec.title || '(無題)';
      return {
        workId:     workId,
        title:      title,
        shortTitle: shortenTitleForFileName_(title),
        site:       isNarouWorkId_(workId) ? 'narou' : 'kakuyomu', // 一覧のサイト表示用
        url:        rec.url || '',
        total:      (rec.total != null ? String(rec.total) : ''),
        updatedAt:  rec.updatedAt || '',
        docIds:     rec.docIds || [],
        issue:      rec.issue || null, // 確認・取得できなかった作品の印 { text, since }
      };
    })
    .sort(compareWorksForDisplay_); // 同分の作品が呼び出しごとに入れ替わらないよう決定的に並べる

  // 削除済みリスト（一覧から削除した作品）。「削除済み」タブと、候補一覧の目印に使う
  const removed = loadRemovedRecords_(all)
    .map(({ workId, rec }) => {
      const title = rec.title || '(無題)';
      return {
        workId:     workId,
        title:      title,
        shortTitle: shortenTitleForFileName_(title),
        url:        rec.url || '',
        total:      Number(rec.total) || 0,
        removedAt:  rec.removedAt || '',
      };
    })
    .sort(compareRemovedForDisplay_);

  const eps        = JSON.parse(all.EPISODES || '[]');
  const queue      = JSON.parse(all.BATCH_QUEUE || '[]');
  const batchTotal = Number(all.BATCH_TOTAL || 0);

  return {
    works:   works,
    removed: removed,
    running: {
      active:    isRunActive_(props),
      phase:     all.PHASE || '',
      batchNext: all.PHASE === PHASE_BATCH_NEXT,
      batchKind: all.BATCH_KIND || 'cont', // 'cont'=一括続き取得の新着確認 / 'seed'=選択登録
      title:     all.TITLE || '',
      done:      Number(all.NEXT_INDEX || 0),
      total:     eps.length,
      // 一括処理の進み具合（確認済み k / 全 N 作品）。キューから取り出した時点で k が進む
      batchTotal: batchTotal,
      batchDone:  batchTotal ? Math.max(0, batchTotal - queue.length) : 0,
    },
    queueCount:      queue.length,
    lastBatchResult: all.BATCH_RESULT || '', // 直近の一括続き取得の結果（1行）
    shortFilename:   isShortFilenameEnabled_(),
    // 毎日の自動更新（ON/OFF・実行時刻・前回の開始時刻）。ON/OFF はプロパティで表示する（毎回トリガーを列挙しない）
    daily: { enabled: all.DAILY_UPDATE === '1', time: dailyUpdateTimeLabel_(), lastRun: all.DAILY_LAST_RUN || '' },
    dailyReport: parseDailyReport_(all.DAILY_REPORT), // 前回の自動更新の結果（画面上部に出す）
    links: indexLinks_(all), // 索引スプレッドシートへのリンク
  };
}

function parseDailyReport_(raw) {
  let r;
  try { r = JSON.parse(raw || 'null'); } catch(e) { return null; }
  if (r && Array.isArray(r.news)) {
    // 作品名の一覧を持っていた旧形式（2026-12 の一時期）。次の自動更新で新しい形に置き換わる
    return {
      startedAt: r.startedAt, total: r.total,
      works: r.news.length + (r.moreNews || 0), episodes: r.news.reduce((n, w) => n + w.count, 0),
      issues: r.issues.length + (r.moreIssues || 0),
    };
  }
  return r;
}

// ==========================================
// 削除済み作品の確認
//   一覧から削除した作品を取得・登録しようとしたら、処理を始める前に
//   { ok:false, needConfirm:true, message } を返す。クライアント（index.html の call()）は
//   message で確認ダイアログを出し、OK なら同じ関数を末尾の引数 confirmed=true で呼び直す。
//   確認のためのもので、続行は妨げない。順番待ちに積む前に確認する（積んだ後では聞けないため）。
// ==========================================
const REMOVED_CONFIRM_LIST_MAX = 10; // 確認文に並べる作品数の上限（超えたぶんは件数だけ）

function removedConfirm_(hits, action, hint) {
  const lines = hits.slice(0, REMOVED_CONFIRM_LIST_MAX).map(r => '・' + describeRemoved_(r));
  if (hits.length > REMOVED_CONFIRM_LIST_MAX) lines.push(`ほか ${hits.length - REMOVED_CONFIRM_LIST_MAX} 作品`);
  const head = (hits.length === 1)
    ? '次の作品は、以前に一覧から削除した作品です。'
    : `次の ${hits.length} 作品は、以前に一覧から削除した作品です。`;
  return {
    ok: false,
    needConfirm: true,
    message: [head].concat(lines).concat(hint ? ['', hint] : []).concat(['', `このまま${action}しますか？`]).join('\n'),
  };
}

// ==========================================
// 取得の開始（即応）。実行中なら順番待ちに積むだけ。
//   mode: 'fetch'（初回取得） / 'cont'（続き取得）
//   confirmed: 削除済み作品の確認に OK した後の呼び直しなら true（初回取得のみ確認する。
//   続き取得は一覧にある作品が対象で、削除済みの作品は一覧に無いので確認の必要がない）
// ==========================================
function webStartWork_(mode, url, startEpisode, endEpisode, confirmed) {
  const targetUrl = String(url || '').trim();
  if (!targetUrl) return { ok: false, message: '作品URLを入力してください。' };
  if (!extractWorkId(targetUrl)) {
    return { ok: false, message: URL_NOT_RECOGNIZED_MESSAGE };
  }

  if (mode === 'fetch' && !confirmed) {
    const hits = findRemovedWorks_([targetUrl]);
    if (hits.length > 0) {
      const next = (Number(hits[0].total) || 0) + 1;
      const specified = (startEpisode === undefined || startEpisode === null || startEpisode === '') ? null : Number(startEpisode);
      const hint = (specified != null)
        ? `開始話数は ${specified} 話目が指定されています（削除時点の続きは ${next} 話目）。`
        : `開始話数が未指定なので 1 話目から取得します。既読ぶんを取り直さないなら、詳細オプションの開始話数に ${next} を指定してください。`;
      return removedConfirm_(hits, '取得', hint);
    }
  }

  const props = PropertiesService.getScriptProperties();
  if (isRunActive_(props)) {
    const n = enqueueWork_(props, {
      url: targetUrl, mode: mode,
      startEpisode: startEpisode, endEpisode: endEpisode,
    });
    return { ok: true, message: `実行中の取得があるため、順番待ちに追加しました（${n} 件目）。` };
  }

  const prepared = (mode === 'fetch')
    ? prepareFetch(targetUrl, startEpisode, endEpisode)
    : prepareContinuation(targetUrl);

  if (!prepared) {
    return {
      ok: false,
      message: (mode === 'fetch')
        ? `開始できませんでした。${_prepareIssue || 'URLと目次の取得結果を実行ログで確認してください'}。`
        : (_prepareIssue ? `確認できませんでした。${_prepareIssue}。` : '新着はありませんでした（または記録がありません）。'),
    };
  }

  ensureTriggerAfter(WEB_KICKOFF_DELAY_MS);
  return { ok: true, kick: true, message: '取得を開始しました。進捗はこの画面に自動反映されます。' };
}

function webStartFetch(url, startEpisode, endEpisode, confirmed) {
  return webStartWork_('fetch', url, startEpisode, endEpisode, confirmed);
}

function webStartContinuation(url) {
  return webStartWork_('cont', url);
}

// 一覧の全作品を順に続き取得（即応）。実行中なら順番待ちの末尾に積む。
function webStartContinuationAll() {
  const props   = PropertiesService.getScriptProperties();
  const records = loadResumeRecords_();
  if (records.length === 0) return { ok: false, message: '続き取得できる作品がありません。' };

  const entries = records.map(r => ({ workId: r.workId, mode: 'cont' }));

  if (isRunActive_(props)) {
    pushBatchQueue_(props, entries);
    return { ok: true, message: `実行中のため、${entries.length} 作品を順番待ちに追加しました。` };
  }

  // ここでは新着確認をしない（全作品の目次を取りに行くと応答が返るまで画面が固まる）。
  // キューと PHASE_BATCH_NEXT を立ててトリガーを張るだけで即座に返し、確認〜取得は
  // continuesFetch の BATCH_NEXT 分岐に任せる。進捗は webGetState の batchDone/batchTotal で見える。
  startBatch_(props, entries, 'cont');
  ensureTriggerAfter(WEB_KICKOFF_DELAY_MS);
  return { ok: true, kick: true, message: `一括続き取得を開始しました。${entries.length} 作品の新着を順に確認します。` };
}

// ==========================================
// 選択登録（閲覧履歴・未読あり一覧から選んだ作品をまとめて一覧に追加）
//   items: [{ url, readCount? }, ...]。readCount は「そこまでは取得済みとして記録する」話数
//   （カクヨム側の「全話数 − 未読話数」。省略時は全話取得済み扱い＝以前からある seedResumeRecord
//   と同じ既定）。一括続き取得と同じキュー（BATCH_QUEUE）を使い回し、mode:'seed' の要素として積む。
//   ここでは目次取得をしない（webStartContinuationAll と同じ理由）。
//   confirmed: 削除済み作品の確認に OK した後の呼び直しなら true。
// ==========================================
function webSeedSelected(items, confirmed) {
  items = Array.isArray(items) ? items : [];
  const entries = items
    .map(it => ({
      url:       String((it && it.url) || '').trim(),
      mode:      'seed',
      readCount: (it && it.readCount != null && it.readCount !== '') ? Number(it.readCount) : undefined,
    }))
    .filter(e => e.url && extractWorkId(e.url));
  if (entries.length === 0) return { ok: false, message: '登録できる作品がありません（URLを確認してください）。' };

  if (!confirmed) {
    const hits = findRemovedWorks_(entries.map(e => e.url));
    if (hits.length > 0) return removedConfirm_(hits, `選択した ${entries.length} 作品を登録`);
  }

  const props = PropertiesService.getScriptProperties();
  if (isRunActive_(props)) {
    const n = pushBatchQueue_(props, entries);
    return { ok: true, message: `実行中のため、${entries.length} 作品を順番待ちに追加しました（計 ${n} 件）。` };
  }

  startBatch_(props, entries, 'seed');
  ensureTriggerAfter(WEB_KICKOFF_DELAY_MS);
  return { ok: true, kick: true, message: `${entries.length} 作品の登録を開始しました。` };
}

// ==========================================
// 即時実行の蹴り（kick）
//   webStart* が kick:true を返したとき、クライアントがボタンを無効化しない別リクエストで
//   これを呼ぶ。GAS の after() トリガーは指定値に関わらず発火まで 1 分前後かかるため、
//   1 枠目だけをこのリクエストの中で走らせて動き出しを早める。
//   ・処理内容はトリガー実行と同じ continuesFetch。5 分で自主中断し、以降はトリガーが継ぐ。
//   ・webStart* が張った保険のトリガーはそのまま。両方動いても LockService が排他し、
//     後から来た方は読み飛ばすか次のフェーズを拾う（いずれも従来どおりの動き）。
//   ・実行はサーバー側で走るので、途中でタブを閉じても中断されない。
// ==========================================
function webKick() {
  continuesFetch();
  return { ok: true };
}

// ==========================================
// 一覧の管理・その他操作
// ==========================================
function webSeedResumeRecord(url, docIdsText, confirmed) {
  const targetUrl = String(url || '').trim();
  if (!targetUrl) return { ok: false, message: '作品URLを入力してください。' };
  if (!extractWorkId(targetUrl)) return { ok: false, message: URL_NOT_RECOGNIZED_MESSAGE };
  if (!confirmed) {
    const hits = findRemovedWorks_([targetUrl]);
    if (hits.length > 0) return removedConfirm_(hits, '一覧に追加');
  }

  const docIds = String(docIdsText || '').split(',').map(s => s.trim()).filter(s => s);
  try {
    seedResumeRecord(targetUrl, docIds);
    return { ok: true, message: `一覧に追加しました（既存ドキュメント ${docIds.length} 件を紐付け）。` };
  } catch(e) { return { ok: false, message: 'エラー: ' + e }; }
}

function webClearResumeRecord(url) {
  const targetUrl = String(url || '').trim();
  if (!targetUrl) return { ok: false, message: '作品URLが指定されていません。' };
  try {
    clearResumeRecord(targetUrl);
    return { ok: true, message: '一覧から削除しました（ドキュメント自体は残ります。削除済みリストに記録しました）。' };
  } catch(e) { return { ok: false, message: 'エラー: ' + e }; }
}

// 削除済みリストから外す（記録だけ。以後その作品を取得・登録しても確認が出なくなる）。
function webForgetRemoved(workId) {
  const id = String(workId || '').trim();
  const rec = id ? getRemovedRecord(id) : null;
  if (!rec) return { ok: false, message: '削除済みリストに見つかりません。' };
  PropertiesService.getScriptProperties().deleteProperty(removedKey(id));
  try { updateIndexSpreadsheet(); } catch(e) { Logger.log('索引シート更新エラー: ' + e); }
  return { ok: true, message: `削除済みリストから外しました:「${rec.title || id}」` };
}

function webSyncFromSheet() {
  const props = PropertiesService.getScriptProperties();
  if (isRunActive_(props)) {
    return { ok: false, message: '取得の実行中は同期できません。完了後に実行してください。' };
  }
  try {
    syncResumeRecordsFromSheet();
    return { ok: true, message: '索引シートと差分同期しました（詳細は実行ログ）。' };
  } catch(e) { return { ok: false, message: 'エラー: ' + e }; }
}

function webRebuildIndex() {
  try {
    rebuildIndex();
    return { ok: true, message: '索引シートを再生成しました。' };
  } catch(e) { return { ok: false, message: 'エラー: ' + e }; }
}

function webClearQueue() {
  const props = PropertiesService.getScriptProperties();
  const queue = JSON.parse(props.getProperty('BATCH_QUEUE') || '[]');
  if (queue.length === 0) return { ok: true, message: '順番待ちはありません。' };

  // 取り消したぶんだけ分母（BATCH_TOTAL）も減らし、確認済み件数の表示がズレないようにする
  const total = Number(props.getProperty('BATCH_TOTAL') || 0);
  props.setProperties({ BATCH_QUEUE: '[]', BATCH_TOTAL: String(Math.max(0, total - queue.length)) });
  if (!isRunActive_(props)) {
    BATCH_KEYS.forEach(k => props.deleteProperty(k));
  }
  return { ok: true, message: `順番待ち ${queue.length} 件を取り消しました（実行中の取得は継続します）。` };
}

// 毎日の自動更新の ON/OFF（ON にすると、毎朝の実行時刻に一括続き取得が始まる）
function webToggleDailyUpdate() {
  const on = PropertiesService.getScriptProperties().getProperty('DAILY_UPDATE') === '1';
  if (on) {
    disableDailyUpdate();
    return { ok: true, message: '毎日の自動更新を OFF にしました（進行中の取得は止めません）。' };
  }
  enableDailyUpdate();
  return { ok: true, message: `毎日の自動更新を ON にしました（毎朝 ${dailyUpdateTimeLabel_()} JST ごろに一括続き取得を始めます）。` };
}

function webToggleShortFilename() {
  const props = PropertiesService.getScriptProperties();
  const next  = isShortFilenameEnabled_() ? '0' : '1';
  props.setProperty('SHORT_FILENAME', next);
  return {
    ok: true,
    message: `ファイル名短縮を${next === '1' ? 'ON' : 'OFF'}にしました（次に作成される新規ドキュメントから反映）。`,
  };
}

// ==========================================
// ドキュメントサイズ（バイト数）。定期ポーリングの webGetState には含めず、
// クライアント側が「まだサイズを知らない docId」だけをまとめて呼ぶ専用関数。
//   進捗の目安として使うだけなので、正確な文字数との対応は保証しない。
//   CacheService（1時間）で Drive 呼び出し自体も抑える。
//   削除済み・アクセス不可のファイルは 0 を返す（クライアント側はこれを見てリンクを消す）。
// ==========================================
function webGetDocSizes(docIds) {
  docIds = Array.isArray(docIds) ? docIds : [];
  if (docIds.length === 0) return {};

  const cache     = CacheService.getScriptCache();
  const cacheKeys = docIds.map(id => DOC_SIZE_CACHE_PREFIX + id);
  const cached    = cache.getAll(cacheKeys);

  const result  = {};
  const toFetch = [];
  docIds.forEach((id, i) => {
    const key = cacheKeys[i];
    if (Object.prototype.hasOwnProperty.call(cached, key)) {
      result[id] = Number(cached[key]) || 0;
    } else {
      toFetch.push(id);
    }
  });

  if (toFetch.length > 0) {
    const toCache = {};
    toFetch.forEach(id => {
      let bytes = 0;
      try {
        const f = DriveApp.getFileById(id);
        if (!f.isTrashed()) bytes = f.getSize();
      } catch(e) { bytes = 0; } // 削除済み・アクセス不可
      result[id] = bytes;
      toCache[DOC_SIZE_CACHE_PREFIX + id] = String(bytes);
    });
    try { cache.putAll(toCache, DOC_SIZE_CACHE_SEC); }
    catch(e) { Logger.log('ドキュメントサイズのキャッシュ書き込み失敗: ' + e); }
  }

  return result; // { docId: バイト数（0=削除済み/取得失敗） }
}

// ドキュメントへ書き込みが確定したタイミング（finishRun）で呼ぶ。
//   このタイミングでキャッシュを消しておかないと、直後に webGetDocSizes を
//   呼んでも書き込み前の古いサイズが返ってしまう。
function invalidateDocSizeCache_(docIds) {
  docIds = Array.isArray(docIds) ? docIds : [];
  if (docIds.length === 0) return;
  CacheService.getScriptCache().removeAll(docIds.map(id => DOC_SIZE_CACHE_PREFIX + id));
}

// ==========================================
// 次話（今どこまで読んだか）
//   読了したぶんをドキュメント先頭から削除していく運用なので、「先頭に残っている
//   最初の [NNN]」が今読んでいる（または次に読む）話にあたる。1話は概ね2000〜5000字なので、先頭
//   PROGRESS_SCAN_CHARS 字だけ見れば足りる（全文を読む必要はない）。
//
//   引数: workDocIds = { workId: [docId, ...]（古い順） }
//         cachedOnly = true なら本文を読みに行かない（覚えている判定だけで答える。画面を開いた直後の
//                      1 回目用。本文を読む必要がある作品は pending に入れて返し、クライアントが
//                      小分けにして cachedOnly なしで問い合わせ直す）
//   返り値: { progress: { workId: 話数 or PROGRESS_LATEST }, sizes: { docId: バイト数 }, pending: [workId] }
//     - progress は判定できなかった作品をキーごと返さない
//       （クライアント側は「未取得」として扱い、次回また問い合わせる）。
//     - sizes は保存先フォルダの一覧で分かったドキュメント（引数の全 docId。フォルダの外のものは
//       判定の過程で個別に開いたぶんだけ）。クライアント側の webGetDocSizes 呼び出しを省ける。
//
//   速くするための工夫（2026-11）:
//     ① ドキュメントのサイズ・最終更新・ゴミ箱かどうかは、保存先フォルダの一覧を Drive API で
//        1 回取って全部まとめて知る（listFolderDocMeta_。以前は 1 冊ごとに 4 回問い合わせていた）。
//        フォルダの外のドキュメント（既存ドキュメントを紐付けた作品）だけは 1 冊ずつ DriveApp で見る。
//     ② 覚えている判定（CacheService）は getAll で 1 回で読む。
//     ③ 本文の先頭を読む必要がある冊は、全作品ぶんを集めて UrlFetchApp.fetchAll で並行に読む
//        （相手は Google ドライブなので、カクヨム・なろうへの取得間隔の取り決めとは無関係）。
//        分冊の何冊目まで見るかは前の冊の結果で決まるので、「読む → 進める」を必要な回数だけ繰り返す。
// ==========================================
const PROGRESS_FETCH_PARALLEL = 10;           // 本文の先頭を並行して読む冊数（1 回の fetchAll）
const PROGRESS_ERROR = '\u0000error';         // 判定の途中で本文の先頭を読めなかった印（内部用）
const FOLDER_ID_CACHE_KEY = 'target_folder_id';

function webGetReadingProgress(workDocIds, cachedOnly) {
  const progress = {};
  const sizes    = {};
  const pending  = [];
  if (!workDocIds) return { progress, sizes, pending };

  const works = Object.keys(workDocIds)
    .map(workId => ({ workId, docIds: Array.isArray(workDocIds[workId]) ? workDocIds[workId] : [], i: 0 }))
    .filter(w => w.docIds.length > 0); // ドキュメントが無い作品は判定しない
  const allIds = [];
  works.forEach(w => w.docIds.forEach(id => { if (allIds.indexOf(id) < 0) allIds.push(id); }));
  if (allIds.length === 0) return { progress, sizes, pending };

  // ① フォルダの一覧（取れなければ空。全冊を個別に見る従来の方法になる）
  const meta = listFolderDocMeta_();
  allIds.forEach(id => { if (meta[id]) sizes[id] = meta[id].skip ? 0 : meta[id].size; });
  const metaOf = id => {
    if (!meta[id]) {
      meta[id] = fileMetaById_(id);
      sizes[id] = meta[id].skip ? 0 : meta[id].size;
    }
    return meta[id];
  };

  // ② 覚えている判定。印（最終更新_サイズ）が一致するものだけ使う
  const cache  = CacheService.getScriptCache();
  let cachedRaw = {};
  try { cachedRaw = cache.getAll(allIds.map(id => PROGRESS_CACHE_PREFIX + id)) || {}; }
  catch(e) { Logger.log('次話のキャッシュ読み出し失敗: ' + e); }
  const known = {}; // docId -> 話数の文字列 / ''（見出し無し） / PROGRESS_ERROR
  const toCache = {}; // CacheService に書く（6 時間）
  const toStore = {}; // 保存ファイルに書く（新しく本文を読んで判定したぶんだけ）
  let store = null;   // 保存ファイル（CacheService に無いときだけ、1 回の問い合わせにつき 1 回読む）
  const knownOf = id => {
    if (Object.prototype.hasOwnProperty.call(known, id)) return known[id];
    const m = metaOf(id);
    const stamp = progressStamp_(m);
    const c = parseProgressCache_(cachedRaw[PROGRESS_CACHE_PREFIX + id]);
    if (c && c.stamp === stamp) {
      known[id] = c.ep;
    } else {
      if (!store) store = loadProgressStore_();
      const e = store.entries[id];
      if (e && e[0] === stamp) {
        known[id] = e[1];
        toCache[PROGRESS_CACHE_PREFIX + id] = JSON.stringify({ stamp: stamp, ep: e[1] }); // 次の 6 時間はファイルを読まずに済む
      }
    }
    return known[id]; // undefined = 本文を読まないと分からない
  };

  // ③ 各作品を分冊の頭から進め、本文を読む必要がある冊で止める → まとめて読む → 繰り返す
  let active = works;
  while (active.length > 0) {
    const need = [];
    const next = [];
    active.forEach(w => {
      for (; w.i < w.docIds.length; w.i++) {
        const id = w.docIds[w.i];
        if (metaOf(id).skip) continue;                  // 削除済み・アクセス不可は次の分冊へ
        const k = knownOf(id);
        if (k === undefined) {
          if (cachedOnly) { pending.push(w.workId); return; }
          if (need.indexOf(id) < 0) need.push(id);
          next.push(w);
          return;
        }
        if (k === PROGRESS_ERROR) return;               // 判定不能：この作品は返さない
        if (k !== '') { progress[w.workId] = Number(k); return; }
        // ''（見出しが残っていない＝読了）は次の分冊へ
      }
      progress[w.workId] = PROGRESS_LATEST;             // どの分冊にも見出しが残っていない
    });
    if (need.length === 0) break;

    const texts = fetchDocHeadTexts_(need);
    need.forEach(id => {
      const head = texts[id];
      if (head == null) { known[id] = PROGRESS_ERROR; return; }
      const m = head.match(EPISODE_TAG_RE);
      known[id] = m ? m[1] : '';
      // 更新直後（PROGRESS_FRESH_MS 以内）の結果は、Drive 側の反映待ちの可能性があるので覚えない
      if (Date.now() - meta[id].updatedMs > PROGRESS_FRESH_MS) {
        toCache[PROGRESS_CACHE_PREFIX + id] = JSON.stringify({ stamp: progressStamp_(meta[id]), ep: known[id] });
        toStore[id] = [progressStamp_(meta[id]), known[id], Date.now()];
      }
    });
    active = next;
  }

  if (Object.keys(toCache).length > 0) {
    try { cache.putAll(toCache, PROGRESS_CACHE_SEC); }
    catch(e) { Logger.log('次話のキャッシュ書き込み失敗: ' + e); }
  }
  if (Object.keys(toStore).length > 0) updateProgressStore_(toStore, []);
  return { progress, sizes, pending };
}

// 次話の判定結果を覚えておくときの印。読み進めて先頭を削除すると最終更新が変わるので、
//   印が変わっていれば読み直す。サイズだけを印にしていた頃は、Google ドキュメントの Drive 上の
//   サイズが書き込み直後に反映されないことがあり、全話読了時に覚えた「見出し無し」が追記後も
//   返って「最新」と誤表示された。取得で書き込んだときは印に頼らず finishRun が
//   invalidateProgressCache_ で明示的に消す。
function progressStamp_(m) {
  return `${m.updatedMs}_${m.size}`;
}

// 保存先フォルダの Google ドキュメントのサイズ・最終更新・ゴミ箱かどうかを、Drive API の一覧で
//   まとめて取る（1 冊ずつ DriveApp で開くと 1 冊あたり 4 回の問い合わせになるため）。
//   返り値: { docId: { size, updatedMs } | { skip: true }（ゴミ箱） }。失敗したら {}（呼び出し側は
//   個別に開く従来の方法で続ける）。サイズが入っていないファイルは載せない（同じく個別に開く）。
function listFolderDocMeta_() {
  const meta = {};
  try {
    const cache = CacheService.getScriptCache();
    let folderId = cache.get(FOLDER_ID_CACHE_KEY);
    if (!folderId) {
      folderId = getTargetFolderId();
      cache.put(FOLDER_ID_CACHE_KEY, folderId, PROGRESS_CACHE_SEC);
    }
    const q = `'${folderId}' in parents and mimeType='application/vnd.google-apps.document'`;
    let pageToken = '';
    do {
      const url = 'https://www.googleapis.com/drive/v3/files'
        + '?q=' + encodeURIComponent(q)
        + '&fields=' + encodeURIComponent('nextPageToken,files(id,size,quotaBytesUsed,modifiedTime,trashed)')
        + '&pageSize=1000'
        + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      const res = UrlFetchApp.fetch(url, {
        headers: { 'Authorization': `Bearer ${ScriptApp.getOAuthToken()}` },
        muteHttpExceptions: true,
      });
      if (res.getResponseCode() !== 200) {
        Logger.log(`フォルダの一覧の取得に失敗: HTTP ${res.getResponseCode()}`);
        return {};
      }
      const body = JSON.parse(res.getContentText());
      (body.files || []).forEach(f => {
        if (f.trashed) { meta[f.id] = { skip: true }; return; }
        const size = (f.size != null) ? Number(f.size) : (f.quotaBytesUsed != null ? Number(f.quotaBytesUsed) : NaN);
        const updatedMs = Date.parse(f.modifiedTime);
        if (isNaN(size) || isNaN(updatedMs)) return;
        meta[f.id] = { size, updatedMs };
      });
      pageToken = body.nextPageToken || '';
    } while (pageToken);
  } catch(e) {
    Logger.log('フォルダの一覧の取得に失敗: ' + e);
    return {};
  }
  return meta;
}

// フォルダの一覧に無いドキュメント（フォルダの外にあるもの等）を 1 冊だけ DriveApp で見る。
//   削除済み・アクセス不可は { skip: true }。
function fileMetaById_(docId) {
  try {
    const f = DriveApp.getFileById(docId);
    if (f.isTrashed()) return { skip: true };
    return { size: f.getSize(), updatedMs: f.getLastUpdated().getTime() };
  } catch(e) {
    return { skip: true };
  }
}

function parseProgressCache_(raw) {
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch(e) { return null; } // 旧形式（素の話数文字列）は読み直す
}

// 取得でドキュメントに書き込んだとき（finishRun）に呼ぶ。次話の判定結果を捨て、次の問い合わせで
// 必ず本文先頭を読み直させる（Drive の更新日時・サイズの反映遅れに頼らないため）。
function invalidateProgressCache_(docIds) {
  docIds = Array.isArray(docIds) ? docIds : [];
  if (docIds.length === 0) return;
  CacheService.getScriptCache().removeAll(docIds.map(id => PROGRESS_CACHE_PREFIX + id));
  updateProgressStore_({}, docIds);
}

// ==========================================
// 次話の判定結果の保存ファイル（6 時間を超えて覚えておく。2026-11）
//   CacheService は最長 6 時間で消えるため、朝（09:00 頃）と夜（21:00 頃）に開く使い方では毎回ほぼ全冊の
//   本文先頭を読み直していた。判定結果は「最終更新_サイズ」の印が一致する限り正しい（読み進めて先頭を
//   削除した・追記したなら印が変わって読み直す）ので、時間で捨てる必要はない。そこで保存先フォルダの
//   PROGRESS_STORE_FILE_NAME（JSON。{ docId: [印, 話数 or '', 保存した時刻ms] }）にも残し、CacheService に
//   無いときはここを見る。見つかったら CacheService にも入れ直す（次の 6 時間はファイルを読まない）。
//   ・ファイルの ID は Script Property PROGRESS_STORE_ID に覚える（フォルダの検索を毎回しない）
//   ・書き込みは並行する問い合わせ（画面は小分けに同時に問い合わせる）で上書きし合わないよう、
//     LockService.getUserLock()（取得処理の getScriptLock とは別）の中で読み直してから足す。
//     ロックが取れなければ書かない（次に本文を読み直すだけで、結果は正しいまま）
//   ・PROGRESS_STORE_KEEP_DAYS 日より前に保存したものは書き込みのついでに捨てる（削除したドキュメントの
//     ぶんが溜まらないように。捨てても次に 1 回読み直すだけ）
//   ・取得で書き込んだときは finishRun → invalidateProgressCache_ がここからも消す
// ==========================================
const PROGRESS_STORE_FILE_NAME = '__kakuyomu_progress.json';
const PROGRESS_STORE_KEEP_DAYS = 30;
const PROGRESS_STORE_LOCK_MS   = 5000;

// { file: Drive のファイル or null, entries: {...} }。読めなければ entries は空
function loadProgressStore_() {
  let file = null;
  try {
    const props = PropertiesService.getScriptProperties();
    const id = props.getProperty('PROGRESS_STORE_ID');
    if (id) {
      try {
        const f = DriveApp.getFileById(id);
        if (!f.isTrashed()) file = f;
      } catch(e) { /* 消されていた → 名前で探す */ }
    }
    if (!file) {
      file = findFileInFolder(PROGRESS_STORE_FILE_NAME);
      if (file) props.setProperty('PROGRESS_STORE_ID', file.getId());
    }
    if (!file) return { file: null, entries: {} };
    const entries = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
    return { file: file, entries: (entries && typeof entries === 'object' && !Array.isArray(entries)) ? entries : {} };
  } catch(e) {
    Logger.log('次話の保存ファイルの読み込みに失敗: ' + e);
    return { file: file, entries: {} };
  }
}

// 保存ファイルに updates（{ docId: [印, 話数, 時刻] }）を足し、removeIds を消して書き戻す
//   失敗しても例外は投げない（次話の判定結果そのものは返せるように）
function updateProgressStore_(updates, removeIds) {
  let lock;
  try {
    lock = LockService.getUserLock();
    if (!lock.tryLock(PROGRESS_STORE_LOCK_MS)) {
      Logger.log('次話の保存ファイルを更新できませんでした（ほかの問い合わせが更新中）');
      return;
    }
  } catch(e) {
    Logger.log('次話の保存ファイルのロックに失敗: ' + e);
    return;
  }
  try {
    const store = loadProgressStore_();
    const entries = store.entries;
    let changed = false;
    Object.keys(updates).forEach(id => { entries[id] = updates[id]; changed = true; });
    removeIds.forEach(id => { if (Object.prototype.hasOwnProperty.call(entries, id)) { delete entries[id]; changed = true; } });
    const limit = Date.now() - PROGRESS_STORE_KEEP_DAYS * 24 * 3600 * 1000;
    Object.keys(entries).forEach(id => {
      const e = entries[id];
      if (!Array.isArray(e) || !(e[2] > limit)) { delete entries[id]; changed = true; }
    });
    if (!changed) return;
    const json = JSON.stringify(entries);
    if (store.file) {
      store.file.setContent(json);
    } else {
      const f = getTargetFolder().createFile(PROGRESS_STORE_FILE_NAME, json, MimeType.PLAIN_TEXT);
      PropertiesService.getScriptProperties().setProperty('PROGRESS_STORE_ID', f.getId());
    }
  } catch(e) {
    Logger.log('次話の保存ファイルの書き込みに失敗: ' + e);
  } finally {
    lock.releaseLock();
  }
}

// ドキュメント本文の「先頭だけ」をプレーンテキストで取る。
//   GAS には受信を途中で打ち切る手段が無く（ストリーミング不可）、Docs API の
//   documents.get にも範囲指定が無いため、転送量を削る手は HTTP の Range だけ。
//   206 が返れば先頭ぶんだけで済む。Range が無視されて 200（全文）が返る可能性も
//   あるので、その場合は受信後に先頭を切り出して使い、ログに残しておく。
//   ※ Docs API で本文を含む取得をすると要素ごとにオブジェクトが大量生成されて
//     OOM するため、そちらの経路は使わない（テキストは単一の文字列で受け取る）。
function fetchDocHeadText_(docId) {
  const req = docHeadRequest_(docId);
  let res;
  try {
    res = UrlFetchApp.fetch(req.url, { headers: req.headers, muteHttpExceptions: true });
  } catch(e) {
    Logger.log(`本文先頭の取得に失敗: ${docId} / ${e}`);
    return null;
  }
  return docHeadTextFromResponse_(docId, res);
}

// 複数のドキュメントの先頭を、PROGRESS_FETCH_PARALLEL 冊ずつ並行に読む。
//   返り値: { docId: テキスト | null（読めなかった） }。fetchAll がまとめて失敗したら、その組だけ 1 冊ずつ読む。
function fetchDocHeadTexts_(docIds) {
  const out = {};
  for (let i = 0; i < docIds.length; i += PROGRESS_FETCH_PARALLEL) {
    const group = docIds.slice(i, i + PROGRESS_FETCH_PARALLEL);
    let responses = null;
    try {
      responses = UrlFetchApp.fetchAll(group.map(docHeadRequest_));
    } catch(e) {
      Logger.log('本文先頭の並行取得に失敗。1 冊ずつ読み直します: ' + e);
    }
    group.forEach((id, j) => {
      out[id] = responses ? docHeadTextFromResponse_(id, responses[j]) : fetchDocHeadText_(id);
    });
  }
  return out;
}

function docHeadRequest_(docId) {
  return {
    url: `https://www.googleapis.com/drive/v3/files/${docId}/export?mimeType=text/plain`,
    headers: {
      'Authorization': `Bearer ${ScriptApp.getOAuthToken()}`,
      'Range':         `bytes=0-${PROGRESS_SCAN_BYTES - 1}`,
    },
    muteHttpExceptions: true,
  };
}

function docHeadTextFromResponse_(docId, res) {
  const code = res.getResponseCode();
  if (code !== 200 && code !== 206) {
    Logger.log(`本文先頭の取得に失敗: HTTP ${code} (${docId})`);
    return null;
  }
  if (code === 200) {
    Logger.log(`Range 未対応（HTTP 200）: 全文を受信し先頭 ${PROGRESS_SCAN_CHARS} 字のみ使用 (${docId})`);
  }

  // Range でバイト境界を切った場合、末尾の1文字が壊れることがあるが、
  // 探すのは半角の [NNN] なので影響しない。
  const text = res.getContentText('UTF-8');
  return (text.length > PROGRESS_SCAN_CHARS) ? text.substring(0, PROGRESS_SCAN_CHARS) : text;
}

// 索引スプレッドシートへのリンク（画面から開けるように）。webGetState が一緒に返す
//   （以前は画面を開いたときに別の問い合わせ webGetLinks で取っていた。往復を 1 回減らすため統合）
function indexLinks_(all) {
  const mk = (id) => id ? `https://docs.google.com/spreadsheets/d/${id}` : '';
  return {
    indexUrl: mk(all.INDEX_SHEET_ID),
  };
}
