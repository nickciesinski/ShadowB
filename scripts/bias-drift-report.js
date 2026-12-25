'use strict';
// =============================================================
// scripts/bias-drift-report.js — weekly pick-bias drift check (READ-ONLY).
//
// Watches the leans fixed on 2026-06-10 (totals Over bias from a low market
// anchor; home tilt from sp_prob) and the NBA favorite lean spotted
// 2026-11-16 (spreads 93% favorites -> stretched margins).
//
// For the 7 days ending yesterday, per league x market, for all picks and
// for staked (approved) picks:
//   totals    Over%
//   moneyline Home%, Favorite% (odds < 0; note only)
//   spread    Home%, Favorite% (line < 0)
// plus the live weights (config/model-params.*.json): total market anchor and
// sp_prob. Writes bias-drift-reports/<date>.md. Never writes weights/picks.
//
// 2026-12-24: three checks stopped flagging what Nick's own rules cause
// (NHL ML had raised the same alarms every week since 10/31):
//   - Home% only counts when the model picks home teams more (or less) often
//     than the home team was the market favorite in those same games. A slate
//     of home favorites is not a home bias.
//   - Staked moneyline Fav% is skipped in leagues whose underdogs are
//     tracking-only (config/approval-thresholds.json trackingOnlyMlUnderdogs):
//     100% favorites there is the rule, not drift.
//   - "Model vs blind favorites" alarms on STAKED picks (real money) over the
//     same 60 days, not on tracking picks; underdog ROI doesn't alarm where
//     underdogs are tracking-only.
//
// Usage: node scripts/bias-drift-report.js [--dry-run]
// =============================================================

const fs = require('fs');
const path = require('path');

const LEAGUES = ['NFL', 'NBA', 'NHL', 'MLB'];
const MARKETS = ['moneyline', 'spread', 'total'];
const MIN_SAMPLE = 15;
const BANDS = {
  over: [38, 62],      // totals Over%
  home: [32, 68],      // ML / spread Home%
  spreadFav: [25, 75], // spread Favorite%
  // 2026-11-23: ML Favorite% used to be note-only, so NBA at 90% favorites
  // never raised anything. Mostly favorites is fine; nearly all is not.
  mlFav: [20, 85],     // moneyline Favorite%
};
// Model-vs-blind-favorites check (moneyline, last 60 days). Below these sample
// sizes the numbers are shown but never alarm.
const BLIND_MIN_N = 60;      // picks before "model loses to blind favorites" counts
const DOG_MIN_N = 40;        // underdog picks before their ROI counts
const DOG_ROI_ALARM = -10;   // underdog picks losing 10%+ per bet
// 2026-12-25 (Nick): only alarm on losses too big to be luck. A loss must be
// at least this many standard errors below zero (underdogs) or below blind
// favorites (staked picks). NHL dogs at -15.6% over 111 bets was 1.5 SE —
// normal bad luck for +126 prices — and broke even against the close.
const LUCK_SE = 2;
const WATCH_MARGIN = 3;
// Home% within this many points of "how often the home team was the market
// favorite" in the same picks is explained by the slate, not a home bias.
const HOME_EXPLAINED_PTS = 15;

/** Leagues whose moneyline underdogs are tracking-only by rule. */
function mlDogRuleLeagues(file) {
  try {
    const t = JSON.parse(fs.readFileSync(file || path.join(__dirname, '..', 'config', 'approval-thresholds.json'), 'utf8'));
    return new Set(Object.entries(t.leagues || {}).filter(([, v]) => v && v.trackingOnlyMlUnderdogs).map(([k]) => k.toUpperCase()));
  } catch (e) { return new Set(); }
}

function normMarket(s) {
  const m = String(s || '').toLowerCase();
  if (m.includes('money') || m === 'h2h') return 'moneyline';
  if (m.includes('spread') || m.includes('run line') || m.includes('puck')) return 'spread';
  if (m.includes('total') || m === 'over' || m === 'under') return 'total';
  return m;
}

