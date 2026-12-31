'use strict';
/**
 * src/xbot/select.js — which picks the X (Twitter) bot posts.
 *
 * WEEKLY RULES (Nick, 2026-12-24: "optimize each week to give out high
 * confidence picks ... based on what will likely help the win rate").
 * Win rate alone is the wrong target: heavy favorites win ~74% and still lose
 * money, and the model's top confidence label (10) has been its worst bucket
 * (-5.6% ROI, Sep-Dec 2026). So each Monday the bot keeps the KINDS of pick
 * (league + market + confidence band) that made money AND held the closing
 * line over the last 8 weeks, with enough picks behind each one. The rules are
 * fixed before the week starts and saved, so the public record stays honest.
 *
 * Pure functions only — no DB, no network. Tested in test/xbot.test.js.
 */

const DEFAULTS = {
  lookbackDays: 56,
  minSegmentPicks: 40,      // below this a segment's ROI is mostly noise
  minBeatClose: 0.48,       // must roughly hold the closing line
  minSegmentsBeforeFallback: 2,
  oddsMin: -180,            // no heavy chalk on the public card
  oddsMax: 160,             // no long shots either
  maxPicksPerCard: 4,
  maxPerGame: 1,
};

function confBand(c) {
  const n = Number(c);
  if (!Number.isFinite(n)) return 'unk';
  if (n >= 10) return '10';
  if (n >= 8) return '8-9';
  return '5-7';
}

function segmentKey(r) {
  return `${r.league}|${r.market}|${confBand(r.confidence)}`;
}

/** Flat 1-unit result of a graded pick at its odds (the public record's math). */
function flatUnits(result, odds) {
  const o = Number(odds);
  if (result === 'W') {
    if (!Number.isFinite(o) || o === 0) return 0;
    return o > 0 ? o / 100 : 100 / Math.abs(o);
  }
  if (result === 'L') return -1;
  return 0; // P / void / ungraded
}

/** Aggregate graded rows into segments: { key, n, wins, losses, roi, beatClose }. */
function aggregateSegments(rows) {
  const seg = {};
  for (const r of rows) {
    if (!['W', 'L', 'P'].includes(r.result)) continue;
    const k = segmentKey(r);
    const s = seg[k] || (seg[k] = { key: k, n: 0, wins: 0, losses: 0, units: 0, clvN: 0, clvBeat: 0 });
    s.n += 1;
    if (r.result === 'W') s.wins += 1;
    if (r.result === 'L') s.losses += 1;
    s.units += flatUnits(r.result, r.odds);
    if (r.clv_beat_close === true || r.clv_beat_close === false) {
      s.clvN += 1;
      if (r.clv_beat_close) s.clvBeat += 1;
    }
  }
  return Object.values(seg).map((s) => ({
    key: s.key,
    n: s.n,
    wins: s.wins,
    losses: s.losses,
    roi: s.n ? s.units / s.n : 0,
    beatClose: s.clvN ? s.clvBeat / s.clvN : null,
  }));
}

/**
 * Build the week's rules from graded history (or from pre-aggregated segments).
 * Returns { weekStart, keep: [segmentKey], segments, fallback, opts }.
 */
