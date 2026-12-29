'use strict';
// =============================================================
// scripts/lookback-sweep.js — "what weights would have done better?"
// REPORT-ONLY. Never writes weights or picks.
//
// Replaces deep-sweep.js / weight-sweep.js as the look-back tool (2026-12-01).
// Those read picks from the old Google Sheet, could attach another game's
// stats to a pick (fell back to "first row of the day"), and guessed a side
// flip from the sign of the weighted score, which is not how the model
// picks a side.
//
// HOW A PICK IS REPLAYED
//   Every logged pick (performance_log) stores the model's chance and the
//   market's chance; its stats are in prediction_features (joined by pick_id).
//   From the chance we rebuild the model's margin (or projected total) exactly
//   as the model computed it. The weights only enter that margin through
//       margin = base + scoreToMarginAdj(score(stats, weights)) * csv_dampen
//   so for any other set of weights:
//       newMargin = margin - adj(oldScore)*oldDampen + adj(newScore)*newDampen
//   where "old" = the weights in force the day the pick was made (read from
//   this repo's git history). The side is then re-picked the way the model
//   does it (model margin vs market margin; projected total vs the line), and
//   scored against the real result: a flipped side's result is the opposite
//   (pushes are left out).
//
// HONESTY (why most "winners" are luck)
//   Thousands of weight sets will always contain some that look great looking
//   back. So every set is chosen on OLDER picks and judged on LATER picks it
//   never saw (walk-forward folds). Only sets that win on unseen picks in most
//   folds count ("survivors"). The weekly run also keeps a streak: a set is
//   flagged only after surviving several weekly runs in a row.
//
// Two scorecards (2026-12-02):
//   CLOSING LINE (primary): did the side beat the closing price? From the
//     logged clv_prob_delta (picked side); a flipped side gets the opposite.
//     Converges far faster than wins/losses, so it is what the weekly streak
//     and email follow first.
//   RESULTS: flat 1 unit per pick (stake sizes are left out on purpose).
//   Same side as logged: the logged price. Flipped spread/total: -110.
//   Flipped moneyline: priced from the market's chance with a typical vig.
//
// PROBABILITY GATE (2026-12-03):
//   Both scorecards only look at WHICH side gets picked, so a weight set that
//   makes the model wildly overconfident can still "win" (v2.5 NHL moneyline
//   weights x1.66 did, then showed 99% on a game the market had at 73%). A set
//   now only counts if, on the same picks, it is NOT worse than today's
//   weights at matching the closing no-vig chance (log loss), and it does not
//   leave more games far from the market (|model - market| > GAP_LIMIT on
//   moneylines/spreads, and a higher average gap).
//
// Usage:
//   node scripts/lookback-sweep.js [--since 2026-10-01] [--configs 1500]
//        [--seed 42] [--weekly] [--dry-run]
//   --weekly: update lookback-reports/state.json streaks and email Nick only
//             when a weight set has survived STREAK_TO_FLAG weeks in a row.
// =============================================================

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { scoreMarket, scoreToMarginAdj, scoreToTotalAdj } = require('../src/game-features');

// ── Settings ────────────────────────────────────────────────────
const CELLS = [ // league x market that can be replayed
  ['NBA', 'spread'], ['NBA', 'moneyline'], ['NBA', 'total'],
  ['NFL', 'spread'], ['NFL', 'moneyline'], ['NFL', 'total'],
  ['NHL', 'moneyline'], ['NHL', 'total'], // NHL puck line is fixed at 1.5: no flip
  ['MLB', 'moneyline'], ['MLB', 'total'],
];
const N_FOLDS = 3;
const TEST_DAYS = 10;      // each unseen test block
const MIN_TRAIN = 80;      // picks needed to choose on
const MIN_TEST = 25;       // picks needed to judge on
const TOP_K = 25;          // "ranked near the top on older picks"
const STREAK_TO_FLAG = 3;  // weekly runs in a row before a set is flagged
const ML_VIG = 1.045;
// A "close" captured more than this long before the game is a stale price,
// not a close (2026-12-02: GitHub ran the pre-game pulls 8-14 h late, so most
// older closes are overnight prices). Those picks are left out of the
// closing-line card.
const MAX_CLOSE_LAG_H = 3;
const SPREAD_STDEV = { NBA: 11.0, NFL: 13.5, MLB: 3.2, NHL: 2.5 }; // market-pricing.js
const TOTAL_STDEV = { NBA: 18.0, NFL: 12.0, MLB: 2.8, NHL: 2.0 };  // market-pricing.js
// Stored stats include values the live model sets AFTER scoring (so their
// weights never moved a live pick). Drop them so the replay matches.
const POST_SCORE_FEATURES = ['sp_pred_margin'];
// Rows from these model versions are left out (never deleted): v2.5 shipped
// overconfident weights for one day (2026-12-02/03), reverted in v2.5.1.
const { EXCLUDED_MODEL_VERSIONS } = require('../src/excluded-versions');
const GAP_LIMIT = 0.08;     // model vs market chance, moneyline/spread
const LL_TOLERANCE = 1e-4;  // log-loss ties count as "not worse"