/** "Away @ Home" -> {away, home}. */
function splitGame(game) {
  const parts = String(game || '').split(' @ ');
  return parts.length === 2 ? { away: parts[0].trim(), home: parts[1].trim() } : { away: '', home: '' };
}

function pct(a, b) { return b > 0 ? Math.round((a / b) * 1000) / 10 : null; }

/** OK / WATCH / DRIFT for a percentage against a [lo, hi] band. */
function verdict(p, band) {
  if (p === null) return '—';
  const [lo, hi] = band;
  if (p > hi || p < lo) return 'DRIFT';
  if (p > hi - WATCH_MARGIN || p < lo + WATCH_MARGIN) return 'WATCH';
  return 'OK';
}

const RANK = { '—': 0, OK: 1, WATCH: 2, DRIFT: 3 };
function worst(...vs) { return vs.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), '—'); }

/** Lean stats for one set of rows of a single market. */
function cellStats(rows, market, opts = {}) {
  const out = { n: rows.length };
  if (market === 'total') {
    let o = 0, u = 0;
    for (const r of rows) {
      const p = String(r.pick || '').trim().toLowerCase();
      if (p.startsWith('over')) o++; else if (p.startsWith('under')) u++;
    }
    out.overPct = pct(o, o + u); out.over = o; out.ou = o + u;
    out.verdict = verdict(out.overPct, BANDS.over);
    return out;
  }
  let h = 0, a = 0, fav = 0, priced = 0, homeFav = 0, sided = 0;
  for (const r of rows) {
    const { away, home } = splitGame(r.game);
    const pick = String(r.pick || '').trim();
    const isHome = pick && pick === home, isAway = pick && pick === away;
    if (isHome) h++; else if (isAway) a++;
    const x = Number(market === 'spread' ? r.line : r.odds);
    if (r[market === 'spread' ? 'line' : 'odds'] != null && Number.isFinite(x) && x !== 0) {
      priced++; if (x < 0) fav++;
      // Was the HOME team the market favorite in this game?
      if (isHome || isAway) { sided++; if ((x < 0) === Boolean(isHome)) homeFav++; }
    }
  }
  out.homePct = pct(h, h + a); out.home = h; out.ha = h + a;
  out.favPct = pct(fav, priced); out.fav = fav; out.priced = priced;
  out.homeFavPct = pct(homeFav, sided);
  out.homeExplained = out.homePct !== null && out.homeFavPct !== null
    && Math.abs(out.homePct - out.homeFavPct) <= HOME_EXPLAINED_PTS;
  out.favByRule = Boolean(opts.favByRule);
  const vHome = out.homeExplained ? (out.homePct === null ? '—' : 'OK') : verdict(out.homePct, BANDS.home);
  const vFav = out.favByRule ? '—' : verdict(out.favPct, market === 'spread' ? BANDS.spreadFav : BANDS.mlFav);
  out.verdict = worst(vHome, vFav);
  return out;
}

/** Spread favorite cover rate among graded picks (W/L only). */
function favCoverRate(rows) {
  let w = 0, l = 0;
  for (const r of rows) {
    const x = Number(r.line);
    if (!(Number.isFinite(x) && x < 0)) continue;
    const res = String(r.result || '').trim().toUpperCase();
    if (res === 'W') w++; else if (res === 'L') l++;
  }
  return { w, l, pct: pct(w, w + l) };
}

/** Profit on a 1-unit bet at American odds, or null. */
function payout(odds) {
  const o = Number(odds);
  if (!Number.isFinite(o) || o === 0) return null;
  return o < 0 ? 100 / -o : o / 100;
}

/**
 * 2026-11-23 (Nick): "Don't mind mostly favorites, but if I just blindly bet
 * all of them it clearly won't work." So the real test for the favorite lean:
 * does betting the model's moneyline picks beat betting EVERY favorite, flat
 * 1 unit each? Uses the other side's price (close, else last seen) for the
 * favorites the model passed on. ROI in % per bet.
 */
