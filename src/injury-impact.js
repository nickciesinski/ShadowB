'use strict';
/**
 * src/injury-impact.js — Player-level injury impact for game predictions
 *
 * Reads Prop_Status (scratched players) and Injury Summary sheet,
 * cross-references with player stats sheets to determine each player's
 * team and importance tier, then computes per-team injury severity scores.
 *
 * Score meaning:
 *   0.0 = healthy roster, no significant injuries
 *   0.3 = minor injuries (role players out)
 *   0.5 = moderate (one starter out)
 *   0.7 = significant (key starter out)
 *   1.0 = devastating (multiple starters or MVP-caliber player out)
 */
const { getValues } = require('./sheets');
const dataStore = require('./data-store');
const { SPREADSHEET_ID, SHEETS } = require('./config');
const { computeReplacementImpact } = require('./injury-replacement');

// ── Module cache (loaded once per trigger run) ─────────────────
let _teamInjuries = null; // { "NBA|BOS": 0.3, "NHL|TOR": 0.7, ... }
// 2026-11-03 — same idea, but each absence is worth the gap between the
// player and his replacement (src/injury-replacement.js). Measured at
// weight 0 alongside the old score before it is trusted.
let _teamInjuryGap = null; // { "v0|NBA|BOS": 0.42, ... } — one entry per rating formula
// 2026-12-19 — "fresh" injury score: every absence (injured reserve included)
// weighted by how NEW it is. Full weight for 2 days, then half-life 5 days.
// A player out since October is already in the team's results; a star ruled
// out yesterday is not. Look-back (Nov–Dec, 333 NHL games): this score's
// away-minus-home gap correlated +0.32 with the price moving toward the
// healthier team after 7 PM, vs +0.10 for the live score. Weight 0 until the
// weekly feature-CLV report confirms it.
let _teamInjuryFresh = null; // { "NHL|COL": 0.41, ... }
const GAP_VARIANTS = ['v0', 'v1', 'v2'];

// Position → importance score. 'G' means goalie in the NHL (the one player
// who decides a game) but just "guard" in the NBA, where ESPN lists most
// backcourt players as G. A shared table made every NBA guard S-tier, so two
// guards out maxed a team's injury score at 1.0 (found 2026-11-03).
const POS_WEIGHTS = { SP: 85, CP: 70, QB: 90, G: 85, RP: 40, C: 50, SS: 50, PG: 55, SG: 50, SF: 50, PF: 50, RB: 55, WR: 50, TE: 45, D: 50, LW: 45, RW: 45 };
const POS_WEIGHTS_BY_LEAGUE = { NBA: { G: 50, F: 50, 'G-F': 50, 'F-C': 50 } };

function positionScore(league, pos) {
  const p = String(pos || '').trim().toUpperCase();
  const own = POS_WEIGHTS_BY_LEAGUE[league] || {};
  return own[p] ?? POS_WEIGHTS[p] ?? 30;
}

// Tier-based severity weights — S-tier players being out hurts much more
const TIER_SEVERITY = {
  S: 0.50,
  A: 0.35,
  B: 0.20,
  C: 0.10,
  D: 0.05,
};

// Status-based multipliers — "out" is worse than "questionable"
const STATUS_MULTIPLIER = {
  out: 1.0,
  o: 1.0,
  scratched: 1.0,
  suspended: 1.0,
  doubtful: 0.75,
  d: 0.75,
  questionable: 0.40,
  q: 0.40,
  'day-to-day': 0.30,
  dtd: 0.30,
  probable: 0.10,
  p: 0.10,
};

/**
 * Build a player name → { team, league, tier } lookup from all 4 league player sheets.
 * Uses the same scoring logic as player-tiers.js but works across all leagues.
 */
async function buildPlayerLookup() {
  const lookup = {}; // normalized name → { team, league, tier, score }

  const leagueSheets = [
    { league: 'NBA', sheet: SHEETS.NBA_PLAYERS },
    { league: 'MLB', sheet: SHEETS.MLB_PLAYERS },
    { league: 'NFL', sheet: SHEETS.NFL_PLAYERS },
    { league: 'NHL', sheet: SHEETS.NHL_PLAYERS },
  ];

  for (const { league, sheet } of leagueSheets) {
    try {
      const rows = await getValues(SPREADSHEET_ID, sheet);
      if (!rows || rows.length < 2) continue;

      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        // New schema: Name(0), Team(1), League(2), Position(3), ESPN_ID(4), Jersey(5)
        const name = (row[0] || '').trim();
        const team = (row[1] || '').trim().toUpperCase();
        if (!name || !team) continue;

        const pos = (row[3] || '').trim();
        // Position-based score for tier assignment (matches player-tiers.js logic)
        const score = positionScore(league, pos);

        let tier = 'D';
        if (score >= 85) tier = 'S';
        else if (score >= 70) tier = 'A';
        else if (score >= 50) tier = 'B';
        else if (score >= 30) tier = 'C';

        const normName = normalizeName(name);
        lookup[`${league}|${normName}`] = { team, league, tier, score };
      }
    } catch (e) {
      console.warn(`[injury-impact] Could not read ${league} players:`, e.message);
    }
  }

  return lookup;
}

