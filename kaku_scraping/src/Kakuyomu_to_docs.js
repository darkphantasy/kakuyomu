// ==========================================
// カクヨム 小説取得 → Googleドキュメント保存
//
//   全話を取得してバッファに蓄積（FETCHING）→ Docs API で挿入と整形を同一バッチで
//   適用（BUILD）→ 記録・索引を更新（finishRun）。6分の実行上限に対しては、
//   タイムアウト間際に状態を保存してトリガーで再開する多段実行方式。
//   設計上の制約と「戻してはいけない判断」は CLAUDE.md を正とする。
//
//   命名: 末尾に _ が付く関数は内部用（GAS エディタの実行対象に出さない）。
//
// ■ 実行する関数
//   startFetch(url?, startEpisode?, endEpisode?) … 初回。全話を取得して保存。
//                          引数省略時は KAKUYOMU_URL / START_EPISODE / END_EPISODE を使う。
//   startContinuation(url?) … 続き取得。引数省略時は KAKUYOMU_URL の作品。
//   startContinuationAll  … 索引の全作品を順に続き取得（一括）。
//   seedResumeRecord(url?, existingDocIds?) … 続き取得の一覧に作品を追加（既存作品の現在地を記録。既存ドキュメントIDも登録可）。
//   clearResumeRecord(url?) … 続き取得の一覧から作品を削除（記録のみ削除。ドキュメント自体は残る）。
//   syncResumeRecordsFromSheet … 索引スプレッドシートの行を正として一覧を差分同期（行追加＝追加、行削除＝削除）。
//   checkResume(url?)     … 続き取得記録の確認。
//   listResumeRecords     … 保存済み全作品の記録を一覧表示。
//   rebuildIndex          … 索引スプレッドシートを今すぐ再生成。
//   rebuildRecordsFromSheet … 索引シートから記録を全面復元（スクリプト作り替え後の復旧用。既存記録も上書き）。
//   checkProgress         … 実行中の進捗確認。
//   resetAll              … 途中状態のリセット（記録・索引は残す）。
//
// ※ 事前準備：エディタの「サービス」から「Docs API」を追加すること
//    （userSymbol: Docs / version: v1）。挿入・整形に使用。
// ==========================================

const KAKUYOMU_URL         = 'https://kakuyomu.jp/works/XXXXXXXXXXXXXXXXXX'; // ← 変更
const EPISODES_PER_BUFFER  = 50;               // 1バッファファイルあたりのエピソード数
const MAX_DOC_CHARS        = 900000;           // 1ドキュメントの最大文字数（読み返さない挿入方式なので大きくできる）
const TIMEOUT_THRESHOLD_MS = 5 * 60 * 1000;    // タイムアウト判定（6分上限に対し1分マージン）
const RETRIGGER_DELAY_MS   = 30 * 1000;        // 再トリガー間隔（GASの都合で実際は最大1分前後の揺れあり）
const FETCH_SLEEP_MS       = 500;              // 取得バッチごとの待機（相手サーバーへの礼儀）
const FETCH_PARALLEL       = 3;                // 同時取得数（fetchAll。礼儀の範囲で控えめに）
const TOC_PAGE_SLEEP_MS    = 800;              // 目次のページ送りごとの待機（カクヨム・なろう共通）
const TOC_RETRY_WAIT_MS    = 3000;             // 目次の取得に失敗したとき、取り直すまでの待機
const START_EPISODE        = 1;                // 取得開始話数（1始まり）
const END_EPISODE          = 0;                // 取得終了話数（1始まり・この話まで。0=無制限。デバッグ用）
const FONT_FAMILY            = 'BIZ UDGothic'; // 本文フォント（等幅・全角スペースを全角幅で描画）
const LINE_SPACING_PCT       = 100;            // 行間（100=通常1.0倍, 150=1.5倍）
const BODY_FONT_SIZE_PT      = 11;             // 本文の想定サイズ（Docs既定。段落余白の行換算に使用）
const PARA_SPACE_BELOW_LINES = 0.5;            // 段落後の余白（行数。0.5=半行・調整可）
const HEADER_GUARD_CHARS   = 4096;             // 新ドキュメントへこぼす判定の下限（ヘッダのみでこぼさない）

// 取得処理の復旧（continuesFetch の「止まったままにしない仕組み」を参照）
const RUN_WATCHDOG_MS      = 7 * 60 * 1000;    // 保険のトリガー。6分の上限で打ち切られたときに再開する
const RUN_RETRY_DELAYS_MS  = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000]; // 例外で止まったあと、再試行するまでの間隔
const RUN_MAX_ATTEMPTS     = RUN_RETRY_DELAYS_MS.length + 1;             // 同じ場所でこの回数失敗したら、その作品を諦めて次へ
const RUN_STALL_MS         = 30 * 60 * 1000;   // 「実行中」のまま、この時間なにも動いていなければ止まったとみなす

// 本文を取れなかった話の扱い（runFetchPhase）
const EPISODE_RETRY_WAITS_MS = [3000, 10000];  // その場で再試行する前の待ち時間
const EPISODE_FAIL_MAX_DAYS  = 3;              // 同じ話が別々の日にこの回数取れなければ、失敗の表記を入れて先へ進む
const EPISODE_FAILED_TEXT    = '（本文取得失敗）';
const EPISODE_EMPTY_TEXT     = '（本文なし）'; // ページは読めたが文章が無い話（挿絵だけ等）

const PHASE_FETCHING = 'FETCHING';
const PHASE_BUILD    = 'BUILD';
const PHASE_BATCH_NEXT = 'BATCH_NEXT';
const PHASE_DONE     = 'DONE';

// batchStartNext の結果
const BATCH_STARTED   = 'started';   // 新着のある作品を見つけて run 状態をセットした（PHASE=FETCHING）
const BATCH_EXHAUSTED = 'exhausted'; // キューを使い切った（新着のある作品は無かった）
const BATCH_DEFERRED  = 'deferred';  // 時間切れ。トリガーを張り直したので次の実行枠で続きを確認する

const INDEX_SHEET_NAME     = '【索引】カクヨム取得作品（表）';
const INDEX_SHEET_TAB_NAME = '索引'; // 索引スプレッドシート内のシート（タブ）名
const REMOVED_SHEET_TAB_NAME = '削除済み'; // 同じスプレッドシート内の、一覧から削除した作品のタブ

const CHAPTER_HEADING_LEVEL = 3; // 章の見出しレベル（文書タイトルは HEADING_2、話は HEADING_4）
const EPISODE_HEADING_LEVEL = 4; // 話の見出しレベル（2026-10 に 3 から変更。保存済みのドキュメントは書き換えない）
const SHORT_FILENAME_MAX_LEN = 30; // ファイル名短縮：これを超えたら読点区切り or 強制トリミング

// runの途中経過に使うプロパティキー（完了時にこれだけ消す。記録・索引IDは残す）
//   'PHASE' はここに含めない。clearRunState の呼び出し側は、直後にほぼ必ず新しい PHASE を
//   setProperties で立て直す。PropertiesService はキーごとに別々の呼び出しになるため、
//   もし PHASE もここで一緒に deleteProperty すると、削除〜再設定の間に PHASE が一瞬
//   存在しない状態が生じる。その一瞬に別の Web リクエスト（webGetState のポーリング）が
//   重なると isRunActive_ が false と誤判定され、Web UI が「待機中」と勘違いして
//   ポーリングを永久に止めてしまう（一度止まると `refresh()` を手動で呼ぶまで戻らないため、
//   一瞬のすれ違いが「画面が固まって見える」不具合として表面化する）。本当に PHASE ごと
//   消したい場合（resetAll など、次に新しい PHASE を立てない箇所）は呼び出し側で
//   明示的に props.deleteProperty('PHASE') する。
const RUN_STATE_KEYS = [
  'WORK_ID', 'TITLE', 'SOURCE_URL', 'EPISODE_TOTAL', 'LAST_EPISODE_ID',
  'EPISODES', 'NEXT_INDEX', 'BUF_COUNT', 'DOC_IDS',
  'CONTINUATION', 'CONT_FROM', 'CONT_TO', 'CONT_LAST_CURSOR',
  'BUILD_BUF_INDEX', 'BUILD_CURSOR', 'BUILD_DOC_ID', 'BUILD_DOC_PART',
  'BUILD_FOOTER_DONE', 'BUILD_NEED_SEP',
  'ORDER_MODE', 'CONT_RANGES', 'RUN_GUARD', 'RUN_FAILED',
];

// ==========================================
// 保存先フォルダ（スクリプトと同じ親フォルダ）
//   実行ごとに1回だけ解決してキャッシュする。
// ==========================================
var _cachedFolderId = null;
var _cachedFolder   = null;

function getTargetFolderId() {
  if (_cachedFolderId) return _cachedFolderId;
  try {
    const scriptFile = DriveApp.getFileById(ScriptApp.getScriptId());
    const parents = scriptFile.getParents();
    _cachedFolderId = parents.hasNext()
      ? parents.next().getId()
      : DriveApp.getRootFolder().getId();
  } catch(e) {
    Logger.log('スクリプトのフォルダ解決に失敗。ルートに保存します: ' + e);
    _cachedFolderId = DriveApp.getRootFolder().getId();
  }
  return _cachedFolderId;
}

// 保存先フォルダのオブジェクト（キャッシュ）
function getTargetFolder() {
  if (!_cachedFolder) _cachedFolder = DriveApp.getFolderById(getTargetFolderId());
  return _cachedFolder;
}

// フォルダ内を名前で検索（ドライブ全体検索より速い）。無ければ null。
function findFileInFolder(name) {
  const it = getTargetFolder().getFilesByName(name);
  return it.hasNext() ? it.next() : null;
}

// ==========================================
// 続き取得の記録（作品ごとに保存。run状態とは別管理）
//   RESUME_<workId> に { title, url, total, lastEpisodeId, docIds, lastCursor, updatedAt }
//   を保存。lastCursor は参考値で、追記位置の決定には使わない（毎回 getDocEndCursor で
//   実ファイルの終端を読み直す。ユーザーが読了分を先頭から削除する運用のため）。
// ==========================================
const RESUME_PREFIX = 'RESUME_';

function resumeKey(workId) {
  return RESUME_PREFIX + workId;
}

// 全記録を [{ workId, rec }] で返す。壊れた JSON は {} として扱う。
//   並び順は Object.keys 任せ（呼び出しごとに変わりうる）なので、順序が要る側でソートする。
//   all を渡せばその Script Properties のスナップショットを使う（同じ実行内での再取得を省く）。
function loadResumeRecords_(all) {
  all = all || PropertiesService.getScriptProperties().getProperties();
  return Object.keys(all)
    .filter(k => k.indexOf(RESUME_PREFIX) === 0)
    .map(k => {
      let rec; try { rec = JSON.parse(all[k]); } catch(e) { rec = {}; }
      return { workId: k.substring(RESUME_PREFIX.length), rec: rec };
    });
}

function getResumeRecord(workId) {
  const raw = PropertiesService.getScriptProperties().getProperty(resumeKey(workId));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch(e) { return null; }
}

// 記録を保存する。一覧に（再び）載った作品なので、削除済みリストにあれば外す
//   （再登録・再取得の完了で自動的に削除済みから外れる。下の「削除済みリスト」を参照）。
function saveResumeRecord(workId, rec) {
  const props = PropertiesService.getScriptProperties();
  props.setProperty(resumeKey(workId), JSON.stringify(rec));
  props.deleteProperty(removedKey(workId));
}

// ==========================================
// 削除済みリスト（REMOVED_<workId>）
//   一覧から削除した（＝取得を停止した）作品を覚えておき、あとで同じ作品を取得・登録しようと
//   したときに確認を出すためのもの（既読の作品をうっかり取り直さないように）。
//   値は {title, url, total, docIds, removedAt}。total は削除時点の取得済み話数。
//   一覧（RESUME_）と削除済み（REMOVED_）に同じ作品が同時に載ることはない：
//     削除（clearResumeRecord / 索引シートの行削除による同期）で RESUME_ → REMOVED_ に移り、
//     再登録・再取得の完了（saveResumeRecord）で REMOVED_ が消える。
//   警告は確認のためのもので、確認すれば取得・登録は続行できる。
// ==========================================
const REMOVED_PREFIX = 'REMOVED_';

function removedKey(workId) {
  return REMOVED_PREFIX + workId;
}

// 削除済みの全作品を [{ workId, rec }] で返す（loadResumeRecords_ と同じ形）。
function loadRemovedRecords_(all) {
  all = all || PropertiesService.getScriptProperties().getProperties();
  return Object.keys(all)
    .filter(k => k.indexOf(REMOVED_PREFIX) === 0)
    .map(k => {
      let rec; try { rec = JSON.parse(all[k]); } catch(e) { rec = {}; }
      return { workId: k.substring(REMOVED_PREFIX.length), rec: rec };
    });
}

function getRemovedRecord(workId) {
  const raw = PropertiesService.getScriptProperties().getProperty(removedKey(workId));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch(e) { return null; }
}

// 一覧から外す作品を削除済みリストに記録する（rec は削除直前の RESUME 記録）。
function markRemoved_(props, workId, rec) {
  rec = rec || {};
  props.setProperty(removedKey(workId), JSON.stringify({
    title:     rec.title || '',
    url:       rec.url || '',
    total:     Number(rec.total) || 0,
    docIds:    rec.docIds || [],
    removedAt: Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
  }));
}

// 削除済みの並び順（削除日時の新しい順 → タイトル → 作品ID）。索引シートと Web UI で共通。
function compareRemovedForDisplay_(a, b) {
  const byRemoved = (b.removedAt || '').localeCompare(a.removedAt || '');
  if (byRemoved !== 0) return byRemoved;
  const byTitle = (a.title || '').localeCompare(b.title || '');
  if (byTitle !== 0) return byTitle;
  return (a.workId || '').localeCompare(b.workId || '');
}

// URL 群のうち削除済みリストにある作品を返す（取得・登録を始める前の確認用）。
//   返り値: [{ workId, title, url, total, removedAt }]（同じ作品は1件にまとめる）
function findRemovedWorks_(urls) {
  const seen = {};
  const hits = [];
  (urls || []).forEach(u => {
    const workId = extractWorkId(String(u || ''));
    if (!workId || seen[workId]) return;
    seen[workId] = true;
    const rec = getRemovedRecord(workId);
    if (rec) hits.push(Object.assign({ workId: workId }, rec));
  });
  return hits;
}

// 削除済み作品1件ぶんの説明（「タイトル」（2026-09-28 12:00 に削除・120 話まで取得済み））
function describeRemoved_(r) {
  return `「${r.title || r.workId}」（${r.removedAt || '日時不明'} に削除・${Number(r.total) || 0} 話まで取得済み）`;
}

// GAS エディタから直接実行した場合は確認できないので、ログに警告だけ残して続行する。
function logRemovedWarning_(url) {
  findRemovedWorks_([url]).forEach(r => {
    Logger.log(`⚠ 以前に一覧から削除した作品です: ${describeRemoved_(r)}`);
  });
}

function clearRunState(props) {
  RUN_STATE_KEYS.forEach(k => props.deleteProperty(k));
}

// 取得記録フッターの行を生成（初回・追記で共通）
function buildFooterLines(props) {
  const title = props.getProperty('TITLE')        || '';
  const url   = props.getProperty('SOURCE_URL')   || '';
  const total = props.getProperty('EPISODE_TOTAL') || '';
  const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  const lines = [
    '────────────────',
    '【取得記録】',
    `タイトル: ${title}`,
    `URL: ${url}`,
    `話数: ${total} 話（取得時点の総話数）`,
  ];
  if (props.getProperty('CONTINUATION') === '1') {
    const ranges = props.getProperty('CONT_RANGES'); // 目次順の作品で、飛び飛びに追記したとき
    lines.push(ranges
      ? `今回追記: ${ranges} 話`
      : `今回追記: ${props.getProperty('CONT_FROM')}〜${props.getProperty('CONT_TO')} 話`);
  }
  lines.push(`取得日時: ${stamp}`);
  return lines;
}

// ==========================================
// 取得キュー（順番待ち）
//   run 状態は単一スロットのため同時実行できない。実行中に新しい取得を
//   投げた場合はエラーにせずキューへ積み、finishRun が完了時に次を取り出す。
// ==========================================

// 取得が進行中か（PHASE が立っていて DONE でない）
function isRunActive_(props) {
  const phase = props.getProperty('PHASE');
  return !!phase && phase !== PHASE_DONE;
}

// キューの末尾に積む（実行中に追加する用）。積んだ後のキュー長を返す。
//   BATCH_TOTAL（この一括で確認する作品の総数。進捗表示の分母）も同時に増やす。
function pushBatchQueue_(props, entries) {
  const queue = JSON.parse(props.getProperty('BATCH_QUEUE') || '[]');
  const total = Number(props.getProperty('BATCH_TOTAL') || 0);
  entries.forEach(e => queue.push(e));
  props.setProperties({
    BATCH_MODE:  '1',
    BATCH_QUEUE: JSON.stringify(queue),
    BATCH_TOTAL: String(total + entries.length),
  });
  reviveIfStalled_(props);
  return queue.length;
}