function blindFavCheck(rows, opts = {}) {
  const dogRule = opts.dogRuleLeagues || mlDogRuleLeagues();
  const out = [];
  for (const lg of LEAGUES) {
    const ml = rows.filter(r => String(r.league || '').toUpperCase() === lg && normMarket(r.market) === 'moneyline');
    const model = [], staked = [], blind = [], favs = [], dogs = [];
    for (const r of ml) {
      const res = String(r.result || '').trim().toUpperCase();
      if (res !== 'W' && res !== 'L') continue;
      const won = res === 'W';
      const pay = payout(r.odds);
      if (pay === null) continue;
      const ret = won ? pay : -1;
      model.push(ret);
      if (String(r.approval_status || '').trim().toLowerCase() === 'approved') staked.push(ret);
      if (Number(r.odds) < 0) { favs.push(ret); blind.push(ret); }
      else {
        dogs.push(ret);
        const opay = payout(r.close_opp_odds ?? r.last_seen_opp_odds);
        if (opay !== null && Number(r.close_opp_odds ?? r.last_seen_opp_odds) < 0) blind.push(won ? -1 : opay);
      }
    }
    const roi = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 1000) / 10 : null);
    // standard error of the ROI, in % per bet
    const se = (a) => {
      if (a.length < 2) return null;
      const m = a.reduce((x, y) => x + y, 0) / a.length;
      const v = a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1);
      return Math.round(Math.sqrt(v / a.length) * 1000) / 10;
    };
    const b = { league: lg, n: model.length, model: roi(model), staked: roi(staked), stakedN: staked.length,
      blind: roi(blind), blindN: blind.length,
      favs: roi(favs), favN: favs.length, dogs: roi(dogs), dogN: dogs.length,
      dogsTrackingOnly: dogRule.has(lg), issues: [],
      stakedSe: se(staked), blindSe: se(blind), dogSe: se(dogs) };
    const gapSe = b.stakedSe !== null && b.blindSe !== null ? Math.sqrt(b.stakedSe ** 2 + b.blindSe ** 2) : null;
    // Real money only: tracking picks were never bet, so they can't cost anything.
    if (b.stakedN >= BLIND_MIN_N && b.staked !== null && b.blind !== null && b.staked <= b.blind
      && gapSe !== null && b.blind - b.staked >= LUCK_SE * gapSe) {
      b.issues.push(`${lg} staked moneyline picks (${b.staked}% per bet, ${b.stakedN} bets) did no better than blindly betting every favorite (${b.blind}%).`);
    }
    if (!b.dogsTrackingOnly && b.dogN >= DOG_MIN_N && b.dogs !== null && b.dogs <= DOG_ROI_ALARM
      && b.dogSe !== null && -b.dogs >= LUCK_SE * b.dogSe) {
      b.issues.push(`${lg} underdog moneyline picks are losing ${Math.abs(b.dogs)}% per bet (${b.dogN} bets) — more than luck explains (±${b.dogSe}%).`);
    }
    out.push(b);
  }
  return out;
}

/** Build the per-league x market table from Supabase-shaped rows. */
function analyze(rows, opts = {}) {
  const dogRule = opts.dogRuleLeagues || mlDogRuleLeagues();
  const cells = [];
  for (const lg of LEAGUES) {
    for (const mk of MARKETS) {
      const all = rows.filter(r => String(r.league || '').toUpperCase() === lg && normMarket(r.market) === mk);
      if (!all.length) continue;
      const staked = all.filter(r => String(r.approval_status || '').trim().toLowerCase() === 'approved');
      const favByRule = mk === 'moneyline' && dogRule.has(lg);
      cells.push({ league: lg, market: mk, all: cellStats(all, mk), staked: cellStats(staked, mk, { favByRule }) });
    }
  }
  return cells;
}

