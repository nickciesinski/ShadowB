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
