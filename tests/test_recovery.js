// 取得が止まったままにならないこと・取れなかった話や作品を黙って飛ばさないこと（2026-12）。
//   ① 例外・6 分の打ち切りのあと自動で再開し、同じ場所で失敗し続けたらその作品を諦めて次へ進む
//   ② 諦めるとき・応答だけがエラーだったときに、本文を二重に追記しない
//   ③ 本文を取れない話は再試行し、駄目なら手前で区切って次回そこから取り直す（3 日続けば空欄で先へ）
//   ④ 目次を確認できなかった作品を「新着なし」と区別し、結果と記録に残す
//   ⑤ 𠮷・𩸽・絵文字を消さない
const { createGasSandbox, registerWork, registerNarouWork } = require('./harness/gas-mock');
const { check, section, finish } = require('./harness/check');

const U = id => `https://kakuyomu.jp/works/${id}`;
const id = no => String(99 + no);
const epUrl = (w, no) => `${U(w)}/episodes/${id(no)}`;
const titlesOf = state => state.insertedTexts.join('\n').split('\n').filter(l => /\[\d{3}\]$/.test(l)).map(l => Number(l.match(/\[(\d+)\]$/)[1]));
const rec = (state, w) => JSON.parse(state.props['RESUME_' + w] || 'null');
const legacyRec = (w, total, extra) => JSON.stringify(Object.assign({ title: '作品' + w, url: U(w), total, lastEpisodeId: id(total), docIds: [], lastCursor: 0, updatedAt: '2026-09-01 10:00' }, extra));
const lastAfter = state => state.triggerLog[state.triggerLog.length - 1].after;
const MIN = 60 * 1000;
// トリガーが発火した（一回きりなので消えた）ことにして続きを実行する
const fire = m => { m.state.triggers = m.state.triggers.filter(t => t !== 'continuesFetch'); m.g('continuesFetch()'); };
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

section('① 書き込み中の一時的なエラー: 間隔を空けて再試行し、直れば完了する');
{
  const h = {}; registerWork(h, '777', '作品', 3);
  const m = createGasSandbox({ htmlByUrl: h });
  const real = m.sandbox.Docs.Documents.batchUpdate;
  m.g(`webStartFetch("${U('777')}", "", "")`);
  m.sandbox.Docs.Documents.batchUpdate = () => { throw new Error('Service unavailable'); };
  fire(m);
  check('例外を外に出さず、1 分後のトリガーが 1 本残る', [m.state.props.PHASE, m.state.triggers, lastAfter(m.state)], ['BUILD', ['continuesFetch'], MIN]);
  fire(m); check('2 回目は 5 分後', lastAfter(m.state), 5 * MIN);
  fire(m); check('3 回目は 15 分後', lastAfter(m.state), 15 * MIN);
  check('再試行のたびに空のドキュメントを残さない', Object.values(m.state.docs).filter(d => !d.trashed).length, 0);
  m.sandbox.Docs.Documents.batchUpdate = real;
  fire(m);
  check('直れば完了し、全話 1 回ずつ', [m.state.props.PHASE, titlesOf(m.state), rec(m.state, '777').total], ['DONE', [1, 2, 3], 3]);
  check('トリガーも失敗回数も残らない', [m.state.triggers, 'RUN_GUARD' in m.state.props], [[], false]);
}

section('① 6 分の打ち切り（例外にならない）: 最初に張った保険のトリガーで再開し、回数にも数える');
{
  const h = {}; registerWork(h, '777', '作品', 3); registerWork(h, '888', '次の作品', 3);
  const m = createGasSandbox({ htmlByUrl: h });
  m.state.props.RESUME_777 = legacyRec('777', 2); m.state.props.RESUME_888 = legacyRec('888', 2);
  m.g(`webStartContinuation("${U('777')}")`);
  m.g(`webStartContinuation("${U('888')}")`);
  // 打ち切りの再現: 処理に入ったところで実行ごと消える（後始末の recoverFromRunError_ も動かない）
  m.g('_run = runPhase_; _rec = recoverFromRunError_; runPhase_ = function () { throw new Error("killed"); }; recoverFromRunError_ = function () {};');
  fire(m);
  check('7 分後の保険が残っている', [m.state.triggers, lastAfter(m.state)], [['continuesFetch'], 7 * MIN]);
  fire(m); fire(m); fire(m);
  m.g('runPhase_ = _run; recoverFromRunError_ = _rec;');
  fire(m);
  check('4 回打ち切られたら諦めて、次の作品へ進む', [m.state.props.PHASE, JSON.parse(m.state.props.BATCH_QUEUE).length], ['BATCH_NEXT', 1]);
  check('諦めた作品の記録は変えず、印だけ付ける', [rec(m.state, '777').total, /中断/.test(rec(m.state, '777').issue.text)], [2, true]);
  fire(m);
  check('次の作品は完了し、結果に諦めた作品が載る', [m.state.props.PHASE, rec(m.state, '888').total, /・問題あり 1 作品$/.test(m.state.props.BATCH_RESULT)], ['DONE', 3, true]);
}