// 2026-10-31 — real player ratings. trigger18 (player-rankings.js) writes a
// per-league "<LEAGUE> Rankings" sheet with a 0-100 composite score, ranked
// against players at the same position. When a player is rated, that score
// sets his tier instead of his position alone — so a backup QB ruled out no
// longer counts like the starter. Same cutoffs as player-rankings.js tiers.
const RANKINGS_SPREADSHEET_ID = process.env.RANKINGS_SPREADSHEET_ID || '';
const RATING_SHEETS = { NBA: 'NBA Rankings', NHL: 'NHL Rankings', NFL: 'NFL Rankings', MLB: 'MLB Rankings' };

function tierFromRating(score) {
  if (!isFinite(score)) return null;
  if (score >= 85) return 'S';
  if (score >= 68) return 'A';
  if (score >= 50) return 'B';
  if (score >= 32) return 'C';
  return 'D';
}

/** Overlay rated players onto the roster lookup. Missing sheets are skipped. */
async function applyPlayerRatings(lookup) {
  if (!RANKINGS_SPREADSHEET_ID) return 0;
  let rated = 0;
  for (const [league, sheet] of Object.entries(RATING_SHEETS)) {
    try {
      const rows = await getValues(RANKINGS_SPREADSHEET_ID, sheet);
      // Summary schema: Name(0), Team(1), Position(2), Group(3), Composite(4)
      for (const row of (rows || []).slice(1)) {
        const name = normalizeName(row[0]);
        const score = parseFloat(row[4]);
        const tier = tierFromRating(score);
        if (!name || !tier) continue;
        const key = `${league}|${name}`;
        const team = String(row[1] || '').trim().toUpperCase() || (lookup[key] && lookup[key].team);
        if (!team) continue;
        const pos = String(row[2] || '').trim().toUpperCase() || (lookup[key] && lookup[key].pos) || '';
        // Scores under each rating formula (Score v1/v2 columns, see
        // RATING_VARIANTS in player-rankings.js); missing → default formula.
        const variants = { v0: score };
        for (const [v, idx] of [['v1', 12], ['v2', 13]]) {
          const x = parseFloat(row[idx]);
          variants[v] = Number.isFinite(x) ? x : score;
        }
        lookup[key] = { team, league, tier, score, rated: true, pos, name: String(row[0] || '').trim(), variants };
        rated++;
      }
    } catch (e) {
      console.warn(`[injury-impact] Could not read ${sheet}:`, e.message);
    }
  }
  return rated;
}

// Known for weeks and already priced into season stats — counting them would
// double-count. What moves a game is this week's report.
const LONG_TERM = new Set(['injured reserve', 'ir', '60-day-il', 'suspension', 'suspended']);

/**
 * Normalize a player name for fuzzy matching
 */
const NAME_SUFFIX = /\s+(jr|sr|ii|iii|iv|v)$/;
function normalizeName(name) {
  return (name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z\s]/g, '').replace(/\s+/g, ' ').trim()
    .replace(NAME_SUFFIX, '');
}

/**
 * Look up a player in the roster. Tries exact match first, then partial.
 */
function findPlayer(lookup, league, playerName, team) {
  const norm = normalizeName(playerName);
  if (!norm) return null;

  // Exact match
  const exact = lookup[`${league}|${norm}`];
  if (exact) return exact;

  // Try all leagues if league is ambiguous
  if (!league) {
    for (const key of Object.keys(lookup)) {
      if (key.endsWith(`|${norm}`)) return lookup[key];
    }
  }

  // Partial match — last name only (handles "J. Smith" vs "John Smith").
  // 2026-12-19: only on the SAME team, and only when exactly one player there
  // has that last name. The old version took the first player in the league
  // with the last name: Jimmy Butler III became Trey Murphy III ("iii"),
  // Kaytron Allen became Josh Allen, and all 126 NFL fallbacks on 12-19 were
  // the wrong player. No team = no guess.
  const want = String(team || '').trim().toUpperCase();
  if (!want) return null;
  const parts = norm.split(/\s+/);
  const lastName = parts[parts.length - 1];
  if (lastName.length >= 3) {
    const prefix = league ? `${league}|` : '';
    const hits = [];
    for (const [key, val] of Object.entries(lookup)) {
      if (prefix && !key.startsWith(prefix)) continue;
      if (key.endsWith(` ${lastName}`) && String(val.team || '').toUpperCase() === want) hits.push(val);
    }
    if (hits.length === 1) return hits[0];
  }

  return null;
}