/** Weights sanity from the live param store. */
function weightsCheck(paramsByLeague) {
  const lines = [];
  let drift = false;
  for (const lg of LEAGUES) {
    const p = paramsByLeague[lg];
    if (!p) { lines.push({ league: lg, note: 'no params file' }); continue; }
    const anchor = p.params ? p.params.param_auto_total_market_anchor : undefined;
    const ml = p.moneyline || {};
    const sp = [ml.sp_prob_home, ml.sp_prob_away].filter(v => v != null).map(Number);
    const spMax = sp.length ? Math.max(...sp) : null;
    const bad = [];
    if (anchor != null && Number(anchor) < 0.90) bad.push(`anchor ${anchor} < 0.90 (Over-bias risk)`);
    if (spMax != null && spMax > 0.5) bad.push(`sp_prob ${spMax} > 0.5 (home-tilt risk)`);
    if (bad.length) drift = true;
    lines.push({ league: lg, anchor, spMax, verdict: bad.length ? 'DRIFT' : 'OK', note: bad.join('; ') });
  }
  return { lines, drift };
}

const P = (x) => (x === null || x === undefined ? '—' : `${x}%`);
function fmtCell(c, market) {
  const s = (x) => (x.n < MIN_SAMPLE ? ' (insufficient sample)' : '');
  if (market === 'total') {
    return {
      lean: `Over ${P(c.all.overPct)} / ${P(c.staked.overPct)}`,
      fav: '—',
      note: s(c.all),
    };
  }
  return {
    lean: `Home ${P(c.all.homePct)} / ${P(c.staked.homePct)} (home was fav ${P(c.all.homeFavPct)} / ${P(c.staked.homeFavPct)})`,
    fav: `${P(c.all.favPct)} / ${P(c.staked.favPct)}${c.staked.favByRule ? ' (staked: dogs tracking-only by rule)' : ''}`,
    note: s(c.all),
  };
}

/**
 * Plain-English problems worth an email. Small-sample cells are left out —
 * they stay visible in the report but never alarm on their own.
 */
function listProblems({ rows, cells, weights, blindFav }) {
  const out = [];
  if (!rows.length) out.push('No picks at all in the last 7 days — the pipeline may be down.');
  for (const c of cells) {
    for (const [label, x] of [['', c.all], [' (staked picks)', c.staked]]) {
      if (x.n < MIN_SAMPLE || x.verdict !== 'DRIFT') continue;
      const bits = [];
      if (c.market === 'total') bits.push(`Over ${x.overPct}%`);
      else {
        const [hl, hh] = BANDS.home;
        if (!x.homeExplained && x.homePct !== null && (x.homePct < hl || x.homePct > hh)) {
          bits.push(`home team ${x.homePct}% (home team was the favorite in ${x.homeFavPct ?? '?'}%)`);
        }
        const [fl, fh] = c.market === 'spread' ? BANDS.spreadFav : BANDS.mlFav;
        if (!x.favByRule && x.favPct !== null && (x.favPct < fl || x.favPct > fh)) bits.push(`favorites ${x.favPct}%`);
      }
      if (!bits.length) continue;
      out.push(`${c.league} ${c.market}${label}: ${bits.join(', ')} of ${x.n} picks this week.`);
    }
  }
  for (const b of blindFav || []) out.push(...b.issues);
  for (const w of weights.lines) if (w.verdict === 'DRIFT') out.push(`${w.league} weights: ${w.note}.`);
  return out;
}