section('① 止まったままの状態（トリガーごと失われた）は、自動更新や順番待ちに積む操作で再開する');
{
  const h = {}; registerWork(h, '777', '作品', 3);
  const m = createGasSandbox({ htmlByUrl: h });
  m.g(`webStartFetch("${U('777')}", "", "")`);
  m.state.triggers.length = 0;
  m.state.props.RUN_BEAT = String(Date.now() - 10 * MIN);
  m.g(`webStartFetch("${U('777')}", "", "")`);
  check('10 分前に動いていれば何もしない', m.state.triggers, []);
  m.state.props.RUN_BEAT = String(Date.now() - 31 * MIN);
  m.g(`webStartFetch("${U('777')}", "", "")`);
  check('30 分動いていなければトリガーを張り直す', m.state.triggers, ['continuesFetch']);
}

section('① 完了処理の途中（作品の状態を消した直後）で打ち切られても、空のドキュメントを作らず次へ進む');
{
  const h = {}; registerWork(h, '888', '次の作品', 3);
  const m = createGasSandbox({ htmlByUrl: h });
  Object.assign(m.state.props, { PHASE: 'BUILD', BATCH_MODE: '1', BATCH_TOTAL: '1', BATCH_QUEUE: '[{"workId":"888","mode":"cont"}]', RESUME_888: legacyRec('888', 2) });
  fire(m);
  check('次の作品だけが作られる', [m.state.props.PHASE, m.state.createdDocs, rec(m.state, '888').total], ['DONE', 1, 3]);
}

section('② 書き込みは済んだのに応答がエラー: 再開時に気づいて、二重に入れない');
[['本文の 1 つ目', 1], ['本文の 2 つ目（区切りの改行のあと）', 3], ['フッター', 4]].forEach(([label, nth]) => {
  const h = {}; registerWork(h, '777', '作品', 60);
  const m = createGasSandbox({ htmlByUrl: h });
  const real = m.sandbox.Docs.Documents.batchUpdate;
  let n = -1; // 0 回目 = 新規ドキュメントの見出し
  m.sandbox.Docs.Documents.batchUpdate = (req, doc) => { real(req, doc); if (++n === nth) throw new Error('Deadline exceeded'); };
  m.g(`webStartFetch("${U('777')}", "", "")`);
  fire(m); fire(m);
  check(label + ': 60 話が 1 回ずつ・フッターも 1 つ', [m.state.props.PHASE, titlesOf(m.state).length, new Set(titlesOf(m.state)).size, m.state.insertedTexts.join('').split('【取得記録】').length - 1], ['DONE', 60, 60, 1]);
});

section('② 書き込みの途中で諦めたら、書けた話までを記録する（次回は続きから。二重に追記しない）');
{
  const h = {}; registerWork(h, '777', '作品', 60, { toc: [{ chapter: '一', eps: range(1, 60) }] });
  const m = createGasSandbox({ htmlByUrl: h });
  const real = m.sandbox.Docs.Documents.batchUpdate;
  let n = 0;
  m.sandbox.Docs.Documents.batchUpdate = (req, doc) => { if (n++ >= 2) throw new Error('Service unavailable'); real(req, doc); };
  m.g(`webStartFetch("${U('777')}", "", "")`);
  for (let i = 0; i < 4; i++) fire(m);
  const r = rec(m.state, '777');
  check('1 つ目のバッファ（50 話）までを記録して終わる', [m.state.props.PHASE, r.total, r.lastEpisodeId, r.seenCount, r.docIds.length], ['DONE', 50, id(50), 50, 1]);
  check('単発の取得でも結果の行に出る', /「作品」取得を中断しました（書き込めた話まで記録）/.test(m.state.props.BATCH_RESULT), true);
  m.sandbox.Docs.Documents.batchUpdate = real;
  m.g(`webStartContinuation("${U('777')}")`); fire(m);
  check('次の続き取得で残り 10 話だけを足し、印も消える', [titlesOf(m.state), rec(m.state, '777').total, rec(m.state, '777').issue], [range(1, 60), 60, undefined]);
}