// ── Small helpers ───────────────────────────────────────────────
function argVal(args, name, def) {
  const eq = args.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
}
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const logit = (p) => Math.log(p / (1 - p));
const clampP = (p) => Math.max(0.001, Math.min(0.999, p));
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
function normMarket(s) {
  const m = String(s || '').toLowerCase();
  if (m.includes('money') || m === 'h2h') return 'moneyline';
  if (m.includes('spread') || m.includes('run line') || m.includes('puck')) return 'spread';
  if (m.includes('total') || m === 'over' || m === 'under') return 'total';
  return m;
}
function decimalFromAmerican(o) {
  const n = Number(o);
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? 1 + n / 100 : 1 + 100 / Math.abs(n);
}
const DEC_110 = 1 + 100 / 110;
const r1 = (x) => (Number.isFinite(x) ? (Math.round(x * 10) / 10).toFixed(1) : '—');
const sgn = (x) => (Number.isFinite(x) ? (x >= 0 ? '+' : '') + r1(x) : '—');

// ── Weights in force on a given day (git history) ───────────────
function weightsTimeline(league) {
  const file = `config/model-params.${league}.json`;
  const cwd = path.join(__dirname, '..');
  let log = '';
  try { log = execSync(`git log --format=%H%x20%cI -- ${file}`, { cwd, encoding: 'utf8' }); } catch (e) { /* no git */ }
  const out = [];
  for (const line of log.trim().split('\n').filter(Boolean)) {
    const [sha, when] = line.split(' ');
    try {
      const obj = JSON.parse(execSync(`git show ${sha}:${file}`, { cwd, encoding: 'utf8', maxBuffer: 1e7 }));
      out.push({ at: new Date(when).getTime(), obj });
    } catch (e) { /* file absent at that commit */ }
  }
  out.sort((a, b) => a.at - b.at);
  const current = JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'));
  return {
    current,
    shallow: out.length < 2,
    at(ms) {
      let pick = null;
      for (const v of out) { if (v.at <= ms) pick = v.obj; else break; }
      return pick || (out[0] && out[0].obj) || current;
    },
  };
}
const dampenOf = (obj) => {
  const v = Number(obj && obj.params && obj.params.param_auto_csv_dampen);
  return Number.isFinite(v) ? v : 0.3;
};

// ── Replay one pick ─────────────────────────────────────────────
/**
 * Turn a logged pick + its stats into a replayable record, or null.
 *   x:   model margin (home view) or projected total
 *   q:   market margin (home view) or the total line
 *   oldAdj: what the weights contributed to x when the pick was made
 *   aSideWon: did side "A" (home / Over) win
 */
