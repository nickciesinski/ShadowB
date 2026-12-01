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
// Scoring is flat 1 unit per pick (stake sizes are left out on purpose).
//   Same side as logged: the logged price. Flipped spread/total: -110.
//   Flipped moneyline: priced from the market's chance with a typical vig.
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
const SPREAD_STDEV = { NBA: 11.0, NFL: 13.5, MLB: 3.2, NHL: 2.5 }; // market-pricing.js
const TOTAL_STDEV = { NBA: 18.0, NFL: 12.0, MLB: 2.8, NHL: 2.0 };  // market-pricing.js
// Stored stats include values the live model sets AFTER scoring (so their
// weights never moved a live pick). Drop them so the replay matches.
const POST_SCORE_FEATURES = ['sp_pred_margin'];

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
  return {
    date: String(row.date), league, market, features, x, q, oldAdj, pickedA,
    aSideWon: pickedA ? pickWon : !pickWon,
    pickDec: decimalFromAmerican(row.odds),
    mpPicked: mp > 0 && mp < 1 ? mp : null,
  };
}

/** Flat-unit result of one record when the weights give contribution newAdj. */
function playOne(r, newAdj) {
  const xNew = r.x - r.oldAdj + newAdj;
  const pickA = xNew - r.q > 0;
  const won = pickA ? r.aSideWon : !r.aSideWon;
  let dec;
  if (pickA === r.pickedA) dec = r.pickDec || DEC_110;
  else if (r.market === 'moneyline' && r.mpPicked) dec = 1 / ((1 - r.mpPicked) * ML_VIG);
  else dec = DEC_110;
  return { won, profit: won ? dec - 1 : -1, flipped: pickA !== r.pickedA };
}

// ── Weight sets to try ──────────────────────────────────────────
function tunableKeys(marketWeights) {
  return Object.keys(marketWeights || {}).filter(k =>
    !k.startsWith('sp_') && !k.startsWith('param_') && !k.startsWith('score_')
    && Number(marketWeights[k]) !== 0); // weight-0 candidates stay off here
}
function buildConfigs(marketWeights, nRandom, rand) {
  const keys = tunableKeys(marketWeights);
  const configs = [{ name: 'current', mods: {}, damp: 1 }];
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
  const parts = Object.entries(cfg.mods).map(([k, m]) =>
    `${k} ${base[k]}→${Number((base[k] * m).toFixed(3))}`);
  if (cfg.damp !== 1) parts.push(`all weights x${cfg.damp}`);
  return parts.length ? parts.join(', ') : 'today\'s weights';
}
const cfgKey = (cfg) => JSON.stringify([Object.entries(cfg.mods).sort(), cfg.damp]);

/** Per-record new contribution for one config (current weights + mods). */
function newAdjs(records, cfg, curW, curDamp, league, market) {
  const w = { ...curW };
  for (const [k, m] of Object.entries(cfg.mods)) w[k] = (w[k] || 0) * m;
  const toAdj = market === 'total' ? scoreToTotalAdj : scoreToMarginAdj;
  return records.map(r => toAdj(scoreMarket(r.features, w), league) * curDamp * cfg.damp);
}
function score(records, adjs, idx) {
  let n = 0, wins = 0, profit = 0, flips = 0;
  for (const i of idx) {
    const o = playOne(records[i], adjs[i]);
    n++; if (o.won) wins++; profit += o.profit; if (o.flipped) flips++;
  }
  return { n, winPct: n ? (wins / n) * 100 : NaN, roi: n ? (profit / n) * 100 : NaN, flipPct: n ? (flips / n) * 100 : NaN };
}

