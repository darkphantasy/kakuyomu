// Web UI: 自動更新の結果（画面上部）と、確認・取得できなかった作品の印（一覧）。2026-12
const { createUiSandbox, inertRunner } = require('./harness/dom-mock');
const { check, section, finish } = require('./harness/check');

const ui = createUiSandbox({ runner: inertRunner() });
const t = () => [ui.state.texts.dailyReportHead, ui.state.texts.dailyReportNews, ui.state.texts.dailyReportIssues];
const base = { works: [], running: { active: false }, queueCount: 0, shortFilename: true, lastBatchResult: '', daily: { enabled: true, time: '08:42', lastRun: '2026-12-23 08:42' } };
const report = { startedAt: '2026-12-23 08:42', total: 44, moreNews: 0, moreIssues: 0,
  news: [{ id: '1', title: '作品A', count: 2 }, { id: '2', title: '作品B', count: 1 }],
  issues: [{ id: '3', title: '作品C', text: '目次を取得できません（HTTP 503）' }] };

section('自動更新の結果');
ui.render(Object.assign({}, base, { dailyReport: report }));
check('新着の作品と話数・問題のあった作品と理由', t(), ['自動更新の結果（2026-12-23 08:42 開始・44 作品を確認）', '新着: 作品A +2話、作品B +1話', '⚠ 「作品C」目次を取得できません（HTTP 503）']);
ui.render(Object.assign({}, base, { dailyReport: Object.assign({}, report, { moreNews: 3, moreIssues: 2 }) }));
check('載せきれないぶんは件数', t().slice(1), ['新着: 作品A +2話、作品B +1話、ほか 3 作品', '⚠ 「作品C」目次を取得できません（HTTP 503）／ほか 2 作品']);
ui.render(Object.assign({}, base, { dailyReport: Object.assign({}, report, { news: [], issues: [] }) }));
check('何も無ければその旨だけ', t().slice(1), ['新着はありませんでした。', '']);

section('次の自動更新が実行中で結果がまだ無い間は、古い結果を出さない');
ui.render(Object.assign({}, base, { running: { active: true }, daily: { enabled: true, time: '08:42', lastRun: '2026-12-24 08:42' }, dailyReport: report }));
check('実行中とだけ出す', t(), ['自動更新を実行中です（2026-12-24 08:42 開始）', '', '']);
ui.render(Object.assign({}, base, { running: { active: true }, dailyReport: report }));
check('手動の取得中なら、今朝の結果は出したまま', t()[1], '新着: 作品A +2話、作品B +1話');

section('結果がまだ無い・古いサーバーの応答でも落ちない');
ui.render(Object.assign({}, base, { dailyReport: null }));
check('空', t(), ['', '', '']);

section('一覧の印');
const ui2 = createUiSandbox({ runner: inertRunner(), stubFetchers: false });
const rows = [];
const mkEl = () => ({ children: [], style: {}, className: '', textContent: '', classList: { add() {} }, appendChild(c) { this.children.push(c); return c; }, get firstChild() { return this.children[0] || null; } });
ui2.sandbox.document.createElement = mkEl;
ui2.sandbox.document.createTextNode = text => ({ text });
ui2.sandbox.document.querySelectorAll = () => [];
ui2.g("$('works')").appendChild = tr => { rows.push(tr); };
const w = (id, issue) => ({ workId: id, title: 'T' + id, shortTitle: 'T' + id, site: 'kakuyomu', url: 'u', total: '5', updatedAt: '2026-12-0' + id, docIds: [], issue });
ui2.g('lastState = ' + JSON.stringify({ works: [w('1', null), w('2', { text: '<b>理由</b>', since: '2026-12-23 08:42' })] }));
ui2.g('renderTable()');
const marks = rows.map(r => r.children[0].children.filter(c => c.className === 'work-issue').map(c => c.textContent));
check('印のある作品だけに、理由といつからかを文字として出す', marks.sort((a, b) => a.length - b.length), [[], ['⚠ <b>理由</b>（2026-12-23 08:42 から）']]);

finish();