function toRecord(row, feat, league, market, tl) {
  const res = String(row.result || '').toUpperCase();
  if (res !== 'W' && res !== 'L') return null;
  const p = Number(row.predicted_prob);
  if (!(p > 0 && p < 1)) return null;
  const pickWon = res === 'W';
  const features = { ...(feat.features || {}) };
  for (const k of POST_SCORE_FEATURES) delete features[k];
  const madeAt = new Date(row.created_at || `${row.date}T03:00:00Z`).getTime();
  const old = tl.at(madeAt);
  const oldW = (old[market] || {});
  const oldScore = scoreMarket(features, oldW);
  const oldDamp = dampenOf(old);

  let pickedA, x, q, oldAdj;
  if (market === 'total') {
    const dir = String(row.pick || '').trim().toLowerCase();
    if (!dir.startsWith('over') && !dir.startsWith('under')) return null;
    const L = Number(row.line);
    if (!Number.isFinite(L)) return null;
    pickedA = dir.startsWith('over');
    const overP = pickedA ? p : 1 - p;
    x = L + logit(clampP(overP)) / (1.7 / TOTAL_STDEV[league]);
    q = L;
    oldAdj = scoreToTotalAdj(oldScore, league) * oldDamp;
  } else {
    const isHome = norm(row.pick) === norm(feat.home_team);
    const isAway = norm(row.pick) === norm(feat.away_team);
    if (isHome === isAway) return null;
    pickedA = isHome;
    const k = 1.7 / SPREAD_STDEV[league];
    let mPick, qPick;
    if (market === 'spread') {
      const L = Number(row.line);
      if (!Number.isFinite(L)) return null;
      mPick = logit(clampP(p)) / k - L; // cover advantage = margin + line
      qPick = -L;
    } else {
      const mp = Number(row.market_prob);
      if (!(mp > 0 && mp < 1)) return null;
      mPick = logit(clampP(p)) / k;
      qPick = logit(clampP(mp)) / k;
    }
    x = isHome ? mPick : -mPick;
    q = isHome ? qPick : -qPick;
    oldAdj = scoreToMarginAdj(oldScore, league) * oldDamp;
  }
  const mp = Number(row.market_prob);
  const clvOk = row.clv_prob_delta != null && Number.isFinite(Number(row.clv_prob_delta))
    && Number(row.close_lag_hours) >= 0 && Number(row.close_lag_hours) <= MAX_CLOSE_LAG_H;
  // Market and closing no-vig chance of side A (home / Over). Spreads and
  // totals are priced at their line, so the market sits near 50%.
  const mpPick = mp > 0 && mp < 1 ? mp : (market === 'moneyline' ? null : 0.5);
  if (mpPick == null) return null;
  const closePick = clampP(mpPick + (clvOk ? Number(row.clv_prob_delta) : 0));
  return {
    date: String(row.date), league, market, features, x, q, oldAdj, pickedA,
    kA: market === 'total' ? 1.7 / TOTAL_STDEV[league] : 1.7 / SPREAD_STDEV[league],
    mktA: pickedA ? mpPick : 1 - mpPick,
    closeA: pickedA ? closePick : 1 - closePick,
    aSideWon: pickedA ? pickWon : !pickWon,
    pickDec: decimalFromAmerican(row.odds),
    mpPicked: mp > 0 && mp < 1 ? mp : null,
    clv: row.clv_prob_delta == null || !Number.isFinite(Number(row.clv_prob_delta))
      || !(Number(row.close_lag_hours) >= 0 && Number(row.close_lag_hours) <= MAX_CLOSE_LAG_H)
      ? null : Number(row.clv_prob_delta),
  };
}

/** The model's chance for side A (home / Over) when the weights give newAdj. */
function probA(r, newAdj) {
  const xNew = r.x - r.oldAdj + newAdj;
  // moneyline: chance from the margin itself; spread/total: from margin vs line
  const adv = r.market === 'moneyline' ? xNew : xNew - r.q;
  return clampP(1 / (1 + Math.exp(-r.kA * adv)));
}
/** Probability accuracy for one weight set on the given picks. */
function probStats(records, adjs, idx) {
  let ll = 0, gap = 0, over = 0, n = 0;
  for (const i of idx) {
    const r = records[i], p = probA(r, adjs[i]);
    ll += -(r.closeA * Math.log(p) + (1 - r.closeA) * Math.log(1 - p));
    const g = Math.abs(p - r.mktA);
    gap += g; if (g > GAP_LIMIT) over++; n++;
  }
  return { logLoss: n ? ll / n : NaN, meanGap: n ? gap / n : NaN, overShare: n ? over / n : NaN, n };
}
/** Passes the probability gate vs today's weights (see header). */
function passesGate(st, cur, market) {
  if (!(st.logLoss <= cur.logLoss + LL_TOLERANCE)) return false;
  if (market === 'total') return true; // totals sit near 50%: log loss is the test
  return st.overShare <= cur.overShare + 1e-9 && st.meanGap <= cur.meanGap + 1e-9;
}

/** Flat-unit result of one record when the weights give contribution newAdj. */
function playOne(r, newAdj, flip = false) {
  const xNew = r.x - r.oldAdj + newAdj;
  let pickA = xNew - r.q > 0;
  if (flip) pickA = !pickA; // "flip every pick": bet the side the weights did not pick
  const won = pickA ? r.aSideWon : !r.aSideWon;
  let dec;
  if (pickA === r.pickedA) dec = r.pickDec || DEC_110;
  else if (r.market === 'moneyline' && r.mpPicked) dec = 1 / ((1 - r.mpPicked) * ML_VIG);
  else dec = DEC_110;
  const flipped = pickA !== r.pickedA;
  const clv = r.clv == null ? null : (flipped ? -r.clv : r.clv);
  return { won, profit: won ? dec - 1 : -1, flipped, clv };
}