// 「実行中」のまま長く動いていなければ、続きのトリガーを張り直して起こす。
//   continuesFetch は開始のたびに RUN_BEAT（時刻）を残し、保険のトリガーも張るので、通常はここまで来ない。
//   Google 側の障害などでトリガーごと失われたときの最後の備え（順番待ちに積む操作と毎日の自動更新が通る）。
function reviveIfStalled_(props) {
  if (!isRunActive_(props)) return false;
  if (Date.now() - Number(props.getProperty('RUN_BEAT') || 0) < RUN_STALL_MS) return false;
  Logger.log('取得が途中で止まっているようなので、続きから再開します。');
  ensureTriggerAfter();
  return true;
}

// キューに1件積む。積んだ後のキュー長を返す。
//   entry: {url, mode:'fetch'|'cont', startEpisode?, endEpisode?}
function enqueueWork_(props, entry) {
  return pushBatchQueue_(props, [entry]);
}

// 何も動いていない状態から一括処理を始める。キューを新規に作り PHASE_BATCH_NEXT を立てる。
//   ここでは新着確認・目次取得をしない。確認と取得は continuesFetch の BATCH_NEXT 分岐が担う
//   （リクエストの中で全作品の目次を取りに行くと、応答が返るまで Web UI が固まるため）。
//   kind: 'cont'（一括続き取得。既定）/ 'seed'（選択登録）。Web UI の進捗表示にだけ使う。
function startBatch_(props, entries, kind) {
  props.setProperties({
    BATCH_MODE:    '1',
    BATCH_KIND:    kind || 'cont',
    BATCH_QUEUE:   JSON.stringify(entries),
    BATCH_TOTAL:   String(entries.length),
    BATCH_FETCHED: '0',
    BATCH_REPORT:  '{}',
    PHASE:         PHASE_BATCH_NEXT,
  });
}

// 一括処理の終了処理。結果を1行に残し（Web UI がログに出す）、キュー関連のプロパティを消す。
function finishBatch_(props) {
  const total   = Number(props.getProperty('BATCH_TOTAL')   || 0);
  const fetched = Number(props.getProperty('BATCH_FETCHED') || 0);
  const seeded  = Number(props.getProperty('BATCH_SEEDED')  || 0);
  const report  = loadBatchReport_(props);
  const stamp   = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'HH:mm');
  let result = `一括続き取得 完了（${stamp}）: 確認 ${total} 作品・新着あり ${fetched} 作品`;
  if (seeded > 0) result += `・登録 ${seeded} 作品`;
  const issueCount = report.issues.length + report.moreIssues;
  if (issueCount > 0) {
    const names = report.issues.slice(0, 3).map(r => `「${r.title}」${r.text}`).join('／');
    result += `・問題あり ${issueCount} 作品（${names}${issueCount > 3 ? `／ほか ${issueCount - 3} 作品` : ''}）`;
  }
  Logger.log(result);
  props.setProperty('BATCH_RESULT', result);
  if (report.daily) {
    // 毎日の自動更新の結果は、画面の上部に次の自動更新まで出しておく（手動の一括では上書きしない）
    props.setProperty('DAILY_REPORT', JSON.stringify({
      startedAt: report.daily, total: total,
      news: report.news, moreNews: report.moreNews, issues: report.issues, moreIssues: report.moreIssues,
    }));
  }
  BATCH_KEYS.forEach(k => props.deleteProperty(k));
  // 選択登録は seedResumeRecordAt_ 側で索引を更新しない（件数ぶん繰り返さないため）。ここで1回だけ行う。
  if (seeded > 0) { try { updateIndexSpreadsheet(); } catch(e) { Logger.log('索引シート更新エラー: ' + e); } }
}

// 進行中の一括処理だけが持つキー（終了・取り消し・リセットでまとめて消す）
const BATCH_KEYS = ['BATCH_MODE', 'BATCH_KIND', 'BATCH_QUEUE', 'BATCH_TOTAL', 'BATCH_FETCHED', 'BATCH_SEEDED', 'BATCH_REPORT'];

// ==========================================
// 一括処理の結果の集計（BATCH_REPORT）
//   新着のあった作品（news: 作品と話数）と、確認・取得できなかった作品（issues: 作品と理由）を
//   1 作品ごとに足していき、finishBatch_ が結果の 1 行（BATCH_RESULT）と、自動更新なら画面上部の
//   表示（DAILY_REPORT）にまとめる。Script Property の 1 件あたりの上限（9KB）に収まるよう、
//   作品名の長さと件数に上限を設け、超えたぶんは件数だけ数える。
// ==========================================
const REPORT_NEWS_MAX   = 30;
const REPORT_ISSUES_MAX = 12;
const REPORT_TITLE_MAX  = 30;
const REPORT_TEXT_MAX   = 50;

function loadBatchReport_(props) {
  let r = null;
  try { r = JSON.parse(props.getProperty('BATCH_REPORT') || 'null'); } catch(e) { /* 壊れていれば作り直す */ }
  r = r || {};
  return {
    daily: r.daily || '', // 毎日の自動更新なら開始時刻（'yyyy-MM-dd HH:mm'）
    news: r.news || [], moreNews: r.moreNews || 0, issues: r.issues || [], moreIssues: r.moreIssues || 0,
  };
}

function cutText_(text, max) {
  const chars = Array.from(String(text || '')); // 文字単位で切る（𠮷 や絵文字を半分に割らない）
  return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('');
}

function reportTitle_(title) {
  return cutText_(shortenTitleForFileName_(String(title || '')) || '(無題)', REPORT_TITLE_MAX);
}

function addBatchNews_(props, workId, title, count) {
  const r = loadBatchReport_(props);
  const hit = r.news.find(n => n.id === workId);
  if (hit) hit.count += count;
  else if (r.news.length < REPORT_NEWS_MAX) r.news.push({ id: workId, title: reportTitle_(title), count: count });
  else r.moreNews++;
  props.setProperty('BATCH_REPORT', JSON.stringify(r));
}

function addBatchIssue_(props, workId, title, text) {
  const r = loadBatchReport_(props);
  const hit = r.issues.find(n => n.id === workId);
  if (hit) hit.text = cutText_(text, REPORT_TEXT_MAX);
  else if (r.issues.length < REPORT_ISSUES_MAX) r.issues.push({ id: workId, title: reportTitle_(title), text: cutText_(text, REPORT_TEXT_MAX) });
  else r.moreIssues++;
  props.setProperty('BATCH_REPORT', JSON.stringify(r));
}

// 取得の途中で起きた問題を知らせる。一括処理の中なら結果に足し、単発の取得なら結果の 1 行として残す
//   （どちらも Web UI のログ欄に出る）。
function reportRunIssue_(props, workId, title, text) {
  Logger.log(`⚠ 「${title}」${text}`);
  if (props.getProperty('BATCH_MODE') === '1') { addBatchIssue_(props, workId, title, text); return; }
  const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'HH:mm');
  props.setProperty('BATCH_RESULT', `「${reportTitle_(title)}」${text}（${stamp}）`);
}

// 記録に「問題あり」の印（一覧に出す）を付ける・外す。text が空なら外す。
//   failed は、取れずに手前で止めた話 { id, days, date }（EPISODE_FAIL_MAX_DAYS の判定用）。
//   記録のほかの項目（話数・ドキュメント・最終更新）には触らない。印が無いのに外すときは書き込まない。
function setRecordIssue_(workId, text, failed) {
  const rec = getResumeRecord(workId);
  if (!rec) return;
  if (!text) {
    if (!rec.issue && !rec.failed) return;
    delete rec.issue;
    delete rec.failed;
  } else {
    rec.issue = makeIssue_(rec, text);
    if (failed) rec.failed = failed;
  }
  PropertiesService.getScriptProperties().setProperty(resumeKey(workId), JSON.stringify(rec));
}