function buildMarkdown({ dateStr, from, to, latestPickDate, rows, cells, weights, cover, blindFav, blindFrom }) {
  let md = `# Bias-Drift Check — ${dateStr}\n\n`;
  md += `Window: **${from} → ${to}** (7 days ending yesterday), pick_regime v2_clv. `;
  md += `Most recent pick date: **${latestPickDate || 'none'}**. Picks in window: ${rows.length}.\n\n`;
  if (!rows.length) {
    md += `**⚠ NO PICKS IN WINDOW — pipeline may be down.**\n`;
  } else {
    md += `Bands: totals Over% 38–62 · ML/spread Home% 32–68 · spread Fav% 25–75 · ML Fav% 20–85. WATCH = within 3 pts of a band. Home% only counts when it is more than ${HOME_EXPLAINED_PTS} pts away from how often the home team was the market favorite in the same picks. Staked ML Fav% is skipped where underdogs are tracking-only by rule. Cells with < ${MIN_SAMPLE} picks are insufficient sample.\n\n`;
    md += `| League | Market | Sample (all/staked) | Over% / Home% (all/staked) | Fav% (all/staked) | Verdict |\n|---|---|---|---|---|---|\n`;
    for (const c of cells) {
      const f = fmtCell(c, c.market);
      const v = worst(c.all.verdict, c.staked.n >= MIN_SAMPLE ? c.staked.verdict : '—');
      md += `| ${c.league} | ${c.market} | ${c.all.n}/${c.staked.n} | ${f.lean} | ${f.fav} | ${v}${f.note} |\n`;
    }
    if (cover && cover.w + cover.l > 0) {
      md += `\nNBA spread favorite cover rate (graded): ${cover.w}-${cover.l} / ${cover.pct}%\n`;
    } else {
      md += `\nNBA spread favorite cover rate: no graded NBA spread favorites in window.\n`;
    }
  }
  if (blindFav && blindFav.length) {
    const R = (x) => (x === null || x === undefined ? '—' : `${x > 0 ? '+' : ''}${x}%`);
    md += `\n## Moneyline: model picks vs blindly betting every favorite\n\n`;
    md += `Since ${blindFrom}, graded picks, flat 1 unit each. ROI per bet. "Staked beats blind?" compares the picks actually staked (approved) with betting every favorite over the same dates, and needs ${BLIND_MIN_N}+ staked picks to mean anything — a few hundred bets is still noisy. A loss only raises a problem when it is more than ${LUCK_SE}× the normal luck swing (standard error). All picks (tracking included) are shown for reference only.\n\n`;
    md += `| League | Staked ROI (n) | All picks ROI (n) | Blind favorites ROI (n) | Model's favorites | Model's underdogs | Staked beats blind? |\n|---|---|---|---|---|---|---|\n`;
    for (const b of blindFav) {
      if (!b.n) continue;
      const beats = b.staked === null || b.blind === null ? '—'
        : b.stakedN < BLIND_MIN_N ? 'too few staked picks'
        : b.staked > b.blind ? 'yes' : 'NO';
      md += `| ${b.league} | ${R(b.staked)} (${b.stakedN}) | ${R(b.model)} (${b.n}) | ${R(b.blind)} (${b.blindN}) | ${R(b.favs)} (${b.favN}) | ${R(b.dogs)} (${b.dogN})${b.dogsTrackingOnly ? ' tracking-only' : ''} | ${beats}${b.issues.length ? ' ⚠' : ''} |\n`;
    }
  }
  md += `\n## Live weights (config/model-params.*.json)\n\nExpected: total market anchor ≈ 0.95, sp_prob ≤ 0.1.\n\n`;
  md += `| League | Anchor | Max sp_prob | Verdict |\n|---|---|---|---|\n`;
  for (const w of weights.lines) {
    md += `| ${w.league} | ${w.anchor ?? '—'} | ${w.spMax ?? '—'} | ${w.verdict || '—'}${w.note ? ' — ' + w.note : ''} |\n`;
  }
  const problems = listProblems({ rows, cells, weights, blindFav });
  md += `\n## Overall\n\n`;
  if (!rows.length) md += `**NO DATA** — check the pipeline.\n`;
  else if (!problems.length) md += `No problems (small-sample cells are shown above but don't count).\n`;
  else {
    md += `**${problems.length} PROBLEM(S) — emailed:**\n\n${problems.map(p => `- ${p}`).join('\n')}\n\n`;
    md += `Likely causes: heavy Over → totals anchor pushed below 0.90; heavy Home beyond how often home teams were favorites → sp_prob fix undone; heavy spread favorites (esp. NBA) → projected margins too large vs the market line (projectMargin in src/game-model.js has no pull toward the line; early-season stats).\n`;
  }
  return md;
}