// ── Weight sets to try ──────────────────────────────────────────
function tunableKeys(marketWeights) {
  return Object.keys(marketWeights || {}).filter(k =>
    !k.startsWith('sp_') && !k.startsWith('param_') && !k.startsWith('score_')
    && Number(marketWeights[k]) !== 0); // weight-0 candidates stay off here
}
function buildConfigs(marketWeights, nRandom, rand, tracked = []) {
  const keys = tunableKeys(marketWeights);
  const configs = [{ name: 'current', mods: {}, damp: 1 }];
  // Earlier weights we changed away from (or shadow sets we track but don't run) (config/weight-history.json), so
  // every run shows whether going back would have done better.
  for (const t of tracked) configs.push({ name: t.name, mods: {}, damp: 1, set: t.weights, tracked: true });
  // 2026-12-29 (Nick): always test betting the other side of every pick with
  // today's weights. Same claimed chances, so it is judged like any other set.
  configs.push({ name: 'flip every pick (bet the other side)', mods: {}, damp: 1, flip: true, tracked: true });
  for (const key of keys) {
    configs.push({ name: `zero ${key}`, mods: { [key]: 0 }, damp: 1 });
    configs.push({ name: `half ${key}`, mods: { [key]: 0.5 }, damp: 1 });
    configs.push({ name: `double ${key}`, mods: { [key]: 2 }, damp: 1 });
  }
  for (const d of [0, 0.5, 1.5, 2]) configs.push({ name: `all weights x${d}`, mods: {}, damp: d });
  for (let i = 0; i < nRandom; i++) {
    const mods = {};
    for (const key of keys) {
      if (rand() < 0.6) continue;
      mods[key] = rand() < 0.05 ? 0
        : Number(Math.exp(Math.log(0.4) + rand() * (Math.log(2.5) - Math.log(0.4))).toFixed(2));
    }
    const damp = rand() < 0.3 ? Number((0.5 + rand() * 1.5).toFixed(2)) : 1;
    if (!Object.keys(mods).length && damp === 1) { i--; continue; }
    configs.push({ name: `random ${i + 1}`, mods, damp });
  }
  return configs;
}
function describe(cfg, base) {
  if (cfg.set || cfg.flip) return cfg.name;
  const parts = Object.entries(cfg.mods).map(([k, m]) =>
    `${k} ${base[k]}→${Number((base[k] * m).toFixed(3))}`);
  if (cfg.damp !== 1) parts.push(`all weights x${cfg.damp}`);
  return parts.length ? parts.join(', ') : 'today\'s weights';
}
const cfgKey = (cfg) => (cfg.flip ? 'flip' : cfg.set ? `set:${cfg.name}` : JSON.stringify([Object.entries(cfg.mods).sort(), cfg.damp]));

/** Per-record new contribution for one config (current weights + mods). */
function newAdjs(records, cfg, curW, curDamp, league, market) {
  const w = cfg.set ? { ...cfg.set } : { ...curW };
  for (const [k, m] of Object.entries(cfg.mods)) w[k] = (w[k] || 0) * m;
  const toAdj = market === 'total' ? scoreToTotalAdj : scoreToMarginAdj;
  const out = records.map(r => toAdj(scoreMarket(r.features, w), league) * curDamp * cfg.damp);
  if (cfg.flip) out.flip = true; // score() reads this to bet the other side
  return out;
}
function score(records, adjs, idx) {
  let n = 0, wins = 0, profit = 0, flips = 0, clvSum = 0, nClv = 0;
  for (const i of idx) {
    const o = playOne(records[i], adjs[i], adjs.flip === true);
    n++; if (o.won) wins++; profit += o.profit; if (o.flipped) flips++;
    if (o.clv != null) { clvSum += o.clv; nClv++; }
  }
  return {
    n, winPct: n ? (wins / n) * 100 : NaN, roi: n ? (profit / n) * 100 : NaN, flipPct: n ? (flips / n) * 100 : NaN,
    clv: nClv ? (clvSum / nClv) * 100 : NaN, nClv, // percentage points per pick
  };
}

