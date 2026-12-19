// Phase 3 — closing-line-value lifecycle.
//   rollLastSeen()        : update last_seen line/odds on open v2 tickets from the
//                           freshest gameOdds snapshot (line movement between lock and close).
//   freezeClosedTickets() : once a game has started, freeze close_* := last_seen_*,
//                           compute CLV, and mark the ticket 'closed'. No API cost.
const db = require('./db');
const { americanToImpliedProb, removeVig, isValidAmericanOdds } = require('./market-pricing');
const { norm } = require('./norm');

// ESPN scoreboard path per league (free, no key, no rate limit).
const ESPN_PATH = {
  MLB: 'baseball/mlb', NBA: 'basketball/nba', NHL: 'hockey/nhl',
  NFL: 'football/nfl', EPL: 'soccer/eng.1',
};

// performance_log market names -> odds-feed market keys
const MARKET_MAP = { moneyline: 'h2h', spread: 'spreads', total: 'totals' };

// 2026-12-19 — line-move adjustment for spread/total CLV.
//
// The close no-vig probability is the chance of covering the CLOSING line. When
// the line moved, our ticket is on a different number, so comparing the two
// probabilities directly ignores the points. Example: Magic -7.5 locked, close
// -9 at -110/-110 (50%). We hold the better number, but the old math compared
// 50% to our 51% at -7.5 and called it a loss. Since 10/31 that mislabeled 84
// of 166 NBA spread rows whose line moved, and 112 of 217 NBA totals.
//
// Fix: move the close probability onto our line with a normal approximation of
// the final margin (or final total). Typical standard deviations per sport.
// Unknown sport/market → no adjustment (old behaviour).
const LINE_SD = {
  NBA: { spread: 12, total: 18 },
  NFL: { spread: 13.5, total: 13 },
  NHL: { spread: 2.2, total: 2.2 },
  MLB: { spread: 4.3, total: 4.3 },
};
function normCdf(z) {
  // Abramowitz-Stegun 7.1.26 (|error| < 1.5e-7)
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}
function normInv(p) {
  // Acklam's rational approximation
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155211331];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
/**
 * Probability of OUR ticket winning, given the close no-vig probability of the
 * closing line. Spread: line is the picked side's handicap (more points =
 * better). Total: Over wants a lower number, Under a higher one.
 */