// 印の中身。続いている間は、最初に問題が起きた日時（since）を引き継ぐ
function makeIssue_(prevRec, text) {
  const since = prevRec && prevRec.issue && prevRec.issue.since;
  return { text: text, since: since || Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm') };
}

// キュー要素を正規化する。
//   旧形式（workId の文字列）は続き取得として扱い、後方互換を保つ。
function normalizeQueueEntry_(item) {
  if (typeof item === 'string') return { workId: item, mode: 'cont' };
  return item || {};
}

// ==========================================
// ① 最初に1回だけ手動実行
//   実行中の取得があれば自動でキューに積む（順番待ち）。
// ==========================================
function startFetch(url, startEpisode, endEpisode) {
  const props = PropertiesService.getScriptProperties();
  if (isRunActive_(props)) {
    const n = enqueueWork_(props, {
      url: url || KAKUYOMU_URL, mode: 'fetch',
      startEpisode: startEpisode, endEpisode: endEpisode,
    });
    Logger.log(`実行中の取得があるため、キューに追加しました（順番待ち ${n} 件目）。`);
    logRemovedWarning_(url || KAKUYOMU_URL);
    return;
  }
  logRemovedWarning_(url || KAKUYOMU_URL);
  if (prepareFetch(url, startEpisode, endEpisode)) continuesFetch();
}

// 今回の取得対象（allEpisodes の startIndex 以上 endEx 未満）を run 状態に持たせる形にする。
//   no … 作品全体での通し番号（1 始まり）。
//   ch … 章タイトル。**この話の直前に章の見出しを出すときだけ**付ける（run 状態は Script Property に
//        全話ぶん入るので、全話に章名を持たせて大きくしない）。出す条件は「直前に現れた章と違う章に
//        属する話」。章に属さない話（章なし）は見出しを出さず、章の続きも途切れさせない
//        （カクヨムの目次順と公開日時順がずれても、同じ章の見出しが二重に出ない）。
//   fresh … 初回取得（ドキュメントがここから始まる）なら、最初の話が属する章の見出しを出す。
//        続き取得は、直前までの話から現在の章を割り出し、章の途中からなら見出しを繰り返さない
//        （記録に章の項目を増やさずに済む）。
function buildRunEpisodes_(allEpisodes, startIndex, endEx, fresh) {
  let current = '';
  if (!fresh) {
    for (let i = startIndex - 1; i >= 0; i--) {
      if (allEpisodes[i].chapter) { current = allEpisodes[i].chapter; break; }
    }
  }
  const indices = [];
  for (let i = startIndex; i < endEx; i++) indices.push(i);
  return buildRunEpisodesAt_(allEpisodes, indices, current);
}

// buildRunEpisodes_ の本体。indices は取得する話の allEpisodes 上の位置（昇順。飛び飛びでもよい）、
//   current はドキュメント末尾の時点で続いている章（無ければ ''）。no は目次（並び）上の位置 + 1。
function buildRunEpisodesAt_(allEpisodes, indices, current) {
  current = current || '';
  return indices.map(i => {
    const e = allEpisodes[i];
    const ep = { id: e.id, title: e.title, url: e.url, no: i + 1 };
    if (e.chapter && e.chapter !== current) { ep.ch = e.chapter; current = e.chapter; }
    return ep;
  });
}

// ==========================================
// 目次順の取得（カクヨムの新規作品）
//   作者が推敲で話を入れ替えたり途中に挿入したりしても、手直し無しで取りこぼし・重複が起きないようにする。
//   ・取得順と通し番号を目次（tableOfContentsV2）の順にする（従来は公開日時順）。
//   ・作品ごとに「取得済みの話 ID の一覧」を保存先フォルダの __kakuyomu_seen_<workId>.json に持ち
//     （話数が多いと Script Properties に入れるには大きいため）、続き取得では
//     **目次にあって、まだ取っていない話をすべて**取る（従来は「最後に取った話より後ろ」だけ）。
//     入れ替えられただけの話は取得済みなので取り直さない。途中に挿入された話はドキュメントの
//     末尾に追記する（追記しかできないため。通し番号は目次上の位置）。
//   ・対象は、この仕組みを入れた後に初回取得・選択登録（既存ドキュメントの指定なし）したカクヨムの作品だけ。
//     記録に order:'toc' の印を付け、印の無い作品（保存済みの作品・なろう・索引シートから復元した記録）は
//     従来どおりの処理のまま。なろうは話 ID が位置そのもので固定 ID が無いため、今回は対象外（ユーザー判断）。
//   ・一覧の書き込みに失敗しても重複して取らないよう、記録に件数（seenCount）を持たせ、
//     一覧のほうが少なければ「最後に取った話まで」を取得済みとみなして補う。
// ==========================================
const ORDER_MODE_TOC   = 'toc';
const SEEN_FILE_PREFIX = '__kakuyomu_seen_';

// 新規に取得・登録する作品の並び方（'' は従来どおり）
function orderModeForNewWork_(workId) {
  return isNarouWorkId_(workId) ? '' : ORDER_MODE_TOC;
}

// 目次順に並べ替える。目次に載っていない話（目次が読めなかった場合など）は後ろに、元の順のまま置く。
function orderEpisodesByToc_(episodes) {
  return episodes
    .map((e, i) => ({ e: e, i: i }))
    .sort((a, b) => {
      const ha = typeof a.e.toc === 'number', hb = typeof b.e.toc === 'number';
      if (ha && hb) return (a.e.toc - b.e.toc) || (a.i - b.i);
      if (ha !== hb) return ha ? -1 : 1;
      return a.i - b.i;
    })
    .map(x => x.e);
}

function seenFileName_(workId) {
  return `${SEEN_FILE_PREFIX}${workId}.json`;
}

// 取得済みの話 ID の一覧（ドキュメントに書いた順）。ファイルが無い・読めなければ null。
function loadSeenIds_(workId) {
  try {
    const f = findFileInFolder(seenFileName_(workId));
    if (!f) return null;
    const ids = JSON.parse(f.getBlob().getDataAsString('UTF-8'));
    return Array.isArray(ids) ? ids.map(String) : null;
  } catch(e) {
    Logger.log(`取得済み一覧の読み込みに失敗: ${workId} / ${e}`);
    return null;
  }
}

// 取得済みの話 ID の一覧を保存する。成功したら true。
function saveSeenIds_(workId, ids) {
  try {
    return writeBuffer(ScriptApp.getOAuthToken(), seenFileName_(workId), JSON.stringify(ids)) !== false;
  } catch(e) {
    Logger.log(`取得済み一覧の保存に失敗: ${workId} / ${e}`);
    return false;
  }
}

// 番号の並びを「5、118〜120」の形にまとめる（フッターの「今回追記」用）
function formatEpisodeRanges_(nos) {
  const out = [];
  for (let i = 0; i < nos.length; i++) {
    let j = i;
    while (j + 1 < nos.length && nos[j + 1] === nos[j] + 1) j++;
    out.push(i === j ? String(nos[i]) : `${nos[i]}〜${nos[j]}`);
    i = j;
  }
  return out.join('、');
}

// 章タイトルの整形（改行・タブを空白にして前後を削る。全角スペースなど中の空白はそのまま）
function cleanChapterTitle_(t) {
  return String(t == null ? '' : t).replace(/[\r\n\t]+/g, ' ').trim();
}

// 直前の prepareFetch / prepareContinuation / seedResumeRecordAt_ が失敗した理由（失敗でなければ ''）。
//   「新着なし」と「目次を確認できなかった」を呼び出し側で区別するためのもの（同じ実行の中だけで使う）。
let _prepareIssue = '';
let _lastHttpError = ''; // 直前の fetchHtml の失敗内容（成功すれば ''）

function catalogIssueText_() {
  return /^HTTP (404|410)$/.test(_lastHttpError)
    ? '作品ページが見つかりません（削除・非公開の可能性）'
    : `目次を取得できません（${_lastHttpError || '原因不明'}）`;
}
const NO_EPISODES_ISSUE = '目次に話が見つかりません（削除・非公開の可能性）';

// 初回取得の準備。run 状態をセットしたら true、失敗なら false。
//   ※ 実際の取得開始（continuesFetch / トリガー）は呼び出し側が行う。
function prepareFetch(url, startEpisode, endEpisode) {
  _prepareIssue = '';
  const targetUrl = canonicalWorkUrl_(url || KAKUYOMU_URL);
  const startEp   = (startEpisode === undefined || startEpisode === null || startEpisode === '') ? START_EPISODE : Number(startEpisode);
  const endEp     = (endEpisode   === undefined || endEpisode   === null || endEpisode   === '') ? END_EPISODE   : Number(endEpisode);

  const workId = extractWorkId(targetUrl);
  if (!workId) { Logger.log('作品IDの取得失敗'); return false; }

  Logger.log(`作品ID: ${workId}`);

  const catalog = loadWorkCatalog_(targetUrl, workId);
  if (!catalog) { _prepareIssue = catalogIssueText_(); return false; }
  const title = catalog.title;
  const orderMode = orderModeForNewWork_(workId);
  const allEpisodes = orderMode === ORDER_MODE_TOC ? orderEpisodesByToc_(catalog.episodes) : catalog.episodes;

  Logger.log(`タイトル: ${title}`);
  Logger.log(`全エピソード数: ${allEpisodes.length}`);

  if (allEpisodes.length === 0) {
    Logger.log('エピソードが見つかりません。__NEXT_DATA__ を確認します。');
    if (catalog.nextData) Logger.log(JSON.stringify(catalog.nextData).substring(0, 3000));
    _prepareIssue = NO_EPISODES_ISSUE;
    return false;
  }

  const startIndex = Math.max(0, Math.min(startEp - 1, allEpisodes.length - 1));
  let   endEx      = (endEp > 0) ? Math.min(endEp, allEpisodes.length)
                                 : allEpisodes.length;
  if (endEx <= startIndex) {
    Logger.log(`END_EPISODE(${endEp}) が START_EPISODE(${startEp}) 以下です。設定を確認してください。`);
    return false;
  }
  const episodes = buildRunEpisodes_(allEpisodes, startIndex, endEx, true);

  // 目次順の作品は、開始話数より前（読み飛ばした話）を取得済みとして一覧を作り直す。
  //   今回取る話は finishRun で足す（途中で失敗したら、次の続き取得で取り直される）。
  if (orderMode === ORDER_MODE_TOC) saveSeenIds_(workId, allEpisodes.slice(0, startIndex).map(e => e.id));

  if (endEp > 0) {
    Logger.log(`【デバッグ】${startIndex + 1} 〜 ${endEx} 話のみ取得 (${episodes.length} 件)`);
  } else {
    Logger.log(`取得開始: ${startIndex + 1} 話目〜 (${episodes.length} 件)`);
  }

  const props = PropertiesService.getScriptProperties();
  clearRunState(props); // 前回の途中状態が残っていれば消す（記録RESUMEは残す）
  props.setProperties({
    WORK_ID:         workId,
    TITLE:           title,
    SOURCE_URL:      targetUrl,
    EPISODE_TOTAL:   String(endEx),                   // 取得済みとして記録する到達話数（続き取得の起点）
    LAST_EPISODE_ID: allEpisodes[endEx - 1].id,       // 続き取得の照合用（取得した最後の話）
    EPISODES:        JSON.stringify(episodes),
    NEXT_INDEX:      '0',
    PHASE:           PHASE_FETCHING,
    ORDER_MODE:      orderMode,
  });

  Logger.log('取得フェーズ準備完了');
  return true;
}

// ==========================================
// ①' 続き取得モード（記録の次の話から差分取得）
//   記録が無い場合は seedResumeRecord か startFetch を案内する。
// ==========================================
function startContinuation(url) {
  const props = PropertiesService.getScriptProperties();
  if (isRunActive_(props)) {
    const n = enqueueWork_(props, { url: url || KAKUYOMU_URL, mode: 'cont' });
    Logger.log(`実行中の取得があるため、キューに追加しました（順番待ち ${n} 件目）。`);
    return;
  }
  if (prepareContinuation(url || KAKUYOMU_URL)) continuesFetch();
}

// 索引（＝全 RESUME 記録）の全作品を、1作品ずつ順番に続き取得する。
//   1作品を完全に取り切ってから次へ進む（finishRun がキューを進める）。
//   新着が無い作品は飛ばす。
function startContinuationAll() {
  startContinuationAll_('');
}

// daily: 毎日の自動更新から始めるときは開始時刻（結果を画面上部に出すための印）。手動なら ''。
function startContinuationAll_(daily) {
  const markDaily = props => {
    if (daily) props.setProperty('BATCH_REPORT', JSON.stringify(Object.assign(loadBatchReport_(props), { daily: daily })));
  };
  const props = PropertiesService.getScriptProperties();

  let records = loadResumeRecords_();

  // 記録が無い場合（スクリプト作り替え等）は索引シートから復元を試みる
  if (records.length === 0) {
    Logger.log('続き取得記録がありません。索引シートからの復元を試みます。');
    if (rebuildRecordsFromSheet() > 0) records = loadResumeRecords_();
  }
  if (records.length === 0) { Logger.log('続き取得できる作品がありません。'); return; }

  const entries = records.map(r => ({ workId: r.workId, mode: 'cont' }));

  // 実行中なら全作品をキューの末尾に積むだけにする（現在の取得は止めない）
  if (isRunActive_(props)) {
    const n = pushBatchQueue_(props, entries);
    markDaily(props);
    Logger.log(`実行中の取得があるため、${entries.length} 作品をキューに追加しました（順番待ち計 ${n} 件）。`);
    return;
  }

  startBatch_(props, entries);
  markDaily(props);
  Logger.log(`一括続き取得：${entries.length} 作品の新着を順に確認します。`);
  continuesFetch(); // BATCH_NEXT 分岐が新着確認〜取得を進める
}

// バッチキューから次の作品を取り出し、取得の準備をする（新着確認 / 選択登録）。
//   呼ぶ前に PHASE を立てておくこと（目次取得の間も「実行中」に見せるため）。
//   返り値: BATCH_STARTED（run 状態をセットした。PHASE=FETCHING）
//           BATCH_EXHAUSTED（キューを使い切った）
//           BATCH_DEFERRED（時間切れ。トリガーは張り直し済みで PHASE は変えない）
//   キューは1作品取り出すごとに保存するので、途中で中断しても次回はその続きから確認できる。
//   キュー要素は {url, mode:'fetch'|'cont'|'seed', startEpisode?, endEpisode?, readCount?}。
//   旧形式（workId の文字列）も続き取得として受け付ける。
//   'seed' は目次取得だけして記録を保存し（本文は取得しない）、run 状態はセットせずに次のキュー
//   項目へ進む（選択登録。閲覧履歴・未読あり一覧から選んだ作品をまとめて一覧に追加する用途）。
function batchStartNext(props, startTime) {
  let queue = JSON.parse(props.getProperty('BATCH_QUEUE') || '[]');
  while (queue.length > 0) {
    if (typeof startTime === 'number' && Date.now() - startTime > TIMEOUT_THRESHOLD_MS) {
      Logger.log(`⏳ 確認の途中で時間切れ（残り ${queue.length} 作品）。次の実行枠で続きを確認します。`);
      ensureTriggerAfter();
      return BATCH_DEFERRED;
    }

    const entry = normalizeQueueEntry_(queue.shift());
    props.setProperty('BATCH_QUEUE', JSON.stringify(queue)); // 進捗（確認済み件数）はここで進む

    if (entry.mode === 'fetch') {
      if (!entry.url) { Logger.log('URLなし、スキップ（初回取得）'); continue; }
      Logger.log(`▼ 次の作品（初回取得）: ${entry.url}`);
      let prepared = false;
      try { prepared = prepareFetch(entry.url, entry.startEpisode, entry.endEpisode); }
      catch(e) { Logger.log(`初回取得の準備に失敗、スキップ: ${entry.url} / ${e}`); _prepareIssue = `確認中にエラー（${e}）`; }
      if (prepared) return markBatchStarted_(props);
      addBatchIssue_(props, extractWorkId(entry.url), `作品ID ${extractWorkId(entry.url)}`, _prepareIssue || '取得を始められませんでした');
      continue; // 準備できなければ次へ
    }

    if (entry.mode === 'seed') {
      if (!entry.url) { Logger.log('URLなし、スキップ（選択登録）'); continue; }
      Logger.log(`▼ 次の作品（選択登録）: ${entry.url}`);
      try {
        const result = seedResumeRecordAt_(entry.url, [], entry.readCount);
        if (result) {
          props.setProperty('BATCH_SEEDED', String(Number(props.getProperty('BATCH_SEEDED') || 0) + 1));
          Logger.log(`登録しました:「${result.title}」${result.total} / ${result.totalEpisodes} 話まで取得済み扱い`);
        } else {
          addBatchIssue_(props, extractWorkId(entry.url), `作品ID ${extractWorkId(entry.url)}`, _prepareIssue || '登録できませんでした');
        }
      } catch(e) {
        Logger.log(`選択登録に失敗: ${entry.url} / ${e}`);
        addBatchIssue_(props, extractWorkId(entry.url), `作品ID ${extractWorkId(entry.url)}`, `登録中にエラー（${e}）`);
      }
      continue; // run 状態はセットしない。次のキュー項目へ
    }

    // 続き取得：URL 指定があればそれを、無ければ記録から引く
    let url = entry.url;
    let label = url;
    const workId = entry.workId || extractWorkId(url || '');
    if (workId) {
      const rec = getResumeRecord(workId);
      if (rec && rec.url) { url = url || rec.url; label = rec.title || url || workId; }
    }
    if (!url) { Logger.log(`URL記録なし、スキップ: ${workId || '(不明)'}`); continue; }

    Logger.log(`▼ 次の作品: ${label}`);
    let contPrepared = false;
    try { contPrepared = prepareContinuation(url); }
    catch(e) { Logger.log(`続き取得の準備に失敗、スキップ: ${label} / ${e}`); _prepareIssue = `確認中にエラー（${e}）`; }
    if (contPrepared) return markBatchStarted_(props); // 新着あり → FETCHING
    // 新着なし・失敗 → 次の作品へ（目次を確認できなかった作品は「新着なし」と区別して結果に載せる）
    if (_prepareIssue) addBatchIssue_(props, workId || url, label, _prepareIssue);
  }
  return BATCH_EXHAUSTED;
}

// 新着のある作品が見つかった回数（結果表示用）を進める
function markBatchStarted_(props) {
  props.setProperty('BATCH_FETCHED', String(Number(props.getProperty('BATCH_FETCHED') || 0) + 1));
  return BATCH_STARTED;
}

// 続き取得の準備（URL指定）。run 状態をセットしたら true、新着なし/失敗なら false。
//   ※ 実際の取得開始（continuesFetch / トリガー）は呼び出し側が行う。
//   目次を確認できなかったら、理由を _prepareIssue と記録の印（issue）に残す。確認できて新着なしなら印を外す。
function prepareContinuation(url) {
  _prepareIssue = '';
  const workId = extractWorkId(url);
  if (!workId) { Logger.log('作品IDの取得失敗: ' + url); return false; }
  url = canonicalWorkUrl_(url);

  const rec = getResumeRecord(workId);
  if (!rec) {
    Logger.log('続き取得の記録がありません: ' + url);
    Logger.log('・初めてなら startFetch、既存なら seedResumeRecord を先に実行してください。');
    return false;
  }
  Logger.log(`記録: ${rec.total} 話まで取得済み（${rec.updatedAt}）`);

  const catalog = loadWorkCatalog_(url, workId);
  if (!catalog) { _prepareIssue = catalogIssueText_(); setRecordIssue_(workId, _prepareIssue); return false; }
  const title = catalog.title;
  const tocMode = rec.order === ORDER_MODE_TOC;
  const allEpisodes = tocMode ? orderEpisodesByToc_(catalog.episodes) : catalog.episodes;
  if (allEpisodes.length === 0) {
    Logger.log('エピソードが見つかりません。');
    _prepareIssue = NO_EPISODES_ISSUE;
    setRecordIssue_(workId, _prepareIssue);
    return false;
  }

  if (tocMode) {
    const started = prepareTocContinuation_(rec, workId, url, title, allEpisodes);
    if (!started) setRecordIssue_(workId, '');
    return started;
  }

  // 起点の決定：末尾エピソードIDが現在の一覧にあればその次から。
  // 無ければ（削除・並び替え等）記録の話数を起点にフォールバック。
  let startIndex;
  if (rec.lastEpisodeId) {
    const idx = allEpisodes.findIndex(e => e.id === rec.lastEpisodeId);
    startIndex = (idx >= 0) ? idx + 1 : (rec.total || 0);
  } else {
    startIndex = rec.total || 0;
  }
  startIndex = Math.max(0, Math.min(startIndex, allEpisodes.length));

  if (startIndex >= allEpisodes.length) {
    Logger.log(`新着なし。現在 ${allEpisodes.length} 話 / 記録 ${rec.total} 話。`);
    setRecordIssue_(workId, '');
    return false;
  }

  const episodes = buildRunEpisodes_(allEpisodes, startIndex, allEpisodes.length, false);
  Logger.log(`続き取得: ${startIndex + 1} 〜 ${allEpisodes.length} 話 (${episodes.length} 件)`);

  const props = PropertiesService.getScriptProperties();
  clearRunState(props); // BATCH_MODE/BATCH_QUEUE は RUN_STATE_KEYS 外なので保持される
  props.setProperties({
    WORK_ID:         workId,
    TITLE:           title,
    SOURCE_URL:      url,
    EPISODE_TOTAL:   String(allEpisodes.length),
    LAST_EPISODE_ID: allEpisodes[allEpisodes.length - 1].id,
    EPISODES:        JSON.stringify(episodes),
    NEXT_INDEX:      '0',
    PHASE:           PHASE_FETCHING,
    CONTINUATION:    '1',
    CONT_FROM:       String(startIndex + 1),
    CONT_TO:         String(allEpisodes.length),
    DOC_IDS:         JSON.stringify(rec.docIds || []),   // 追記対象の既存ドキュメント
    CONT_LAST_CURSOR: String(rec.lastCursor || 0),       // 末尾ドキュメントの追記起点
  });
  Logger.log('続き取得フェーズ準備完了');
  return true;
}

// 目次順の作品の続き取得：目次にあって、まだ取っていない話をすべて取る（目次上の位置の順）。
//   取得済み一覧が無い・記録の件数より少ない（書き込みに失敗した）ときは、
//   「最後に取った話（lastEpisodeId）まで」を取得済みとみなして補い、重複して取らないことを優先する。
function prepareTocContinuation_(rec, workId, url, title, allEpisodes) {
  let seen = loadSeenIds_(workId);
  if (!seen || seen.length < (Number(rec.seenCount) || 0)) {
    const idx = rec.lastEpisodeId ? allEpisodes.findIndex(e => e.id === rec.lastEpisodeId) : -1;
    const upto = (idx >= 0) ? idx + 1 : Math.min(Number(rec.total) || 0, allEpisodes.length);
    const merged = (seen || []).slice();
    const has = {};
    merged.forEach(id => { has[id] = true; });
    allEpisodes.slice(0, upto).forEach(e => { if (!has[e.id]) { has[e.id] = true; merged.push(e.id); } });
    Logger.log(`取得済み一覧が${seen ? '不足' : '見つからない'}ため、最後に取った話までを取得済みとして補いました（${merged.length} 件）。`);
    seen = merged;
    saveSeenIds_(workId, seen);
  }
  const seenSet = {};
  seen.forEach(id => { seenSet[id] = true; });

  const indices = [];
  allEpisodes.forEach((e, i) => { if (!seenSet[e.id]) indices.push(i); });
  if (indices.length === 0) {
    Logger.log(`新着なし。現在 ${allEpisodes.length} 話（取得済み ${seen.length} 件）。`);
    return false;
  }

  // ドキュメント末尾で続いている章 = 最後に書いた話（一覧の末尾から）が属する章
  const byId = {};
  allEpisodes.forEach(e => { byId[e.id] = e; });
  let current = '';
  for (let k = seen.length - 1; k >= 0; k--) {
    const e = byId[seen[k]];
    if (e && e.chapter) { current = e.chapter; break; }
  }
  const episodes = buildRunEpisodesAt_(allEpisodes, indices, current);
  const nos = episodes.map(e => e.no);
  const ranges = formatEpisodeRanges_(nos);
  Logger.log(`続き取得（目次順）: ${ranges} 話 (${episodes.length} 件)`);

  const props = PropertiesService.getScriptProperties();
  clearRunState(props);
  props.setProperties({
    WORK_ID:         workId,
    TITLE:           title,
    SOURCE_URL:      url,
    EPISODE_TOTAL:   String(allEpisodes.length),
    LAST_EPISODE_ID: allEpisodes[allEpisodes.length - 1].id,
    EPISODES:        JSON.stringify(episodes),
    NEXT_INDEX:      '0',
    PHASE:           PHASE_FETCHING,
    CONTINUATION:    '1',
    CONT_FROM:       String(nos[0]),
    CONT_TO:         String(nos[nos.length - 1]),
    CONT_RANGES:     ranges,
    DOC_IDS:         JSON.stringify(rec.docIds || []),
    CONT_LAST_CURSOR: String(rec.lastCursor || 0),
    ORDER_MODE:      ORDER_MODE_TOC,
  });
  Logger.log('続き取得フェーズ準備完了');
  return true;
}

// ==========================================
// 続き取得の現在地を記録する（ブートストラップ用）
//   「現在の全話を取得済み」とみなして記録する。記録が無い既存作品に対し、
//   再取得せず続き取得を始められるようにするための一度きりの関数。
//   ※ 既存ドキュメントが現時点より前なら、続きに既読分が混じる可能性あり。
// ==========================================
function seedResumeRecord(url, existingDocIds) {
  // 既にある取得済みドキュメントのIDを渡すと、続き取得時にそのドキュメント（末尾のもの）
  // へ追記します。省略時は下の配列（初期値は空＝続き取得時に新規作成）を使う。
  const docIds = existingDocIds || [
    // '1AbCdEf...既存ドキュメントID...',
  ];

  logRemovedWarning_(url || KAKUYOMU_URL);
  const result = seedResumeRecordAt_(url, docIds);
  if (!result) return;
  Logger.log(`現在地を記録しました:「${result.title}」${result.totalEpisodes} 話 / 既存ドキュメント ${docIds.length} 件`);
  Logger.log('以降は startContinuation で続きだけ取得できます。');
  try { updateIndexSpreadsheet(); } catch(e) { Logger.log('索引シート更新エラー: ' + e); }
}

// seedResumeRecord の本体（読了済み話数を指定できる版）。
//   readCount 省略時は「現在の全話を取得済み」とみなす（seedResumeRecord と同じ挙動）。
//   readCount を指定すると「そこまでは取得済み・そこから先を続き取得の対象にする」記録になる
//   （閲覧履歴・未読あり一覧から選んで登録するとき、既読分をスキップするために使う）。
//   索引シートの更新はしない（呼び出し側でまとめて1回行う）。
function seedResumeRecordAt_(url, existingDocIds, readCount) {
  _prepareIssue = '';
  const targetUrl = canonicalWorkUrl_(url || KAKUYOMU_URL);
  const docIds = existingDocIds || [];

  const workId = extractWorkId(targetUrl);
  if (!workId) { Logger.log('作品IDの取得失敗: ' + targetUrl); return null; }

  const catalog = loadWorkCatalog_(targetUrl, workId);
  if (!catalog) { _prepareIssue = catalogIssueText_(); return null; }
  const title = catalog.title;
  // 既存ドキュメントを紐付ける場合は、そのドキュメントの並び（従来の公開日時順）に合わせて従来どおり
  const orderMode = docIds.length > 0 ? '' : orderModeForNewWork_(workId);
  const allEpisodes = orderMode === ORDER_MODE_TOC ? orderEpisodesByToc_(catalog.episodes) : catalog.episodes;
  if (allEpisodes.length === 0) {
    Logger.log('エピソードが見つかりません: ' + targetUrl);
    _prepareIssue = NO_EPISODES_ISSUE;
    return null;
  }

  const total = (readCount === undefined || readCount === null)
    ? allEpisodes.length
    : Math.max(0, Math.min(Number(readCount), allEpisodes.length));

  // 既存ドキュメントがあれば末尾cursorを先取りして記録（続き取得時の追記起点）
  let lastCursor = 0;
  if (docIds.length > 0) {
    try { lastCursor = getDocEndCursor(docIds[docIds.length - 1]); }
    catch(e) { Logger.log('末尾cursorの先取りに失敗（続き取得時にバックフィルします）: ' + e); }
  }

  const rec = {
    title:         title,
    url:           targetUrl,
    total:         total,
    lastEpisodeId: total > 0 ? allEpisodes[total - 1].id : '',
    docIds:        docIds,
    lastCursor:    lastCursor,
    updatedAt:     Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
  };
  if (orderMode === ORDER_MODE_TOC) {
    // 目次順で total 話目までを取得済み（既読）として一覧を作る
    saveSeenIds_(workId, allEpisodes.slice(0, total).map(e => e.id));
    rec.order = ORDER_MODE_TOC;
    rec.seenCount = total;
  }
  saveResumeRecord(workId, rec);
  return { workId: workId, title: title, total: total, totalEpisodes: allEpisodes.length };
}

// ==========================================
// 索引スプレッドシートの更新（フォルダ内に1つ、全作品の一覧）
//   1作品1行。ファイルは横方向に列を伸ばして全冊リンク（上限なし）。
//   IDは INDEX_SHEET_ID に保持して同じファイルを更新。
// ==========================================

// 一覧の並び順（最終更新の新しい順）。索引シートと Web UI で共通に使う。
//   updatedAt は分単位（'yyyy-MM-dd HH:mm'）までしか持たないため、一括続き取得のように
//   複数作品が同じ分に完了すると比較結果が同値になる。その場合の順序は元の配列順
//   （= Object.keys(getProperties()) の順で、呼び出しごとに同じ保証がない）任せになり、
//   再描画のたびに行が入れ替わって見える。タイトル・作品IDまで見て順序を一意に確定させる。
function compareWorksForDisplay_(a, b) {
  const byUpdated = (b.updatedAt || '').localeCompare(a.updatedAt || '');
  if (byUpdated !== 0) return byUpdated;
  const byTitle = (a.title || '').localeCompare(b.title || '');
  if (byTitle !== 0) return byTitle;
  return (a.workId || '').localeCompare(b.workId || '');
}

function updateIndexSpreadsheet() {
  const records = loadResumeRecords_()
    .map(({ workId, rec }) => Object.assign({ workId: workId }, rec))
    .sort(compareWorksForDisplay_);

  const ss    = openOrCreateIndexSpreadsheet_();
  const sheet = resetIndexSheet_(ss);
  const rows  = buildIndexRows_(records);
  writeIndexRows_(sheet, rows);

  // 削除済みタブは表示用の付属物。失敗しても索引本体（記録の復旧手段）の更新は済ませておく。
  const removed = loadRemovedRecords_()
    .map(({ workId, rec }) => Object.assign({ workId: workId }, rec))
    .sort(compareRemovedForDisplay_);
  try { writeRemovedSheet_(ss, removed); }
  catch(e) { Logger.log('削除済みタブの更新エラー: ' + e); }

  Logger.log(`索引スプレッドシートを更新: ${records.length} 作品（削除済み ${removed.length} 作品）→ ${ss.getUrl()}`);
}

// 削除済みタブ（索引スプレッドシート内）。一覧から削除した作品を表示する。
//   表示専用（復元には使わない）。無ければ末尾に作る。
function buildRemovedRows_(records) {
  const rows = [['短縮作品名', '作品タイトル', '削除時点の話数', '削除日時', '元URL']];
  records.forEach(r => {
    const title = r.title || '(無題)';
    rows.push([
      shortenTitleForFileName_(title),
      title,
      Number(r.total) || 0,
      r.removedAt || '',
      r.url ? `=HYPERLINK("${r.url}","開く")` : '',
    ]);
  });
  return rows;
}

function writeRemovedSheet_(ss, records) {
  let sheet = ss.getSheetByName(REMOVED_SHEET_TAB_NAME);
  if (!sheet) sheet = ss.insertSheet(REMOVED_SHEET_TAB_NAME, ss.getSheets().length);
  sheet.clear();

  const rows = buildRemovedRows_(records);
  const cols = rows[0].length;
  sheet.getRange(1, 1, rows.length, cols).setValues(rows);
  sheet.getRange(1, 1, 1, cols)
       .setBackground('#5A5A5A').setFontColor('#FFFFFF')
       .setFontWeight('bold').setHorizontalAlignment('center');
  sheet.setFrozenRows(1);
  sheet.setColumnWidth(1, 200); // 短縮作品名
  sheet.setColumnWidth(2, 340); // 作品タイトル
  sheet.setColumnWidth(3, 110); // 削除時点の話数
  sheet.setColumnWidth(4, 150); // 削除日時
  sheet.setColumnWidth(5, 70);  // 元URL
}

// INDEX_SHEET_ID のスプレッドシートを開く。無い・ゴミ箱なら新規作成して ID を保存する。
function openOrCreateIndexSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const ssId  = props.getProperty('INDEX_SHEET_ID');
  if (ssId) {
    try { if (!DriveApp.getFileById(ssId).isTrashed()) return SpreadsheetApp.openById(ssId); }
    catch(e) { /* 開けなければ作り直す */ }
  }
  const ss = SpreadsheetApp.create(INDEX_SHEET_NAME);
  try { DriveApp.getFileById(ss.getId()).moveTo(getTargetFolder()); }
  catch(e) { Logger.log('索引シートのフォルダ移動失敗: ' + e); }
  props.setProperty('INDEX_SHEET_ID', ss.getId());
  return ss;
}

