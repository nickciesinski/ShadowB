'use strict';
// =============================================================
// scripts/margin-scale-report.js — how stretched are the model's margins?
// READ-ONLY. One-off measurement, run by hand (margin-scale-report.yml).
//
// Why: the 2026-11-29 bias-drift check found NBA spread picks 84% favorites
// (covering 47%) and NHL moneylines 91% favorites. The model claimed ~76%
// cover chances on NBA spreads that won ~50%, i.e. its margins run far wider
// than the market's. Pulling the margin toward the line would only shrink
// the edge, never change the side, so the fix is to shrink the model's own
// strength gap. This measures by how much.
//
// How: every logged pick stores the model's chance (predicted_prob) and the
// market's no-vig chance (market_prob). Those convert back to the model's
// projected margin and the market's margin with the same curve the model
// uses (src/market-pricing.js marginToSpreadCoverProb). Then for each shrink
// s, the margin becomes  homeAdv + s * (modelMargin - homeAdv)  and we re-pick
// the side and score it against the real result:
//   spreads (NBA/NFL): the other side is the same line flipped, so a flipped
//     pick's result is just the opposite.
//   moneylines: the other side's result is the opposite (no ties); its price
//     is estimated from market_prob with a typical 4.5% vig.
//
// Usage: node scripts/margin-scale-report.js [--since=YYYY-MM-DD] [--dry-run]
// Writes margin-scale-reports/<date>.md.
// =============================================================

const fs = require('fs');
const path = require('path');

const STDEV = { NBA: 11.0, NFL: 13.5, MLB: 3.2, NHL: 2.5 }; // keep in sync with market-pricing.js
const BASE_HA = { NBA: 3.0, NFL: 2.5, MLB: 0.35, NHL: 0.25 }; // keep in sync with stat-features.js
const CELLS = [
  ['NBA', 'spread'], ['NFL', 'spread'],
  ['NBA', 'moneyline'], ['NFL', 'moneyline'], ['NHL', 'moneyline'],
];
const SCALES = [1.0, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3];
const ML_VIG = 1.045;

function normMarket(s) {
  const m = String(s || '').toLowerCase();
  if (m.includes('money') || m === 'h2h') return 'moneyline';
  if (m.includes('spread') || m.includes('run line') || m.includes('puck')) return 'spread';
  if (m.includes('total')) return 'total';
  return m;
}
function splitGame(game) {
  const parts = String(game || '').split(' @ ');
  return parts.length === 2 ? { away: parts[0].trim(), home: parts[1].trim() } : null;
}
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const k = (lg) => 1.7 / (STDEV[lg] || 10);
const logit = (p) => Math.log(p / (1 - p));
const clampP = (p) => Math.max(0.001, Math.min(0.999, p));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : '—');
const r2 = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : '—');

function haFor(league) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `model-params.${league}.json`), 'utf8'));
    const mult = Number(cfg.params && cfg.params.param_auto_margin_home_advantage);
    return BASE_HA[league] * (Number.isFinite(mult) ? mult : 1);
  } catch (e) { return BASE_HA[league]; }
}
function decimalFromAmerican(o) {
  const n = Number(o);
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? 1 + n / 100 : 1 + 100 / Math.abs(n);
}

/**
 * One graded pick -> home-perspective numbers, or null if unusable.
 *   mHome: model margin, qHome: market margin, homeWon: did the home side
 *   win/cover, plus what's needed to price either side.
 */
function toGame(r, league, market) {
  const g = splitGame(r.game);
  if (!g) return null;
  const pick = norm(r.pick);
  const isHome = pick && (pick.startsWith(norm(g.home)) || norm(g.home).startsWith(pick));
  const isAway = pick && (pick.startsWith(norm(g.away)) || norm(g.away).startsWith(pick));
  if (isHome === isAway) return null;
  const p = Number(r.predicted_prob), mp = Number(r.market_prob);
  if (!(p > 0 && p < 1)) return null;
  const res = String(r.result || '').toUpperCase();
  if (res !== 'W' && res !== 'L') return null;
  const pickWon = res === 'W';
  let mPick, qPick;
  if (market === 'spread') {
    const L = Number(r.line);
    if (!Number.isFinite(L)) return null;
    mPick = logit(clampP(p)) / k(league) - L; // advantage = margin + line
    qPick = -L;
  } else {
    if (!(mp > 0 && mp < 1)) return null;
    mPick = logit(clampP(p)) / k(league);
    qPick = logit(clampP(mp)) / k(league);
  }
  const s = isHome ? 1 : -1;
  return {
    mHome: s * mPick, qHome: s * qPick, homeWon: isHome ? pickWon : !pickWon,
    pickedHome: isHome, pickDec: decimalFromAmerican(r.odds),
    mpPick: mp > 0 && mp < 1 ? mp : null, line: Number(r.line),
  };
}