/**
 * Load injury data from Prop_Status + Injury Summary and compute
 * per-team severity scores weighted by player tier.
 *
 * @returns {Object} Map of "league|teamAbbr" → severity (0-1)
 */
async function loadInjuryImpact() {
  if (_teamInjuries) return _teamInjuries;
  _teamInjuries = {};
  _teamInjuryGap = {};
  _teamInjuryFresh = {};
  const statusByPlayer = {}; // "NBA|lebron james" → "out" (incl. long-term)

  // Build player lookup from all 4 league stat sheets
  const playerLookup = await buildPlayerLookup();
  const rated = await applyPlayerRatings(playerLookup);
  if (rated > 0) console.log(`[injury-impact] Applied ratings for ${rated} players`);
  const lookupSize = Object.keys(playerLookup).length;
  if (lookupSize > 0) {
    console.log(`[injury-impact] Built player lookup: ${lookupSize} players across all leagues`);
  }

  // Source 1: Prop_Status — scratched players detected from prop line disappearance
  try {
    const statusRows = await getValues(SPREADSHEET_ID, SHEETS.PROP_STATUS);
    if (statusRows && statusRows.length > 1) {
      let resolved = 0, unresolved = 0;

      for (const row of statusRows.slice(1)) {
        const status = (row[4] || '').trim();
        if (status !== 'SCRATCHED') continue;

        const league = (row[1] || '').trim().toUpperCase();
        const player = (row[2] || '').trim();
        if (!league || !player) continue;

        statusByPlayer[`${league}|${normalizeName(player)}`] = 'out';
        // Look up player to get team and tier
        const info = findPlayer(playerLookup, league, player);

        if (info) {
          resolved++;
          const tierWeight = TIER_SEVERITY[info.tier] || TIER_SEVERITY.C;
          const tKey = `${league}|${info.team}`;
          if (!_teamInjuries[tKey]) _teamInjuries[tKey] = 0;
          _teamInjuries[tKey] = Math.min(1.0, _teamInjuries[tKey] + tierWeight);
        } else {
          unresolved++;
          // Fallback: can't determine team, use the old key_player flag
          const isKey = (row[5] || '').trim() === 'key_player';
          const weight = isKey ? 0.35 : 0.10;
          // Store by league|UNKNOWN_playerName — won't match any team query
          // but at least we log it
          console.log(`[injury-impact] Could not resolve team for ${player} (${league})`);
        }
      }

      if (resolved + unresolved > 0) {
        console.log(`[injury-impact] Prop_Status: ${resolved} resolved, ${unresolved} unresolved scratches`);
      }
    }
  } catch (e) {
    console.warn('[injury-impact] Could not read Prop_Status:', e.message);
  }

  // Source 2: Injury Summary sheet — contains team-level injury reports
  // Expected columns: Timestamp, League, Team, Player, Status, Position, Impact
  try {
    const injRows = await dataStore.read('injuries');
    if (injRows && injRows.length > 1) {
      const headers = injRows[0].map(h => String(h).trim().toLowerCase());
      const leagueIdx = headers.findIndex(h => h === 'league' || h === 'sport');
      const teamIdx = headers.findIndex(h => h === 'team' || h === 'team_abbr' || h === 'abbr');
      const statusIdx = headers.findIndex(h => h === 'status' || h === 'injury_status');
      const impactIdx = headers.findIndex(h => h === 'impact' || h === 'severity');
      const playerIdx = headers.findIndex(h => h === 'player' || h === 'name');

      if (leagueIdx >= 0 && teamIdx >= 0) {
        for (let i = 1; i < injRows.length; i++) {
          const row = injRows[i];
          const league = (row[leagueIdx] || '').trim().toUpperCase();
          const team = (row[teamIdx] || '').trim().toUpperCase();
          if (!league || !team) continue;

          const status = (row[statusIdx] || '').trim().toLowerCase();
          if (status === 'active' || status === 'healthy' || status === 'available') continue;
          const playerName = playerIdx >= 0 ? (row[playerIdx] || '').trim() : '';
          if (playerName) {
            const k = `${league}|${normalizeName(playerName)}`;
            if (!statusByPlayer[k]) statusByPlayer[k] = status;
          }
          if (LONG_TERM.has(status)) continue;

          const tKey = `${league}|${team}`;

          // Determine severity: player-tier-weighted if we can find the player
          let severity = 0;
          const statusMult = STATUS_MULTIPLIER[status] || 0.50;

          if (playerName) {
            const info = findPlayer(playerLookup, league, playerName, team);
            if (info) {
              // Tier-weighted severity × status multiplier
              severity = (TIER_SEVERITY[info.tier] || TIER_SEVERITY.C) * statusMult;
            } else {
              // Player not in stats sheets — use impact column or default
              severity = getImpactFallback(row, impactIdx, statusMult);
            }
          } else {
            // No player name — use impact column or status-based default
            severity = getImpactFallback(row, impactIdx, statusMult);
          }

          if (severity > 0) {
            if (!_teamInjuries[tKey]) _teamInjuries[tKey] = 0;
            _teamInjuries[tKey] = Math.min(1.0, _teamInjuries[tKey] + severity);
          }
        }
      }
    }
  } catch (e) {
    console.warn('[injury-impact] Could not read Injury Summary:', e.message);
  }

  // Replacement-gap scores from the rated depth charts.
  try {
    for (const variant of GAP_VARIANTS) {
      const byLeague = {};
      for (const [key, info] of Object.entries(playerLookup)) {
        if (!info.rated || !info.pos) continue;
        (byLeague[info.league] = byLeague[info.league] || []).push({
          name: info.name || key.split('|')[1], team: info.team, pos: info.pos,
          score: info.variants?.[variant] ?? info.score,
          status: statusByPlayer[key] || '',
        });
      }
      for (const [league, players] of Object.entries(byLeague)) {
        const { teams } = computeReplacementImpact(league, players);
        for (const [team, v] of Object.entries(teams)) _teamInjuryGap[`${variant}|${league}|${team}`] = v;
      }
    }
    const n = Object.keys(_teamInjuryGap).length;
    if (n) console.log(`[injury-impact] Replacement-gap scores for ${n} teams`);
  } catch (e) {
    console.warn('[injury-impact] Replacement-gap scoring failed:', e.message);
  }

  // Fresh score from the stored daily injury history (Supabase).
  try {
    const hist = await loadInjuryHistory(35);
    if (hist && hist.length) {
      _teamInjuryFresh = computeFreshInjury(hist, playerLookup);
      console.log(`[injury-impact] Fresh injury scores for ${Object.keys(_teamInjuryFresh).length} teams (${hist.length} history rows)`);
    }
  } catch (e) {
    console.warn('[injury-impact] Fresh injury scoring failed:', e.message);
  }

  const teamCount = Object.keys(_teamInjuries).filter(k => _teamInjuries[k] > 0).length;
  if (teamCount > 0) {
    console.log(`[injury-impact] Final injury scores for ${teamCount} teams`);
  }

  return _teamInjuries;
}