// 索引タブを取得し、フィルターと内容を消して書き込める状態にする。
function resetIndexSheet_(ss) {
  let sheet = ss.getSheetByName(INDEX_SHEET_TAB_NAME);
  if (!sheet) { sheet = ss.getSheets()[0]; sheet.setName(INDEX_SHEET_TAB_NAME); }
  const oldFilter = sheet.getFilter();
  if (oldFilter) oldFilter.remove();
  sheet.clear();
  return sheet;
}

// 索引の2次元配列（先頭行はヘッダー）を作る。ファイル列は最大分冊数ぶん横に伸ばす。
//   列を増減させたら parseIndexSheetRow_ も合わせて直すこと。
function buildIndexRows_(records) {
  const maxDocs = records.reduce((m, r) => Math.max(m, (r.docIds || []).length), 1);
  const headers = ['短縮作品名', '作品タイトル', '話数', 'ファイル数', '最終更新', '元URL'];
  for (let i = 1; i <= maxDocs; i++) headers.push(`ファイル${i}`);

  const rows = [headers];
  records.forEach(r => {
    const docIds = r.docIds || [];
    const title  = r.title || '(無題)';
    const row = [
      shortenTitleForFileName_(title), // 表示専用。正タイトルは次列にそのまま残す
      title,
      (r.total != null ? r.total : ''),
      docIds.length,
      r.updatedAt || '',
      r.url ? `=HYPERLINK("${r.url}","開く")` : '',
    ];
    for (let i = 0; i < maxDocs; i++) {
      row.push(i < docIds.length
        ? `=HYPERLINK("https://docs.google.com/document/d/${docIds[i]}","${i + 1}冊目")`
        : '');
    }
    rows.push(row);
  });
  return rows;
}

// 行を書き込み、ヘッダー装飾・行固定・余分な行列の削除・フィルター・列幅を整える。
function writeIndexRows_(sheet, rows) {
  const totalCols = rows[0].length;

  if (totalCols > sheet.getMaxColumns()) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), totalCols - sheet.getMaxColumns());
  }
  if (rows.length > sheet.getMaxRows()) {
    sheet.insertRowsAfter(sheet.getMaxRows(), rows.length - sheet.getMaxRows());
  }
  sheet.getRange(1, 1, rows.length, totalCols).setValues(rows);

  sheet.getRange(1, 1, 1, totalCols)
       .setBackground('#1F3864').setFontColor('#FFFFFF')
       .setFontWeight('bold').setHorizontalAlignment('center');
  sheet.setFrozenRows(1);

  const maxC = sheet.getMaxColumns();
  if (maxC > totalCols) sheet.deleteColumns(totalCols + 1, maxC - totalCols);
  const maxR = sheet.getMaxRows();
  if (maxR > rows.length) sheet.deleteRows(rows.length + 1, maxR - rows.length);

  sheet.getRange(1, 1, rows.length, totalCols).createFilter();

  sheet.setColumnWidth(1, 200); // 短縮作品名
  sheet.setColumnWidth(2, 340); // 作品タイトル
  sheet.setColumnWidth(3, 64);  // 話数
  sheet.setColumnWidth(4, 84);  // ファイル数
  sheet.setColumnWidth(5, 150); // 最終更新
  sheet.setColumnWidth(6, 70);  // 元URL
  if (totalCols >= 7) sheet.setColumnWidths(7, totalCols - 6, 72); // ファイル1..N
}

// 索引スプレッドシートを今すぐ再生成
function rebuildIndex() {
  updateIndexSpreadsheet();
}

// =HYPERLINK("url","label") から url を取り出す
function extractHyperlinkUrl(formula) {
  if (!formula) return '';
  const m = String(formula).match(/HYPERLINK\(\s*"([^"]+)"/i);
  return m ? m[1] : '';
}

// フォルダ内のスプレッドシートを開く（Scriptプロパティの ID → 無ければフォルダ内を名前で検索）。
//   見つからなければ null。見つかった場合はプロパティに ID を書き戻す。
function findOrLocateSpreadsheet_(propKey, fileName) {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const ssId = props.getProperty(propKey);
  if (ssId) {
    try { if (!DriveApp.getFileById(ssId).isTrashed()) ss = SpreadsheetApp.openById(ssId); }
    catch(e) { ss = null; }
  }
  if (!ss) {
    try {
      const it = getTargetFolder().getFilesByName(fileName);
      if (it.hasNext()) {
        const f = it.next();
        ss = SpreadsheetApp.openById(f.getId());
        props.setProperty(propKey, f.getId());
      }
    } catch(e) { Logger.log(`${fileName} 検索エラー: ` + e); }
  }
  return ss;
}

function findIndexSheet_() {
  return findOrLocateSpreadsheet_('INDEX_SHEET_ID', INDEX_SHEET_NAME);
}

// 索引シートの1行をパースする。
//   列: 0:短縮作品名(表示専用・記録には使わない) 1:作品タイトル 2:話数 3:ファイル数
//       4:最終更新 5:元URL 6..:ファイル
//   ※ 列位置を決め打ちしているので、updateIndexSpreadsheet の列を増減したら必ずここも直す。
//   無効な行（タイトル/URL/作品ID のいずれかが取れない）なら null。
function parseIndexSheetRow_(values, formulas, r) {
  const title = values[r][1];
  if (!title) return null;
  const url = extractHyperlinkUrl(formulas[r][5]) || String(values[r][5] || '');
  if (!url) return null;
  const workId = extractWorkId(url);
  if (!workId) return null;

  const docIds = [];
  for (let c = 6; c < values[r].length; c++) {
    const link = extractHyperlinkUrl(formulas[r][c]);
    if (link) {
      const m = link.match(/document\/d\/([a-zA-Z0-9_-]+)/);
      if (m) docIds.push(m[1]);
    }
  }
  return {
    workId: workId, title: String(title), url: url, docIds: docIds,
    total: Number(values[r][2]) || 0, updatedAt: String(values[r][4] || ''),
  };
}

// ==========================================
// 索引スプレッドシートから RESUME 記録を復元する。
//   スクリプトを作り替えて記録（Scriptプロパティ）を失った場合などに、
//   フォルダ内の索引シートを読んで作品一覧・URL・ドキュメントIDを復元する。
//   lastEpisodeId は不明（話数で照合）、lastCursor は0（続き取得時にバックフィル）。
//   既存の記録も無条件に上書きする（全面復元用）。差分だけ反映したい場合は
//   syncResumeRecordsFromSheet を使うこと。
//   復元件数を返す。
// ==========================================
function rebuildRecordsFromSheet() {
  const ss = findIndexSheet_();
  if (!ss) { Logger.log('索引シートが見つかりません。'); return 0; }

  const sheet    = ss.getSheetByName(INDEX_SHEET_TAB_NAME) || ss.getSheets()[0];
  const range    = sheet.getDataRange();
  const values   = range.getValues();
  const formulas = range.getFormulas();
  if (values.length < 2) { Logger.log('索引シートにデータがありません。'); return 0; }

  let restored = 0;
  for (let r = 1; r < values.length; r++) {
    const row = parseIndexSheetRow_(values, formulas, r);
    if (!row) continue;

    saveResumeRecord(row.workId, {
      title:         row.title,
      url:           row.url,
      total:         row.total,
      lastEpisodeId: '',            // 不明 → 続き取得は話数フォールバックで起点判定
      docIds:        row.docIds,
      lastCursor:    0,             // 不明 → 続き取得時に実ファイルからバックフィル
      updatedAt:     row.updatedAt,
    });
    restored++;
  }
  Logger.log(`索引シートから ${restored} 作品の記録を復元しました。`);
  return restored;
}

// ==========================================
// 索引スプレッドシートを正として、続き取得の一覧（RESUME_ 記録）と差分だけ同期する。
//   - シートにあって記録が無い行 → 追加。Kakuyomu から現在地を取得して記録する
//     （ファイル列に既存ドキュメントへの =HYPERLINK() があれば docIds として引き継ぐ）。
//   - 記録にあってシートに行が無い作品 → 削除（記録のみ。ドキュメント自体は残る）。
//   - 両方にある作品 → 記録側の内容（lastEpisodeId・lastCursor 等）はそのまま変更しない。
//     シート側でタイトル等を手で書き換えても、次の updateIndexSpreadsheet で記録側の値に戻る。
//   スプレッドシートの行を手で追加・削除するだけで、続き取得の一覧を管理できるようにするための関数。
// ==========================================
function syncResumeRecordsFromSheet() {
  const props = PropertiesService.getScriptProperties();
  // 記録そのものを書き換える操作なので、取得系と違いキューには積まず実行中は断る
  if (isRunActive_(props)) {
    Logger.log('別の取得が進行中です。完了後に実行してください（checkProgress で確認）。');
    return;
  }

  const ss = findIndexSheet_();
  if (!ss) { Logger.log('索引シートが見つかりません。'); return; }

  const sheet    = ss.getSheetByName(INDEX_SHEET_TAB_NAME) || ss.getSheets()[0];
  const range    = sheet.getDataRange();
  const values   = range.getValues();
  const formulas = range.getFormulas();

  const sheetWorks = {}; // workId -> {title, url, docIds, ...}
  for (let r = 1; r < values.length; r++) {
    const row = parseIndexSheetRow_(values, formulas, r);
    if (row) sheetWorks[row.workId] = row;
  }

  const recordWorkIds = loadResumeRecords_().map(r => r.workId);

  // 記録にあってシートに行が無い作品 → 削除
  let removed = 0;
  recordWorkIds.forEach(workId => {
    if (sheetWorks[workId]) return;
    const rec = getResumeRecord(workId);
    markRemoved_(props, workId, rec); // 行を消すのも「一覧から削除」なので削除済みリストに残す
    props.deleteProperty(resumeKey(workId));
    Logger.log(`[削除] シートから行が消えたため一覧から除外:「${(rec && rec.title) || workId}」`);
    removed++;
  });

  // シートにあって記録が無い作品 → 追加（Kakuyomuから現在地を取得）
  let added = 0;
  Object.keys(sheetWorks).forEach(workId => {
    if (getResumeRecord(workId)) return; // 既存はそのまま（lastEpisodeId等を保持）

    const w = sheetWorks[workId];
    Logger.log(`[追加] 新規行を検出:「${w.title}」(${w.url}) を取得します…`);

    const catalog = loadWorkCatalog_(w.url, workId);
    if (!catalog) { Logger.log('  → 取得失敗のためスキップ'); return; }
    const title       = catalog.title || w.title;
    const allEpisodes = catalog.episodes;
    if (allEpisodes.length === 0) { Logger.log('  → エピソードが見つからないためスキップ'); return; }

    let lastCursor = 0;
    if (w.docIds.length > 0) {
      try { lastCursor = getDocEndCursor(w.docIds[w.docIds.length - 1]); }
      catch(e) { Logger.log('  → 末尾cursorの先取りに失敗（続き取得時にバックフィルします）: ' + e); }
    }

    saveResumeRecord(workId, {
      title:         title,
      url:           w.url,
      total:         allEpisodes.length,
      lastEpisodeId: allEpisodes[allEpisodes.length - 1].id,
      docIds:        w.docIds,
      lastCursor:    lastCursor,
      updatedAt:     Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
    });
    Logger.log(`  → 追加しました:「${title}」${allEpisodes.length} 話 / 既存ドキュメント ${w.docIds.length} 件`);
    added++;
  });

  Logger.log(`同期完了: 追加 ${added} 件 / 削除 ${removed} 件`);
  if (added > 0 || removed > 0) {
    try { updateIndexSpreadsheet(); } catch(e) { Logger.log('索引シート更新エラー: ' + e); }
  }
}