// ── One league x market ─────────────────────────────────────────
function sweepCell(records, league, market, tl, nRandom, seed, tracked = []) {
  const curW = tl.current[market] || {};
  const curDamp = dampenOf(tl.current);
  const rand = mulberry32(seed);
  const configs = buildConfigs(curW, nRandom, rand, tracked);
  const adjs = configs.map(c => newAdjs(records, c, curW, curDamp, league, market));
  const all = records.map((_, i) => i);
  const asPicked = score(records, records.map(r => r.oldAdj), all);
  const results = configs.map((c, ci) => ({ cfg: c, all: score(records, adjs[ci], all) }));
  const cur = results[0].all;
  const probs = configs.map((c, ci) => probStats(records, adjs[ci], all));
  const gateOk = probs.map(st => passesGate(st, probs[0], market));
  cur.prob = probs[0];

  const wf = { roi: walkForward(records, configs, adjs, all, 'roi', gateOk), clv: walkForward(records, configs, adjs, all, 'clv', gateOk) };
  const bestLookback = results.slice(1).sort((a, b) => b.all.roi - a.all.roi).slice(0, 5);

  const pack = (w) => ({
    folds: w.folds, honestyMean: w.honestyMean,
    survivors: w.survivors.slice(0, 10).map(x => ({
      key: cfgKey(configs[x.ci]), name: configs[x.ci].name, desc: describe(configs[x.ci], curW),
      meanTestLift: x.mean, foldsWon: x.pos, nFolds: w.folds.length, all: results[x.ci].all,
      mods: configs[x.ci].mods, damp: configs[x.ci].damp,
    })),
  });
  const roi = pack(wf.roi);
  const trackedOut = configs.map((c, ci) => ({ c, ci })).filter(x => x.c.tracked).map(({ c, ci }) => ({
    name: c.name, flip: !!c.flip, all: results[ci].all, prob: probs[ci], gateOk: gateOk[ci],
    roiTests: wf.roi.folds.map(f => f.testLift[ci]), clvTests: wf.clv.folds.map(f => f.testLift[ci]),
  }));
  return {
    league, market, n: records.length, asPicked, cur,
    folds: roi.folds, honestyMean: roi.honestyMean, survivors: roi.survivors, // results scorecard
    clv: pack(wf.clv),                                                         // closing-line scorecard
    tracked: trackedOut,
    bestLookback: bestLookback.map(b => ({ desc: describe(b.cfg, curW), all: b.all })),
    nConfigs: configs.length, gateFailed: gateOk.filter(x => !x).length,
  };
}
/**
 * Walk-forward folds for one scorecard: the last N_FOLDS blocks of TEST_DAYS
 * are the unseen tests; each is chosen on everything before it. For the
 * closing-line card only picks with a recorded close count toward the minimums.
 */
