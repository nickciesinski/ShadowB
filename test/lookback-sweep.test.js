// 2026-12-01 — look-back sweep replays picks the way the model picks sides,
// and only trusts weight changes that win on picks they never saw.
const test = require('node:test');
const assert = require('node:assert');
const { toRecord, playOne, sweepCell } = require('../scripts/lookback-sweep');

const k = 1.7 / 11;
const sig = (x) => 1 / (1 + Math.exp(-x));
const tl = (w) => ({ current: { params: { param_auto_csv_dampen: 0.3 }, spread: w }, at: () => ({ params: { param_auto_csv_dampen: 0.3 }, spread: w }) });

function rnd(seed) { return () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }; }

/** Fake NBA spread picks. If `signal`, feature f_good predicts the result and
 *  today's model under-weights it; f_noise never matters. */
function fakeRecords(n, signal, seed) {
  const r = rnd(seed); const g = () => Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r());
  const w = { f_good: 0.1, f_noise: 0.5 };
  const out = [];
  for (let i = 0; i < n; i++) {
    const fg = g(), fn = g();
    const q = g() * 6;                       // market margin (home view)
    const base = q + g() * 3;                // model's base margin
    const m = base + (fg * w.f_good + fn * w.f_noise) * 8 * 0.3;
    const actual = q + (signal ? fg * 4 : 0) + g() * 11;
    const pickHome = m - q > 0; const L = pickHome ? -q : q;
    const p = sig(k * ((pickHome ? m : -m) + L));
    const won = pickHome ? actual > q : actual < q;
    const day = String(1 + Math.floor(i / (n / 60))).padStart(2, '0');
    const date = Number(day) <= 30 ? `2026-10-${day}` : `2026-11-${String(Number(day) - 30).padStart(2, '0')}`;
    const rec = toRecord(
      { result: won ? 'W' : 'L', predicted_prob: p, pick: pickHome ? 'Home' : 'Away', line: L, odds: -110, date },
      { home_team: 'Home', away_team: 'Away', features: { f_good: fg, f_noise: fn, sp_pred_margin: 9 } },
      'NBA', 'spread', tl(w));
    out.push(rec);
  }
  return { out, w };
}

test('replay with unchanged weights reproduces the logged pick', () => {
  const { out } = fakeRecords(200, false, 7);
  for (const r of out) {
    const o = playOne(r, r.oldAdj);
    assert.strictEqual(o.flipped, false);
  }
});

test('a real hidden signal survives on unseen picks', () => {
  const { out, w } = fakeRecords(1500, true, 11);
  const c = sweepCell(out, 'NBA', 'spread', tl(w), 300, 42);
  assert.ok(c.folds.length >= 2);
  assert.ok(c.survivors.length > 0, 'expected a survivor');
  assert.ok(/f_good|f_noise/.test(c.survivors[0].desc));
});

test('pure noise: hindsight-best set does not keep winning on unseen picks', () => {
  const { out, w } = fakeRecords(600, false, 13);
  const c = sweepCell(out, 'NBA', 'spread', tl(w), 300, 42);
  assert.ok(!(c.honestyMean > 5), `honesty ${c.honestyMean}`);
});

test('closing-line score: a flipped side gets the opposite of the logged CLV', () => {
  const { playOne } = require('../scripts/lookback-sweep');
  const r = { x: 5, q: 3, oldAdj: 0, pickedA: true, aSideWon: true, pickDec: 1.9, market: 'spread', clv: 0.02 };
  assert.strictEqual(playOne(r, 0).clv, 0.02);       // same side
  assert.strictEqual(playOne(r, -4).clv, -0.02);     // pushed below the line -> other side
  assert.strictEqual(playOne({ ...r, clv: null }, 0).clv, null);
});

// 2026-12-03 — probability gate. v2.5 NHL moneyline weights x1.66 passed the
// side-only scorecards but put CBJ@CAR at 99% vs a 73% market.
test('probability gate: NHL moneyline weights x1.66 fail, today\'s pass', () => {
  const { probStats, passesGate } = require('../scripts/lookback-sweep');
  const { scoreMarket, scoreToMarginAdj } = require('../src/game-features');
  const kN = 1.7 / 2.5;
  const r = rnd(5); const g = () => Math.sqrt(-2 * Math.log(r())) * Math.cos(2 * Math.PI * r());
  const w = { goal_differential_diff: 1.8, offense_gf_diff: 1, defense_ga_diff: 1.7 };
  const w166 = Object.fromEntries(Object.entries(w).map(([k2, v]) => [k2, v * 1.66]));
  const tlN = { current: { params: { param_auto_csv_dampen: 0.3 }, moneyline: w }, at: () => ({ params: { param_auto_csv_dampen: 0.3 }, moneyline: w }) };
  const recs = [];
  for (let i = 0; i < 400; i++) {
    const f = { goal_differential_diff: g() * 0.5, offense_gf_diff: g() * 0.3, defense_ga_diff: g() * 0.3 };
    const qHome = g() * 0.5;                                   // market margin
    const mHome = qHome + scoreToMarginAdj(scoreMarket(f, w), 'NHL') * 0.3; // model margin
    const pHome = sig(kN * mHome), mpHome = sig(kN * qHome);
    const pickHome = mHome > qHome;
    const close = (pickHome ? mpHome : 1 - mpHome) + (g() * 0.01);
    recs.push(toRecord(
      { result: r() < 0.5 ? 'W' : 'L', predicted_prob: pickHome ? pHome : 1 - pHome, market_prob: pickHome ? mpHome : 1 - mpHome,
        pick: pickHome ? 'Home' : 'Away', odds: -120, date: '2026-11-20', clv_prob_delta: close - (pickHome ? mpHome : 1 - mpHome), close_lag_hours: 1 },
      { home_team: 'Home', away_team: 'Away', features: f }, 'NHL', 'moneyline', tlN));
  }
  const idx = recs.map((_, i) => i);
  const adj = (ww) => recs.map(x => scoreToMarginAdj(scoreMarket(x.features, ww), 'NHL') * 0.3);
  const cur = probStats(recs, adj(w), idx);
  const boosted = probStats(recs, adj(w166), idx);
  assert.ok(boosted.meanGap > cur.meanGap, 'x1.66 moves picks further from the market');
  assert.strictEqual(passesGate(cur, cur, 'moneyline'), true);
  assert.strictEqual(passesGate(boosted, cur, 'moneyline'), false);
  // and in a full sweep, the x1.66 set (tracked) is flagged as failing
  const c = sweepCell(recs, 'NHL', 'moneyline', tlN, 50, 1, [{ name: 'v2.5 x1.66', weights: w166 }]);
  assert.strictEqual(c.tracked[0].gateOk, false);
});

test('flip every pick: bets the other side of every logged pick, and is always reported', () => {
  const { out, w } = fakeRecords(600, false, 17);
  for (const r of out.slice(0, 50)) {
    const same = playOne(r, r.oldAdj);
    const flip = playOne(r, r.oldAdj, true);
    assert.strictEqual(flip.flipped, true);
    assert.strictEqual(flip.won, !same.won);
  }
  const c = sweepCell(out, 'NBA', 'spread', tl(w), 50, 42);
  const t = c.tracked.find(x => x.flip);
  assert.ok(t, 'flip set missing from the report');
  // Win rates of a side and its flip add to 100%.
  assert.ok(Math.abs(t.all.winPct + c.cur.winPct - 100) < 1e-9);
});