// 続き取得記録の確認（引数省略時は KAKUYOMU_URL の作品）
function checkResume(url) {
  const targetUrl = url || KAKUYOMU_URL;
  const workId = extractWorkId(targetUrl);
  if (!workId) { Logger.log('作品IDの取得失敗'); return; }
  const rec = getResumeRecord(workId);
  if (!rec) { Logger.log('この作品の続き取得記録はありません。'); return; }
  Logger.log(JSON.stringify(rec, null, 2));
}

// 保存済みの全作品の続き取得記録を一覧表示（作品をまたいで残っていることの確認用）
function listResumeRecords() {
  const records = loadResumeRecords_();
  if (records.length === 0) { Logger.log('続き取得記録はありません。'); return; }

  Logger.log(`続き取得記録: ${records.length} 作品`);
  records.forEach(({ workId, rec }) => {
    Logger.log(`- [${workId}] ${rec.title || ''} : ${rec.total || '?'} 話 (${rec.updatedAt || ''})`);
  });
}

// ==========================================
// 続き取得の一覧から作品を外す（引数省略時は KAKUYOMU_URL の作品）
//   記録（RESUME_<workId>）を削除するだけで、取得済みの Google ドキュメント自体は削除しない。
//   索引スプレッドシートもあわせて更新するので、実行後は一覧から消えて見える。
//   外した作品は削除済みリスト（REMOVED_<workId>）に残し、再取得・再登録の前に確認を出す。
//   ※ 再度追加したい場合は seedResumeRecord を実行する（削除済みリストからは自動で外れる）。
// ==========================================
function clearResumeRecord(url) {
  const targetUrl = url || KAKUYOMU_URL;
  const workId = extractWorkId(targetUrl);
  if (!workId) { Logger.log('作品IDの取得失敗'); return; }

  const rec = getResumeRecord(workId);
  if (!rec) { Logger.log('この作品の続き取得記録はありません。'); return; }

  const props = PropertiesService.getScriptProperties();
  markRemoved_(props, workId, rec);
  props.deleteProperty(resumeKey(workId));
  Logger.log(`続き取得の一覧から削除しました:「${rec.title || workId}」（ドキュメント自体は削除していません。削除済みリストに記録しました）`);
  try { updateIndexSpreadsheet(); } catch(e) { Logger.log('索引シート更新エラー: ' + e); }
}

// ==========================================
// ② 継続実行（トリガーから自動呼び出し）
// ==========================================
function continuesFetch() {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10 * 1000);
  } catch(e) {
    Logger.log('別の実行が進行中のためスキップします。');
    return;
  }

  const startTime = Date.now();

  try {
    const props = PropertiesService.getScriptProperties();
    const phase = props.getProperty('PHASE');

    if (phase === PHASE_DONE) {
      Logger.log('既に完了済みです。トリガーを削除します。');
      deleteTrigger();
      clearRunState(props);
      return;
    }
    if (!isRunActive_(props)) {
      Logger.log('進捗データなし。トリガーを削除します。');
      deleteTrigger();
      return;
    }

    props.setProperty('RUN_BEAT', String(startTime));
    ensureTriggerAfter(RUN_WATCHDOG_MS); // 保険。正常に終われば、次の予約に置き換わるか、完了時に消える
    const attempt = countRunAttempt_(props);
    if (attempt > RUN_MAX_ATTEMPTS) {
      abandonRun_(props, '処理が時間内に終わりませんでした');
      return;
    }
    try {
      runPhase_(props, phase, startTime);
      props.deleteProperty('RUN_GUARD');
    } catch(e) {
      recoverFromRunError_(props, e);
    }
  } finally {
    lock.releaseLock();
  }
}

function runPhase_(props, phase, startTime) {
  if (phase !== PHASE_BATCH_NEXT && !props.getProperty('WORK_ID')) {
    // 作品の完了処理（clearRunState）の直後に打ち切られたとき。取るものは無いので次の作品へ
    Logger.log('この作品の処理は終わっています。次へ進みます。');
    advanceAfterRun_(props, startTime);
  } else if (phase === PHASE_FETCHING) {
    runFetchPhase(props, startTime);
  } else if (phase === PHASE_BUILD) {
    runBuildPhase(props, startTime);
  } else if (phase === PHASE_BATCH_NEXT) {
    // 一括続き取得：キューの作品を順に新着確認し、見つかればそのまま取得に入る
    const result = batchStartNext(props, startTime);
    if (result === BATCH_STARTED) {
      runFetchPhase(props, startTime);
    } else if (result === BATCH_EXHAUSTED) {
      finishBatch_(props);
      props.setProperty('PHASE', PHASE_DONE);
      deleteTrigger();
    }
    // BATCH_DEFERRED: トリガーは張り直し済み。PHASE は BATCH_NEXT のまま次回に続く
  }
}

// ==========================================
// 止まったままにしない仕組み
//   取得は「次のトリガーが続きを実行する」ことで進むので、例外や 6 分の打ち切りで次のトリガーを
//   張れずに終わると、PHASE が「実行中」のまま永久に止まる（以後の自動更新も順番待ちに積むだけになる）。
//   ① continuesFetch の最初に保険のトリガー（RUN_WATCHDOG_MS 後）を張る … 打ち切りへの備え
//   ② 例外は捕まえて、間隔を空けて再試行する（RUN_RETRY_DELAYS_MS）
//   ③ 同じ場所（runSignature_）で RUN_MAX_ATTEMPTS 回失敗したら、その作品を諦めて次へ進む（abandonRun_）
//   回数は RUN_GUARD に { sig, n } で持つ。開始時に数えるので、打ち切りで終わった回も数に入る。
//   正常に終われば消し、少しでも進んでいれば（sig が変われば）1 から数え直す。
// ==========================================
function runSignature_(props) {
  const phase = props.getProperty('PHASE');
  const keys = (phase === PHASE_BATCH_NEXT)
    ? [String(props.getProperty('BATCH_QUEUE') || '').length]
    : ['WORK_ID', 'NEXT_INDEX', 'BUILD_DOC_ID', 'BUILD_BUF_INDEX', 'BUILD_FOOTER_DONE'].map(k => props.getProperty(k) || '');
  return [phase].concat(keys).join('|');
}

function countRunAttempt_(props) {
  const sig = runSignature_(props);
  let g = null;
  try { g = JSON.parse(props.getProperty('RUN_GUARD') || 'null'); } catch(e) { /* 数え直す */ }
  const n = (g && g.sig === sig) ? g.n + 1 : 1;
  props.setProperty('RUN_GUARD', JSON.stringify({ sig: sig, n: n }));
  return n;
}

function recoverFromRunError_(props, err) {
  Logger.log('⚠ 処理中にエラー: ' + (err && err.stack || err));
  const g = JSON.parse(props.getProperty('RUN_GUARD') || 'null');
  const sig = runSignature_(props);
  let n = (g && g.sig === sig) ? g.n : 1; // この実行の間に進んでいたら、新しい場所での 1 回目
  props.setProperty('RUN_GUARD', JSON.stringify({ sig: sig, n: n }));
  if (n >= RUN_MAX_ATTEMPTS) {
    abandonRun_(props, `エラーが続きました（${err && err.message || err}）`);
    return;
  }
  ensureTriggerAfter(RUN_RETRY_DELAYS_MS[n - 1]);
  Logger.log(`再試行します（${n} / ${RUN_MAX_ATTEMPTS} 回目の失敗）。`);
}

// 進行中の作品を諦めて、順番待ちの次へ進む（無ければ終了する）。
//   書き込み前なら記録はそのまま（次の続き取得で取り直される）。書き込みの途中なら、書けたバッファまでを
//   取得済みとして記録する（記録しないと、次の続き取得で同じ話が二重に追記される）。
//   ここで例外を出すと諦めること自体ができなくなるので、各段階を個別に try で包む。
function abandonRun_(props, reason) {
  const phase  = props.getProperty('PHASE');
  const workId = props.getProperty('WORK_ID');
  const title  = props.getProperty('TITLE') || workId || '';
  Logger.log(`✖ 取得を中断します: ${phase} / ${title} / ${reason}`);

  if (phase === PHASE_BATCH_NEXT) {
    try { addBatchIssue_(props, '-', '一括続き取得', `残りの作品を確認できませんでした: ${reason}`); } catch(e) { Logger.log(e); }
    props.setProperty('BATCH_QUEUE', '[]');
  } else if (workId) {
    let saved = false;
    if (phase === PHASE_BUILD) {
      try { saved = savePartialBuild_(props, workId); } catch(e) { Logger.log('途中までの記録に失敗: ' + e); }
    }
    const text = `取得を中断しました（${saved ? '書き込めた話まで記録' : '次回やり直します'}）: ${reason}`;
    try { setRecordIssue_(workId, text); } catch(e) { Logger.log(e); }
    try { reportRunIssue_(props, workId, title, text); } catch(e) { Logger.log(e); }
    try { cleanupBufferFiles(workId); } catch(e) { Logger.log('バッファの掃除に失敗: ' + e); }
  }
  clearRunState(props);

  if (props.getProperty('BATCH_MODE') === '1') {
    let rest = [];
    try { rest = JSON.parse(props.getProperty('BATCH_QUEUE') || '[]'); } catch(e) { /* 壊れていれば終える */ }
    if (rest.length > 0) {
      props.setProperty('PHASE', PHASE_BATCH_NEXT);
      ensureTriggerAfter();
      return;
    }
    finishBatch_(props);
  }
  props.setProperty('PHASE', PHASE_DONE);
  deleteTrigger();
}

// 書き込みの途中で諦めるとき、書けたバッファまでを記録する。1 つも書けていなければ false
//   （この run で作った、見出しだけのドキュメントはゴミ箱へ）。
function savePartialBuild_(props, workId) {
  const episodes = JSON.parse(props.getProperty('EPISODES') || '[]');
  const docIds   = JSON.parse(props.getProperty('DOC_IDS') || '[]');
  const written  = Math.min(Number(props.getProperty('BUILD_BUF_INDEX') || 0) * EPISODES_PER_BUFFER, episodes.length);
  if (written === 0) {
    const isCont = props.getProperty('CONTINUATION') === '1';
    const before = (isCont && (getResumeRecord(workId) || {}).docIds) || [];
    docIds.filter(id => before.indexOf(id) < 0).forEach(id => {
      try { DriveApp.getFileById(id).setTrashed(true); } catch(e) { Logger.log('空のドキュメントの片付けに失敗: ' + e); }
    });
    return false;
  }
  if (written < episodes.length) props.setProperties(truncatedRunProps_(props, workId, episodes, written));
  saveRunRecord_(props, workId, docIds);
  return true;
}

// 今回の取得対象を先頭 count 話に切り詰めるときの run 状態（count >= 1）。
//   記録に残す到達話数・最後の話・フッターの「今回追記」も、切り詰めた範囲に合わせる。
function truncatedRunProps_(props, workId, episodes, count) {
  const kept = episodes.slice(0, count);
  const last = kept[count - 1];
  const isCont = props.getProperty('CONTINUATION') === '1';
  let total = last.no, lastId = last.id;
  if (isCont && props.getProperty('ORDER_MODE') === ORDER_MODE_TOC) {
    // 目次順の続き取得は途中に挿入された話も取るので、到達話数を前回より手前に戻さない
    const rec = getResumeRecord(workId) || {};
    if (rec.lastEpisodeId && Number(rec.total) > total) { total = Number(rec.total); lastId = rec.lastEpisodeId; }
  }
  const out = { EPISODES: JSON.stringify(kept), EPISODE_TOTAL: String(total), LAST_EPISODE_ID: lastId };
  if (isCont) {
    out.CONT_TO = String(last.no);
    if (props.getProperty('CONT_RANGES')) out.CONT_RANGES = formatEpisodeRanges_(kept.map(e => e.no));
  }
  return out;
}

// ==========================================
// 取得フェーズ（バッファ単位でまとめ書き）
// ==========================================
function runFetchPhase(props, startTime) {
  const token    = ScriptApp.getOAuthToken();
  const workId   = props.getProperty('WORK_ID');
  let episodes   = JSON.parse(props.getProperty('EPISODES') || '[]');
  let nextIndex  = parseInt(props.getProperty('NEXT_INDEX') || '0');

  if (!workId || episodes.length === 0) {
    Logger.log('進捗データなし。トリガーを削除します。');
    deleteTrigger();
    return;
  }

  // 現在の nextIndex が属するバッファ単位で処理する。
  // 1話ごとに読み書きせず、当該バッファに対して「既存読み込み1回＋書き込み1回」に集約。
  // 取得は fetchAll による小規模並列（FETCH_PARALLEL 件ずつ、バッチ間に待機）。
  //
  // 本文を取れない話があったら、少し待って再試行し、それでも駄目なら**その手前で区切って**書き込みに進む
  //   （blocked）。失敗の表記を入れて先へ進むと、取得済みとして記録されて二度と取り直されないため。
  //   次の続き取得はその話から始まる。ただし別々の日に EPISODE_FAIL_MAX_DAYS 回続けて取れない話は、
  //   以降がずっと届かなくなるのを避けるため、失敗の表記を入れて先へ進む（結果に載せる）。
  while (nextIndex < episodes.length) {
    const bufIdx   = Math.floor(nextIndex / EPISODES_PER_BUFFER);
    const bufStart = bufIdx * EPISODES_PER_BUFFER;
    const bufEnd   = Math.min(bufStart + EPISODES_PER_BUFFER, episodes.length);
    const fileName = `__kakuyomu_buf_${workId}_${String(bufIdx).padStart(4, '0')}.txt`;

    // 既存バッファを読むのはバッファ途中からの再開時のみ（先頭からなら存在しない）
    let existing = '';
    if (nextIndex > bufStart) {
      const f = findFileInFolder(fileName);
      if (f) existing = f.getBlob().getDataAsString('UTF-8');
    }

    let appended = '';
    let i = nextIndex;
    let timedOut = false;
    let blocked = null; // 取れなかった話 { ep, index, days }

    while (i < bufEnd && !blocked) {
      if (Date.now() - startTime > TIMEOUT_THRESHOLD_MS) { timedOut = true; break; }

      const batchEnd = Math.min(i + FETCH_PARALLEL, bufEnd);
      const batch    = episodes.slice(i, batchEnd);
      Logger.log(`取得中 (${i + 1}〜${batchEnd}/${episodes.length})`);

      // 並列取得（失敗時はこのバッチだけ逐次にフォールバック）
      let responses = null;
      try {
        responses = UrlFetchApp.fetchAll(batch.map(ep => ({
          url: ep.url,
          muteHttpExceptions: true,
          headers: { 'User-Agent': 'Mozilla/5.0' },
        })));
      } catch(e) {
        Logger.log('fetchAll失敗、逐次取得に切替: ' + e);
      }

      for (let j = 0; j < batch.length; j++) {
        const ep = batch[j];
        let epHtml = null;
        if (responses) {
          try {
            if (responses[j].getResponseCode() === 200) {
              epHtml = responses[j].getContentText('UTF-8');
            } else {
              Logger.log(`HTTPエラー: ${responses[j].getResponseCode()} (${ep.url})`);
            }
          } catch(e) { Logger.log(`応答処理失敗: ${ep.url} / ${e}`); }
        } else {
          epHtml = fetchHtml(ep.url);
        }

        let epText = epHtml ? extractEpisodeText_(epHtml, workId) : EPISODE_FAILED_TEXT;
        if (epText === EPISODE_FAILED_TEXT) epText = retryEpisode_(ep, workId);
        if (epText === EPISODE_FAILED_TEXT) {
          const days = episodeFailDays_(workId, ep.id);
          if (days < EPISODE_FAIL_MAX_DAYS) {
            blocked = { ep: ep, index: i + j, days: days };
            break;
          }
          reportRunIssue_(props, workId, props.getProperty('TITLE'), `${ep.no} 話目の本文を取得できず、空欄のまま先へ進みました`);
        }

        // タイトル末尾に通し番号を [000] 形式で付与（最低3桁、超過分は桁を増やす）
        const noLabel = (ep.no != null) ? ` [${String(ep.no).padStart(3, '0')}]` : '';
        // 章の見出しは話の直前に □ 行で入れる（■ は話の見出し。parseBufferForBuild が見出しレベルに割り当てる）
        const chapterLine = ep.ch ? `\n\n□ ${ep.ch}` : '';
        appended += `${chapterLine}\n\n■ ${ep.title}${noLabel}\n\n${epText}`;
      }

      i = blocked ? blocked.index : batchEnd;
      if (!blocked && i < bufEnd) Utilities.sleep(FETCH_SLEEP_MS); // 最終バッチ後は待機しない
    }

    // このバッファ分をまとめて1回だけ書き込み
    if (appended) {
      // 書けていないのに先へ進むと、このバッファの話が丸ごと抜ける。例外にして同じ場所からやり直す
      if (!writeBuffer(token, fileName, existing + appended)) throw new Error(`バッファの書き込みに失敗: ${fileName}`);
    }
    nextIndex = i;
    if (blocked) {
      Logger.log(`${blocked.ep.no} 話目を取得できないため、手前で区切ります（${blocked.days} 日目）。`);
      if (blocked.index === 0) { finishBlockedRun_(props, workId, blocked, startTime); return; }
      props.setProperties(Object.assign(truncatedRunProps_(props, workId, episodes, blocked.index), {
        NEXT_INDEX: String(nextIndex),
        RUN_FAILED: JSON.stringify(blockedInfo_(blocked)),
      }));
      episodes = episodes.slice(0, blocked.index);
      break;
    }
    props.setProperty('NEXT_INDEX', String(nextIndex));
    Logger.log(`バッファ ${bufIdx} 書込: 〜${nextIndex}/${episodes.length} 話`);

    if (timedOut) {
      Logger.log(`⏳ タイムアウト。次回は ${nextIndex + 1} 番目から再開。`);
      ensureTriggerAfter();
      return;
    }
  }

  const bufCount = Math.ceil(episodes.length / EPISODES_PER_BUFFER);
  const isCont   = props.getProperty('CONTINUATION') === '1';

  Logger.log('全エピソード取得完了。書き込み（挿入整形）フェーズへ移行します。');
  props.setProperties({
    PHASE:           PHASE_BUILD,
    BUF_COUNT:       String(bufCount),
    BUILD_BUF_INDEX: '0',
    BUILD_FOOTER_DONE: '',
  });
  if (!isCont) {
    props.setProperty('DOC_IDS', '[]'); // 続き取得時は startContinuation がセット済み
  }
  // 時間が残っていれば同じ実行枠で書き込みへ直結（トリガー待ちを省く）
  if (Date.now() - startTime < TIMEOUT_THRESHOLD_MS) {
    runBuildPhase(props, startTime);
  } else {
    ensureTriggerAfter();
  }
}