function walkForward(records, configs, adjs, all, metric, gateOk = null) {
  const val = (ci, idx) => score(records, adjs[ci], idx)[metric];
  const usable = metric === 'clv' ? all.filter(i => records[i].clv != null) : all;
  const folds = [];
  if (usable.length) {
    const dates = [...new Set(usable.map(i => records[i].date))].sort();
    const last = dates[dates.length - 1];
    for (let f = N_FOLDS; f >= 1; f--) {
      const end = addDays(last, -(f - 1) * TEST_DAYS);   // inclusive
      const start = addDays(end, -(TEST_DAYS - 1));
      const train = usable.filter(i => records[i].date < start);
      const test = usable.filter(i => records[i].date >= start && records[i].date <= end);
      if (train.length < MIN_TRAIN || test.length < MIN_TEST) continue;
      const curTrain = val(0, train);
      const ranked = configs.map((c, ci) => ({ ci, lift: val(ci, train) - curTrain }))
        .filter(t => t.ci !== 0).sort((a, b) => b.lift - a.lift);
      const curTest = val(0, test);
      const testLift = {};
      for (let ci = 1; ci < configs.length; ci++) testLift[ci] = val(ci, test) - curTest;
      folds.push({
        start, end, nTrain: train.length, nTest: test.length,
        top: new Set(ranked.slice(0, TOP_K).map(t => t.ci)),
        winner: ranked[0] && { ci: ranked[0].ci, trainLift: ranked[0].lift, testLift: testLift[ranked[0].ci] },
        testLift,
      });
    }
  }
  const survivors = [];
  if (folds.length >= 2) {
    for (let ci = 1; ci < configs.length; ci++) {
      const inTop = folds.filter(f => f.top.has(ci)).length;
      const lifts = folds.map(f => f.testLift[ci]);
      const pos = lifts.filter(l => l > 0).length;
      const mean = lifts.reduce((a, b) => a + b, 0) / lifts.length;
      if (gateOk && !gateOk[ci]) continue; // worse probabilities: never a survivor
      if (inTop >= 2 && pos >= 2 && mean > 0) survivors.push({ ci, mean, pos, inTop });
    }
    survivors.sort((a, b) => b.mean - a.mean);
  }
  const honesty = folds.filter(f => f.winner).map(f => f.winner.testLift);
  const honestyMean = honesty.length ? honesty.reduce((a, b) => a + b, 0) / honesty.length : NaN;
  return { folds, survivors, honestyMean };
}
function addDays(iso, d) {
  const t = new Date(`${iso}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + d);
  return t.toISOString().slice(0, 10);
}

// ── Report ──────────────────────────────────────────────────────
// Each scorecard: where its numbers live on a cell, and how to print them.
const CARDS = [
  { id: 'clv', title: 'Closing line', unit: ' pts', get: c => c.clv, cur: x => x.clv,
    note: 'percentage points of win chance gained vs the closing price, per pick' },
  { id: 'roi', title: 'Results', unit: '%', get: c => c, cur: x => x.roi,
    note: 'profit per 1-unit bet' },
];

function buildMarkdown(cells, meta, flagged) {
  const L = [];
  L.push(`# Look-back weight sweep — ${meta.today}`, '');
  L.push(`Graded picks since **${meta.since}**, ${meta.nConfigs} weight sets tried per market. Report only — no weights were changed.`, '');
  L.push('**How to read this.** Each weight set is chosen on older picks and judged on the next 10 days of picks it never saw, three times over. It only counts ("held up") if it wins in most of those tests. Two scorecards: **closing line** (did the side beat the closing price — settles fast; only picks whose close was captured within 3 h of the game) and **results** (flat 1 unit per pick — needs far more picks).', '');
  L.push('## Summary', '');
  for (const c of cells) {
    if (c.skip) { L.push(`- ${c.league} ${c.market}: ${c.skip}`); continue; }
    const parts = CARDS.map(card => {
      const w = card.get(c);
      const held = w.survivors.length ? `**${w.survivors.length} held up** (best ${sgn(w.survivors[0].meanTestLift)}${card.unit})` : 'nothing held up';
      const tests = w.folds.length < 2 ? ' (too few for unseen tests)' : '';
      return `${card.title.toLowerCase()}: today ${sgn(card.cur(c.cur))}${card.unit}, ${held}${tests}`;
    });
    const back = (c.tracked || []).map(t => ` ${t.name}: ${sgn(t.all.roi)}% / ${sgn(t.all.clv)} pts${t.gateOk ? '' : ' (fails probability check)'}.`).join('');
    L.push(`- ${c.league} ${c.market} (${c.n} picks, ${c.cur.nClv} with a real close): ${parts.join('; ')}.${back}`);
  }
  if (flagged.length) {
    L.push('', `## Flagged — held up ${STREAK_TO_FLAG}+ weekly runs in a row`, '');
    for (const f of flagged) L.push(`- ${f.cell} (${f.card}): ${f.desc} (${f.streak} weeks)`);
  }
  L.push('');
  for (const c of cells) {
    L.push(`## ${c.league} ${c.market}`, '');
    if (c.skip) { L.push(c.skip, ''); continue; }
    if (c.cur.prob) L.push(`Probability check: today's weights log loss vs close ${c.cur.prob.logLoss.toFixed(4)}, avg gap to market ${r1(c.cur.prob.meanGap * 100)} pts, ${r1(c.cur.prob.overShare * 100)}% of games more than ${GAP_LIMIT * 100} pts off. ${c.gateFailed} of ${c.nConfigs} sets failed it and cannot count.`, '');
    L.push(`Replayed picks: ${c.n}. As actually picked: ${r1(c.asPicked.winPct)}% wins, ${sgn(c.asPicked.roi)}% per bet, ${sgn(c.asPicked.clv)} pts vs close. With today's weights: ${r1(c.cur.winPct)}% wins, ${sgn(c.cur.roi)}% per bet, ${sgn(c.cur.clv)} pts vs close.`, '');
    for (const t of c.tracked || []) {
      const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
      const head = t.flip ? '**Betting the other side of every pick:**' : `**Going back to the ${t.name}:**`;
      const better = t.flip ? 'flipping was better' : 'the old weights were better';
      L.push(`${head} all picks ${r1(t.all.winPct)}% wins, ${sgn(t.all.roi)}% per bet, ${sgn(t.all.clv)} pts vs close`
        + ` (today's weights: ${sgn(c.cur.roi)}%, ${sgn(c.cur.clv)} pts). On unseen tests vs today's: results ${sgn(avg(t.roiTests))}%, closing line ${sgn(avg(t.clvTests))} pts. Positive = ${better}.`
        + (t.prob ? ` Probabilities: log loss ${t.prob.logLoss.toFixed(4)} vs today's ${c.cur.prob.logLoss.toFixed(4)}, avg gap ${r1(t.prob.meanGap * 100)} vs ${r1(c.cur.prob.meanGap * 100)} pts (${t.gateOk ? 'passes' : 'FAILS'} the probability check).` : ''), '');
    }
    for (const card of CARDS) {
      const w = card.get(c);
      L.push(`### ${card.title}`, '', `_${card.note}; vs today's weights on the same picks._`, '');
      if (!w.folds.length) { L.push(`Not enough picks yet for unseen-pick tests (need ${MIN_TRAIN} older + ${MIN_TEST} per 10-day block).`, ''); continue; }
      L.push('| Unseen test | Picks (older / unseen) | Hindsight-best set: older | Same set: unseen |', '|---|---|---|---|');
      for (const f of w.folds) {
        L.push(`| ${f.start} → ${f.end} | ${f.nTrain} / ${f.nTest} | ${f.winner ? sgn(f.winner.trainLift) : '—'}${card.unit} | ${f.winner ? sgn(f.winner.testLift) : '—'}${card.unit} |`);
      }
      L.push('', '_If the last column hovers around zero or below, looking back is finding luck, not signal._', '');
      if (w.survivors.length) {
        L.push('**Held up on unseen picks:**', '', '| Change | Unseen, avg | Tests won | All picks (hindsight) |', '|---|---|---|---|');
        for (const x of w.survivors) L.push(`| ${x.desc} | ${sgn(x.meanTestLift)}${card.unit} | ${x.foldsWon}/${x.nFolds} | ${r1(x.all.winPct)}% wins, ${sgn(x.all.roi)}%, ${sgn(x.all.clv)} pts |`);
        L.push('');
      }
    }
    L.push('<details><summary>Looked best in hindsight on results (not proof of anything)</summary>', '');
    for (const x of c.bestLookback) L.push(`- ${x.desc}: ${r1(x.all.winPct)}% wins, ${sgn(x.all.roi)}% per bet`);
    L.push('', '</details>', '');
  }
  return L.join('\n') + '\n';
}

// ── Weekly streaks ──────────────────────────────────────────────
function updateStreaks(state, cells, today) {
  const prev = state.cells || {};
  const next = {};
  const flagged = [];
  for (const c of cells) {
    if (c.skip) continue;
    for (const card of CARDS) {
      const id = `${c.league} ${c.market} | ${card.id}`;
      const before = prev[id] || {};
      next[id] = {};
      for (const x of card.get(c).survivors) {
        const streak = (before[x.key] ? before[x.key].streak : 0) + 1;
        next[id][x.key] = { streak, desc: x.desc, lastSeen: today };
        if (streak >= STREAK_TO_FLAG) flagged.push({ cell: `${c.league} ${c.market}`, card: card.title.toLowerCase(), desc: x.desc, streak });
      }
    }
  }
  return { state: { updated: today, cells: next }, flagged };
}

async function emailFlagged(flagged, today) {
  const { GMAIL_USER, GMAIL_APP_PASSWORD } = process.env;
  const to = (process.env.EMAIL_RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD || !to.length) { console.warn('[lookback] email not configured — skipping.'); return; }
  const nodemailer = require('nodemailer');
  const esc = (x) => String(x).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = `<p><b>A weight change has beaten today's weights on unseen picks ${STREAK_TO_FLAG}+ weeks in a row:</b></p>
<ul>${flagged.map(f => `<li>${esc(f.cell)} (${esc(f.card)}): ${esc(f.desc)} (${f.streak} weeks)</li>`).join('')}</ul>
<p style="color:#666">Nothing was changed. Full report: lookback-reports/${today}.md in the ShadowB repo.</p>
<p style="color:#666">Paste this email into a Claude session to look into it.</p>`;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } });
  await t.sendMail({ from: GMAIL_USER, to: to.join(', '), subject: `Shadow Bets look-back: ${flagged.length} weight change(s) holding up`, html });
  console.log('[lookback] email sent.');
}