function buildWeeklyRules({ rows, segments, weekStart, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const segs = (segments || aggregateSegments(rows || []))
    .slice()
    .sort((a, b) => b.roi - a.roi);
  const qualifies = (s) => s.n >= o.minSegmentPicks && s.roi > 0
    && (s.beatClose == null || s.beatClose >= o.minBeatClose);
  let keep = segs.filter(qualifies);
  let fallback = false;
  if (keep.length < o.minSegmentsBeforeFallback) {
    // Nothing is clearly working. Post the least-bad kinds of pick and say so.
    fallback = true;
    keep = segs.filter((s) => s.n >= o.minSegmentPicks).slice(0, 3);
  }
  return {
    weekStart: weekStart || null,
    keep: keep.map((s) => s.key),
    segments: segs,
    fallback,
    opts: o,
  };
}

/**
 * Choose tonight's card from tomorrow's slate under the week's rules.
 * slate rows: performance_log rows (approved bets for the slate date).
 */
function pickCard(slate, rules) {
  const o = { ...DEFAULTS, ...(rules.opts || {}) };
  const rank = new Map(rules.segments.map((s) => [s.key, s.roi]));
  const keep = new Set(rules.keep);
  const eligible = slate.filter((r) =>
    r.pick_purpose === 'bet'
    && r.approval_status === 'approved'
    && r.locked_at
    && r.tradeable !== false
    && Number.isFinite(Number(r.odds))
    && Number(r.odds) >= o.oddsMin && Number(r.odds) <= o.oddsMax
    && keep.has(segmentKey(r)));
  eligible.sort((a, b) =>
    (rank.get(segmentKey(b)) ?? -9) - (rank.get(segmentKey(a)) ?? -9)
    || Number(b.final_units || 0) - Number(a.final_units || 0)
    || Number(b.confidence || 0) - Number(a.confidence || 0));
  const perGame = {};
  const card = [];
  for (const r of eligible) {
    const g = r.game || r.game_key || r.pick_id;
    if ((perGame[g] || 0) >= o.maxPerGame) continue;
    perGame[g] = (perGame[g] || 0) + 1;
    card.push(r);
    if (card.length >= o.maxPicksPerCard) break;
  }
  // Post in start-time order so the thread reads like the day.
  return card.sort((a, b) => Date.parse(a.commence_time || a.start_time || 0)
    - Date.parse(b.commence_time || b.start_time || 0));
}

/**
 * Pick of the day (Nick, 2026-12-27): one pick, league priority NFL > NBA >
 * MLB > NHL. Within the first league that has an eligible pick, prefer the
 * kinds of pick this week's rules keep, then the model's stake, then its
 * confidence. Same eligibility as the card (approved, locked, tradeable,
 * no heavy chalk or long shots) and the game must not have started.
 */
const LEAGUE_PRIORITY = ['NFL', 'NBA', 'MLB', 'NHL'];
function pickOfDay(slate, rules, now = Date.now()) {
  const o = { ...DEFAULTS, ...((rules && rules.opts) || {}) };
  const keep = new Set((rules && rules.keep) || []);
  const eligible = slate.filter((r) =>
    r.pick_purpose === 'bet' && r.approval_status === 'approved' && r.locked_at
    && r.tradeable !== false
    && Number.isFinite(Number(r.odds)) && Number(r.odds) >= o.oddsMin && Number(r.odds) <= o.oddsMax
    && LEAGUE_PRIORITY.includes(r.league)
    && !(Date.parse(r.commence_time || '') <= now));
  for (const lg of LEAGUE_PRIORITY) {
    const pool = eligible.filter((r) => r.league === lg);
    if (!pool.length) continue;
    pool.sort((a, b) =>
      (keep.has(segmentKey(b)) - keep.has(segmentKey(a)))
      || Number(b.final_units || 0) - Number(a.final_units || 0)
      || Number(b.confidence || 0) - Number(a.confidence || 0)
      || String(a.pick_id).localeCompare(String(b.pick_id)));
    return pool[0];
  }
  return null;
}

/** Record over graded posted picks: { w, l, p, units, pending }. */
// Units won or lost at the stake the model put on the pick (Nick, 2026-12-31:
// tweet shows "x-y over last 30, -.67units"). Uses the model's own graded
// unit_return; if that is missing, stake (final_units) times the odds payout.
function modelUnits(r) {
  const ur = Number(r.unit_return);
  if (r.unit_return !== null && r.unit_return !== undefined && Number.isFinite(ur)) return ur;
  const stake = Number(r.final_units);
  return Number.isFinite(stake) ? stake * flatUnits(r.result, r.odds) : 0;
}
function record(rows) {
  const out = { w: 0, l: 0, p: 0, units: 0, modelUnits: 0, pending: 0 };
  for (const r of rows) {
    if (r.result === 'W') out.w += 1;
    else if (r.result === 'L') out.l += 1;
    else if (r.result === 'P') out.p += 1;
    else { out.pending += 1; continue; }
    out.units += flatUnits(r.result, r.odds);
    out.modelUnits += modelUnits(r);
  }
  out.units = Math.round(out.units * 100) / 100;
  out.modelUnits = Math.round(out.modelUnits * 100) / 100;
  return out;
}

module.exports = { modelUnits, LEAGUE_PRIORITY, pickOfDay, DEFAULTS, confBand, segmentKey, flatUnits, aggregateSegments, buildWeeklyRules, pickCard, record };