// 取れなかった話を、間隔を空けて取り直す。取れなければ EPISODE_FAILED_TEXT
function retryEpisode_(ep, workId) {
  for (const wait of EPISODE_RETRY_WAITS_MS) {
    Utilities.sleep(wait);
    Logger.log(`再試行: ${ep.url}`);
    const html = fetchHtml(ep.url);
    const text = html ? extractEpisodeText_(html, workId) : EPISODE_FAILED_TEXT;
    if (text !== EPISODE_FAILED_TEXT) return text;
  }
  return EPISODE_FAILED_TEXT;
}

// その話が取れなかった日数（今日を含む。同じ日に何度失敗しても 1 日と数える）。記録の failed から求める
function episodeFailDays_(workId, episodeId) {
  const f = (getResumeRecord(workId) || {}).failed;
  if (!f || f.id !== episodeId) return 1;
  return f.date === todayJst_() ? f.days : f.days + 1;
}

function todayJst_() {
  return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm').substring(0, 10);
}

function blockedInfo_(blocked) {
  return {
    failed: { id: blocked.ep.id, days: blocked.days, date: todayJst_() },
    text: `${blocked.ep.no} 話目を取得できず、手前で止めています（次回ここから取り直します）`,
  };
}

// 最初の話から取れなかったとき：書き込むものが無いので、記録に印だけ付けて次の作品へ
function finishBlockedRun_(props, workId, blocked, startTime) {
  const info = blockedInfo_(blocked);
  setRecordIssue_(workId, info.text, info.failed);
  reportRunIssue_(props, workId, props.getProperty('TITLE'), info.text);
  cleanupBufferFiles(workId);
  clearRunState(props);
  advanceAfterRun_(props, startTime);
}

// ==========================================
// 書き込みフェーズ（Docs API で挿入しながら整形：BUILD）
//   ドキュメントを一切読み返さない。各バッファを1回の batchUpdate で
//   「挿入＋見出し＋太字＋フォント」まとめて適用する。
//   ■ は挿入前に取り除いて入れる（後から削除しない）ので、位置は
//   「挿入位置(cursor)＋文字オフセット」で正確（インデックスは加算のみ）。
//   cursor は Docs の挿入インデックス（= 末尾の手前）。挿入長ぶん加算する。
// ==========================================
function runBuildPhase(props, startTime) {
  const workId   = props.getProperty('WORK_ID');
  const title    = props.getProperty('TITLE');
  const bufCount = parseInt(props.getProperty('BUF_COUNT') || '0');
  const isCont   = props.getProperty('CONTINUATION') === '1';
  let bufIndex   = parseInt(props.getProperty('BUILD_BUF_INDEX') || '0');
  let cursor     = parseInt(props.getProperty('BUILD_CURSOR') || '0');
  let docId      = props.getProperty('BUILD_DOC_ID') || '';
  let docPart    = parseInt(props.getProperty('BUILD_DOC_PART') || '0');
  let docIds     = JSON.parse(props.getProperty('DOC_IDS') || '[]');
  // 次のバッファ挿入前に区切りの改行が要るか（バッファをまたいで前段落と
  // 次の見出しが同一段落に連結するのを防ぐ。新規ドキュメント作成直後・
  // 続き取得の追記直後は既に区切り済みなので false）。
  let needSep    = props.getProperty('BUILD_NEED_SEP') === '1';

  const contLabel = isCont
    ? `（続き ${props.getProperty('CONT_FROM')}〜${props.getProperty('CONT_TO')}話）`
    : '';

  // 再開時に、実ファイルの終端が保存値よりどれだけ後ろにあるか。次に入れるバッファ（またはフッター）と
  //   ちょうど同じ長さなら、書き込みは済んでいて進捗の保存だけができていない（応答がエラーになった・
  //   直後に打ち切られた）ので、二重に入れないよう読み飛ばす。
  let resumeExtra = 0;

  // 初回エントリ：対象ドキュメントと cursor を用意
  if (!docId) {
    const target = resolveBuildTarget_(isCont, docIds, title, contLabel);
    docId   = target.docId;
    cursor  = target.cursor;
    docPart = target.docPart;
    needSep = false; // 追記先頭の空行・新規ドキュメントのヘッダで、既に段落は区切られている
    persistBuild(props, bufIndex, cursor, docId, docPart, docIds, needSep);
  } else {
    // 再開時：前回実行以降にドキュメントが編集（読了分の削除など）されていても
    // 末尾へ正しく追記できるよう、実ファイルの終端を読み直して cursor を同期する。
    // （本パイプラインは常に末尾追記なので、実終端が次の挿入位置として常に正しい）
    try {
      const realEnd = getDocEndCursor(docId);
      if (realEnd > 0 && realEnd !== cursor) {
        Logger.log(`再開: cursor を保存値 ${cursor} → 実終端 ${realEnd} に同期`);
        resumeExtra = Math.max(0, realEnd - cursor);
        cursor = realEnd;
      }
    } catch(e) { Logger.log('再開時の末尾再取得に失敗、保存cursorを使用: ' + e); }
  }

  Logger.log(`書き込みフェーズ: バッファ ${bufIndex + 1}/${bufCount} / cursor ${cursor}`);

  while (bufIndex < bufCount) {
    if (Date.now() - startTime > TIMEOUT_THRESHOLD_MS) {
      persistBuild(props, bufIndex, cursor, docId, docPart, docIds, needSep);
      ensureTriggerAfter();
      return;
    }

    const fileName = `__kakuyomu_buf_${workId}_${String(bufIndex).padStart(4, '0')}.txt`;
    const bufFile = findFileInFolder(fileName);
    // 進捗を保存してから消しているので、ここで無いのは異常。読み飛ばすとその話が丸ごと抜けるので、やり直す
    if (!bufFile) throw new Error(`バッファが見つかりません: ${fileName}`);
    const bufContent = bufFile.getBlob().getDataAsString('UTF-8');
    const parsed     = parseBufferForBuild(bufContent);

    if (resumeExtra > 0) {
      const sep = needSep ? 1 : 0;
      const applied = (resumeExtra === sep + parsed.clean.length);
      if (sep && resumeExtra === 1) needSep = false; // 区切りの改行だけ入っていた
      resumeExtra = 0;
      if (applied) {
        Logger.log(`バッファ ${bufIndex + 1}/${bufCount} は書き込み済みのため読み飛ばします。`);
        needSep = true;
        bufIndex++;
        persistBuild(props, bufIndex, cursor, docId, docPart, docIds, needSep);
        try { bufFile.setTrashed(true); } catch(e) { Logger.log('バッファ削除失敗: ' + e); }
        continue;
      }
    }

    // 上限超過なら新ドキュメントへこぼす（バッファ先頭で判定）
    if ((cursor - 1) + parsed.clean.length > MAX_DOC_CHARS &&
        (cursor - 1) > HEADER_GUARD_CHARS) {
      docPart = docIds.length;
      const created = createBuildDoc(title, docPart, contLabel);
      docId  = created.docId;
      cursor = created.cursor;
      docIds.push(docId);
      needSep = false; // 新ドキュメントのヘッダ直後なので区切り済み
      persistBuild(props, bufIndex, cursor, docId, docPart, docIds, needSep);
      Logger.log(`上限到達。新ドキュメントへ（${docIds.length} 冊目）`);
    }

    // 前バッファの最終段落と今回の先頭（見出し）が同一段落に連結しないよう、
    // 必要なら区切りの改行を1つ入れてから挿入する。
    if (needSep) {
      try {
        Docs.Documents.batchUpdate(
          { requests: [{ insertText: { location: { index: cursor }, text: '\n' } }] },
          docId
        );
        cursor += 1;
      } catch(e) { Logger.log('バッファ間の区切り改行挿入に失敗: ' + e); }
    }

    insertCleanIntoDoc(docId, cursor, parsed);
    cursor += parsed.clean.length;
    needSep = true; // 次バッファがあれば区切りが必要

    // 進捗の保存が先、バッファの削除は後（逆だと、間で止まったときに書き込み済みかどうか分からなくなる）
    bufIndex++;
    persistBuild(props, bufIndex, cursor, docId, docPart, docIds, needSep);
    try { bufFile.setTrashed(true); } catch(e) { Logger.log('バッファ削除失敗: ' + e); }
    Logger.log(`バッファ ${bufIndex}/${bufCount} 反映（cursor ${cursor}）`);
  }

  // 末尾に取得記録フッターを挿入（未挿入時のみ）
  if (props.getProperty('BUILD_FOOTER_DONE') !== '1') {
    const footer = '\n' + buildFooterLines(props).join('\n');
    if (resumeExtra !== footer.length) { // 同じ長さなら書き込み済み（cursor は実終端に同期済み）
      insertFooterIntoDoc(docId, cursor, footer);
      cursor += footer.length;
    }
    props.setProperties({ BUILD_FOOTER_DONE: '1', BUILD_CURSOR: String(cursor) });
  }

  finishRun(props, workId, docIds, startTime);
}

// バッファ本文を、■ □ を外し空行を除いたクリーンなテキストと見出し位置に分解する。
//   ■ … 話の見出し（HEADING_4）。□ … 章の見出し（HEADING_3）。
//   段落間は単一改行のみ（空段落を作らない）。余白の足し込みはしない。
//   返り値: { clean, titles: [{offset, len, level}] }（offset/len はクリーン内の位置、level は見出しレベル 3 or 4）
function parseBufferForBuild(bufContent) {
  const lines  = bufContent.split('\n');
  let clean    = '';
  const titles = [];
  for (let k = 0; k < lines.length; k++) {
    let line = lines[k];
    const isChapter = (line.indexOf('□') === 0);
    const isTitle = isChapter || (line.indexOf('■') === 0);
    if (isTitle) {
      let cut = 1;
      while (cut < line.length &&
             (line.charAt(cut) === ' ' || line.charAt(cut) === '\u3000')) {
        cut++;
      }
      line = line.substring(cut);
    } else {
      // 本文行：行頭に空白があれば全角1字下げに正規化（無い行＝会話文等はそのまま）。
      //   等幅で全角スペースを正しく描画するフォント（例: BIZ UDゴシック）が前提。
      line = line.replace(/^[ \t\u3000\u00A0]+/, '\u3000');
    }
    if (line.length === 0) continue;          // 空行は段落として作らない
    if (clean.length > 0) clean += '\n';       // 段落間は単一改行
    const offset = clean.length;
    clean += line;
    if (isTitle) titles.push({ offset: offset, len: line.length, level: isChapter ? CHAPTER_HEADING_LEVEL : EPISODE_HEADING_LEVEL });
  }
  return { clean: clean, titles: titles };
}

// クリーンテキストを挿入し、見出し（章 3・話 4）・太字・フォントを同一バッチで適用。
function insertCleanIntoDoc(docId, cursor, parsed) {
  const reqs = [];
  reqs.push({ insertText: { location: { index: cursor }, text: parsed.clean } });

  // 見出し（段落スタイル）。章は HEADING_3、話は HEADING_4。
  for (const t of parsed.titles) {
    const s = cursor + t.offset;
    reqs.push({
      updateParagraphStyle: {
        range: { startIndex: s, endIndex: s + t.len },
        paragraphStyle: { namedStyleType: 'HEADING_' + t.level },
        fields: 'namedStyleType',
      }
    });
  }
  // 行間＋段落後の余白（挿入範囲全体に一括。見出し名前スタイルの後に当てる）
  //   段落後余白は行数指定（本文サイズ × 行数）を pt に換算。
  reqs.push({
    updateParagraphStyle: {
      range: { startIndex: cursor, endIndex: cursor + parsed.clean.length },
      paragraphStyle: {
        lineSpacing: LINE_SPACING_PCT,
        spaceBelow: { magnitude: BODY_FONT_SIZE_PT * PARA_SPACE_BELOW_LINES, unit: 'PT' },
      },
      fields: 'lineSpacing,spaceBelow',
    }
  });
  // 挿入範囲全体にフォント（標準ウェイト）
  reqs.push({
    updateTextStyle: {
      range: { startIndex: cursor, endIndex: cursor + parsed.clean.length },
      textStyle: { weightedFontFamily: { fontFamily: FONT_FAMILY } },
      fields: 'weightedFontFamily',
    }
  });
  // 見出しは太字＋ウェイト700で上書き
  for (const t of parsed.titles) {
    const s = cursor + t.offset;
    reqs.push({
      updateTextStyle: {
        range: { startIndex: s, endIndex: s + t.len },
        textStyle: { bold: true, weightedFontFamily: { fontFamily: FONT_FAMILY, weight: 700 } },
        fields: 'bold,weightedFontFamily',
      }
    });
  }
  docsBatch(docId, reqs);
}

// フッターを末尾に挿入（フォントのみ適用）。
function insertFooterIntoDoc(docId, cursor, footer) {
  Docs.Documents.batchUpdate({
    requests: [
      { insertText: { location: { index: cursor }, text: footer } },
      {
        updateTextStyle: {
          range: { startIndex: cursor, endIndex: cursor + footer.length },
          textStyle: { weightedFontFamily: { fontFamily: FONT_FAMILY } },
          fields: 'weightedFontFamily',
        }
      },
    ]
  }, docId);
}

// BUILD の書き込み先を決める。続き取得で既存末尾ドキュメントが使えれば追記、
//   使えなければ（無い・ゴミ箱・上限到達・終端が読めない）新規ドキュメントを作る。
//   docIds は新規作成時にその場で push する（呼び出し側と同じ配列）。
//   返り値: { docId, cursor, docPart }
function resolveBuildTarget_(isCont, docIds, title, contLabel) {
  if (isCont && docIds.length > 0) {
    const lastId = docIds[docIds.length - 1];
    // 追記位置は記録の cursor ではなく、実ファイルの終端を毎回読んで正とする。
    let appendAt = 0;
    if (docFileUsable(lastId)) {
      try { appendAt = getDocEndCursor(lastId); }
      catch(e) { Logger.log(`末尾cursor取得失敗（新規ドキュメントへ）: ${e}`); appendAt = 0; }
    }
    if (appendAt > 0 && (appendAt - 1) < MAX_DOC_CHARS) {
      let cursor = appendAt;
      // 前回の最終段落（本文末尾やフッター）と新エピソードのタイトルが
      // 同じ段落に連結しないよう、追記の先頭に空行を1つ入れて段落を分ける。
      try {
        Docs.Documents.batchUpdate(
          { requests: [{ insertText: { location: { index: cursor }, text: '\n\n' } }] },
          lastId
        );
        cursor += 2;
      } catch(e) { Logger.log('追記前の改行挿入に失敗: ' + e); }
      return { docId: lastId, cursor: cursor, docPart: docIds.length - 1 };
    }
  }

  const docPart = docIds.length;
  const created = createBuildDoc(title, docPart, contLabel);
  docIds.push(created.docId);
  return { docId: created.docId, cursor: created.cursor, docPart: docPart };
}

// ファイル名短縮が有効か（Script Property 'SHORT_FILENAME'。未設定時はデフォルトON）
function isShortFilenameEnabled_() {
  return PropertiesService.getScriptProperties().getProperty('SHORT_FILENAME') !== '0';
}