function closeProbAtTicketLine({ league, market, pick, ticketLine, closeLine, closeProb }) {
  const tl = Number(ticketLine), cl = Number(closeLine), p = Number(closeProb);
  if (!Number.isFinite(p) || p <= 0 || p >= 1) return closeProb;
  if (!Number.isFinite(tl) || !Number.isFinite(cl) || tl === cl) return closeProb;
  const sd = LINE_SD[league] && LINE_SD[league][market];
  if (!sd) return closeProb;
  let pts;
  if (market === 'spread') pts = tl - cl;
  else if (market === 'total') pts = /over/i.test(pick || '') ? cl - tl : tl - cl;
  else return closeProb;
  const out = normCdf(normInv(p) + pts / sd);
  return Math.round(Math.min(0.999, Math.max(0.001, out)) * 1e4) / 1e4;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// The odds-feed outcome label for a ticket's side.
function sideOutcome(market, pick) {
  if (market === 'total') return /over/i.test(pick || '') ? 'Over' : 'Under';
  return pick; // moneyline/spread: outcome is the team name
}

// The odds-feed outcome label for the OTHER side of the same market. Needed to
// de-vig the close: a single side's implied price carries the full 4-5% hold,
// so a raw implied-to-implied delta measures the book's margin as much as the
// line move. removeVig() needs both outcomes.
function oppositeOutcome(market, pick, awayTeam, homeTeam) {
  if (market === 'total') return /over/i.test(pick || '') ? 'Under' : 'Over';
  if (!awayTeam || !homeTeam) return null;
  const p = norm(pick), a = norm(awayTeam), h = norm(homeTeam);
  if (p && h && (p === h || p.includes(h) || h.includes(p))) return awayTeam;
  if (p && a && (p === a || p.includes(a) || a.includes(p))) return homeTeam;
  return null;
}

// 2026-08-08 BUGFIX. Canonical string for a feed `point` so "1.50" and "1.5"
// land in the same bucket, and moneyline (no point) gets its own stable key.
function pointKey(point) {
  if (point === '' || point == null) return 'na';
  const n = parseFloat(point);
  return Number.isFinite(n) ? String(n) : 'na';
}

// 2026-08-08 BUGFIX — the spread close-side corruption (11 of 109 spread rows).
//
// The old priceMap was keyed `eventId|market|outcome` with NO point. Books do
// not agree on which side of a runline a team is on: on 2026-08-02 nine books
// had San Francisco +1.5 while fanduel and betrivers had them -1.5. All eleven
// prices were pooled into one median (-190, correct for the +1.5 side) and the
// `point` was taken from whichever row happened to arrive FIRST (fanduel's
// -1.5). The ticket froze as "-1.5 @ -190" — a price from one line wearing the
// label of another. That produced CLV values of -0.31, which is physically
// impossible, and dragged measured spread CLV from -0.0024 to -0.0116.
//
// Totals had the same defect more quietly (books quoting 8.5 vs 9 pooled
// together); moneyline was immune only because it has no point to mismatch.
//
// Fix: point is part of the key, so a price and its line never separate. The
// variant index lets the roll ask for the specific line the TICKET holds,
// because CLV is only meaningful like-for-like.
function buildPriceMap(rows) {
  const priceMap = {};   // "evt|market|outcome|point" -> { prices:[], point:Number|null }
  const variantIdx = {}; // "evt|market|outcome"       -> [pointKey, ...]
  const commenceMap = {};
  for (const r of rows.slice(1)) {
    const eventId = r[10], market = r[5], outcome = r[6];
    const price = parseFloat(r[7]), point = r[8];
    if (!eventId) continue;
    if (r[4]) commenceMap[eventId] = r[4];
    const base = `${eventId}|${market}|${outcome}`;
    const pk = pointKey(point);
    const k = `${base}|${pk}`;
    if (!priceMap[k]) {
      priceMap[k] = { prices: [], point: pk === 'na' ? null : parseFloat(point) };
      (variantIdx[base] = variantIdx[base] || []).push(pk);
    }
    // 2026-08-21 — only pool REAL American-odds quotes. A price like -1 (a feed
    // sentinel that reached id 114721) is finite but not a real quote, and it
    // would drag the median toward garbage and later froze as a -0.4714 CLV.
    if (isValidAmericanOdds(price)) priceMap[k].prices.push(price);
  }
  return { priceMap, variantIdx, commenceMap };
}

// Choose the quote for a given side. Prefers the exact line the ticket holds;
// falls back to the line the MOST books are quoting (the consensus line, not
// whichever row parsed first). Returns null when nothing is quoted.
function selectQuote(priceMap, variantIdx, eventId, market, outcome, wantPoint) {
  const base = `${eventId}|${market}|${outcome}`;
  const variants = variantIdx[base];
  if (!variants || !variants.length) return null;

  if (wantPoint != null && Number.isFinite(wantPoint)) {
    const exact = priceMap[`${base}|${pointKey(wantPoint)}`];
    if (exact && exact.prices.length) return exact;
  }
  let best = null;
  for (const pk of variants) {
    const v = priceMap[`${base}|${pk}`];
    if (v && v.prices.length && (!best || v.prices.length > best.prices.length)) best = v;
  }
  return best;
}

const US_LEAGUES = ['NFL', 'NBA', 'NHL', 'MLB', 'NCAAB'];

// Roll last_seen on every open v2 ticket from the freshest gameOdds snapshot.
async function rollLastSeen() {
  const sb = db.getClient();
  if (!sb) return { updated: 0, reason: 'no_db' };

  const { data: snap } = await sb.from('sheet_snapshots')
    .select('rows, captured_at').eq('entity', 'gameOdds')
    .order('captured_at', { ascending: false }).limit(1);
  const rows = snap && snap[0] && Array.isArray(snap[0].rows) ? snap[0].rows : null;
  if (!rows || rows.length < 2) return { updated: 0, reason: 'no_snapshot' };
  // last_seen_at = when the odds were actually captured (not now), so
  // close_lag_hours honestly reflects how stale the closing price is. This is
  // why the near-kickoff odds pull matters — it's what shrinks that lag.
  const capturedAt = snap[0].captured_at || new Date().toISOString();

  // eventId -> current commence time as the odds feed reports it TODAY.
  // 2026-08-06: commence_time was stamped once at lock and never revisited, so
  // a rain delay or reschedule left us measuring against a stale timestamp. A
  // Cardinals @ Yankees ticket recorded a 23:06 start, was still quoted as
  // pre-game at 00:02, and froze with close_lag_hours = -0.9 — a negative lag
  // is definitionally impossible and was the tell. Worse, a game that moves
  // LATER gets frozen early, capturing a close hours before the real one.
  const { priceMap, variantIdx, commenceMap } = buildPriceMap(rows);

  const { data: tickets } = await sb.from('performance_log')
    .select('pick_id, event_id, league, date, market, pick, line, away_team, home_team, commence_time')
    .eq('pick_regime', 'v2_clv').eq('status', 'open')
    // US leagues only. Soccer rows share this table but record their closing
    // price with their own job (ShadowB-Soccer scripts/snapshot-closing.js) and
    // carry no event id; counting them here reported ~400 false misses.
    .in('league', US_LEAGUES);
  if (!tickets || !tickets.length) return { updated: 0, reason: 'no_open_tickets' };

  let updated = 0, withOpp = 0, rescheduled = 0;
  let sideMismatch = 0, lineMoved = 0, noQuote = 0, noEventId = 0, started = 0;
  const noEventIdBy = {}; // "LEAGUE date" -> count, for the log
  // Compare against when the odds were captured, not now: a pre-game snapshot
  // rolled after kickoff is still a valid pre-game price.
  const snapMs = new Date(capturedAt).getTime();

  for (const t of tickets) {
    if (!t.event_id) { noEventId++; const k = `${t.league || '?'} ${t.date || '?'}`; noEventIdBy[k] = (noEventIdBy[k] || 0) + 1; continue; }
    // Started before this snapshot was taken: the feed no longer quotes it
    // (commenceTimeFrom=now), so it keeps its last pre-game price. Counted
    // apart from real misses.
    if (t.commence_time && new Date(t.commence_time).getTime() <= snapMs) { started++; continue; }
    const oddsMarket = MARKET_MAP[t.market] || t.market;
    const outcome = sideOutcome(t.market, t.pick);
    const ticketLine = (t.market === 'moneyline' || t.line == null) ? null : Number(t.line);

    const entry = selectQuote(priceMap, variantIdx, t.event_id, oddsMarket, outcome, ticketLine);
    if (!entry || !entry.prices.length) { noQuote++; continue; }

    const point = entry.point != null ? entry.point : ticketLine;

    // Hard guard. On spread the two sides carry opposite-signed points, so a
    // sign disagreement means we are about to record the other team's line.
    // Skip rather than write a corrupt close — a missing roll degrades
    // close_lag_hours honestly, whereas a wrong one silently poisons CLV.
    if (t.market === 'spread' && ticketLine != null && point != null
        && Math.sign(point) !== Math.sign(ticketLine)) {
      sideMismatch++;
      continue;
    }
    // A genuine line move (e.g. total 8.5 -> 9) is real and gets recorded, but
    // it is counted so the weekly digest can show how often close and placed
    // lines diverge — that is a different question from mis-capture.
    if (ticketLine != null && point != null && point !== ticketLine) lineMoved++;

    // Opposite side, SAME line, same event + market, from the same snapshot.
    // Spread mirrors the point; totals share it; moneyline has none. Requiring
    // the mirrored point is what keeps removeVig() comparing one real two-sided
    // market instead of two unrelated lines.
    const oppName = oppositeOutcome(t.market, t.pick, t.away_team, t.home_team);
    let oppPoint = null;
    if (t.market === 'spread') oppPoint = point != null ? -point : null;
    else if (t.market === 'total') oppPoint = point;

    const oppEntry = oppName
      ? selectQuote(priceMap, variantIdx, t.event_id, oddsMarket, oppName, oppPoint)
      : null;
    // Only accept the opposite quote if it is genuinely the mirrored line;
    // otherwise leave it null and let freeze fall back to the implied basis.
    const oppUsable = oppEntry && oppEntry.prices.length && (
      t.market === 'moneyline' ||
      (oppPoint != null && oppEntry.point != null && Number(oppEntry.point) === Number(oppPoint))
    );
    const oppOdds = oppUsable ? Math.round(median(oppEntry.prices)) : null;
    if (oppOdds != null) withOpp++;

    const patch = {
      last_seen_odds: Math.round(median(entry.prices)),
      last_seen_line: point,
      last_seen_at: capturedAt,
    };
    if (oppOdds != null) patch.last_seen_opp_odds = oppOdds;

    // If the feed now reports a different start, adopt it. The ticket is
    // untouched otherwise — side, line and price stay frozen at lock, per
    // "rows are tickets, not opinions". Only the schedule is data, not identity
    // (which is why game_key uses event_id and never a timestamp). 2-minute
    // tolerance so clock skew and second-level rounding don't cause churn.
    const feedCommence = commenceMap[t.event_id];
    if (feedCommence && t.commence_time) {
      const deltaMin = Math.abs(new Date(feedCommence).getTime() - new Date(t.commence_time).getTime()) / 6e4;
      if (Number.isFinite(deltaMin) && deltaMin > 2) {
        patch.commence_time = feedCommence;
        rescheduled++;
      }
    }

    const { error } = await sb.from('performance_log')
      .update(patch)
      .eq('pick_id', t.pick_id);
    if (!error) updated++;
  }
  return { updated, open: tickets.length, withOpp, rescheduled, sideMismatch, lineMoved, noQuote, noEventId, started, noEventIdBy };
}

// Freeze open tickets whose game has started; compute CLV from open vs close.
async function freezeClosedTickets() {
  const sb = db.getClient();
  if (!sb) return { frozen: 0, reason: 'no_db' };

  const nowIso = new Date().toISOString();
  const { data: tickets } = await sb.from('performance_log')
    .select('pick_id, league, market, pick, line, odds, open_odds, open_line, placed_novig_prob, last_seen_odds, last_seen_line, last_seen_opp_odds, last_seen_at, commence_time')
    .eq('pick_regime', 'v2_clv').eq('status', 'open')
    .lte('commence_time', nowIso);
  if (!tickets || !tickets.length) return { frozen: 0 };

  let frozen = 0, novig = 0, withNetEdge = 0;
  for (const t of tickets) {
    let closeOdds = t.last_seen_odds != null ? t.last_seen_odds : t.open_odds;
    const closeLine = t.last_seen_line != null ? t.last_seen_line : t.open_line;
    let closeOppOdds = t.last_seen_opp_odds != null ? t.last_seen_opp_odds : null;

    // 2026-08-21 defensive guard. buildPriceMap now rejects garbage quotes at
    // the source, but a bad price could still reach a row from an older write or
    // another path. Never let an invalid odds value (e.g. -1) become a stored
    // close or feed the no-vig math — null it out and the ticket freezes as
    // "closed, close unmeasured" (basis null), which is excluded from
    // measurement, rather than freezing a fictional CLV that breaks the layer.
    if (closeOdds != null && !isValidAmericanOdds(closeOdds)) closeOdds = null;
    if (closeOppOdds != null && !isValidAmericanOdds(closeOppOdds)) closeOppOdds = null;

    // De-vig the close when we have both sides. A single side's implied price
    // includes the whole hold, so implied-minus-implied conflates line movement
    // with the book's margin and can't be pooled across markets whose holds
    // differ (totals ~4%, MLB moneylines ~6%+).
    let closeNovig = null;
    if (closeOdds != null && closeOppOdds != null) {
      const [sideNoVig] = removeVig(americanToImpliedProb(closeOdds), americanToImpliedProb(closeOppOdds));
      if (Number.isFinite(sideNoVig) && sideNoVig > 0 && sideNoVig < 1) {
        closeNovig = Math.round(sideNoVig * 1e4) / 1e4;
      }
    }

    const openImplied = t.open_odds != null ? americanToImpliedProb(t.open_odds) : null;
    const closeImplied = closeOdds != null ? americanToImpliedProb(closeOdds) : null;

    // Prefer the no-vig basis; fall back to single-side implied so a missing
    // opposite quote degrades the measurement instead of dropping the ticket.
    // clv_basis records which was used so the two are never pooled blindly —
    // the Phase 7 optimizer must filter on clv_basis='novig'.
    let clvProbDelta = null, clvBasis = null;
    if (closeNovig != null && t.placed_novig_prob != null) {
      const ticketLine = t.line != null ? t.line : t.open_line;
      const closeAtOurs = closeProbAtTicketLine({
        league: t.league, market: t.market, pick: t.pick,
        ticketLine, closeLine, closeProb: closeNovig,
      });
      clvProbDelta = Math.round((closeAtOurs - Number(t.placed_novig_prob)) * 1e4) / 1e4;
      clvBasis = 'novig';
      novig++;
    } else if (openImplied != null && closeImplied != null) {
      clvProbDelta = Math.round((closeImplied - openImplied) * 1e4) / 1e4;
      clvBasis = 'implied';
    }

    // "Beat the close" = your locked price implied a LOWER probability than the
    // close (you got a longer/better price). Positive delta = positive CLV.
    const clvLineDelta = (t.open_line != null && closeLine != null)
      ? Math.round((closeLine - t.open_line) * 100) / 100 : null;
    const beatClose = clvProbDelta != null ? clvProbDelta > 0 : null;
    const lagHours = (t.last_seen_at && t.commence_time)
      ? Math.round(((new Date(t.commence_time).getTime() - new Date(t.last_seen_at).getTime()) / 3.6e6) * 10) / 10
      : null;

    // 2026-08-12 — vig_paid_pp and net_edge_pp are computed HERE.
    //
    // These columns were added on 08-08 and backfilled with a one-off SQL
    // UPDATE, but never wired into the freeze job. So every ticket written
    // since then had CLV but no vig, which means net_edge_pp — the number the
    // whole project is graded on — was NULL on all of them. The daily
    // validation reported n=0 against 120 real tickets and looked like a
    // reporting bug rather than a missing write. A backfill without the code
    // path behind it decays the moment new rows arrive.
    //
    // net_edge = CLV - vig IS expected ROI per unit staked: beating the close
    // is only worth money after the juice you paid to get on.
    const placedImplied = t.odds != null
      ? (t.odds > 0 ? 100 / (Number(t.odds) + 100) : Math.abs(t.odds) / (Math.abs(t.odds) + 100))
      : null;
    const vigPaid = (placedImplied != null && t.placed_novig_prob != null)
      ? Math.round((placedImplied - Number(t.placed_novig_prob)) * 1e5) / 1e5
      : null;
    const netEdge = (clvProbDelta != null && vigPaid != null)
      ? Math.round((clvProbDelta - vigPaid) * 1e5) / 1e5
      : null;

    const { error } = await sb.from('performance_log').update({
      vig_paid_pp: vigPaid,
      net_edge_pp: netEdge,
      close_odds: closeOdds,
      close_line: closeLine,
      close_opp_odds: closeOppOdds,
      close_novig_prob: closeNovig,
      close_captured_at: t.last_seen_at || nowIso,
      close_lag_hours: lagHours,
      clv_prob_delta: clvProbDelta,
      clv_line_delta: clvLineDelta,
      clv_beat_close: beatClose,
      clv_basis: clvBasis,
      close_source: 'last_seen',
      status: 'closed',
    }).eq('pick_id', t.pick_id);
    if (!error) { frozen++; if (netEdge != null) withNetEdge++; }
  }
  return { frozen, novig, withNetEdge };
}

// American-odds profit for a win.
function profit(odds, units) {
  if (!odds || !units) return 0;
  return odds > 0 ? units * (odds / 100) : units * (100 / Math.abs(odds));
}

// Grade a ticket against a final score. Returns 'W' | 'L' | 'P' | null.
function gradeTicket(t, awayScore, homeScore) {
  const market = t.market;
  const line = t.line != null ? parseFloat(t.line) : 0;
  const pick = t.pick || '';
  const nPick = norm(pick), nHome = norm(t.home_team || '');
  const pickedHome = nHome && (nPick.includes(nHome) || nHome.includes(nPick));

  if (market === 'moneyline') {
    if (awayScore === homeScore) return 'P';
    const homeWon = homeScore > awayScore;
    return pickedHome === homeWon ? 'W' : 'L';
  }
  if (market === 'spread') {
    const margin = pickedHome ? (homeScore + line) - awayScore : (awayScore + line) - homeScore;
    return margin > 0 ? 'W' : margin < 0 ? 'L' : 'P';
  }
  if (market === 'total') {
    const total = awayScore + homeScore;
    if (total === line) return 'P';
    const isOver = /over/i.test(pick);
    return isOver === (total > line) ? 'W' : 'L';
  }
  return null;
}

// 2026-10-24: ESPN says "LA Clippers", the odds feed (our rows) "Los Angeles
// Clippers". The team-name match missed, so every Clippers game sat ungraded
// (Kings @ Clippers 10-21 was still open three days later). Same alias as
// game-model.js's TEAM_ALIASES.
const GRADE_ALIASES = { 'la clippers': 'los angeles clippers' };
const teamKey = (s) => { const n = norm(s); return GRADE_ALIASES[n] || n; };

// Grade closed v2 tickets whose games have finished, by matching to ESPN finals.
// Anchored on game_date (not pick_date), so a pick logged weeks early still grades.
async function gradeClosedTickets() {
  const sb = db.getClient();
  if (!sb) return { graded: 0, reason: 'no_db' };

  const cutoffIso = new Date(Date.now() - 4 * 3600e3).toISOString(); // started >4h ago ≈ final
  const { data: tickets } = await sb.from('performance_log')
    .select('pick_id, league, market, pick, line, odds, final_units, away_team, home_team, game_date, espn_event_id, commence_time')
    .eq('pick_regime', 'v2_clv').eq('status', 'closed').is('graded_at', null)
    .lt('commence_time', cutoffIso)
    .order('commence_time', { ascending: true }).limit(500);
  if (!tickets || !tickets.length) return { graded: 0 };

  // Batch ESPN fetches by league + game_date.
  const groups = {};
  for (const t of tickets) (groups[`${t.league}|${t.game_date}`] = groups[`${t.league}|${t.game_date}`] || []).push(t);

  let graded = 0, unmatched = 0;
  for (const key of Object.keys(groups)) {
    const [league, gameDate] = key.split('|');
    const path = ESPN_PATH[league];
    if (!path || !gameDate) continue;

    // 2026-08-02: game_date is currently derived from the UTC slice of
    // commence_time (predictions.js), so an evening ET game is stamped with the
    // NEXT day's date. A single-date scoreboard fetch therefore missed those
    // games entirely and they sat at status='closed' forever, silently.
    // Fetch game_date AND the prior date and merge — ESPN is free and
    // unlimited, and this is immune to whichever day-boundary convention ESPN
    // uses. Keep this even after game_date is fixed: it costs one free call and
    // permanently closes the boundary failure mode.
    const dayMs = 864e5;
    const d0 = new Date(`${gameDate}T00:00:00Z`).getTime();
    const dates = [
      new Date(d0 - dayMs).toISOString().slice(0, 10).replace(/-/g, ''),
      gameDate.replace(/-/g, ''),
    ];

    const events = [];
    for (const ds of dates) {
      try {
        const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${ds}`);
        if (res.ok) { const j = await res.json(); if (j.events) events.push(...j.events); }
      } catch (e) { /* try the other date */ }
    }
    if (!events.length) continue;

    const byId = {}, byTeams = {};
    for (const e of events) {
      const comp = e.competitions && e.competitions[0];
      if (!comp) continue;
      const cs = comp.competitors || [];
      const h = cs.find(c => c.homeAway === 'home'), a = cs.find(c => c.homeAway === 'away');
      if (!h || !a) continue;
      const ev = {
        id: e.id,
        completed: !!(comp.status && comp.status.type && comp.status.type.completed),
        awayScore: parseInt(a.score, 10), homeScore: parseInt(h.score, 10),
        awayName: a.team && (a.team.displayName || a.team.name) || '',
        homeName: h.team && (h.team.displayName || h.team.name) || '',
      };
      // Merging two dates can surface the same event twice; a completed record
      // always wins over a scheduled one.
      const tk = `${teamKey(ev.awayName)}@${teamKey(ev.homeName)}`;
      if (!byId[ev.id] || ev.completed) byId[ev.id] = ev;
      if (!byTeams[tk] || ev.completed) byTeams[tk] = ev;
    }

    for (const t of groups[key]) {
      let ev = t.espn_event_id ? byId[t.espn_event_id] : null;
      if (!ev) ev = byTeams[`${teamKey(t.away_team)}@${teamKey(t.home_team)}`];
      if (!ev || !ev.completed || !Number.isFinite(ev.awayScore) || !Number.isFinite(ev.homeScore)) { unmatched++; continue; }
      const result = gradeTicket(t, ev.awayScore, ev.homeScore);
      if (!result) { unmatched++; continue; }
      const ur = result === 'W' ? profit(t.odds, t.final_units) : result === 'L' ? -(t.final_units || 0) : 0;
      const { error } = await sb.from('performance_log').update({
        result,
        unit_return: Math.round(ur * 100) / 100,
        away_score: ev.awayScore, home_score: ev.homeScore,
        espn_event_id: ev.id, grade_source: 'espn',
        graded_at: new Date().toISOString(), status: 'graded',
      }).eq('pick_id', t.pick_id);
      if (!error) graded++;
    }
  }
  // Surfaced so a silent match failure shows up in the run log instead of six
  // months later — this is the §13 "unmatched ESPN id" tripwire in embryo.
  if (unmatched) console.warn(`[clv] gradeClosedTickets: ${unmatched} closed ticket(s) had no completed ESPN match`);
  return { graded, unmatched };
}

module.exports = { rollLastSeen, freezeClosedTickets, gradeClosedTickets, gradeTicket, closeProbAtTicketLine };