section('② バッファを保存できない・見つからないときは、話を飛ばさずやり直す');
{
  const h = {}; registerWork(h, '777', '作品', 3);
  const m = createGasSandbox({ htmlByUrl: h });
  m.g(`webStartFetch("${U('777')}", "", "")`);
  m.g('_wb = writeBuffer; writeBuffer = function () { return false; };');
  fire(m);
  check('保存できなければ先へ進まない', [m.state.props.PHASE, m.state.props.NEXT_INDEX], ['FETCHING', '0']);
  m.g('writeBuffer = _wb; _ff = findFileInFolder; findFileInFolder = function (n) { return /_buf_/.test(n) ? null : _ff(n); };');
  fire(m);
  check('見つからなければ飛ばさずに待つ', [m.state.props.PHASE, m.state.props.BUILD_BUF_INDEX], ['BUILD', '0']);
  m.g('findFileInFolder = _ff;');
  fire(m);
  check('戻れば全話そろう', [m.state.props.PHASE, titlesOf(m.state)], ['DONE', [1, 2, 3]]);
}

section('③ 1 話だけ一時的に取れない: その場の再試行で取れれば、何事もなく完了する');
{
  const h = {}; registerWork(h, '777', '作品', 3);
  let fails = 2; // 並列取得と 1 回目の再試行は失敗、2 回目の再試行で成功
  const m = createGasSandbox({ htmlByUrl: h, fetch: url => (url === epUrl('777', 2) && fails-- > 0 ? { getResponseCode: () => 503, getContentText: () => '' } : undefined) });
  m.g(`webStartFetch("${U('777')}", "", "")`); fire(m);
  check('全話そろい、失敗の表記も印も無い', [titlesOf(m.state), /取得失敗/.test(m.state.insertedTexts.join('')), rec(m.state, '777').issue], [[1, 2, 3], false, undefined]);
}

section('③ 取れない話の手前で区切り、次回そこから取り直す');
{
  const h = {}; registerWork(h, '777', '作品', 5);
  const page = h[epUrl('777', 3)]; delete h[epUrl('777', 3)];
  const opts = { htmlByUrl: h, now: '2026-12-01 08:42' };
  const m = createGasSandbox(opts);
  m.g(`webStartFetch("${U('777')}", "", "")`); fire(m);
  let r = rec(m.state, '777');
  check('2 話目までを記録し、理由の印を付ける', [m.state.props.PHASE, titlesOf(m.state), r.total, r.lastEpisodeId, r.issue.text, r.issue.since],
    ['DONE', [1, 2], 2, id(2), '3 話目を取得できず、手前で止めています（次回ここから取り直します）', '2026-12-01 08:42']);
  check('失敗の表記をドキュメントに書かない', /取得失敗/.test(m.state.insertedTexts.join('')), false);
  const updated = r.updatedAt;
  opts.now = '2026-12-01 21:00';
  m.g(`webStartContinuation("${U('777')}")`); fire(m);
  m.g(`webStartContinuation("${U('777')}")`); fire(m);
  r = rec(m.state, '777');
  check('同じ日に何度試しても 1 日と数える・記録もドキュメントも変えない', [r.failed.days, r.total, r.updatedAt, r.issue.since, titlesOf(m.state)], [1, 2, updated, '2026-12-01 08:42', [1, 2]]);
  h[epUrl('777', 3)] = page;
  m.g(`webStartContinuation("${U('777')}")`); fire(m);
  r = rec(m.state, '777');
  check('復旧すれば続きを取り、印が消える', [titlesOf(m.state), r.total, r.issue, r.failed], [[1, 2, 3, 4, 5], 5, undefined, undefined]);
}