async function loadInjuryHistory(days) {
  const db = require('./db');
  const sb = db.getClient && db.getClient();
  if (!sb) return null;
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  return db.pagedSelect(() => sb.from('daily_injuries')
    .select('date, league, team, player, status').gte('date', since)
    .order('date', { ascending: true }).order('id', { ascending: true }), 'injury history');
}

const FRESH_STATUS = { out: 1, 'injured reserve': 1, suspension: 1, suspended: 1, doubtful: 0.75, questionable: 0.4, 'day-to-day': 0.3, probable: 0.1 };

/** Importance from the real rating only; unrated or minor players count a little. */
function freshPlayerWeight(info) {
  if (!info || !info.rated || !Number.isFinite(info.score)) return 0.05;
  if (info.score >= 85) return 0.5;
  if (info.score >= 68) return 0.35;
  if (info.score >= 60) return 0.2;
  return 0.05;
}

/** 1 for the first 2 days on the list, then halves every 5 days. */
function freshDecay(daysListed) {
  return daysListed <= 2 ? 1 : Math.pow(0.5, (daysListed - 2) / 5);
}

/**
 * Per-team fresh score from the daily injury history. Uses the LATEST date in
 * the history as "today"; a player's days-listed counts back over consecutive
 * daily snapshots with the same team.
 * @param {Array<{date,league,team,player,status}>} rows
 * @returns {Object} "LEAGUE|TEAM" -> score (uncapped, ~0-2)
 */
