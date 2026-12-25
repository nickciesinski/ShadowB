'use strict';
// Weekly bias-drift report: pure lean math + verdict bands.
const test = require('node:test');
const assert = require('node:assert');
const d = require('../scripts/bias-drift-report');

const g = 'Away Team @ Home Team';
const row = (o) => ({ league: 'NBA', market: 'spread', game: g, approval_status: 'approved', ...o });

test('verdict bands: OK / WATCH within 3 pts / DRIFT outside', () => {
  assert.strictEqual(d.verdict(50, [38, 62]), 'OK');
  assert.strictEqual(d.verdict(60, [38, 62]), 'WATCH');
  assert.strictEqual(d.verdict(40, [38, 62]), 'WATCH');
  assert.strictEqual(d.verdict(63, [38, 62]), 'DRIFT');
  assert.strictEqual(d.verdict(22, [38, 62]), 'DRIFT');
  assert.strictEqual(d.verdict(null, [38, 62]), '—');
});

test('spread: 9/9 favorites -> DRIFT on Fav%', () => {
  const rows = Array.from({ length: 9 }, (_, i) => row({ pick: i < 3 ? 'Home Team' : 'Away Team', line: -4.5 }));
  const c = d.cellStats(rows, 'spread');
  assert.strictEqual(c.favPct, 100);
  assert.strictEqual(c.homePct, 33.3);
  assert.strictEqual(c.verdict, 'DRIFT');
});

test('moneyline: mostly favorites is fine, nearly all favorites drifts (2026-11-23)', () => {
  const mk = (favs) => Array.from({ length: 20 }, (_, i) => row({ market: 'moneyline', pick: i % 2 ? 'Home Team' : 'Away Team', odds: i < favs ? -150 : 130 }));
  assert.strictEqual(d.cellStats(mk(14), 'moneyline').verdict, 'OK');     // 70%
  assert.strictEqual(d.cellStats(mk(20), 'moneyline').verdict, 'DRIFT');  // 100%
});

test('blind-favorites check: alarms only on a real sample', () => {
  const ml = (odds, result, opp) => ({ league: 'NHL', market: 'moneyline', odds, result, close_opp_odds: opp, approval_status: 'approved' });
  const noRule = { dogRuleLeagues: new Set() };
  // 60 favorite picks at -150 winning 50% (bad) and 40 underdogs at +150 winning 20%.
  const rows = [
    ...Array.from({ length: 60 }, (_, i) => ml(-150, i % 2 ? 'W' : 'L', 130)),
    ...Array.from({ length: 40 }, (_, i) => ml(150, i % 5 ? 'L' : 'W', -170)),
  ];
  const b = d.blindFavCheck(rows, noRule).find(x => x.league === 'NHL');
  assert.strictEqual(b.n, 100);
  assert.strictEqual(b.issues.length, 2);
  const few = d.blindFavCheck(rows.slice(0, 30), noRule).find(x => x.league === 'NHL');
  assert.strictEqual(few.issues.length, 0);
  const probs = d.listProblems({ rows, cells: [], weights: { lines: [] }, blindFav: [b] });
  assert.strictEqual(probs.length, 2);
});

test('totals: Over% from pick text', () => {
  const rows = [row({ market: 'total', pick: 'Over 220.5' }), row({ market: 'total', pick: 'Under 219' }),
    row({ market: 'total', pick: 'Under 230' }), row({ market: 'total', pick: 'Under 210' })];
  const c = d.cellStats(rows, 'total');
  assert.strictEqual(c.overPct, 25);
  assert.strictEqual(c.verdict, 'DRIFT');
});

test('analyze splits all vs staked and by league x market', () => {
  const rows = [row({ pick: 'Home Team', line: -3 }), row({ pick: 'Away Team', line: 3, approval_status: 'tracking_only' }),
    row({ league: 'NFL', market: 'total', pick: 'Over 44' })];
  const cells = d.analyze(rows);
  const nba = cells.find(c => c.league === 'NBA' && c.market === 'spread');
  assert.strictEqual(nba.all.n, 2);
  assert.strictEqual(nba.staked.n, 1);
  assert.ok(cells.find(c => c.league === 'NFL' && c.market === 'total'));
});

test('weightsCheck flags a regressed anchor or sp_prob, passes the fixed values', () => {
  const ok = { params: { param_auto_total_market_anchor: 0.95 }, moneyline: { sp_prob_home: 0.1, sp_prob_away: 0.1 } };
  const bad = { params: { param_auto_total_market_anchor: 0.8 }, moneyline: { sp_prob_home: 2.1, sp_prob_away: 2.1 } };
  assert.strictEqual(d.weightsCheck({ NBA: ok }).drift, false);
  const w = d.weightsCheck({ NBA: bad });
  assert.strictEqual(w.drift, true);
  assert.match(w.lines.find(l => l.league === 'NBA').note, /anchor 0.8.*sp_prob 2.1/);
});

test('shipped model-params pass the weights check (fixes intact)', () => {
  const fs = require('fs'), path = require('path');
  const p = {};
  for (const lg of ['NFL', 'NBA', 'NHL', 'MLB']) p[lg] = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `model-params.${lg}.json`), 'utf8'));
  assert.strictEqual(d.weightsCheck(p).drift, false);
});

test('favCoverRate counts graded favorites only', () => {
  const r = d.favCoverRate([row({ line: -5, result: 'W' }), row({ line: -5, result: 'L' }), row({ line: -5, result: 'W' }),
    row({ line: 5, result: 'W' }), row({ line: -2, result: '' })]);
  assert.deepStrictEqual(r, { w: 2, l: 1, pct: 66.7 });
});