// ==========================================
// タイトルをDriveのファイル名用に短縮する（ルールベース。AIは使わない）。
//   ドキュメント本文の見出し・RESUME記録・索引シート・フッターには使わず、
//   Docs.Documents.create() に渡すファイル名にのみ使う。
//   1. 「本題 〜サブタイトル〜」形式のサブタイトル部分を除去
//      （〜=U+301C波ダッシュ／～=U+FF5E全角チルダの両方に対応。表記揺れがある）
//   2. 【】［］（）で囲まれた注記（書籍化情報等）を除去
//      ※ 文中の強調カッコも区別なく除去するため、まれに文が不自然になる（許容）
//   3. なお長い場合は最初の読点までを採用。読点も無ければ機械的に切って「…」を付与
//   ※ 読点区切り・機械的トリミングの結果、文が接続助詞等で終わり不自然になる、
//     または短くなりすぎて他作品と紛らわしくなるケースが稀にある（既知の制約）。
// ==========================================
function shortenTitleForFileName_(title) {
  let s = title;
  s = s.replace(/[　\s]*[〜～~].*[〜～~][　\s]*$/u, '');
  s = s.replace(/[【［\[（(][^】］\]）)]*[】］\]）)]/gu, '');
  s = s.trim();

  if (s.length > SHORT_FILENAME_MAX_LEN) {
    const idx = s.indexOf('、');
    s = (idx > 0 && idx <= SHORT_FILENAME_MAX_LEN)
      ? s.substring(0, idx)
      : s.substring(0, SHORT_FILENAME_MAX_LEN).replace(/[\uD800-\uDBFF]$/, '') + '…'; // 絵文字等を半分に割らない
  }
  return s || title; // 万一空になったら元のタイトルにフォールバック
}

// 新規ドキュメントをフォルダ内に作成し、1行目（タイトル＝見出し2）を入れる。
//   返り値: { docId, cursor }（cursor は次の挿入位置）
function createBuildDoc(title, docPart, contLabel) {
  // 本文見出し・記録には常に正タイトルを使う。Driveのファイル名にのみ短縮版を使う。
  const base = `${title}${contLabel}`;
  const name = docPart > 0 ? `${base}（${docPart + 1}）` : base;

  const fileTitle = isShortFilenameEnabled_() ? shortenTitleForFileName_(title) : title;
  const fileBase  = `${fileTitle}${contLabel}`;
  const fileName  = docPart > 0 ? `${fileBase}（${docPart + 1}）` : fileBase;

  const created = Docs.Documents.create({ title: fileName });
  const docId   = created.documentId;
  try {
    DriveApp.getFileById(docId).moveTo(getTargetFolder());
  } catch(e) { Logger.log('新ドキュメントのフォルダ移動失敗: ' + e); }

  try {
    insertDocHeader_(docId, name);
  } catch(e) {
    // このまま例外で抜けると、再試行のたびに空のドキュメントが増えるので片付ける
    try { DriveApp.getFileById(docId).setTrashed(true); } catch(e2) { Logger.log('空のドキュメントの片付けに失敗: ' + e2); }
    throw e;
  }
  return { docId: docId, cursor: 1 + name.length + 1 };
}

// 新規ドキュメントの1行目（タイトル＝見出し2）を入れる
function insertDocHeader_(docId, name) {
  const headerText = name + '\n';
  Docs.Documents.batchUpdate({
    requests: [
      { insertText: { location: { index: 1 }, text: headerText } },
      {
        updateParagraphStyle: {
          range: { startIndex: 1, endIndex: 1 + name.length },
          paragraphStyle: { namedStyleType: 'HEADING_2' },
          fields: 'namedStyleType',
        }
      },
      {
        updateTextStyle: {
          range: { startIndex: 1, endIndex: 1 + name.length },
          textStyle: { bold: true, weightedFontFamily: { fontFamily: FONT_FAMILY, weight: 700 } },
          fields: 'bold,weightedFontFamily',
        }
      },
    ]
  }, docId);
}

function docFileUsable(id) {
  try { return !DriveApp.getFileById(id).isTrashed(); } catch(e) { return false; }
}

// ドキュメントの末尾挿入位置（= 末尾の終端インデックス - 1）を軽量に取得。
//   終端インデックスのみのフィールドマスク（本文もスタイルも取らない）でメモリ安全寄り。
//   取得不能/巨大すぎる場合は例外。呼び出し側でフォールバックすること。
function getDocEndCursor(docId) {
  const doc = Docs.Documents.get(docId, { fields: 'body.content(endIndex)' });
  const content = (doc.body && doc.body.content) || [];
  let end = 0;
  for (const el of content) {
    if (typeof el.endIndex === 'number' && el.endIndex > end) end = el.endIndex;
  }
  return end > 1 ? (end - 1) : 0;
}

function docsBatch(docId, requests) {
  const CHUNK = 500;
  for (let i = 0; i < requests.length; i += CHUNK) {
    Docs.Documents.batchUpdate({ requests: requests.slice(i, i + CHUNK) }, docId);
  }
}

function persistBuild(props, bufIndex, cursor, docId, docPart, docIds, needSep) {
  props.setProperties({
    BUILD_BUF_INDEX: String(bufIndex),
    BUILD_CURSOR:    String(cursor),
    BUILD_DOC_ID:    docId,
    BUILD_DOC_PART:  String(docPart),
    DOC_IDS:         JSON.stringify(docIds),
    BUILD_NEED_SEP:  needSep ? '1' : '',
  });
}

// ==========================================
// 完了処理（初回・続き取得で共通）
//   バッファ掃除 → 記録(RESUME)更新 → 索引更新 → run状態クリア。
//   記録には docIds と末尾 cursor を残し、次回の続き取得の追記起点にする。
// ==========================================
function finishRun(props, workId, docIds, startTime) {
  docIds = docIds || [];
  if (workId) cleanupBufferFiles(workId);
  if (workId && props.getProperty('EPISODE_TOTAL')) {
    const info = JSON.parse(props.getProperty('RUN_FAILED') || 'null'); // 取れない話の手前で区切ったとき
    saveRunRecord_(props, workId, docIds, info);
    const title = props.getProperty('TITLE') || '';
    if (props.getProperty('BATCH_MODE') === '1') {
      addBatchNews_(props, workId, title, JSON.parse(props.getProperty('EPISODES') || '[]').length);
    }
    if (info) reportRunIssue_(props, workId, title, info.text);
  }

  try { updateIndexSpreadsheet(); } catch(e) { Logger.log('索引シート更新エラー: ' + e); }

  Logger.log('✅ 作品完了！');
  docIds.forEach((id, i) => {
    Logger.log(`ドキュメント ${i + 1}: https://docs.google.com/document/d/${id}`);
  });

  clearRunState(props); // この作品の run 状態のみ消す（RESUME と BATCH_* は保持）
  advanceAfterRun_(props, startTime);
}

// 今回の結果を記録（RESUME）に保存し、この作品ぶんのキャッシュを無効にする。
//   info: 取れない話の手前で区切ったときの { failed, text }（blockedInfo_）。無ければ記録の印は外れる。
function saveRunRecord_(props, workId, docIds, info) {
  const total = props.getProperty('EPISODE_TOTAL');
  const rec = {
    title:         props.getProperty('TITLE')      || '',
    url:           props.getProperty('SOURCE_URL') || '',
    total:         Number(total),
    lastEpisodeId: props.getProperty('LAST_EPISODE_ID') || '',
    docIds:        docIds,
    lastCursor:    parseInt(props.getProperty('BUILD_CURSOR') || '0'),
    updatedAt:     Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm'),
  };
  if (info) {
    rec.issue  = makeIssue_(getResumeRecord(workId), info.text);
    rec.failed = info.failed;
  }
  if (props.getProperty('ORDER_MODE') === ORDER_MODE_TOC) {
    // 目次順の作品：今回書いた話を取得済み一覧の末尾に足す（ドキュメントに書いた順）
    const seen = loadSeenIds_(workId) || [];
    const has = {};
    seen.forEach(id => { has[id] = true; });
    JSON.parse(props.getProperty('EPISODES') || '[]').forEach(e => {
      if (!has[e.id]) { has[e.id] = true; seen.push(String(e.id)); }
    });
    if (!saveSeenIds_(workId, seen)) Logger.log('⚠ 取得済み一覧を保存できませんでした（次の続き取得では最後に取った話までを取得済みとみなします）');
    rec.order = ORDER_MODE_TOC;
    rec.seenCount = seen.length;
  }
  saveResumeRecord(workId, rec);
  Logger.log(`続き取得記録を更新: ${total} 話 / ${docIds.length} 冊`);
  // Web UI のサイズ表示（webGetDocSizes）と次話表示（webGetReadingProgress）がこの作品ぶんだけ
  // 古い値を返さないよう、書き込みが確定したこのタイミングでキャッシュを消す。
  try { invalidateDocSizeCache_(docIds); } catch(e) { Logger.log('サイズキャッシュ無効化に失敗: ' + e); }
  try { invalidateProgressCache_(docIds); } catch(e) { Logger.log('次話キャッシュ無効化に失敗: ' + e); }
}

// 1 作品が終わったあと（clearRunState 済み）：順番待ちがあれば次の作品へ、無ければ全体を終える。
function advanceAfterRun_(props, startTime) {
  // 一括続き取得中なら次の作品へ。
  //   時間が十分残っていれば同じ実行枠で直結（トリガー待ちを省く）。
  //   残りが少なければ次回実行枠に回す（目次取得に時間の余裕を確保）。
  if (props.getProperty('BATCH_MODE') === '1') {
    const queue = JSON.parse(props.getProperty('BATCH_QUEUE') || '[]');
    if (queue.length > 0) {
      // 次の作品を決める batchStartNext は目次取得（ネットワーク）を伴い、新着の無い
      // 作品を読み飛ばすぶんだけ時間がかかる。上の clearRunState で PHASE を消した
      // ままここに入ると、その間 isRunActive_ が false になり、Web UI が「待機中」と
      // 判断してポーリングを止めてしまう。目次取得の前に必ず PHASE を立てておく。
      props.setProperty('PHASE', PHASE_BATCH_NEXT);

      const canInline = (typeof startTime === 'number') &&
        (Date.now() - startTime < TIMEOUT_THRESHOLD_MS - 60 * 1000);
      if (canInline) {
        Logger.log(`次の作品へ直結（残り ${queue.length} 作品）。`);
        const result = batchStartNext(props, startTime);
        if (result === BATCH_STARTED) { // PHASE=FETCHING に置き換わっている
          runFetchPhase(props, startTime);
          return;
        }
        if (result === BATCH_DEFERRED) return; // トリガー張り直し済み。PHASE は BATCH_NEXT のまま
        // BATCH_EXHAUSTED: 新着のある作品が無かった → 下の完了処理へ（PHASE は DONE に）
      } else {
        ensureTriggerAfter();
        Logger.log(`次の作品へ（残り ${queue.length} 作品）。`);
        return;
      }
    }
    finishBatch_(props);
  }

  props.setProperty('PHASE', PHASE_DONE);
  deleteTrigger();
  Logger.log('✅ すべて完了！');
}


// ==========================================
// ファイル内容を上書き（Drive API方式）
// ==========================================
function writeFileContent(token, fileId, content) {
  const url = `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`;
  const res = UrlFetchApp.fetch(url, {
    method:  'PATCH',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'text/plain; charset=utf-8',
    },
    payload:            Utilities.newBlob(content, MimeType.PLAIN_TEXT).getBytes(),
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    Logger.log(`writeFileContent エラー: ${res.getResponseCode()} / ${res.getContentText()}`);
    return false;
  }
  return true;
}

// 名前指定でバッファを上書き（無ければフォルダ内に新規作成）
//   上書きに失敗したら false（作成時は例外で知らせる）。戻り値は取得済み一覧の保存（saveSeenIds_）が使う。
function writeBuffer(token, fileName, content) {
  const f = findFileInFolder(fileName);
  if (f) {
    return writeFileContent(token, f.getId(), content);
  }
  getTargetFolder().createFile(fileName, content, MimeType.PLAIN_TEXT);
  Logger.log(`バッファファイル作成: ${fileName}`);
  return true;
}

// ==========================================
// 作品ページの読み込み（タイトル＋全話一覧）
// ==========================================

// 作品ページを1回取得して、タイトルと全話一覧をまとめて返す。
//   HTML が取れなければ null（呼び出し側でログを出す）。episodes が空でもそのまま返す。
//   nextData は診断用（呼び出し側が __NEXT_DATA__ をダンプしたい場合に使う）。
function loadWorkCatalog_(url, workId) {
  if (isNarouWorkId_(workId)) return loadNarouCatalog_(workId); // 小説家になろう（Narou.js）

  const topHtml = fetchTocHtml_(url);
  if (!topHtml) return null;
  const nextData = extractNextData(topHtml);
  const episodes = collectAllEpisodes(topHtml, nextData, workId);
  // 目次上の位置（toc）を付ける。並びは公開日時順のまま（目次順にするかは呼び出し側が決める）。
  //   位置は 1 ページ目の目次（全話が載っている）から取る。載っていない話には付けない。
  const tocOrder = extractKakuyomuTocOrder_(nextData, workId);
  episodes.forEach(e => { if (tocOrder[e.id] !== undefined) e.toc = tocOrder[e.id]; });
  return {
    nextData: nextData,
    title:    extractTitle(topHtml, nextData, workId),
    episodes: episodes,
  };
}

// カクヨムの目次（Work の tableOfContentsV2）上の話の位置：話 ID → 0 始まりの位置。読めなければ空。
function extractKakuyomuTocOrder_(nextData, workId) {
  const order = {};
  try {
    const apollo = nextData && nextData.props && nextData.props.pageProps && nextData.props.pageProps.__APOLLO_STATE__;
    const work = apollo && apollo['Work:' + workId];
    const tocKey = work && Object.keys(work).find(k => k.indexOf('tableOfContents') === 0);
    const toc = tocKey && work[tocKey];
    if (!Array.isArray(toc)) return order;
    let pos = 0;
    toc.forEach(ref => {
      const group = ref && apollo[ref.__ref];
      ((group && group.episodeUnions) || []).forEach(e => {
        const id = e && e.__ref ? String(e.__ref).replace('Episode:', '') : '';
        if (id && order[id] === undefined) order[id] = pos++;
      });
    });
  } catch(e) { Logger.log('目次の並びの抽出エラー: ' + e); }
  return order;
}

// エピソード一覧収集（ページネーション対応）
function collectAllEpisodes(topHtml, nextData, workId) {
  if (nextData) {
    const episodes = extractEpisodesFromNextData(nextData, workId);
    if (episodes.length > 0) return fetchPaginatedEpisodes(workId, episodes);
  }
  return fetchEpisodesFromToc(workId);
}

function fetchPaginatedEpisodes(workId, baseEpisodes) {
  const allEpisodes = [...baseEpisodes];
  const seenIds     = new Set(baseEpisodes.map(e => e.id));
  let page = 2;

  while (true) {
    const html = fetchHtml(`https://kakuyomu.jp/works/${workId}?page=${page}`);
    if (!html) break;

    const nd = extractNextData(html);
    if (!nd) break;

    const pageEpisodes = extractEpisodesFromNextData(nd, workId);
    if (pageEpisodes.length === 0) break;

    let added = 0;
    for (const ep of pageEpisodes) {
      if (!seenIds.has(ep.id)) {
        allEpisodes.push(ep);
        seenIds.add(ep.id);
        added++;
      }
    }

    Logger.log(`ページ ${page}: ${added} 件追加`);
    if (added === 0) break;
    page++;
    Utilities.sleep(TOC_PAGE_SLEEP_MS);
  }

  return allEpisodes;
}

function fetchEpisodesFromToc(workId) {
  const episodes = [];
  const seenIds  = new Set();
  let page = 1;

  while (true) {
    const url  = page === 1
      ? `https://kakuyomu.jp/works/${workId}`
      : `https://kakuyomu.jp/works/${workId}?page=${page}`;
    const html = fetchHtml(url);
    if (!html) break;

    const re = new RegExp(`href="(/works/${workId}/episodes/(\\d+))"`, 'g');
    let m;
    let found = 0;
    while ((m = re.exec(html)) !== null) {
      const epId = m[2];
      if (!seenIds.has(epId)) {
        const titleMatch = html.slice(m.index, m.index + 300)
          .match(/class="[^"]*titleLabel[^"]*"[^>]*>([^<]+)</);
        episodes.push({
          id:    epId,
          title: titleMatch ? titleMatch[1].trim() : `エピソード ${epId}`,
          url:   `https://kakuyomu.jp${m[1]}`
        });
        seenIds.add(epId);
        found++;
      }
    }

    Logger.log(`TOCページ ${page}: ${found} 件`);
    if (found === 0) break;
    if (!html.includes(`page=${page + 1}`)) break;
    page++;
    Utilities.sleep(TOC_PAGE_SLEEP_MS);
  }

  return episodes;
}

// ==========================================
// タイトル取得（5パターン対応）
// ==========================================
function extractTitle(html, nextData, workId) {
  try {
    const apollo = nextData.props.pageProps.__APOLLO_STATE__;
    if (apollo) {
      if (apollo[`Work:${workId}`]?.title) return apollo[`Work:${workId}`].title;
      const wk = Object.keys(apollo).find(k => k.startsWith('Work:') && apollo[k].title);
      if (wk) return apollo[wk].title;
    }
  } catch(e) {}

  try {
    const t = nextData?.props?.pageProps?.work?.title;
    if (t) return t;
  } catch(e) {}

  try {
    const t = nextData?.props?.pageProps?.workTitle;
    if (t) return t;
  } catch(e) {}

  const ogTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/);
  if (ogTitle) return ogTitle[1].replace(/\s*[|\-－–—]\s*カクヨム.*$/i, '').trim();

  const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/);
  if (titleTag) return titleTag[1].split(/[|\-－–—]/)[0].trim();

  return '不明なタイトル';
}