function computeFreshInjury(rows, lookup = {}) {
  const byLeagueLatest = {};
  for (const r of rows) {
    const L = String(r.league || '').toUpperCase();
    const d = String(r.date || '').slice(0, 10);
    if (!byLeagueLatest[L] || d > byLeagueLatest[L]) byLeagueLatest[L] = d;
  }
  const seen = new Set(); // "L|team|player|date"
  for (const r of rows) {
    seen.add(`${String(r.league).toUpperCase()}|${String(r.team).toUpperCase()}|${normalizeName(r.player)}|${String(r.date).slice(0, 10)}`);
  }
  const dayBefore = (d) => new Date(Date.parse(d + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
  const out = {};
  for (const r of rows) {
    const L = String(r.league || '').toUpperCase();
    const d = String(r.date || '').slice(0, 10);
    if (d !== byLeagueLatest[L]) continue;
    const team = String(r.team || '').toUpperCase();
    const name = normalizeName(r.player);
    if (!team || !name) continue;
    const mult = FRESH_STATUS[String(r.status || '').trim().toLowerCase()];
    if (!mult) continue;
    let days = 0, cur = d;
    while (days < 60 && seen.has(`${L}|${team}|${name}|${dayBefore(cur)}`)) { days++; cur = dayBefore(cur); }
    const info = findPlayer(lookup, L, r.player, team);
    const k = `${L}|${team}`;
    out[k] = (out[k] || 0) + freshPlayerWeight(info) * mult * freshDecay(days);
  }
  for (const k of Object.keys(out)) out[k] = Math.round(out[k] * 1e4) / 1e4;
  return out;
}

/** Fresh injury score for a team (0 = no new absences). */
function getTeamInjuryFresh(league, teamAbbr) {
  if (!_teamInjuryFresh) return 0;
  return _teamInjuryFresh[`${league}|${teamAbbr}`] || 0;
}

/**
 * Fallback severity when player can't be resolved to a tier.
 * Uses the impact column if available, otherwise status-based defaults.
 */
function getImpactFallback(row, impactIdx, statusMult) {
  if (impactIdx >= 0) {
    const impact = (row[impactIdx] || '').trim().toLowerCase();
    if (impact === 'high' || impact === 'critical') return 0.35 * statusMult;
    if (impact === 'medium' || impact === 'moderate') return 0.20 * statusMult;
    if (impact === 'low' || impact === 'minor') return 0.08 * statusMult;
    // A numeric impact is data-collection's STATUS score (OUT = 1.0), not how
    // important the player is. Multiplying it by the status again made any
    // unrecognised OUT player — a two-way call-up, a rookie — worth a full
    // 1.0 on his own, so nearly every NBA team read "devastated" every day
    // (found 2026-11-03). Unknown player = default importance below.
  }
  // Default: moderate importance × status
  return 0.15 * statusMult;
}

/**
 * Get the injury severity score for a specific team.
 * @param {string} league - e.g., 'NBA'
 * @param {string} teamAbbr - e.g., 'BOS'
 * @returns {number} severity 0-1 (0 = healthy)
 */
function getTeamInjuryScore(league, teamAbbr) {
  if (!_teamInjuries) return 0;
  const key = `${league}|${teamAbbr}`;
  return _teamInjuries[key] || 0;
}

/** Replacement-gap injury score for a team (0 = no meaningful absence). */
function getTeamInjuryGap(league, teamAbbr, variant = 'v0') {
  if (!_teamInjuryGap) return 0;
  return _teamInjuryGap[`${variant}|${league}|${teamAbbr}`] || 0;
}

/**
 * Reset cache between trigger runs.
 */
function resetInjuryCache() {
  _teamInjuries = null;
  _teamInjuryGap = null;
  _teamInjuryFresh = null;
}

/** Seed the cache directly (tests). */
function setInjuryScores(map, gapMap = {}, freshMap = {}) {
  _teamInjuries = { ...map };
  _teamInjuryFresh = { ...freshMap };
  // Tests pass "NBA|BOS" keys for the default formula.
  _teamInjuryGap = {};
  for (const [k, v] of Object.entries(gapMap)) _teamInjuryGap[/^v\d\|/.test(k) ? k : `v0|${k}`] = v;
}

module.exports = {
  positionScore,
  getImpactFallback,
  tierFromRating,
  loadInjuryImpact,
  getTeamInjuryScore,
  getTeamInjuryGap,
  getTeamInjuryFresh,
  computeFreshInjury,
  findPlayer,
  normalizeName,
  resetInjuryCache,
  setInjuryScores,
};