function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function main() {
  const db = require('../src/db');
  const dryRun = process.argv.includes('--dry-run');
  // Pacific "today" so the window lines up with Nick's betting days.
  const nowPT = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const to = new Date(nowPT); to.setDate(nowPT.getDate() - 1);
  const from = new Date(nowPT); from.setDate(nowPT.getDate() - 7);
  const dateStr = isoDate(nowPT), fromStr = isoDate(from), toStr = isoDate(to);

  if (!db.isEnabled()) { console.error('[drift] Supabase not configured'); process.exit(1); }
  const recent = await db.getRecentPerformanceLog(isoDate(new Date(nowPT.getTime() - 60 * 864e5)), { pickRegime: 'v2_clv' });
  if (recent == null) { console.error('[drift] Supabase read failed'); process.exit(1); }
  const latestPickDate = recent.reduce((m, r) => (String(r.date) > m ? String(r.date) : m), '').slice(0, 10) || null;
  const rows = recent.filter(r => { const d = String(r.date).slice(0, 10); return d >= fromStr && d <= toStr; });

  const cells = analyze(rows);
  const nbaSpread = rows.filter(r => String(r.league).toUpperCase() === 'NBA' && normMarket(r.market) === 'spread');
  const cover = favCoverRate(nbaSpread);

  const paramsByLeague = {};
  for (const lg of LEAGUES) {
    try { paramsByLeague[lg] = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `model-params.${lg}.json`), 'utf8')); } catch (e) { /* missing */ }
  }
  const weights = weightsCheck(paramsByLeague);
  const blindFrom = isoDate(new Date(nowPT.getTime() - 60 * 864e5));
  const blindFav = blindFavCheck(recent);
  const md = buildMarkdown({ dateStr, from: fromStr, to: toStr, latestPickDate, rows, cells, weights, cover, blindFav, blindFrom });

  const problems = listProblems({ rows, cells, weights, blindFav });
  if (dryRun) { console.log(md); console.log(`[drift] ${problems.length} problem(s) — dry run, no email.`); return; }
  const dir = path.join(__dirname, '..', 'bias-drift-reports');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${dateStr}.md`), md);
  console.log(`[drift] wrote bias-drift-reports/${dateStr}.md (${rows.length} picks)`);
  if (problems.length) await email(problems, dateStr);
  else console.log('[drift] no problems — no email.');
}

/** Email Nick only when something is off. Same Gmail setup as the app check. */
async function email(problems, dateStr) {
  const { GMAIL_USER, GMAIL_APP_PASSWORD } = process.env;
  const to = (process.env.EMAIL_RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD || !to.length) { console.warn('[drift] email not configured — skipping.'); return; }
  const nodemailer = require('nodemailer');
  const esc = (x) => String(x).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = `<p><b>This week's pick-lean check found ${problems.length} problem(s):</b></p>
<ul>${problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>
<p style="color:#666">Full report: bias-drift-reports/${dateStr}.md in the ShadowB repo.</p>
<p style="color:#666">Paste this email into a Claude session to look into it.</p>`;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } });
  await t.sendMail({ from: GMAIL_USER, to: to.join(', '), subject: `⚠️ Shadow Bets weekly lean check: ${problems.length} problem(s)`, html });
  console.log('[drift] alert email sent.');
}

if (require.main === module) {
  main().catch(e => { console.error('[drift] FATAL:', e.message); process.exit(1); });
}

module.exports = { mlDogRuleLeagues, HOME_EXPLAINED_PTS, listProblems, blindFavCheck, payout, analyze, cellStats, verdict, weightsCheck, favCoverRate, buildMarkdown, splitGame, normMarket, BANDS, MIN_SAMPLE };