section('③ 別々の日に 3 回取れなければ、失敗の表記を入れて先へ進む（以降が届かなくなるのを避ける）');
{
  const h = {}; registerWork(h, '777', '作品', 5); delete h[epUrl('777', 3)];
  const opts = { htmlByUrl: h, now: '2026-12-01 08:42' };
  const m = createGasSandbox(opts);
  m.state.props.RESUME_777 = legacyRec('777', 2);
  m.g('startContinuationAll()');
  opts.now = '2026-12-02 08:42'; m.g('startContinuationAll()');
  check('2 日目まではそこで止まる', [rec(m.state, '777').failed.days, titlesOf(m.state)], [2, []]);
  opts.now = '2026-12-03 08:42'; m.g('startContinuationAll()');
  check('3 日目に先へ進み、記録も進む', [titlesOf(m.state), (m.state.insertedTexts.join('').match(/（本文取得失敗）/g) || []).length, rec(m.state, '777').total], [[3, 4, 5], 1, 5]);
  check('結果に件数が載り、どの話かは一覧の印で分かる', [/新着あり 1 作品（計 3 話）・問題あり 1 作品$/.test(m.state.props.BATCH_RESULT), rec(m.state, '777').issue.text],
    [true, '3 話目の本文を取得できず、空欄のまま先へ進みました']);
  opts.now = '2026-12-04 08:42'; m.g('startContinuationAll()');
  check('翌日の確認で印は消える', rec(m.state, '777').issue, undefined);
}

section('③ 目次順の作品: 途中に挿入された話だけ先に取れても、取得済みの範囲を手前に戻さない');
{
  const h = {}; registerWork(h, '777', '作品', 4, { toc: [{ chapter: null, eps: [1, 2, 3, 4] }] });
  const m = createGasSandbox({ htmlByUrl: h });
  m.g(`webStartFetch("${U('777')}", "", "")`); fire(m);
  registerWork(h, '777', '作品', 6, { toc: [{ chapter: null, eps: [1, 5, 2, 3, 4, 6] }] });
  const page = h[epUrl('777', 6)]; delete h[epUrl('777', 6)];
  m.g(`webStartContinuation("${U('777')}")`); fire(m);
  const r = rec(m.state, '777');
  check('挿入された話（目次の 2 番目）だけを足す。最後の話は前回のまま', [titlesOf(m.state), r.total, r.lastEpisodeId, r.seenCount], [[1, 2, 3, 4, 2], 4, id(4), 5]);
  check('フッターの範囲も切り詰める', /今回追記: 2 話/.test(m.state.insertedTexts.join('')), true);
  h[epUrl('777', 6)] = page;
  m.g(`webStartContinuation("${U('777')}")`); fire(m);
  check('次回は取れなかった話だけ', [titlesOf(m.state).slice(5), rec(m.state, '777').total], [[6], 6]);
}

section('③ ページは読めたが文章が無い話（挿絵だけ等）は、失敗とみなさない');
{
  const m = createGasSandbox({});
  const nd = body => `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: { __APOLLO_STATE__: { 'Episode:1': { body } } } } })}</script>`;
  const ex = (html, w) => m.g(`extractEpisodeText_(${JSON.stringify(html)}, "${w}")`);
  check('カクヨム', [ex(nd('<p><br></p>'), '777'), ex(nd(''), '777'), ex('<html></html>', '777')], ['（本文なし）', '（本文なし）', '（本文取得失敗）']);
  check('なろう', [ex('<div class="js-novel-text p-novel__text"><p><img src="a"></p></div>', 'n1234ab'), ex('<html></html>', 'n1234ab')], ['（本文なし）', '（本文取得失敗）']);
}