function evalScale(rows, league, market, scale, ha) {
  let n = 0, wins = 0, fav = 0, home = 0, profit = 0, ll = 0, llN = 0;
  for (const g of rows) {
    const m = ha + scale * (g.mHome - ha);
    const pickHome = m - g.qHome > 0;
    const won = pickHome ? g.homeWon : !g.homeWon;
    n++; if (won) wins++; if (pickHome) home++;
    // favorite = the side the market expects to win (market margin > 0)
    const qSide = pickHome ? g.qHome : -g.qHome;
    if (qSide > 0) fav++;
    // price: actual price if same side as the logged pick, else estimate
    let dec;
    if (market === 'spread') dec = 1 + 100 / 110;
    else if (pickHome === g.pickedHome && g.pickDec) dec = g.pickDec;
    else if (g.mpPick) dec = 1 / ((1 - g.mpPick) * ML_VIG);
    else dec = 1 + 100 / 110;
    profit += won ? dec - 1 : -1;
    // calibration: model's chance of the home side winning / covering
    const adv = market === 'spread' ? m - g.qHome : m;
    const pHome = clampP(sigmoid(k(league) * adv));
    ll += -Math.log(g.homeWon ? pHome : 1 - pHome); llN++;
  }
  return {
    scale, n, winPct: n ? (wins / n) * 100 : NaN, favPct: n ? (fav / n) * 100 : NaN,
    homePct: n ? (home / n) * 100 : NaN, roi: n ? (profit / n) * 100 : NaN, logLoss: llN ? ll / llN : NaN,
  };
}

/** OLS slope of market margin on model margin (home perspective). 1 = same scale. */
function slope(rows) {
  const n = rows.length;
  if (n < 3) return NaN;
  const mx = rows.reduce((a, g) => a + g.mHome, 0) / n;
  const my = rows.reduce((a, g) => a + g.qHome, 0) / n;
  let sxy = 0, sxx = 0;
  for (const g of rows) { sxy += (g.mHome - mx) * (g.qHome - my); sxx += (g.mHome - mx) ** 2; }
  return sxx > 0 ? sxy / sxx : NaN;
}

function buildReport(all, since) {
  const lines = [];
  const today = new Date().toISOString().slice(0, 10);
  lines.push(`# Margin-scale check — ${today}`, '');
  lines.push(`Graded picks since **${since}**. "Shrink" scales the model's team-strength gap (home edge kept): 1.0 = today's model, 0.5 = half the gap.`);
  lines.push('Spreads priced at -110. Moneyline sides the model did not pick are priced from the market chance with a typical vig (estimate).');
  lines.push('Best shrink = lowest log loss (how well the chances match results); the win%/ROI columns are noisier.', '');
  const summary = [];
  for (const [league, market] of CELLS) {
    const raw = all.filter((r) => r.league === league && normMarket(r.market) === market);
    const rows = raw.map((r) => toGame(r, league, market)).filter(Boolean);
    lines.push(`## ${league} ${market}`, '');
    lines.push(`Usable graded picks: ${rows.length} of ${raw.length} logged.`);
    if (rows.length < 30) { lines.push('', 'Too few picks to say anything.', ''); continue; }
    const ha = haFor(league);
    const avgGap = rows.reduce((a, g) => a + Math.abs(g.mHome - g.qHome), 0) / rows.length;
    const b = slope(rows);
    lines.push(`Average gap between model margin and the line: **${r1(avgGap)}**. Market-vs-model slope: **${r2(b)}** (1.0 = model and market use the same scale; 0.5 = model's margins are twice as wide).`, '');
    lines.push('| Shrink | Win% | ROI/bet | Favorites% | Home% | Log loss |', '|---|---|---|---|---|---|');
    const res = SCALES.map((s) => evalScale(rows, league, market, s, ha));
    const best = res.reduce((a, c) => (c.logLoss < a.logLoss ? c : a));
    for (const x of res) {
      lines.push(`| ${x.scale.toFixed(2)}${x === best ? ' ★' : ''} | ${r1(x.winPct)}% | ${x.roi >= 0 ? '+' : ''}${r1(x.roi)}% | ${r1(x.favPct)}% | ${r1(x.homePct)}% | ${x.logLoss.toFixed(4)} |`);
    }
    lines.push('');
    summary.push(`- ${league} ${market}: best shrink **${best.scale.toFixed(2)}** (slope ${r2(b)}, n=${rows.length}; win% ${r1(res[0].winPct)} → ${r1(best.winPct)}, favorites ${r1(res[0].favPct)}% → ${r1(best.favPct)}%)`);
  }
  lines.splice(6, 0, '## Summary', '', ...(summary.length ? summary : ['- Not enough graded picks.']), '');
  return lines.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  const since = (args.find((a) => a.startsWith('--since=')) || '').slice(8) || '2026-10-01';
  const dryRun = args.includes('--dry-run');
  const { getClient } = require('../src/db');
  const sb = getClient();
  if (!sb) { console.error('Supabase not configured'); process.exit(1); }
  const PAGE = 1000;
  let all = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await sb.from('performance_log')
      .select('date, league, game, market, pick, line, odds, result, predicted_prob, market_prob')
      .gte('date', since).in('result', ['W', 'L'])
      .order('date', { ascending: true }).range(offset, offset + PAGE - 1);
    if (error) { console.error(error.message); process.exit(1); }
    all = all.concat(data || []);
    if (!data || data.length < PAGE || offset > 200000) break;
  }
  const md = buildReport(all, since);
  console.log(md);
  if (!dryRun) {
    const dir = path.join(__dirname, '..', 'margin-scale-reports');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${new Date().toISOString().slice(0, 10)}.md`), md);
  }
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { toGame, evalScale, slope, buildReport };