test('empty window -> report says pipeline may be down', () => {
  const md = d.buildMarkdown({ dateStr: '2026-11-22', from: '2026-11-15', to: '2026-11-21', latestPickDate: '2026-11-10',
    rows: [], cells: [], weights: { lines: [], drift: false }, cover: null });
  assert.match(md, /NO PICKS IN WINDOW/);
});

// 2026-12-24: stop flagging what Nick's own rules cause.
test('blind-favorites alarm counts staked picks only; tracking picks never alarm', () => {
  const ml = (odds, result, status) => ({ league: 'NHL', market: 'moneyline', odds, result, close_opp_odds: 130, approval_status: status });
  const tracking = Array.from({ length: 100 }, (_, i) => ml(-150, i % 2 ? 'W' : 'L', 'tracking_only'));
  const b = d.blindFavCheck(tracking, { dogRuleLeagues: new Set() }).find(x => x.league === 'NHL');
  assert.strictEqual(b.stakedN, 0);
  assert.strictEqual(b.issues.length, 0);
});

test('underdog ROI does not alarm where underdogs are tracking-only by rule', () => {
  const dog = (i) => ({ league: 'NHL', market: 'moneyline', odds: 150, result: i % 5 ? 'L' : 'W', close_opp_odds: -170, approval_status: 'tracking_only' });
  const rows = Array.from({ length: 50 }, (_, i) => dog(i));
  assert.strictEqual(d.blindFavCheck(rows, { dogRuleLeagues: new Set(['NHL']) }).find(x => x.league === 'NHL').issues.length, 0);
  assert.strictEqual(d.blindFavCheck(rows, { dogRuleLeagues: new Set() }).find(x => x.league === 'NHL').issues.length, 1);
});

test('home lean explained by a slate of home favorites is not drift', () => {
  // 20 picks, 75% home; the home team was the market favorite in 75% of them
  // (12 home favs + 3 away dogs picked), 70% favorites overall.
  const odds = [...Array(12).fill(-150), ...Array(3).fill(130), ...Array(2).fill(-150), ...Array(3).fill(130)];
  const slate = odds.map((o, i) => row({ market: 'moneyline', pick: i < 15 ? 'Home Team' : 'Away Team', odds: o }));
  const c = d.cellStats(slate, 'moneyline');
  assert.strictEqual(c.homePct, 75);
  assert.strictEqual(c.homeFavPct, 75);
  assert.strictEqual(c.homeExplained, true);
  assert.notStrictEqual(c.verdict, 'DRIFT');
  // Same 75% home, but the home team was the underdog in all 15 -> a real home lean.
  const lean = Array.from({ length: 20 }, (_, i) => row({ market: 'moneyline', pick: i < 15 ? 'Home Team' : 'Away Team', odds: i < 15 ? 130 : -150 }));
  const l = d.cellStats(lean, 'moneyline');
  assert.strictEqual(l.homeFavPct, 0);
  assert.strictEqual(l.verdict, 'DRIFT');
  const probs = d.listProblems({ rows: lean, cells: [{ league: 'NBA', market: 'moneyline', all: l, staked: l }], weights: { lines: [] }, blindFav: [] });
  assert.match(probs[0], /home team 75% \(home team was the favorite in 0%\)/);
});

test('staked moneyline 100% favorites is skipped where underdogs are tracking-only', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ league: 'NHL', market: 'moneyline', game: g, approval_status: 'approved',
    pick: i % 2 ? 'Home Team' : 'Away Team', odds: -150 }));
  const ruled = d.analyze(rows, { dogRuleLeagues: new Set(['NHL']) }).find(c => c.league === 'NHL');
  assert.strictEqual(ruled.staked.favByRule, true);
  assert.notStrictEqual(ruled.staked.verdict, 'DRIFT');
  const probs = d.listProblems({ rows, cells: [{ ...ruled, all: { ...ruled.all, n: 0 } }], weights: { lines: [] }, blindFav: [] });
  assert.strictEqual(probs.length, 0);
  const plain = d.analyze(rows, { dogRuleLeagues: new Set() }).find(c => c.league === 'NHL');
  assert.strictEqual(plain.staked.verdict, 'DRIFT');
});

test('shipped approval thresholds: NHL underdogs are tracking-only', () => {
  assert.ok(d.mlDogRuleLeagues().has('NHL'));
});

// 2026-12-25 — a loss only alarms when it's more than luck explains (2 SE).
test('underdog loss within normal luck does not alarm; a big one does', () => {
  const ml = (odds, result) => ({ league: 'NHL', market: 'moneyline', odds, result, approval_status: 'tracking_only' });
  const noRule = { dogRuleLeagues: new Set() };
  // Like the 12-06 email: 111 dogs at +126 winning 38.7% -> about -12.6%, ~1.2 SE.
  const luck = Array.from({ length: 111 }, (_, i) => ml(126, i < 43 ? 'W' : 'L'));
  const b1 = d.blindFavCheck(luck, noRule).find(x => x.league === 'NHL');
  assert.ok(b1.dogs <= -10, `dogs ${b1.dogs}`);
  assert.strictEqual(b1.issues.length, 0);
  // Same sample winning 25% -> about -43.5%, well past luck.
  const bad = Array.from({ length: 111 }, (_, i) => ml(126, i < 28 ? 'W' : 'L'));
  const b2 = d.blindFavCheck(bad, noRule).find(x => x.league === 'NHL');
  assert.strictEqual(b2.issues.length, 1);
  assert.match(b2.issues[0], /more than luck explains/);
});