section('④ 目次を確認できなかった作品を「新着なし」と区別する');
{
  const h = {}; registerWork(h, '111', '元気な作品', 3); registerWork(h, '222', '新着なし', 2);
  let down = true;
  const opts = { htmlByUrl: h, now: '2026-12-01 08:42', fetch: url => (down && url === U('333') ? { getResponseCode: () => 503, getContentText: () => '' } : undefined) };
  const m = createGasSandbox(opts);
  ['111', '222', '333', '444'].forEach(w => { m.state.props['RESUME_' + w] = legacyRec(w, 2); });
  m.g('dailyUpdateRun()');
  check('結果の行は件数と合計話数だけ（作品名は出さない）', m.state.props.BATCH_RESULT,
    '一括続き取得 完了（2026-12-01 08:42）: 確認 4 作品・新着あり 1 作品（計 1 話）・問題あり 2 作品');
  check('記録に印（新着の有無を確認できた作品には付かない）', ['111', '222', '333', '444'].map(w => !!rec(m.state, w).issue), [false, false, true, true]);
  check('印を付けても話数・最終更新は変えない', [rec(m.state, '333').total, rec(m.state, '333').updatedAt], [2, '2026-09-01 10:00']);
  const st = m.g('webGetState()');
  check('Web UI に印と自動更新の結果を渡す', [st.works.find(w => w.workId === '333').issue.text, st.dailyReport],
    ['目次を取得できません（HTTP 503）', { startedAt: '2026-12-01 08:42', total: 4, works: 1, episodes: 1, issues: 2 }]);
  check('一括処理のキーは残らない', Object.keys(m.state.props).filter(k => /^BATCH_/.test(k)), ['BATCH_RESULT']);
  check('単発の続き取得でも理由を返す', m.g(`webStartContinuation("${U('444')}")`).message, '確認できませんでした。作品ページが見つかりません（削除・非公開の可能性）。');

  opts.now = '2026-12-01 12:00'; down = false; registerWork(h, '333', '復旧', 2);
  m.g('startContinuationAll()');
  check('復旧して新着なしなら、印だけ消える', [rec(m.state, '333').issue, rec(m.state, '333').total], [undefined, 2]);
  check('手動の一括では、自動更新の結果を上書きしない', JSON.parse(m.state.props.DAILY_REPORT).startedAt, '2026-12-01 08:42');
}

section('④ 目次の一時的な失敗は 1 回だけ取り直す（なろうの途中のページも）');
{
  const h = {}; registerWork(h, '777', '作品', 3); registerNarouWork(h, 'n1234ab', 'なろう', 150);
  const bad = { [U('777')]: 1, 'https://ncode.syosetu.com/n1234ab/?p=2': 1 };
  const m = createGasSandbox({ htmlByUrl: h, fetch: url => (bad[url]-- > 0 ? { getResponseCode: () => 500, getContentText: () => '' } : undefined) });
  check('両方とも目次を読める', [m.g(`loadWorkCatalog_("${U('777')}", "777")`).episodes.length, m.g('loadWorkCatalog_("https://ncode.syosetu.com/n1234ab/", "n1234ab")').episodes.length], [3, 150]);
}

section('④ 結果の集計: 1 作品で問題が続いても 1 と数える');
{
  const m = createGasSandbox({});
  m.g('var P = PropertiesService.getScriptProperties(); addBatchNews_(P, 3); addBatchNews_(P, 2); addBatchIssue_(P, "1", "A", "x"); addBatchIssue_(P, "1", "A", "y"); addBatchIssue_(P, "2", "B", "z");');
  const r = JSON.parse(m.state.props.BATCH_REPORT);
  check('作品数・合計話数・問題のあった作品数', [r.works, r.episodes, r.issues], [2, 5, 2]);
  check('作品名と理由は実行ログに残す', m.state.logs.filter(l => /^⚠/.test(l)), ['⚠ 「A」x', '⚠ 「A」y', '⚠ 「B」z']);
}

section('④ 作品名の一覧を持っていた旧形式の結果も、件数にして出す');
{
  const m = createGasSandbox({});
  m.state.props.DAILY_REPORT = JSON.stringify({ startedAt: '2026-12-25 08:42', total: 44, news: [{ id: '1', title: 'A', count: 2 }, { id: '2', title: 'B', count: 1 }], moreNews: 0, issues: [{ id: '3', title: 'C', text: 'x' }], moreIssues: 0 });
  check('件数だけになる', m.g('webGetState()').dailyReport, { startedAt: '2026-12-25 08:42', total: 44, works: 2, episodes: 3, issues: 1 });
}

section('⑤ サロゲートペアの文字（𠮷・𩸽・絵文字）を残し、壊れた片割れだけを除く');
{
  const m = createGasSandbox({});
  const strip = s => m.g(`stripHtmlTags(${JSON.stringify(s)})`);
  check('残る', strip('<p>𠮷野家で𩸽を食べる😀</p>'), '𠮷野家で𩸽を食べる😀');
  check('片割れは除く', strip('あ\uD842い\uDFB7う\uD842\uD842\uDFB7'), 'あいう𠮷');
  check('文字参照（10 進・16 進）', strip('&#134071;&#x20BB7;&#x2014;&#39;'), '𠮷𠮷—\'');
  check('ファイル名の短縮で絵文字を半分に割らない', m.g(`shortenTitleForFileName_("${'あ'.repeat(29)}😀${'い'.repeat(5)}")`), 'あ'.repeat(29) + '…');
}

finish();