// ==========================================
// __NEXT_DATA__ 系
// ==========================================
function extractNextData(html) {
  const m = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch(e) { return null; }
}

// カクヨムの目次の章：Work の tableOfContentsV2（章ごとのグループの並び）を読み、話 ID → 章タイトル の表にする。
//   各グループは chapter（Chapter への参照。章に属さない話のグループは null）と episodeUnions（話の参照の並び）を持つ。
//   章の階層（level）は見ない（この作品群では 1 段のみ確認。2 段あるものは、より内側の章名だけが出る）。
function extractKakuyomuChapters_(apollo, workId) {
  const map = {};
  try {
    const work = apollo['Work:' + workId];
    const tocKey = work && Object.keys(work).find(k => k.indexOf('tableOfContents') === 0);
    const toc = tocKey && work[tocKey];
    if (!Array.isArray(toc)) return map;
    toc.forEach(ref => {
      const group = ref && apollo[ref.__ref];
      const chapter = group && group.chapter && apollo[group.chapter.__ref];
      const title = chapter ? cleanChapterTitle_(chapter.title) : '';
      if (!title) return;
      (group.episodeUnions || []).forEach(e => {
        if (e && e.__ref) map[String(e.__ref).replace('Episode:', '')] = title;
      });
    });
  } catch(e) { Logger.log('章の抽出エラー: ' + e); }
  return map;
}

function extractEpisodesFromNextData(nextData, workId) {
  const episodes = [];
  try {
    const apollo = nextData.props.pageProps.__APOLLO_STATE__;
    if (!apollo) return episodes;
    const chapters = extractKakuyomuChapters_(apollo, workId);

    Object.keys(apollo)
      .filter(k => k.startsWith('Episode:') && apollo[k].title)
      .sort((a, b) => (apollo[a].publishedAt || '').localeCompare(apollo[b].publishedAt || ''))
      .forEach(key => {
        const epId = key.replace('Episode:', '');
        episodes.push({
          id:    epId,
          title: apollo[key].title,
          url:   `https://kakuyomu.jp/works/${workId}/episodes/${epId}`,
          chapter: chapters[epId] || '',
        });
      });
  } catch(e) { Logger.log('エピソード抽出エラー: ' + e); }
  return episodes;
}

// 1話ぶんの HTML から本文テキストを取り出す（__NEXT_DATA__ 優先、無ければ HTML を直接見る）
//   workId がなろうの Nコードなら Narou.js の抽出に回す。
function extractEpisodeText_(epHtml, workId) {
  if (isNarouWorkId_(workId)) return extractNarouEpisodeText_(epHtml);
  const epNextData = extractNextData(epHtml);
  return epNextData
    ? extractEpisodeTextFromNextData(epNextData)
    : extractEpisodeTextFromHtml(epHtml);
}

function extractEpisodeTextFromNextData(nextData) {
  try {
    const apollo = nextData.props.pageProps.__APOLLO_STATE__;
    if (apollo) {
      const key = Object.keys(apollo).find(k => k.startsWith('Episode:') && apollo[k].body);
      if (key) return stripHtmlTags(apollo[key].body) || EPISODE_EMPTY_TEXT;
      // 話の情報はあるが本文が空文字（挿絵だけ等）。取得の失敗とは区別する
      if (Object.keys(apollo).some(k => k.startsWith('Episode:') && apollo[k].body === '')) return EPISODE_EMPTY_TEXT;
    }
    const body = nextData?.props?.pageProps?.episode?.body;
    if (body) return stripHtmlTags(body) || EPISODE_EMPTY_TEXT;
  } catch(e) {}
  return EPISODE_FAILED_TEXT;
}

function extractEpisodeTextFromHtml(html) {
  const patterns = [
    /<div[^>]+class="[^"]*widget-episodeBody[^"]*"[^>]*>([\s\S]*?)<\/div>/,
    /<div[^>]+class="[^"]*js-episode-body[^"]*"[^>]*>([\s\S]*?)<\/div>/,
    /<div[^>]+id="episodeBody"[^>]*>([\s\S]*?)<\/div>/,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return stripHtmlTags(m[1]) || EPISODE_EMPTY_TEXT;
  }
  return EPISODE_FAILED_TEXT;
}

// ==========================================
// HTMLタグ除去 + 空行正規化
// ==========================================
function stripHtmlTags(html) {
  let text = html
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/g, '$1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, '\u3000')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (_, hex, dec) => {
      const c = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      return c <= 0x10FFFF ? String.fromCodePoint(c) : '';
    });

  text = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  // 片割れだけのサロゲート（壊れた文字）を除く。対になっているもの（𠮷・𩸽・絵文字など）は正しい文字なので残す
  text = text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, m => (m.length === 2 ? m : ''));
  text = text.replace(/\uFFFD/g, '');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.replace(/^[\u3000\s]+$/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n');

  return text.trim();
}

// ==========================================
// トリガー管理（処理完了後に単発登録）
// ==========================================
//   delayMs 省略時は RETRIGGER_DELAY_MS。Web UI からの起動時のみ短い値を渡して
//   「ボタンは即座に返し、実処理はトリガーに任せる」形にする。
//   ※ GAS のトリガー発火には揺れがあるため、短く指定しても最大1分前後遅れることがある。
function ensureTriggerAfter(delayMs) {
  const delay = (typeof delayMs === 'number' && delayMs > 0) ? delayMs : RETRIGGER_DELAY_MS;

  // 新しいものを張ってから古いものを消す（逆だと、作成に失敗したときに 1 本も残らず止まる）
  const old = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'continuesFetch');
  ScriptApp.newTrigger('continuesFetch')
    .timeBased()
    .after(delay)
    .create();
  old.forEach(t => ScriptApp.deleteTrigger(t));

  Logger.log(`トリガー登録完了（約 ${Math.round(delay / 1000)} 秒後に実行）`);
}

function deleteTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'continuesFetch')
    .forEach(t => ScriptApp.deleteTrigger(t));
  Logger.log('トリガー削除完了');
}

// ==========================================
// 毎日の自動更新（一括続き取得を毎朝 DAILY_UPDATE_HOUR:DAILY_UPDATE_MINUTE（JST）に実行）
//   GAS の毎日トリガーは指定した分の前後 15 分の幅で発火するため、そのままでは 08:42 ちょうどにならない。
//   そこで 2 段構えにする:
//     ① 毎日トリガー（dailyUpdateWake）を実行時刻より前（8 時台の前半。nearMinute(15) → 8:00〜8:30 頃）に置く
//     ② 起きたら実行時刻までの残り時間で一回きりのトリガー（dailyUpdateRun）を張る（after() の揺れは 1 分前後）
//     起きた時点で実行時刻を過ぎていたら（毎日トリガーが遅れた）その場で実行する。
//   実行するのは startContinuationAll（一括続き取得）。取得中なら順番待ちに積むだけでエラーにしない。
//   トリガーの関数名は continuesFetch と別なので、取得処理の deleteTrigger / ensureTriggerAfter では消えない。
//   ON/OFF は Web UI の「設定・その他」（webToggleDailyUpdate）か、GAS エディタの
//   enableDailyUpdate / disableDailyUpdate。ON にするまでは何も動かない。
// ==========================================
const DAILY_UPDATE_HOUR   = 8;   // 実行時刻（JST）
const DAILY_UPDATE_MINUTE = 42;
const DAILY_WAKE_MINUTE   = 15;  // 毎日トリガーの目安の分（±15 分。必ず実行時刻より前に起きるように）
const DAILY_WAKE_HANDLER  = 'dailyUpdateWake';
const DAILY_RUN_HANDLER   = 'dailyUpdateRun';
const DAILY_RUN_NOW_MS    = 60 * 1000; // 実行時刻までこれ未満なら、トリガーを張らずにその場で実行する

function dailyUpdateTimeLabel_() {
  return `${String(DAILY_UPDATE_HOUR).padStart(2, '0')}:${String(DAILY_UPDATE_MINUTE).padStart(2, '0')}`;
}

function deleteTriggersOf_(handler) {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === handler)
    .forEach(t => ScriptApp.deleteTrigger(t));
}

// 毎日の自動更新を ON にする（二重に張らないよう、先に既存のものを消してから張る）
function enableDailyUpdate() {
  deleteTriggersOf_(DAILY_WAKE_HANDLER);
  deleteTriggersOf_(DAILY_RUN_HANDLER);
  ScriptApp.newTrigger(DAILY_WAKE_HANDLER)
    .timeBased()
    .everyDays(1)
    .atHour(DAILY_UPDATE_HOUR)
    .nearMinute(DAILY_WAKE_MINUTE)
    .inTimezone('Asia/Tokyo')
    .create();
  PropertiesService.getScriptProperties().setProperty('DAILY_UPDATE', '1');
  Logger.log(`毎日の自動更新を ON にしました（毎朝 ${dailyUpdateTimeLabel_()} JST に一括続き取得）。`);
}

// 毎日の自動更新を OFF にする（張りかけの一回きりのトリガーも消す。進行中の取得は止めない）
function disableDailyUpdate() {
  deleteTriggersOf_(DAILY_WAKE_HANDLER);
  deleteTriggersOf_(DAILY_RUN_HANDLER);
  PropertiesService.getScriptProperties().deleteProperty('DAILY_UPDATE');
  Logger.log('毎日の自動更新を OFF にしました。');
}

// 毎日トリガーの入口（8 時台の前半に起きる）
function dailyUpdateWake() {
  scheduleDailyRun_(Date.now());
}

// 今日の実行時刻（JST）までの残りで一回きりのトリガーを張る。過ぎていればその場で実行する。
//   JST の日付はスクリプトのタイムゾーン設定に頼らず UTC+9 で求める。
function scheduleDailyRun_(nowMs) {
  const jst = new Date(nowMs + 9 * 3600 * 1000);
  const targetMs = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(),
                            DAILY_UPDATE_HOUR - 9, DAILY_UPDATE_MINUTE);
  const delay = targetMs - nowMs;
  deleteTriggersOf_(DAILY_RUN_HANDLER);
  if (delay < DAILY_RUN_NOW_MS) {
    Logger.log('自動更新: 実行時刻を過ぎているため、すぐに実行します。');
    dailyUpdateRun();
    return;
  }
  ScriptApp.newTrigger(DAILY_RUN_HANDLER).timeBased().after(delay).create();
  Logger.log(`自動更新: 約 ${Math.round(delay / 60000)} 分後（${dailyUpdateTimeLabel_()} JST）に一括続き取得を始めます。`);
}

// 実行時刻のトリガーの入口：一括続き取得を始める（取得中なら順番待ちに積むだけ）
function dailyUpdateRun() {
  deleteTriggersOf_(DAILY_RUN_HANDLER); // 一回きりのトリガーの後始末
  const startedAt = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  PropertiesService.getScriptProperties().setProperty('DAILY_LAST_RUN', startedAt);
  Logger.log('自動更新: 一括続き取得を始めます。');
  startContinuationAll_(startedAt);
}

// ==========================================
// 共通ユーティリティ
// ==========================================
// 作品ID。カクヨムは数字（kakuyomu.jp/works/<数字>）、小説家になろうは Nコード
//   （ncode.syosetu.com/<n1234ab>。小文字に揃える）。R18 の novel18.syosetu.com は認識しない（対象外）。
//   記録のキー（RESUME_<workId>）にそのまま使うので、両サイトの ID が衝突しない形であること。
function extractWorkId(url) {
  const s = String(url || '');
  const k = s.match(/kakuyomu\.jp\/works\/(\d+)/);
  if (k) return k[1];
  const n = s.match(/(?:^|\/\/|\.)ncode\.syosetu\.com\/(n\d+[a-z]+)(?=[\/?#]|$)/i);
  if (n) return n[1].toLowerCase();
  return null;
}

const NAROU_BASE_URL = 'https://ncode.syosetu.com';

// 作品ID がなろうの Nコードか（サイトの判別。取得処理の振り分けに使う）
function isNarouWorkId_(workId) {
  return /^n\d+[a-z]+$/.test(String(workId || ''));
}

function narouWorkUrl_(ncode) {
  return `${NAROU_BASE_URL}/${ncode}/`;
}

// 記録に残す作品URL。なろうは話のページ（/n1234ab/12/）や大文字の Nコードで入力されても
//   目次の URL に揃える（索引のリンク・削除済みリストの照合を作品単位にするため）。
//   カクヨムは従来どおり入力をそのまま使う。
function canonicalWorkUrl_(url) {
  const workId = extractWorkId(url);
  return isNarouWorkId_(workId) ? narouWorkUrl_(workId) : url;
}

function fetchHtml(url) {
  try {
    const res = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (res.getResponseCode() !== 200) {
      Logger.log(`HTTPエラー: ${res.getResponseCode()} (${url})`);
      _lastHttpError = `HTTP ${res.getResponseCode()}`;
      return null;
    }
    _lastHttpError = '';
    return res.getContentText('UTF-8');
  } catch(e) {
    Logger.log(`取得失敗: ${url} / ${e}`);
    _lastHttpError = '通信エラー';
    return null;
  }
}

// 目次用：一時的な失敗なら少し待って 1 回だけ取り直す（404・410 は取り直しても同じなのですぐ諦める）
function fetchTocHtml_(url) {
  const html = fetchHtml(url);
  if (html || /^HTTP (404|410)$/.test(_lastHttpError)) return html;
  Utilities.sleep(TOC_RETRY_WAIT_MS);
  return fetchHtml(url);
}

// ==========================================
// デバッグ用
// ==========================================
function checkProgress() {
  const props  = PropertiesService.getScriptProperties();
  const all    = props.getProperties();
  const eps    = JSON.parse(all.EPISODES || '[]');
  const docIds = JSON.parse(all.DOC_IDS  || '[]');
  Logger.log(`タイトル:          ${all.TITLE}`);
  Logger.log(`PHASE:             ${all.PHASE}`);
  Logger.log(`NEXT_INDEX:        ${all.NEXT_INDEX} / ${eps.length}`);
  Logger.log(`BUF_COUNT:         ${all.BUF_COUNT}`);
  Logger.log(`BUILD_BUF_INDEX:   ${all.BUILD_BUF_INDEX} / ${all.BUF_COUNT}`);
  Logger.log(`BUILD_CURSOR:      ${all.BUILD_CURSOR}`);
  Logger.log(`BUILD_DOC_PART:    ${all.BUILD_DOC_PART} （${docIds.length} 冊目）`);
  Logger.log(`BUILD_FOOTER_DONE: ${all.BUILD_FOOTER_DONE}`);
  Logger.log(`DOC_IDS:           ${all.DOC_IDS}`);
  Logger.log(`BATCH_MODE:        ${all.BATCH_MODE} （${all.BATCH_KIND || 'cont'}）`);
  Logger.log(`BATCH_QUEUE:       ${all.BATCH_QUEUE}`);
  Logger.log(`BATCH_TOTAL:       ${all.BATCH_TOTAL} （新着あり ${all.BATCH_FETCHED || 0}・登録 ${all.BATCH_SEEDED || 0}）`);
  Logger.log(`BATCH_RESULT:      ${all.BATCH_RESULT}`);
}

function checkBufferContent() {
  const props    = PropertiesService.getScriptProperties();
  const workId   = props.getProperty('WORK_ID');
  const fileName = `__kakuyomu_buf_${workId}_0000.txt`;
  const file = findFileInFolder(fileName);
  if (!file) {
    Logger.log(`先頭バッファが見つかりません: ${fileName}`);
    return;
  }
  const blob    = file.getBlob();
  const content = blob.getDataAsString('UTF-8');

  const nullCount      = (content.match(/\x00/g) || []).length;
  const ctrlCount      = (content.match(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g) || []).length;
  const surrogateCount = (content.match(/[\uD800-\uDFFF]/g) || []).length;

  Logger.log(`NULLバイト数:     ${nullCount}`);
  Logger.log(`制御文字数:       ${ctrlCount}`);
  Logger.log(`不正サロゲート数: ${surrogateCount}`);
  Logger.log(`文字数:           ${content.length}`);
  Logger.log(`バイトサイズ:     ${blob.getBytes().length}`);
  Logger.log(`冒頭プレビュー:   ${content.substring(0, 200)}`);
}

function cleanupBufferFiles(workId) {
  let deleted = 0;

  const epFiles = getTargetFolder().searchFiles(`title contains '__kakuyomu_buf_${workId}_'`);
  while (epFiles.hasNext()) {
    try { epFiles.next().setTrashed(true); deleted++; } catch(e) {}
  }

  Logger.log(`バッファファイル削除: ${deleted} 件`);
}

function resetAll() {
  const props  = PropertiesService.getScriptProperties();
  const workId = props.getProperty('WORK_ID');

  deleteTrigger();

  if (workId) {
    cleanupBufferFiles(workId);
  }

  clearRunState(props); // run状態のみ消す。続き取得記録(RESUME)は残す
  props.deleteProperty('PHASE'); // 次に新しい PHASE を立てない唯一の箇所なので、ここだけ明示的に消す
  BATCH_KEYS.forEach(k => props.deleteProperty(k));
  Logger.log('リセット完了（途中状態を消去）。startFetch / startContinuation を再実行してください。');
  Logger.log('※ 続き取得記録は保持しています。記録も消すなら clearResumeRecord を実行してください。');
}