// ── One league x market ─────────────────────────────────────────
function sweepCell(records, league, market, tl, nRandom, seed) {
  const curW = tl.current[market] || {};
  const curDamp = dampenOf(tl.current);
  const rand = mulberry32(seed);
  const configs = buildConfigs(curW, nRandom, rand);
  const adjs = configs.map(c => newAdjs(records, c, curW, curDamp, league, market));
  const all = records.map((_, i) => i);
  const asPicked = score(records, records.map(r => r.oldAdj), all);
  const results = configs.map((c, ci) => ({ cfg: c, all: score(records, adjs[ci], all) }));
  const cur = results[0].all;

  // Walk-forward folds: the last N_FOLDS blocks of TEST_DAYS are the unseen
  // tests; each is chosen on everything before it.
  const dates = [...new Set(records.map(r => r.date))].sort();
  const last = dates[dates.length - 1];
  const folds = [];
  for (let f = N_FOLDS; f >= 1; f--) {
    const end = addDays(last, -(f - 1) * TEST_DAYS);   // inclusive
    const start = addDays(end, -(TEST_DAYS - 1));
    const train = all.filter(i => records[i].date < start);
    const test = all.filter(i => records[i].date >= start && records[i].date <= end);
    if (train.length < MIN_TRAIN || test.length < MIN_TEST) continue;
    const curTrain = score(records, adjs[0], train).roi;
    const trainRes = configs.map((c, ci) => ({ ci, lift: score(records, adjs[ci], train).roi - curTrain }));
    const ranked = trainRes.filter(t => t.ci !== 0).sort((a, b) => b.lift - a.lift);
    const curTest = score(records, adjs[0], test).roi;
    const testLift = {};
    for (let ci = 1; ci < configs.length; ci++) testLift[ci] = score(records, adjs[ci], test).roi - curTest;
    folds.push({
      start, end, nTrain: train.length, nTest: test.length,
      top: new Set(ranked.slice(0, TOP_K).map(t => t.ci)),
      winner: ranked[0] && { ci: ranked[0].ci, trainLift: ranked[0].lift, testLift: testLift[ranked[0].ci] },
      testLift,
    });
  }

  let survivors = [];
  if (folds.length >= 2) {
    for (let ci = 1; ci < configs.length; ci++) {
      const inTop = folds.filter(f => f.top.has(ci)).length;
      const lifts = folds.map(f => f.testLift[ci]);
      const pos = lifts.filter(l => l > 0).length;
      const mean = lifts.reduce((a, b) => a + b, 0) / lifts.length;
      if (inTop >= 2 && pos >= 2 && mean > 0) survivors.push({ ci, mean, pos, inTop });
    }
    survivors.sort((a, b) => b.mean - a.mean);
  }
  const honesty = folds.filter(f => f.winner).map(f => f.winner.testLift);
  const honestyMean = honesty.length ? honesty.reduce((a, b) => a + b, 0) / honesty.length : NaN;
  const bestLookback = results.slice(1).sort((a, b) => b.all.roi - a.all.roi).slice(0, 5);

  return {
    league, market, n: records.length, asPicked, cur, folds, honestyMean,
    survivors: survivors.slice(0, 10).map(s => ({
      key: cfgKey(configs[s.ci]), name: configs[s.ci].name, desc: describe(configs[s.ci], curW),
      meanTestLift: s.mean, foldsWon: s.pos, nFolds: folds.length, all: results[s.ci].all,
    })),
    bestLookback: bestLookback.map(b => ({ desc: describe(b.cfg, curW), all: b.all })),
    nConfigs: configs.length,
  };
}
function addDays(iso, d) {
  const t = new Date(`${iso}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + d);
  return t.toISOString().slice(0, 10);
}

// ── Report ──────────────────────────────────────────────────────
function buildMarkdown(cells, meta, flagged) {
  const L = [];
  L.push(`# Look-back weight sweep — ${meta.today}`, '');
  L.push(`Graded picks since **${meta.since}**, ${meta.nConfigs} weight sets tried per market. Flat 1 unit per pick. Report only — no weights were changed.`, '');
  L.push('**How to read this.** "Looked best in hindsight" is what you get by checking every weight set against all past picks; with this many sets some always look great by luck. The real test is **unseen picks**: each set is chosen on older picks and judged on the next 10 days it never saw, three times over. A set only counts if it wins there in most of those tests.', '');
  L.push('## Summary', '');
  for (const c of cells) {
    if (c.skip) { L.push(`- ${c.league} ${c.market}: ${c.skip}`); continue; }
    const hon = Number.isFinite(c.honestyMean)
      ? ` Hindsight-best set on unseen picks: ${sgn(c.honestyMean)}% per bet vs today's weights.` : '';
    const surv = c.survivors.length
      ? `**${c.survivors.length} set(s) held up on unseen picks** (best: ${sgn(c.survivors[0].meanTestLift)}% per bet).`
      : 'nothing held up on unseen picks.';
    L.push(`- ${c.league} ${c.market} (${c.n} picks): today's weights ${sgn(c.cur.roi)}% per bet; ${surv}${hon}`);
  }
  if (flagged.length) {
    L.push('', `## Flagged — held up ${STREAK_TO_FLAG}+ weekly runs in a row`, '');
    for (const f of flagged) L.push(`- ${f.cell}: ${f.desc} (${f.streak} weeks)`);
  }
  L.push('');
  for (const c of cells) {
    L.push(`## ${c.league} ${c.market}`, '');
    if (c.skip) { L.push(c.skip, ''); continue; }
    L.push(`Replayed picks: ${c.n}. As actually picked: ${r1(c.asPicked.winPct)}% wins, ${sgn(c.asPicked.roi)}% per bet. With today's weights: ${r1(c.cur.winPct)}% wins, ${sgn(c.cur.roi)}% per bet.`, '');
    if (c.folds.length) {
      L.push('| Unseen test | Picks (older / unseen) | Hindsight-best set: older picks | Same set: unseen picks |', '|---|---|---|---|');
      for (const f of c.folds) {
        L.push(`| ${f.start} → ${f.end} | ${f.nTrain} / ${f.nTest} | ${f.winner ? sgn(f.winner.trainLift) : '—'}% | ${f.winner ? sgn(f.winner.testLift) : '—'}% |`);
      }
      L.push('', '_Per bet, vs today\'s weights on the same picks. If the last column hovers around zero or below, looking back is finding luck, not signal._', '');
    } else {
      L.push(`Not enough picks yet for unseen-pick tests (need ${MIN_TRAIN} older + ${MIN_TEST} per 10-day block).`, '');
    }
    if (c.survivors.length) {
      L.push('**Held up on unseen picks:**', '', '| Change | Unseen picks, avg per bet | Tests won | All picks (hindsight) |', '|---|---|---|---|');
      for (const s of c.survivors) L.push(`| ${s.desc} | ${sgn(s.meanTestLift)}% | ${s.foldsWon}/${s.nFolds} | ${r1(s.all.winPct)}% wins, ${sgn(s.all.roi)}% |`);
      L.push('');
    }
    L.push('<details><summary>Looked best in hindsight (not proof of anything)</summary>', '');
    for (const b of c.bestLookback) L.push(`- ${b.desc}: ${r1(b.all.winPct)}% wins, ${sgn(b.all.roi)}% per bet`);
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
    const id = `${c.league} ${c.market}`;
    const before = prev[id] || {};
    next[id] = {};
    for (const s of c.survivors) {
      const streak = (before[s.key] ? before[s.key].streak : 0) + 1;
      next[id][s.key] = { streak, desc: s.desc, lastSeen: today };
      if (streak >= STREAK_TO_FLAG) flagged.push({ cell: id, desc: s.desc, streak });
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
<ul>${flagged.map(f => `<li>${esc(f.cell)}: ${esc(f.desc)} (${f.streak} weeks)</li>`).join('')}</ul>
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
  const picks = await fetchAll(sb, 'performance_log',
    'pick_id, created_at, date, league, market, pick, line, odds, result, predicted_prob, market_prob',
    q => q.gte('date', since).in('result', ['W', 'L']).order('date', { ascending: true }));
  const feats = await fetchAll(sb, 'prediction_features',
    'pick_id, home_team, away_team, features',
    q => q.gte('date', addDays(since, -2)).not('pick_id', 'is', null).order('date', { ascending: true }));
  const featById = new Map();
  for (const f of feats) if (f.pick_id && f.features && !featById.has(f.pick_id)) featById.set(f.pick_id, f);
  console.log(`[lookback] ${picks.length} graded picks, ${featById.size} with stats`);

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
    const cell = sweepCell(records, league, market, tl, nRandom, seed);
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
  if (weekly) {
    fs.writeFileSync(statePath, JSON.stringify(newState, null, 2) + '\n');
    if (flagged.length) await emailFlagged(flagged, today);
    else console.log('[lookback] nothing has held up long enough — no email.');
  }
}

if (require.main === module) main().catch(e => { console.error('[lookback] FATAL:', e.message); process.exit(1); });
module.exports = { toRecord, playOne, buildConfigs, sweepCell, updateStreaks, buildMarkdown, weightsTimeline };