// ── Data ────────────────────────────────────────────────────────
async function fetchAll(sb, table, select, build) {
  const PAGE = 1000;
  let all = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await build(sb.from(table).select(select)).range(offset, offset + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    all = all.concat(data || []);
    if (!data || data.length < PAGE || offset > 300000) break;
  }
  return all;
}

async function main() {
  const args = process.argv.slice(2);
  const since = argVal(args, 'since', '2026-10-01');
  const nRandom = parseInt(argVal(args, 'configs', '1500'), 10);
  const seed = parseInt(argVal(args, 'seed', '42'), 10);
  const weekly = args.includes('--weekly');
  const dryRun = args.includes('--dry-run');
  const today = new Date().toISOString().slice(0, 10);

  const { getClient } = require('../src/db');
  const sb = getClient();
  if (!sb) throw new Error('Supabase not configured');
  let picks = await fetchAll(sb, 'performance_log',
    'pick_id, created_at, date, league, market, pick, line, odds, result, predicted_prob, market_prob, clv_prob_delta, close_lag_hours, model_version',
    q => q.gte('date', since).in('result', ['W', 'L']).order('date', { ascending: true }));
  const feats = await fetchAll(sb, 'prediction_features',
    'pick_id, home_team, away_team, features',
    q => q.gte('date', addDays(since, -2)).not('pick_id', 'is', null).order('date', { ascending: true }));
  const featById = new Map();
  for (const f of feats) if (f.pick_id && f.features && !featById.has(f.pick_id)) featById.set(f.pick_id, f);
  const nAll = picks.length;
  picks = picks.filter(p => !EXCLUDED_MODEL_VERSIONS.includes(p.model_version));
  console.log(`[lookback] ${picks.length} graded picks (${nAll - picks.length} from excluded versions left out), ${featById.size} with stats`);

  let history = {};
  try { history = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'weight-history.json'), 'utf8')); } catch (e) { /* none */ }
  const trackedFor = (league, market) => (history.changes || [])
    .filter(h => h.weights && h.weights[league] && h.weights[league][market])
    .map(h => ({ name: h.label || `weights before ${h.date}`, weights: h.weights[league][market] }));
  const timelines = {};
  const cells = [];
  for (const [league, market] of CELLS) {
    const tl = timelines[league] || (timelines[league] = weightsTimeline(league));
    if (tl.shallow) console.warn(`[lookback] ${league}: little or no git history — pick-day weights assumed current`);
    const rows = picks.filter(p => p.league === league && normMarket(p.market) === market);
    const records = [];
    let noStats = 0;
    for (const r of rows) {
      const f = featById.get(r.pick_id);
      if (!f) { noStats++; continue; }
      const rec = toRecord(r, f, league, market, tl);
      if (rec) records.push(rec);
    }
    records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (records.length < MIN_TRAIN + MIN_TEST) {
      cells.push({ league, market, skip: `too few replayable picks (${records.length} of ${rows.length}; ${noStats} without saved stats).` });
      continue;
    }
    const cell = sweepCell(records, league, market, tl, nRandom, seed, trackedFor(league, market));
    cell.noStats = noStats;
    cells.push(cell);
    console.log(`[lookback] ${league} ${market}: ${records.length} picks, ${cell.folds.length} folds, ${cell.survivors.length} survivors`);
  }

  const dir = path.join(__dirname, '..', 'lookback-reports');
  const statePath = path.join(dir, 'state.json');
  let flagged = [];
  let newState = null;
  if (weekly) {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (e) { /* first run */ }
    ({ state: newState, flagged } = updateStreaks(state, cells, today));
  }
  const nConfigs = (cells.find(c => !c.skip) || {}).nConfigs || 0;
  const md = buildMarkdown(cells, { today, since, nConfigs }, flagged);
  console.log(md);
  if (dryRun) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${today}.md`), md);
  // Exact changes that held up, for applying by hand (rounded in the .md).
  const held = cells.filter(c => !c.skip).map(c => ({
    league: c.league, market: c.market,
    clv: c.clv.survivors.map(x => ({ mods: x.mods, damp: x.damp, meanTestLift: x.meanTestLift, foldsWon: x.foldsWon })),
    roi: c.survivors.map(x => ({ mods: x.mods, damp: x.damp, meanTestLift: x.meanTestLift, foldsWon: x.foldsWon })),
  }));
  fs.writeFileSync(path.join(dir, `${today}.json`), JSON.stringify(held, null, 2) + '\n');
  if (weekly) {
    fs.writeFileSync(statePath, JSON.stringify(newState, null, 2) + '\n');
    if (flagged.length) await emailFlagged(flagged, today);
    else console.log('[lookback] nothing has held up long enough — no email.');
  }
}

if (require.main === module) main().catch(e => { console.error('[lookback] FATAL:', e.message); process.exit(1); });
module.exports = { toRecord, playOne, buildConfigs, sweepCell, updateStreaks, buildMarkdown, weightsTimeline, probA, probStats, passesGate, GAP_LIMIT };
