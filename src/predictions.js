'use strict';
// =============================================================
// src/predictions.js — Core prediction logic
// Replaces: Predictions (Apps Script)
//
// ── April 2026 rewrite ──
// GPT-4o removed. All predictions are now deterministic, generated
// by game-model.js using formula-based projections vs market odds.
//
// ── Sprint 3: Approval Layer ──
// All picks now pass through approval-engine.js before logging.
// Each pick gets approval_status + approval_reason (cols V, W).
// Approved picks are also written to Daily_Combos sheet.
// =============================================================

const { SPREADSHEET_ID, SHEETS, IS_TEST } = require('./config');
const { getValues, setValues, clearSheet, appendRows } = require('./sheets');
const dataStore = require('./data-store');
const { parseWeightRows, sheetForLeague, readWeights } = require('./weights');
const { generateAllPicks } = require('./game-model');
const { americanToImpliedProb, roundUnits } = require('./market-pricing');
const { priceStats, selectGradedPrice, isPlausibleMainLinePrice } = require('./price-lib'); // R2.1 line-shopping (best vs median)
const BOOKS = require('../config/books.json'); // 2026-08-08 books we can actually bet at

const USABLE_BOOKS = new Set((BOOKS.usable || []).map((b) => String(b).toLowerCase()));
const { applyApprovalFilters } = require('./approval-engine');
const { isRuleCEligible } = require('./rule-c'); // 2026-08-31 pre-registered rule, LABEL ONLY
const { calibrate } = require('./prob-calibration'); // R3.3 2026-08-31, REPORTING-ONLY
const { gameKey: makeGameKey, pickId: makePickId, seasonOf, localGameDate, sha1 } = require('./norm');
const paramStore = require('./param-store');

// 2026-08-08 — model_version and weights_hash were NULL on every row ever
// written. Architecture doc S5.2: without weights_hash a promotion gate
// attributes results to a weight vector that did not produce them, because a
// vector promoted today does not affect the tickets already open. This matters
// immediately: today's feature-vocabulary fix changes which features reach the
// model at all, so rows before and after it are NOT comparable and must not be
// pooled. MODEL_VERSION is bumped by hand when pick-affecting logic changes;
// weights_hash moves on its own whenever the weight file does.
// 2026-08-09 — bumped for the scoring-rate gate. The 42 tickets written on
// 08-09 under v2.2 were produced while offense_rs_diff carried season totals
// and contributed 15.97 against a next-highest of 0.70: effectively a
// one-feature model. They are retagged v2.2-corrupt-offense in the DB and
// must not be pooled with v2.3 when the baseline is measured.
// 2026-09-25 — v2.3.1: NFL picks keep their own matchup (no phantom games),
// NFL records + points allowed from ESPN standings, ESPN per-day queries.
// A SMALL bump on purpose: daily-validation's baseline and venue-compare match
// the prefix 'v2.3', so v2.3.x keeps MLB in the running measurement (MLB picks
// did not change). A BIG bump (v2.4) starts a fresh baseline — use it only
// when before/after picks should not be pooled. Log every bump in
// MODEL-VERSIONS.md and tag the commit (git tag v2.3.1).
// 2026-09-28 — v2.3.2: stake modifiers stateless (sizes only, no side changes).
// 2026-09-29 — v2.3.3: accent-insensitive team stats lookup (Montréal).
// 2026-10-01 — v2.3.4: NHL early-season blending + goalie presumed starters.
// 2026-10-01 — v2.3.5: NBA standings (records, points allowed, early-season blend), Clippers alias, schedule lookup by normalized name.
// 2026-10-02 — v2.3.6: a missing stat on either side means no gap (not a 0-vs-real gap); NHL 0-GP = league average.
// 2026-12-02 — v2.5: look-back weight changes (NBA totals off, NBA spread injury x2, NHL ML + total sets).
// 2026-12-03 — v2.5.1: NHL moneyline and NBA total weights back to v2.4.1 (v2.5
// sets were overconfident: CBJ@CAR 99% vs a 73% market). v2.5 rows are left out
// of look-backs (src/excluded-versions.js); v2.5 sets tracked as shadow configs.
// 2026-12-19 — v2.5.2: injury name matching fixed (same-team only); injury_fresh_diff candidate at weight 0.
// 2026-12-20 — v2.5.3: stake sizing only — NBA/NHL keep 15% of the claimed edge (config/prob-shrink.json), was 50%.
const MODEL_VERSION = 'v2.5.4-2026-12-25';
const WEIGHTS_HASH_CACHE = {};

function weightsHashFor(league) {
  const key = String(league || '').toUpperCase();
  if (WEIGHTS_HASH_CACHE[key] !== undefined) return WEIGHTS_HASH_CACHE[key];
  let hash = null;
  try {
    const rows = paramStore.getRows(key);
    if (Array.isArray(rows) && rows.length) {
      // Sorted so key order in the JSON file cannot change the hash.
      const canon = rows
        .map((r) => `${r[0] || ''}|${r[1] || ''}|${r[2]}`)
        .sort()
        .join('\n');
      hash = sha1(canon).slice(0, 16);
    }
  } catch (e) {
    hash = null;
  }
  WEIGHTS_HASH_CACHE[key] = hash;
  return hash;
}
const db = require('./db');
const { getGameWeather } = require('./weather');
const { fetchProbablePitchers, remapStarterMapToGames } = require('./pitcher-data');
const { fetchStartingGoalies } = require('./goalie-data');
const { recordSignalHealth } = require('./signal-health');


// Map a pick's betType onto the market name the ledger uses as its join key.
// 'over'/'under' are two directions of one market ('total'); for moneyline and
// spread, betType and market are already the same word. Module scope + exported
// so test/totals-feature-join.test.js can pin it: this mapping being wrong
// produced no error at runtime, it just silently wrote a null join key.
const featureMarketKey = (betType) => {
  const b = String(betType || '').toLowerCase();
  return (b === 'over' || b === 'under') ? 'total' : b;
};
// ── Helpers ─────────────────────────────────────────────────────

function getTargetSheet(baseSheet) {
  return IS_TEST ? SHEETS['TEST_' + baseSheet.replace('Predictions', '')] || baseSheet : baseSheet;
}

/**
 * Convert American odds to implied probability (0-1).
 * Local alias — canonical version lives in market-pricing.js.
 */
function impliedProbability(americanOdds) {
  return americanToImpliedProb(americanOdds);
}

/**
 * Deduplicate raw odds rows into structured game objects with consensus odds.
 * Returns array of { home, away, commence, markets: { h2h, spreads, totals } }
 * Each market has outcomes with median price across bookmakers.
 */

/**
 * Extract a short game identifier from commence_time for doubleheader differentiation.
 * Returns the date portion (YYYY-MM-DD) to use as part of the game key.
 * Two games on the same date with same teams = doubleheader.
 */
function commenceToDateKey(commence) {
  if (!commence) return '';
  return commence.split('T')[0] || '';
}

/**
 * Assign game numbers (Game 1, Game 2) to doubleheader games.
 * Input: array of game objects with { home, away, commence }.
 * Mutates each game to add _gameNum (1 or 2) if it's part of a doubleheader.
 */
function assignGameNumbers(games) {
  // Group by "away@home" (team matchup, ignoring time)
  const matchups = {};
  for (const g of games) {
    const mk = `${g.away}@${g.home}`;
    if (!matchups[mk]) matchups[mk] = [];
    matchups[mk].push(g);
  }
  for (const [mk, group] of Object.entries(matchups)) {
    if (group.length > 1) {
      // Sort by commence_time to assign Game 1, Game 2
      group.sort((a, b) => (a.commence || '').localeCompare(b.commence || ''));
      group.forEach((g, i) => { g._gameNum = i + 1; });
      console.log(`[predictions] Doubleheader detected: ${mk} — ${group.length} games`);
    }
  }
}

// 2026-08-08 — which book offered a given price. Needed to populate
// placed_book: without it we cannot tell whether measured CLV is a real model
// edge or just one slow book's stale line (architecture doc S11.1). Returns
// the first book quoting that exact price; ties are arbitrary but rare and
// only matter for diagnosis, not for the price itself.
// 2026-08-08 — only books in config/books.json are reachable. Best price is
// computed over THESE ONLY; the all-book best is kept alongside purely as a
// diagnostic of what a wider account footprint would be worth. Measuring
// against prices we cannot reach is what produced a fake +0.133pp net edge on
// moneyline when the true figure at bovada+betonlineag is about -0.38pp.
function usableOnly(entries) {
  if (!Array.isArray(entries)) return [];
  if (!USABLE_BOOKS.size) return entries;
  const hit = entries.filter((e) => USABLE_BOOKS.has(String(e.bookmaker || '').toLowerCase()));
  // If none of our books quote this market, fall back to the full set rather
  // than dropping the pick — the row is then flagged by best_book being a book
  // we don't hold, which the weekly digest can surface.
  return hit.length ? hit : entries;
}

// Phase C — classify a lock timestamp into one of Nick's betting windows,
// in Pacific time (the windows are his, not UTC's). Boundaries are generous
// because GitHub delivers scheduled runs up to 76 minutes late.
function lockWindowOf(iso) {
  try {
    const h = Number(new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false,
    }).format(new Date(iso)));
    if (h >= 21 || h < 1) return 'evening';   // ~9 PM - 1 AM PT
    if (h >= 5 && h < 9) return 'morning';    // ~5 AM - 9 AM PT
    return 'other';
  } catch (e) {
    return null;
  }
}

function bookForPrice(entries, price) {
  if (!Array.isArray(entries) || !Number.isFinite(price)) return null;
  for (const e of entries) {
    if (Number.isFinite(parseFloat(e.price)) && parseFloat(e.price) === price) {
      return e.bookmaker || null;
    }
  }
  return null;
}

function buildGameObjects(oddsRows, sportFilter) {
  // ── DIAGNOSTIC: dump raw totals data per game ──
  const rawTotalsDump = {};
  // Preferred bookmaker for line selection (totals/spreads point values).
  // Use mode (most common point across all books) as the canonical line,
  // then prefer Bovada's price at that point. Falls back if no Bovada data.
  const PREFERRED_BOOK = 'bovada';

  const games = {}; // key: "away@home" -> { home, away, commence, marketsRaw }
  for (const row of oddsRows.slice(1)) {
    if (row[1] !== sportFilter) continue;
    const home = row[2] || '';
    const away = row[3] || '';
    const commence = row[4] || '';
    const market = row[5] || '';
    const outcome = row[6] || '';
    const price = parseFloat(row[7]);
    const point = row[8] || '';
    const bookmaker = row[9] || '';
    if (isNaN(price)) continue;

    // Include commence date in key so doubleheader games don't collide
    const commenceDate = commenceToDateKey(commence);
    const gk = `${away}@${home}|${commenceDate ? commence : ''}`;
    if (!games[gk]) games[gk] = { home, away, commence, marketsRaw: {} };
    const mk = `${market}|${outcome}|${point}`;
    if (!games[gk].marketsRaw[mk]) games[gk].marketsRaw[mk] = [];
    games[gk].marketsRaw[mk].push({ price, bookmaker });

    // Collect raw totals for diagnostic dump
    if (market === 'totals') {
      if (!rawTotalsDump[gk]) rawTotalsDump[gk] = [];
      rawTotalsDump[gk].push({ outcome, point, price, bookmaker });
    }
  }

  // Dump all raw totals data before processing
  for (const [gk, entries] of Object.entries(rawTotalsDump)) {
    const uniquePoints = [...new Set(entries.map(e => e.point))].sort();
    const bookmakers = [...new Set(entries.map(e => e.bookmaker))];
    console.log(`[buildGameObjects][RAW] ${gk} (${sportFilter}): ${entries.length} total rows, points=[${uniquePoints.join(',')}], books=[${bookmakers.join(',')}]`);
    // Detail per point value
    for (const pt of uniquePoints) {
      const atPoint = entries.filter(e => e.point === pt);
      const overAt = atPoint.filter(e => e.outcome === 'Over').map(e => `${e.bookmaker}:${e.price}`);
      const underAt = atPoint.filter(e => e.outcome === 'Under').map(e => `${e.bookmaker}:${e.price}`);
      console.log(`  point=${pt}: Over=[${overAt.join(',')}] Under=[${underAt.join(',')}]`);
    }
  }

  // Compute consensus odds per outcome.
  // For totals and spreads: use mode (consensus point) across all bookmakers
  // as the canonical point, then use Bovada's price at that point.
  // This avoids alternate lines (e.g., 12@-110) beating the main line
  // (e.g., 8.5@-115) in a "closest to -110" tiebreak.
  return Object.values(games).map(g => {
    const markets = {};

    // Group raw entries by market|outcome (ignoring point)
    const byMarketOutcome = {};
    for (const [mk, entries] of Object.entries(g.marketsRaw)) {
      const [market, outcome, point] = mk.split('|');
      const moKey = `${market}|${outcome}`;
      if (!byMarketOutcome[moKey]) byMarketOutcome[moKey] = [];
      byMarketOutcome[moKey].push({ point, entries });
    }

    for (const [moKey, groups] of Object.entries(byMarketOutcome)) {
      const [market, outcome] = moKey.split('|');
      if (!markets[market]) markets[market] = [];

      if (market === 'totals' || market === 'spreads') {
        // Strategy: use MODE (most common point across all books) as the canonical line,
        // then prefer Bovada's price at that point. This avoids the bug where Bovada
        // returns both the main line (e.g., 8.5@-115) and an alternate (e.g., 12@-110),
        // and the alternate wins the "closest to -110" tiebreak despite being wrong.
        let chosenPoint = null;
        let chosenPrice = null;

        // 1. Compute mode (most common point) across ALL bookmakers
        const pointFreq = {};
        for (const g of groups) {
          const pv = parseFloat(g.point);
          if (!isNaN(pv)) {
            pointFreq[pv] = (pointFreq[pv] || 0) + g.entries.length;
          }
        }
        let modePoint = null, modeCount = 0;
        for (const [pv, count] of Object.entries(pointFreq)) {
          if (count > modeCount) { modePoint = parseFloat(pv); modeCount = count; }
        }

        // 2. Try Bovada at the mode point first
        const bovadaEntries = [];
        for (const g of groups) {
          const pv = parseFloat(g.point);
          if (isNaN(pv)) continue;
          for (const e of g.entries) {
            if (e.bookmaker === PREFERRED_BOOK) {
              bovadaEntries.push({ point: pv, price: e.price });
            }
          }
        }

        if (bovadaEntries.length > 0 && modePoint !== null) {
          // Prefer Bovada's entry at the mode point
          const bovadaAtMode = bovadaEntries.filter(e => e.point === modePoint);
          if (bovadaAtMode.length > 0) {
            chosenPoint = modePoint;
            chosenPrice = bovadaAtMode[0].price;
            console.log(`[buildGameObjects] ${market}|${outcome}: Bovada @ mode point ${chosenPoint} @ ${chosenPrice} (mode count: ${modeCount}). All points: ${JSON.stringify(pointFreq)}`);
          } else {
            // Bovada doesn't have the mode point — use mode point anyway (Bovada is on a different line)
            chosenPoint = modePoint;
            console.log(`[buildGameObjects] ${market}|${outcome}: Bovada has [${bovadaEntries.map(e => e.point).join(',')}] but mode is ${modePoint} (${modeCount} books). Using mode. All points: ${JSON.stringify(pointFreq)}`);
          }
        } else if (bovadaEntries.length > 0) {
          // No mode available (shouldn't happen), fall back to Bovada closest to -110
          const distFromStdJuice = (odds) => Math.abs(odds - (-110));
          bovadaEntries.sort((a, b) => distFromStdJuice(a.price) - distFromStdJuice(b.price));
          chosenPoint = bovadaEntries[0].point;
          chosenPrice = bovadaEntries[0].price;
          console.log(`[buildGameObjects] ${market}|${outcome}: No mode, Bovada fallback = ${chosenPoint} @ ${chosenPrice}`);
        } else if (modePoint !== null) {
          // No Bovada at all — use mode
          chosenPoint = modePoint;
          console.log(`[buildGameObjects] ${market}|${outcome}: No Bovada, using mode = ${chosenPoint} (${modeCount} books). All points: ${JSON.stringify(pointFreq)}`);
        }

        if (chosenPoint !== null) {
          // Aggregate all prices at the chosen point for median price
          // 2026-08-08: collect {price, bookmaker} pairs, not bare prices, so
          // the book behind bestPrice survives into placed_book.
          const nearEntries = [];
          for (const g of groups) {
            const pv = parseFloat(g.point);
            if (!isNaN(pv) && pv === chosenPoint) {
              for (const e of g.entries) nearEntries.push(e);
            }
          }
          if (nearEntries.length === 0) {
            // Fallback: all entries
            for (const g of groups) {
              for (const e of g.entries) nearEntries.push(e);
            }
          }
          // 2026-10-21: drop implausible main-line quotes (see price-lib.js).
          // If every quote fails, keep them all and warn — never drop a pick.
          const plausibleNear = nearEntries.filter((e) => isPlausibleMainLinePrice(e.price));
          if (plausibleNear.length < nearEntries.length) {
            console.warn(`[buildGameObjects] ${market}|${outcome} @ ${chosenPoint}: dropped ${nearEntries.length - plausibleNear.length} implausible quote(s): ${nearEntries.filter((e) => !isPlausibleMainLinePrice(e.price)).map((e) => `${e.bookmaker}:${e.price}`).join(',')}`);
          }
          if (plausibleNear.length) {
            nearEntries.length = 0;
            nearEntries.push(...plausibleNear);
          }
          if (chosenPrice !== null && plausibleNear.length && !isPlausibleMainLinePrice(chosenPrice)) chosenPrice = null; // use the median instead
          const nearPrices = nearEntries.map((e) => e.price).sort((a, b) => a - b);
          const medianPrice = chosenPrice !== null ? chosenPrice : nearPrices[Math.floor(nearPrices.length / 2)];
          // R2.1: best-available price across books (additive — does not change
          // which side/point/price we pick; surfaces line-shopping upside).
          const usableNear = usableOnly(nearEntries);
          const bestPrice = priceStats(usableNear.map((e) => e.price)).best;
          const bestBook = bookForPrice(usableNear, bestPrice);
          const bestAll = priceStats(nearPrices).best;
          markets[market].push({
            outcome,
            price: medianPrice,
            bestPrice: bestPrice !== null ? bestPrice : medianPrice,
            bestBook: bestBook || null,
            bestPriceAllBooks: bestAll !== null ? bestAll : medianPrice,
            point: String(chosenPoint),
            impliedProb: impliedProbability(medianPrice).toFixed(3),
            bestImpliedProb: impliedProbability(bestPrice !== null ? bestPrice : medianPrice).toFixed(3),
          });
        }
      } else {
        // h2h — original logic (no point values to reconcile)
        const allEntries = [];
        let point = '';
        for (const g of groups) {
          point = g.point;
          for (const e of g.entries) allEntries.push(e);
        }
        const allPrices = allEntries.map((e) => e.price).sort((a, b) => a - b);
        const median = allPrices[Math.floor(allPrices.length / 2)];
        // R2.1: best-available price across books (additive — pick unchanged).
        const usableAll = usableOnly(allEntries);
        const bestH2h = priceStats(usableAll.map((e) => e.price)).best;
        const bestH2hBook = bookForPrice(usableAll, bestH2h);
        const bestH2hAll = priceStats(allPrices).best;
        markets[market].push({
          outcome,
          price: median,
          bestPrice: bestH2h !== null ? bestH2h : median,
          bestBook: bestH2hBook || null,
          bestPriceAllBooks: bestH2hAll !== null ? bestH2hAll : median,
          point,
          impliedProb: impliedProbability(median).toFixed(3),
          bestImpliedProb: impliedProbability(bestH2h !== null ? bestH2h : median).toFixed(3),
        });
      }
    }
    return { home: g.home, away: g.away, commence: g.commence, markets };
  });
}

/**
 * Map confidence (1-10) to unit size. Higher confidence = more units at risk.
 * Every game MUST have a pick on all 3 markets (spread, ML, total).
 * Low confidence picks get minimal units (0.01) rather than being filtered out.
 * Scale: 1-2 → 0.01, 3-4 → 0.05, 5 → 0.1, 6-7 → 0.15, 8 → 0.2, 9 → 0.4, 10 → 0.5
 * (7-8 tier tightened after early data showed 58% wins but -2.2% ROI at old sizing)
 */
function confidenceToUnits(confidence) {
  const c = parseInt(confidence) || 5;
  if (c <= 2) return 0.01;
  if (c <= 4) return 0.05;
  if (c === 5) return 0.1;
  if (c <= 7) return 0.15;
  if (c === 8) return 0.2;
  if (c === 9) return 0.4;
  return 0.5;
}

/**
 * League+market performance modifiers based on historical ROI.
 * Multiplier on units: >1 = boost profitable segments, <1 = reduce losing ones.
 * Updated periodically based on Performance Log analysis.
 */
// Updated 2026-04-08 based on 30-day offline-optimize run.
// NBA|moneyline ROI metric is contaminated by the stake=0 bug; modifier is
// held (not cut further) until grading runs on clean data post-fix.
const PERFORMANCE_MODIFIERS = {
  'NHL|spread':     1.15,  // 30d: 53.2% / +10.6% ROI (n=250) — boost
  'NHL|moneyline':  1.15,  // 30d: 56.4% / +13.5% ROI (n=250) — boost
  'NHL|total':      1.35,  // 30d: 52.8% / +13.0% ROI (n=196) — boost
  'NBA|spread':     1.05,  // 30d: 55.3% / +6.9% ROI (n=204) — slight boost
  'NBA|moneyline':  0.3,   // HOLD — data corrupted by stake=0 bug, re-evaluate after fix
  'NBA|total':      0.7,   // 30d: 45.5% / -11.6% ROI (n=167) — cut hard
  'MLB|spread':     0.7,   // 30d: 44.2% / -17.3% ROI (n=138) — cut hard, biggest bleeder
  'MLB|moneyline':  0.6,   // 30d: 52.2% / -3.6% ROI (n=136) — reduce 15%
  'MLB|total':      0.5,   // 30d: 53.8% / -2.1% ROI (n=92) — hold
  'NFL|spread':     1.0,   // no recent NFL activity
  'NFL|moneyline':  0.8,
  'NFL|total':      0.9,
};

// Cache for Supabase modifiers (loaded once per trigger run)
let _dbModifiers = null;
let _dbModifiersLoaded = false;

async function loadDbModifiers() {
  if (_dbModifiersLoaded) return _dbModifiers;
  _dbModifiersLoaded = true;
  if (!db.isEnabled()) return null;
  try {
    _dbModifiers = await db.readModifiers();
    if (_dbModifiers && Object.keys(_dbModifiers).length > 0) {
      console.log(`[predictions] Loaded ${Object.keys(_dbModifiers).length} modifiers from Supabase`);
    } else {
      _dbModifiers = null;
    }
  } catch (err) {
    console.warn('[predictions] Could not load Supabase modifiers:', err.message);
    _dbModifiers = null;
  }
  return _dbModifiers;
}

function getPerformanceModifier(league, betType) {
  const key = `${league}|${betType.toLowerCase()}`;
  // Prefer Supabase modifiers if loaded, fall back to hardcoded
  if (_dbModifiers && _dbModifiers[key] !== undefined) return _dbModifiers[key];
  return PERFORMANCE_MODIFIERS[key] || 1.0;
}

// No minimum confidence filter — every game gets all 3 market picks.
// Low-confidence picks use minimal units (0.01) instead of being excluded.

/**
 * Build a schedule map from Schedule_Context rows for rest/B2B adjustments.
 * Returns { homeTeamName: { homeDaysOff, awayDaysOff, homeB2B, awayB2B } }
 */
function buildScheduleMap(scheduleRows, sportFilter) {
  const map = {};
  if (!scheduleRows) return map;
  for (const row of scheduleRows.slice(1)) {
    if (row[1] !== sportFilter) continue;
    const homeTeam = row[2] || '';
    const awayTeam = row[3] || '';
    const info = {
      homeDaysOff: parseInt(row[4]) || 1,
      awayDaysOff: parseInt(row[5]) || 1,
      homeB2B: row[6] === 'TRUE',
      awayB2B: row[7] === 'TRUE',
    };
    if (homeTeam) map[homeTeam] = info;
    if (awayTeam) map[awayTeam] = info;
  }
  return map;
}

// ── MLB Predictions ─────────────────────────────────────────────

/**
 * Generate MLB picks using deterministic game model.
 * Trigger 4 (Part 1): 5:00 AM ET daily
 */
async function generateMLBPredictions() {
  console.log('[predictions] Generating MLB predictions (deterministic)...');
  await loadDbModifiers();

  // 2026-06-04: was SHEETS.TEAM_STATS (resolves to 'NBA Team Stats')! Every MLB
  // team name lookup against the NBA roster failed, defaulting all teams to
  // strength 0.5 and projecting margin = home advantage only (0.35) for every
  // game. This made the spread formula correctly conclude that no MLB favorite
  // ever covers -1.5, producing 100% dog picks. NBA/NHL/NFL use their
  // per-league constants; only MLB was wired to the generic default.
  const [oddsRows, weightRows, teamRows, scheduleRows] = await Promise.all([
    dataStore.read('gameOdds'),
    Promise.resolve(null), // weights from config/model-params.*.json
    getValues(SPREADSHEET_ID, SHEETS.MLB_TEAM_STATS, null, { unformatted: true }),
    dataStore.read('scheduleContext').catch(() => []),
  ]);

  const games = buildGameObjects(oddsRows, 'MLB');
  assignGameNumbers(games);
  console.log(`[predictions] MLB: ${games.length} unique games found`);
  if (games.length === 0) {
    console.log('[predictions] No MLB games, skipping.');
    return;
  }

  const parsedWeights = await readWeights(sheetForLeague('MLB'));
  const scheduleMap = buildScheduleMap(scheduleRows, 'MLB');

  const teamsMap = {};
  for (const row of teamRows.slice(1)) {
    teamsMap[row[2]] = {
        wins: row[4], losses: row[5], pct: row[6],
        // Sprint 2 enriched stats (columns 7-18 from updateTeamStats)
        offRating: row[7] || '', defRating: row[8] || '', pace: row[9] || '',
        runsPerGame: row[10] || '', runsAllowedPerGame: row[11] || '',
        goalsFor: row[12] || '', goalsAgainst: row[13] || '',
        pointsFor: row[14] || '', pointsAgainst: row[15] || '',
        recentFormPct: row[16] || '',
        // Real form windows appended 2026-08-08 (indices 19-21). Blank on
        // rows written before that date; game-features falls back.
        formL1: row[19] || '', formL3: row[20] || '', formL5: row[21] || '',
        ops: row[22] || '', battingAvg: row[23] || '', whip: row[24] || '', yardsPerGame: row[25] || '',
        oppYardsPerGame: row[26] || '', passYardsPerGame: row[27] || '', rushYardsPerGame: row[28] || '', thirdDownPct: row[29] || '',
        redZonePct: row[30] || '', takeaways: row[31] || '', giveaways: row[32] || '', paceEst: row[33] || '',
      };
  }

  // Fetch probable pitchers from ESPN
  let pitcherMap = new Map();
  try {
    pitcherMap = await fetchProbablePitchers();
    console.log(`[predictions] MLB pitcher data: ${pitcherMap.size} games`);
  } catch (err) {
    console.warn('[predictions] MLB pitcher fetch failed, continuing without:', err.message);
  }

  // 2026-07-09: re-key the ESPN-name-keyed map onto the actual game objects
  // (Odds API names). ESPN-vs-Odds-API naming drift was a SILENT miss — no
  // pitcher adjustment, no error. Coverage is now a real, alertable metric.
  pitcherMap = remapStarterMapToGames(pitcherMap, games);
  const pitcherCoverage = games.length > 0 ? pitcherMap.size / games.length : 1;
  console.log(`[predictions] MLB pitcher coverage after remap: ${pitcherMap.size}/${games.length} games`);
  await recordSignalHealth({
    league: 'MLB', signal: 'pitcher_coverage', coverage: pitcherCoverage,
    detail: `${pitcherMap.size}/${games.length} games`,
  });

  // Fetch game-day weather for outdoor stadiums
  let weatherMap = new Map();
  try {
    weatherMap = await getGameWeather(games, 'MLB');
    console.log(`[predictions] MLB weather data: ${weatherMap.size} games`);
  } catch (err) {
    console.warn('[predictions] MLB weather fetch failed, continuing without:', err.message);
  }

  // Deterministic pick generation with schedule context + weather
  const picks = await generateAllPicks(games, teamsMap, parsedWeights, 'MLB', getPerformanceModifier, scheduleMap, weatherMap, pitcherMap);
  console.log(`[predictions] MLB: ${picks.length} deterministic picks generated`);

  // Sprint 3: Apply approval filters before logging
  applyApprovalFilters(picks, 'MLB');

  const ts = new Date().toISOString();
  const rows = [['Timestamp', 'Sport', 'Team', 'BetType', 'Line', 'Confidence', 'Rationale']];
  for (const p of picks) {
    rows.push([ts, 'MLB', p.team || '', p.betType || '', p.line || '', p.confidence || '', p.rationale || '']);
  }

  const targetSheet = getTargetSheet(SHEETS.MLB_PREDICTIONS);
  await clearSheet(SPREADSHEET_ID, targetSheet);
  await setValues(SPREADSHEET_ID, targetSheet, 'A1', rows);
  console.log(`[predictions] MLB: ${picks.length} picks written to ${targetSheet}`);

  await logPicksToPerformanceLog(picks, 'MLB', oddsRows, parsedWeights.flat);
  await writeApprovedToDailyCombos(picks, 'MLB');
}

// ── NBA Predictions ─────────────────────────────────────────────

/**
 * Generate NBA picks using deterministic game model.
 * Trigger 4 (Part 2)
 */
async function generateNBAPredictions() {
  console.log('[predictions] Generating NBA predictions (deterministic)...');

  const [oddsRows, weightRows, teamRows, scheduleRows] = await Promise.all([
    dataStore.read('gameOdds'),
    Promise.resolve(null), // weights from config/model-params.*.json
    getValues(SPREADSHEET_ID, SHEETS.NBA_TEAM_STATS, null, { unformatted: true }),
    dataStore.read('scheduleContext').catch(() => []),
  ]);

  const games = buildGameObjects(oddsRows, 'NBA');
  assignGameNumbers(games);
  console.log(`[predictions] NBA: ${games.length} unique games found`);
  if (games.length === 0) {
    console.log('[predictions] No NBA games, skipping.');
    return;
  }

  const parsedWeights = await readWeights(sheetForLeague('NBA'));
  const scheduleMap = buildScheduleMap(scheduleRows, 'NBA');

  const teamsMap = {};
  for (const row of teamRows.slice(1)) {
    teamsMap[row[2]] = {
        wins: row[4], losses: row[5], pct: row[6],
        // Sprint 2 enriched stats (columns 7-18 from updateTeamStats)
        offRating: row[7] || '', defRating: row[8] || '', pace: row[9] || '',
        runsPerGame: row[10] || '', runsAllowedPerGame: row[11] || '',
        goalsFor: row[12] || '', goalsAgainst: row[13] || '',
        pointsFor: row[14] || '', pointsAgainst: row[15] || '',
        recentFormPct: row[16] || '',
        // Real form windows appended 2026-08-08 (indices 19-21). Blank on
        // rows written before that date; game-features falls back.
        formL1: row[19] || '', formL3: row[20] || '', formL5: row[21] || '',
        ops: row[22] || '', battingAvg: row[23] || '', whip: row[24] || '', yardsPerGame: row[25] || '',
        oppYardsPerGame: row[26] || '', passYardsPerGame: row[27] || '', rushYardsPerGame: row[28] || '', thirdDownPct: row[29] || '',
        redZonePct: row[30] || '', takeaways: row[31] || '', giveaways: row[32] || '', paceEst: row[33] || '',
      };
  }

  const picks = await generateAllPicks(games, teamsMap, parsedWeights, 'NBA', getPerformanceModifier, scheduleMap);
  console.log(`[predictions] NBA: ${picks.length} deterministic picks generated`);

  // Sprint 3: Apply approval filters before logging
  applyApprovalFilters(picks, 'NBA');

  const ts = new Date().toISOString();
  const rows = [['Timestamp', 'Sport', 'Team', 'BetType', 'Line', 'Confidence', 'Rationale']];
  for (const p of picks) {
    rows.push([ts, 'NBA', p.team || '', p.betType || '', p.line || '', p.confidence || '', p.rationale || '']);
  }

  const targetSheet = getTargetSheet(SHEETS.NBA_PREDICTIONS);
  await clearSheet(SPREADSHEET_ID, targetSheet);
  await setValues(SPREADSHEET_ID, targetSheet, 'A1', rows);
  console.log(`[predictions] NBA: ${picks.length} picks written to ${targetSheet}`);

  await logPicksToPerformanceLog(picks, 'NBA', oddsRows, parsedWeights.flat);
  await writeApprovedToDailyCombos(picks, 'NBA');
}

// ── NHL Predictions ─────────────────────────────────────────────

/**
 * Generate NHL picks using deterministic game model.
 * NHL spread (puckline) has historically been the strongest market.
 */
async function generateNHLPredictions() {
  console.log('[predictions] Generating NHL predictions (deterministic)...');

  const [oddsRows, weightRows, teamRows, scheduleRows] = await Promise.all([
    dataStore.read('gameOdds'),
    Promise.resolve(null), // weights from config/model-params.*.json
    getValues(SPREADSHEET_ID, SHEETS.NHL_TEAM_STATS, null, { unformatted: true }),
    dataStore.read('scheduleContext').catch(() => []),
  ]);

  const games = buildGameObjects(oddsRows, 'NHL');
  assignGameNumbers(games);
  console.log(`[predictions] NHL: ${games.length} unique games found`);
  if (games.length === 0) {
    console.log('[predictions] No NHL games, skipping.');
    return;
  }

  const parsedWeights = await readWeights(sheetForLeague('NHL'));

  const teamsMap = {};
  for (const row of teamRows.slice(1)) {
    teamsMap[row[2]] = {
        wins: row[4], losses: row[5], pct: row[6],
        // Sprint 2 enriched stats (columns 7-18 from updateTeamStats)
        offRating: row[7] || '', defRating: row[8] || '', pace: row[9] || '',
        runsPerGame: row[10] || '', runsAllowedPerGame: row[11] || '',
        goalsFor: row[12] || '', goalsAgainst: row[13] || '',
        pointsFor: row[14] || '', pointsAgainst: row[15] || '',
        recentFormPct: row[16] || '',
        // Real form windows appended 2026-08-08 (indices 19-21). Blank on
        // rows written before that date; game-features falls back.
        formL1: row[19] || '', formL3: row[20] || '', formL5: row[21] || '',
        ops: row[22] || '', battingAvg: row[23] || '', whip: row[24] || '', yardsPerGame: row[25] || '',
        oppYardsPerGame: row[26] || '', passYardsPerGame: row[27] || '', rushYardsPerGame: row[28] || '', thirdDownPct: row[29] || '',
        redZonePct: row[30] || '', takeaways: row[31] || '', giveaways: row[32] || '', paceEst: row[33] || '',
      };
  }

  const scheduleMap = buildScheduleMap(scheduleRows, 'NHL');

  // Starting goalie quality (NHL analog of MLB's probable pitchers).
  // ESPN confirmed starters when available, presumed #1 from the weekly
  // goalie rankings sheet otherwise. Failure is non-fatal — picks proceed
  // without the adjustment, exactly like the MLB pitcher fetch.
  let goalieMap = new Map();
  try {
    goalieMap = await fetchStartingGoalies(games);
    console.log(`[predictions] NHL goalie data: ${goalieMap.size} games`);
  } catch (err) {
    console.warn('[predictions] NHL goalie fetch failed, continuing without:', err.message);
  }
  await recordSignalHealth({
    league: 'NHL', signal: 'goalie_coverage',
    coverage: games.length > 0 ? goalieMap.size / games.length : 1,
    detail: `${goalieMap.size}/${games.length} games`,
  });

  // goalieMap rides in the same positional slot MLB uses for pitcherMap
  // (weatherMap slot stays null — no NHL weather model).
  const picks = await generateAllPicks(games, teamsMap, parsedWeights, 'NHL', getPerformanceModifier, scheduleMap, null, goalieMap);
  console.log(`[predictions] NHL: ${picks.length} deterministic picks generated`);

  // Sprint 3: Apply approval filters before logging
  applyApprovalFilters(picks, 'NHL');

  await logPicksToPerformanceLog(picks, 'NHL', oddsRows, parsedWeights.flat);
  await writeApprovedToDailyCombos(picks, 'NHL');
  console.log(`[predictions] NHL: ${picks.length} picks logged to Performance Log`);
}

// ── NFL Predictions ─────────────────────────────────────────────

/**
 * Generate NFL picks using deterministic game model.
 * Only runs during NFL season (Sep-Feb).
 */
async function generateNFLPredictions() {
  console.log('[predictions] Generating NFL predictions (deterministic)...');

  const [oddsRows, weightRows, teamRows, scheduleRows] = await Promise.all([
    dataStore.read('gameOdds'),
    Promise.resolve(null), // weights from config/model-params.*.json
    getValues(SPREADSHEET_ID, SHEETS.NFL_TEAM_STATS, null, { unformatted: true }),
    dataStore.read('scheduleContext').catch(() => []),
  ]);

  const games = buildGameObjects(oddsRows, 'NFL');
  assignGameNumbers(games);
  console.log(`[predictions] NFL: ${games.length} unique games found`);
  if (games.length === 0) {
    console.log('[predictions] No NFL games, skipping.');
    return;
  }

  const parsedWeights = await readWeights(sheetForLeague('NFL'));

  const teamsMap = {};
  for (const row of teamRows.slice(1)) {
    teamsMap[row[2]] = {
        wins: row[4], losses: row[5], pct: row[6],
        // Sprint 2 enriched stats (columns 7-18 from updateTeamStats)
        offRating: row[7] || '', defRating: row[8] || '', pace: row[9] || '',
        runsPerGame: row[10] || '', runsAllowedPerGame: row[11] || '',
        goalsFor: row[12] || '', goalsAgainst: row[13] || '',
        pointsFor: row[14] || '', pointsAgainst: row[15] || '',
        recentFormPct: row[16] || '',
        // Real form windows appended 2026-08-08 (indices 19-21). Blank on
        // rows written before that date; game-features falls back.
        formL1: row[19] || '', formL3: row[20] || '', formL5: row[21] || '',
        ops: row[22] || '', battingAvg: row[23] || '', whip: row[24] || '', yardsPerGame: row[25] || '',
        oppYardsPerGame: row[26] || '', passYardsPerGame: row[27] || '', rushYardsPerGame: row[28] || '', thirdDownPct: row[29] || '',
        redZonePct: row[30] || '', takeaways: row[31] || '', giveaways: row[32] || '', paceEst: row[33] || '',
      };
  }

  const scheduleMap = buildScheduleMap(scheduleRows, 'NFL');

  // Fetch game-day weather for outdoor stadiums
  let weatherMap = new Map();
  try {
    weatherMap = await getGameWeather(games, 'NFL');
    console.log(`[predictions] NFL weather data: ${weatherMap.size} games`);
  } catch (err) {
    console.warn('[predictions] NFL weather fetch failed, continuing without:', err.message);
  }
  const picks = await generateAllPicks(games, teamsMap, parsedWeights, 'NFL', getPerformanceModifier, scheduleMap, weatherMap);
  console.log(`[predictions] NFL: ${picks.length} deterministic picks generated`);

  // Sprint 3: Apply approval filters before logging
  applyApprovalFilters(picks, 'NFL');

  await logPicksToPerformanceLog(picks, 'NFL', oddsRows, parsedWeights.flat);
  await writeApprovedToDailyCombos(picks, 'NFL');
  console.log(`[predictions] NFL: ${picks.length} picks logged to Performance Log`);
}

// ── Performance Log Writer ───────────────────────────────────────

/**
 * Log picks to the Performance Log so they can be graded later.
 * Matches picks to odds data to fill in away/home teams, start time, etc.
 *
 * Performance Log columns:
 *   A: date, B: league, C: market, D: awayTeam, E: homeTeam, F: start_time,
 *   G: bet_type, H: pick, I: line, J: odds, K: units, L: confidence,
 *   M: prediction_score, N: preAwayScore, O: preHomeScore, P: preTotal,
 *   Q: result, R: unit_return, S: weights_snapshot,
 *   T: Notes (skip), U: actual_result (skip), V: approval_status, W: approval_reason
 */
async function logPicksToPerformanceLog(picks, sport, oddsRows, weights) {
  if (!picks || picks.length === 0) return;

  // Format date as MM/DD/YYYY string
  const today = new Date();
  const mm = String(today.getMonth() + 1);
  const dd = String(today.getDate());
  const yyyy = today.getFullYear();
  const dateStr = `${mm}/${dd}/${yyyy}`;

  // Build odds lookup by team name for matching — store game info + per-game odds
  // Game Odds columns: 0=Timestamp, 1=Sport, 2=HomeTeam, 3=AwayTeam, 4=CommenceTime,
  //                    5=Market(h2h/spreads/totals), 6=Outcome, 7=Price, 8=Point, 9=BookmakerKey
  const gameLookup = {};   // team -> { away, home, commence, gameKey }
  const oddsMap = {};      // "outcome|market" -> { price, point }
  const gameOddsMap = {};  // "gameKey|outcome|market" -> { price, point }
  for (const row of oddsRows.slice(1)) {
    if (row[1] !== sport) continue;
    const home = row[2] || '';
    const away = row[3] || '';
    const commence = row[4] || '';
    const market = row[5] || '';   // h2h, spreads, totals
    const outcome = row[6] || '';  // team name or Over/Under
    const price = parseFloat(row[7]) || 0;
    const point = row[8] || '';
    const gameKey = `${away}@${home}`;

    // Store game info (keyed by both team names)
    if (!gameLookup[home]) gameLookup[home] = { away, home, commence, gameKey };
    if (!gameLookup[away]) gameLookup[away] = { away, home, commence, gameKey };

    // Store best odds per outcome+market (first bookmaker = consensus)
    const oddsKey = `${outcome}|${market}`;
    if (!oddsMap[oddsKey]) oddsMap[oddsKey] = { price, point };

    // Also store per-game odds (needed for totals which are game-specific)
    const gameOddsKey = `${gameKey}|${outcome}|${market}`;
    if (!gameOddsMap[gameOddsKey]) gameOddsMap[gameOddsKey] = { price, point };
  }

  // PICK COVERAGE RULE: Every game MUST produce a pick on all 3 markets
  // (moneyline, spread, total). Low-confidence picks are NOT dropped — they
  // get the minimum stake via confidenceToUnits() + the param_min_units_to_bet
  // floor enforced below. param_min_confidence_to_bet is intentionally unused
  // as a drop filter. See memory/feedback_pick_coverage_rule.md.

  const perfRows = [];
  const pickMetaMap = {}; // keyed by 'date|away@home|betType' for Supabase enrichment
  for (const p of picks) {
    const team = p.team || '';
    const rawBetType = (p.betType || '').toLowerCase();
    const confidence = p.confidence || '';

    // Sprint 3: approval fields (set by applyApprovalFilters before this call)
    const approvalStatus = p.approval_status || 'tracking_only';
    const approvalReason = p.approval_reason || '';

    // ── Deterministic pick fast path ──
    // Picks from game-model.js have _units and _odds pre-calculated.
    // Skip all the GPT normalization logic.
    if (p._units !== undefined && p._units > 0) {
      const isTotal = rawBetType === 'total' || rawBetType === 'over' || rawBetType === 'under';
      const isMoneyline = rawBetType === 'moneyline';
      const betType = isTotal ? 'total' : isMoneyline ? 'moneyline' : rawBetType;

      // Find game info for this pick.
      // 2026-09-25: use the matchup the pick was built from. gameLookup is keyed
      // by team name and keeps that team's FIRST game in the odds feed — the NFL
      // feed spans several weeks, so a pick was sometimes stamped with a
      // different week's opponent ("Giants @ Rams" for Titans @ Giants). The
      // real game then looked uncovered, the coverage backfill added a second
      // pick on it, and the two could take opposite sides.
      let game = (p._awayTeam && p._homeTeam)
        ? { away: p._awayTeam, home: p._homeTeam, commence: p._commence || '' }
        : (gameLookup[team] || {});
      if (!game.away && isTotal) {
        // Total picks have team name like "Over 8.5", so gameLookup[team] never
        // hits. Every pick from game-model.js already carries the real matchup
        // via _awayTeam/_homeTeam (attached in generateAllPicks) — use that
        // directly instead of the old rationale-text match, which could never
        // succeed because generateTotalPick()'s rationale never mentions team
        // names. That bug silently fell through to "first game in today's
        // lookup" and mis-attributed every total pick of the day to whichever
        // game happened to be first, corrupting the game/matchup column for
        // totals in Performance Log + Supabase and orphaning the pickMetaMap
        // key (breaking predicted_prob/market_prob/edge_driver logging for
        // most tracked total picks — 2026-07-06 audit).
        if (p._awayTeam || p._homeTeam) {
          game = gameLookup[p._homeTeam] || gameLookup[p._awayTeam] || {
            away: p._awayTeam || '', home: p._homeTeam || '', commence: '',
          };
        } else {
          // Legacy fallback only for picks with no _awayTeam/_homeTeam attached.
          const rationale = (p.rationale || '').toLowerCase();
          for (const [teamName, info] of Object.entries(gameLookup)) {
            if (rationale.includes(teamName.toLowerCase())) { game = info; break; }
          }
          // No more "first game in lookup" fallback — better to log an empty
          // game than silently attribute the pick to the wrong matchup.
        }
      }

      const units = roundUnits(p._units);
      const medianOdds = p._odds || -110;
      // R2.1 step 2: staked (approved) picks log/grade at the best-available
      // price instead of median; tracking_only picks are unchanged. This only
      // changes the price/grade recorded -- the side/outcome above (`team`,
      // `p._units`) was already decided upstream in game-model.js.
      const odds = selectGradedPrice(approvalStatus, medianOdds, p._bestOdds);
      const pick = team;
      const line = p.line || '';

      perfRows.push([
        dateStr, sport, betType, game.away || '', game.home || '', p._commence || game.commence || '',
        betType, pick, line, odds, units, `${confidence}%`, 0, 0, 0, 0, '', '',
        JSON.stringify(weights || {}),
        '',                // T: Notes (leave empty)
        '',                // U: actual_result (leave empty)
        approvalStatus,    // V: approval_status
        approvalReason,    // W: approval_reason
      ]);
      const metaKey = `${dateStr}|${game.away || ''}@${game.home || ''}|${betType}`;
      pickMetaMap[metaKey] = {
        predicted_prob: p._modelProb || null,
        market_prob: p._marketImpliedProb || null,
        edge_driver: p._edgeDriver || 'base_model',
        pick_purpose: p.pick_purpose || 'tracking',
        // 2026-08-08 — book attribution. best_book is the book that offered
        // _bestOdds; placed_book is resolved at dbRow time by checking whether
        // the price we actually recorded IS that best price.
        best_odds: Number.isFinite(p._bestOdds) ? p._bestOdds : null,
        best_book: p._bestBook || null,
        // 2026-09-04 — carried through so the ledger row can record it; the
        // measurement layer needs it to exclude picks built on a fraction of
        // the model (NFL week 1: 21 of 68 features populated).
        data_completeness: Number.isFinite(p._dataCompleteness) ? p._dataCompleteness : null,
      };
      continue;
    }

    // ── Legacy GPT pick path (kept for backward compat) ──
    // Normalize bet type — GPT sometimes returns "over"/"under" instead of "total"
    const isTotal = rawBetType === 'total' || rawBetType === 'totals' || rawBetType === 'over' || rawBetType === 'under';
    const isMoneyline = rawBetType === 'moneyline' || rawBetType === 'h2h';
    const isSpread = rawBetType === 'spread' || rawBetType === 'spreads';
    const betType = isTotal ? 'total' : isMoneyline ? 'moneyline' : isSpread ? 'spread' : rawBetType;

    // Confidence-scaled units with league/market performance modifier
    const baseUnits = confidenceToUnits(confidence);
    const modifier = getPerformanceModifier(sport, betType);
    let units = roundUnits(baseUnits * modifier);

    // Enforce minimum stake.
    const minUnits = (weights && Number.isFinite(weights.param_min_units_to_bet))
      ? weights.param_min_units_to_bet
      : 0.01;
    if (!Number.isFinite(units) || units < minUnits) {
      units = minUnits;
    }

    // Try to find the game in odds data
    let game = gameLookup[team] || {};
    if (!game.away && isTotal) {
      const rationale = (p.rationale || '').toLowerCase();
      for (const [teamName, info] of Object.entries(gameLookup)) {
        if (rationale.includes(teamName.toLowerCase())) {
          game = info;
          break;
        }
      }
      if (!game.away) {
        const firstGame = Object.values(gameLookup)[0];
        if (firstGame) game = firstGame;
      }
    }
    const awayTeam = game.away || '';
    const homeTeam = game.home || '';
    const startTime = game.commence || '';
    const gameKey = game.gameKey || '';

    let odds = -110;
    let line = '';
    let pick = team;

    if (isMoneyline) {
      // Moneyline: odds from h2h market, no line
      const entry = oddsMap[`${team}|h2h`] || {};
      odds = entry.price || -110;
      line = '';  // moneyline has no line/point
      pick = team;

    } else if (isSpread) {
      // Spread: odds and point from spreads market
      const entry = oddsMap[`${team}|spreads`] || {};
      odds = entry.price || -110;
      line = entry.point || p.line || '';
      pick = team;

    } else if (isTotal) {
      // Total: determine Over/Under direction from GPT output
      const gptLine = String(p.line || '').toLowerCase();
      const gptRationale = String(p.rationale || '').toLowerCase();
      const isOver = rawBetType === 'over' || gptLine.includes('over') || gptRationale.includes('over');
      const direction = isOver ? 'Over' : 'Under';

      // Look up totals for this specific game first, then fall back to global
      let entry;
      if (gameKey) {
        entry = isOver
          ? gameOddsMap[`${gameKey}|Over|totals`]
          : gameOddsMap[`${gameKey}|Under|totals`];
      }
      if (!entry) {
        entry = isOver
          ? oddsMap['Over|totals']
          : oddsMap['Under|totals'];
      }
      entry = entry || {};
      odds = entry.price || -110;
      line = parseFloat(entry.point) || parseFloat(String(p.line).replace(/[^0-9.]/g, '')) || '';
      pick = line ? `${direction} ${line}` : direction;
    }

    // Heavy favorite cap: moneyline bets on favorites past -200 get capped to 0.01 units.
    // These win often but one upset wipes out 3-4 wins worth of profit (NBA ML: 71% win, -9.5% ROI).
    if (isMoneyline && odds < -200) {
      console.log(`[predictions] Heavy fav cap: ${pick} ML ${odds} → units capped to 0.01 (was ${units})`);
      units = 0.01;
    }

    // Absolute floor: no bet should ever have 0 units. If any calculation path
    // (modifier, rounding, heavy-fav cap, etc.) produces 0, force to 0.01.
    if (!Number.isFinite(units) || units <= 0) {
      units = 0.01;
    }

    console.log(`[predictions] Perf row: date=${dateStr} sport=${sport} betType=${betType} pick=${pick} odds=${odds} line=${line} units=${units} away=${awayTeam} home=${homeTeam} approval=${approvalStatus}`);

    perfRows.push([
      dateStr,          // A: date
      sport,            // B: league
      betType,          // C: market (normalized)
      awayTeam,         // D: Away Team
      homeTeam,         // E: Home Team
      startTime,        // F: start_time
      betType,          // G: bet_type (normalized)
      pick,             // H: pick
      line,             // I: line
      odds,             // J: odds
      units,            // K: units
      `${confidence}%`, // L: confidence
      0,                // M: prediction_score
      0,                // N: Pre Away Score
      0,                // O: Pre Home Score
      0,                // P: Pre Total
      '',               // Q: result (empty — to be graded)
      '',               // R: unit_return (empty — to be graded)
      JSON.stringify(weights || {}), // S: weights_snapshot
      '',               // T: Notes (leave empty)
      '',               // U: actual_result (leave empty)
      approvalStatus,   // V: approval_status
      approvalReason,   // W: approval_reason
    ]);
  }

  // COVERAGE BACKFILL: For every game in the odds data, ensure we have ML +
  // spread + total picks. If GPT skipped a market (common for totals), synthesize
  // a minimum-stake pick so every game is fully represented. Low confidence
  // picks are intentionally NOT dropped — see feedback_pick_coverage_rule.
  const minUnits = (weights && Number.isFinite(weights.param_min_units_to_bet))
    ? weights.param_min_units_to_bet
    : 0.01;
  const seenByGame = {}; // gameKey -> Set of betTypes
  for (const r of perfRows) {
    const gk = `${r[3]}@${r[4]}`;
    if (!seenByGame[gk]) seenByGame[gk] = new Set();
    seenByGame[gk].add(r[6]);
  }
  const seenGameKeys = new Set();
  const uniqueGames = [];
  for (const info of Object.values(gameLookup)) {
    if (!info || !info.gameKey || seenGameKeys.has(info.gameKey)) continue;
    seenGameKeys.add(info.gameKey);
    uniqueGames.push(info);
  }
  let backfilled = 0;
  for (const info of uniqueGames) {
    const gk = info.gameKey;
    const have = seenByGame[gk] || new Set();

    // ── Moneyline backfill: pick favorite (lowest price → highest implied prob)
    if (!have.has('moneyline')) {
      const homeEntry = oddsMap[`${info.home}|h2h`] || gameOddsMap[`${gk}|${info.home}|h2h`];
      const awayEntry = oddsMap[`${info.away}|h2h`] || gameOddsMap[`${gk}|${info.away}|h2h`];
      let pickTeam = '', pickOdds = -110;
      if (homeEntry && awayEntry && homeEntry.price && awayEntry.price) {
        if (homeEntry.price <= awayEntry.price) {
          pickTeam = info.home; pickOdds = homeEntry.price;
        } else {
          pickTeam = info.away; pickOdds = awayEntry.price;
        }
      } else if (homeEntry && homeEntry.price) {
        pickTeam = info.home; pickOdds = homeEntry.price;
      } else if (awayEntry && awayEntry.price) {
        pickTeam = info.away; pickOdds = awayEntry.price;
      }
      if (pickTeam) {
        let units = Math.max(minUnits, 0.01);
        if (pickOdds < -200) units = 0.01; // heavy-fav cap
        perfRows.push([
          dateStr, sport, 'moneyline', info.away, info.home, info.commence,
          'moneyline', pickTeam, '', pickOdds, units, '1%', 0, 0, 0, 0, '', '',
          JSON.stringify(weights || {}),
          '', '',           // T: Notes, U: actual_result (skip)
          'tracking_only',                // V: backfill picks are always tracking
          'backfill pick (confidence ≤1%)', // W: approval_reason
        ]);
        backfilled++;
      }
    }

    // ── Spread backfill: pick home team at their listed spread
    if (!have.has('spread')) {
      let entry = oddsMap[`${info.home}|spreads`] || gameOddsMap[`${gk}|${info.home}|spreads`];
      // Fallback: if no spreads odds (common for NHL), use sport default puckline/spread at -110
      const DEFAULT_SPREADS = { NHL: -1.5, NBA: -1.5, MLB: -1.5, NFL: -2.5 };
      if (!entry || !entry.price) {
        const defaultSpread = DEFAULT_SPREADS[sport];
        if (defaultSpread) entry = { price: -110, point: defaultSpread };
      }
      if (entry && entry.price) {
        const spreadUnits = Math.max(minUnits, 0.01);
        perfRows.push([
          dateStr, sport, 'spread', info.away, info.home, info.commence,
          'spread', info.home, entry.point || '', entry.price, spreadUnits, '1%', 0, 0, 0, 0, '', '',
          JSON.stringify(weights || {}),
          '', '',           // T: Notes, U: actual_result (skip)
          'tracking_only',                // V: backfill picks are always tracking
          'backfill pick (confidence ≤1%)', // W: approval_reason
        ]);
        backfilled++;
      }
    }

    // ── Total backfill: prefer Over at per-game listed total
    // If no totals odds exist (common for NHL where API only returns h2h),
    // fall back to sport-specific default total lines.
    if (!have.has('total')) {
      let entry = gameOddsMap[`${gk}|Over|totals`] || oddsMap['Over|totals'];
      let direction = 'Over';
      if (!entry || !entry.price) {
        entry = gameOddsMap[`${gk}|Under|totals`] || oddsMap['Under|totals'];
        direction = 'Under';
      }
      // Fallback: if no totals odds at all, use sport default line at -110
      const DEFAULT_TOTALS = { NHL: 6, NBA: 220, MLB: 8.5, NFL: 44.5 };
      if (!entry || !entry.price) {
        const defaultLine = DEFAULT_TOTALS[sport];
        if (defaultLine) {
          entry = { price: -110, point: defaultLine };
          direction = 'Over';
        }
      }
      if (entry && entry.price) {
        const lineNum = parseFloat(entry.point) || '';
        const pick = lineNum ? `${direction} ${lineNum}` : direction;
        const totalUnits = Math.max(minUnits, 0.01);
        perfRows.push([
          dateStr, sport, 'total', info.away, info.home, info.commence,
          'total', pick, lineNum, entry.price, totalUnits, '1%', 0, 0, 0, 0, '', '',
          JSON.stringify(weights || {}),
          '', '',           // T: Notes, U: actual_result (skip)
          'tracking_only',                // V: backfill picks are always tracking
          'backfill pick (confidence ≤1%)', // W: approval_reason
        ]);
        backfilled++;
      }
    }
  }
  if (backfilled > 0) {
    console.log(`[predictions] ${sport}: coverage backfill added ${backfilled} minimum-stake picks across ${uniqueGames.length} games`);
  }

  // Dedup ALL markets: per game+market, keep the pick with highest confidence.
  // This catches duplicate totals (Over/Under on same game) AND duplicate
  // moneyline/spread picks (e.g. from trigger4+trigger5 overlap or GPT returning
  // the same game twice).
  const seenPicks = {};  // "gameKey|betType" -> index in perfRows
  const toRemove = new Set();
  for (let i = 0; i < perfRows.length; i++) {
    const row = perfRows[i];
    const betType = row[6]; // G: bet_type
    const gameKey = `${row[3]}@${row[4]}|${row[5] || ''}`; // D: away @ E: home | F: start_time (distinguishes doubleheader games)
    const dedupKey = `${gameKey}|${betType}`;
    const conf = parseFloat(String(row[11]).replace('%', '')) || 0; // L: confidence
    const units = parseFloat(row[10]) || 0; // K: units (tiebreaker)
    if (seenPicks[dedupKey] !== undefined) {
      const prevIdx = seenPicks[dedupKey];
      const prevConf = parseFloat(String(perfRows[prevIdx][11]).replace('%', '')) || 0;
      const prevUnits = parseFloat(perfRows[prevIdx][10]) || 0;
      // Keep higher confidence; if tied, keep higher units (GPT-generated over backfill)
      if (conf > prevConf || (conf === prevConf && units > prevUnits)) {
        toRemove.add(prevIdx);
        seenPicks[dedupKey] = i;
        console.log(`[predictions] Dedup: removed duplicate ${betType} for ${gameKey} (kept conf ${conf}% over ${prevConf}%)`);
      } else {
        toRemove.add(i);
        console.log(`[predictions] Dedup: removed duplicate ${betType} for ${gameKey} (kept conf ${prevConf}% over ${conf}%)`);
      }
    } else {
      seenPicks[dedupKey] = i;
    }
  }
  const dedupedPerfRows = perfRows.filter((_, i) => !toRemove.has(i));

  if (dedupedPerfRows.length > 0) {
    // Prepend new picks at the top (after header row) instead of appending at bottom
    const existing = await dataStore.read('performanceRows');
    const header = existing.length > 0 ? [existing[0]] : [];
    const oldRows = existing.slice(1);

    // Cross-trigger dedup: skip new rows that already exist in the Performance Log
    // (prevents duplicates if trigger4 and trigger5 both run, or if a trigger retries)
    const existingKeys = new Set();
    for (const row of oldRows) {
      const eDate = String(row[0] || '').slice(0, 10);
      const eSport = row[1] || '';
      const eAway = row[3] || '';
      const eHome = row[4] || '';
      const eStart = row[5] || ''; // F: start_time — keeps doubleheader Game 1 vs Game 2 distinct
      const eBetType = row[6] || '';
      if (eSport === sport) existingKeys.add(`${eDate}|${eAway}@${eHome}|${eStart}|${eBetType}`);
    }
    const finalRows = dedupedPerfRows.filter(row => {
      const rDate = String(row[0] || '').slice(0, 10);
      const key = `${rDate}|${row[3]}@${row[4]}|${row[5] || ''}|${row[6]}`;
      return !existingKeys.has(key);
    });
    const crossDupes = dedupedPerfRows.length - finalRows.length;
    if (crossDupes > 0) {
      console.log(`[predictions] ${sport}: skipped ${crossDupes} picks already in Performance Log`);
    }

    if (finalRows.length > 0) {
      const newData = [...header, ...finalRows, ...oldRows];
      // Clear first to avoid stale row artifacts, then write the full dataset
      await clearSheet(SPREADSHEET_ID, SHEETS.PERFORMANCE);
      await setValues(SPREADSHEET_ID, SHEETS.PERFORMANCE, 'A1', newData);
      console.log(`[predictions] Logged ${finalRows.length} ${sport} picks to top of Performance Log (${perfRows.length - finalRows.length} duplicates removed)`);
    } else {
      console.log(`[predictions] ${sport}: all picks already exist in Performance Log, nothing new to write`);
    }

    // Dual-write to Supabase (non-blocking — log errors but don't fail the trigger)
    // The DB write is NOT gated by the sheet dedup (finalRows). Sheet dedup only
    // decides what to prepend to the deprecated sheet; the DB gets every current
    // pick and its onConflict(pick_id) upsert is the exactly-once arbiter. (Gating
    // on finalRows meant a re-run whose picks were already in the sheet wrote
    // nothing to the DB.)
    // 2026-08-31 — prediction_features had no join key to performance_log and
    // stamped today's date rather than the game date, so a natural-key join
    // matched only ~65% of rows and feature-level CLV was unmeasurable. This
    // map is declared out here so the feature-logging block below (a separate
    // try) can stamp the SAME pick_id the ledger uses.
    const pickIdByFeatureKey = {};   // "market|away@home" -> pick_id
    const gameKeyByFeatureKey = {};  // "market|away@home" -> game_key
    if (db.isEnabled() && dedupedPerfRows && dedupedPerfRows.length > 0) {
      try {
        // Identity lookup from the odds feed (now carries event.id at col 10).
        // Keyed away@home|commence. game_number derived from doubleheader grouping.
        const eventIdByGame = {};      // "away@home|commence" -> event_id
        const commencesByMatchup = {}; // "away@home" -> Set(commence)
        for (const orow of (oddsRows || []).slice(1)) {
          if (orow[1] !== sport) continue;
          const oAway = orow[3], oHome = orow[2], oComm = orow[4] || '', oEvt = orow[10] || '';
          const gk = `${oAway}@${oHome}|${oComm}`;
          if (!eventIdByGame[gk] && oEvt) eventIdByGame[gk] = oEvt;
          const mkk = `${oAway}@${oHome}`;
          (commencesByMatchup[mkk] = commencesByMatchup[mkk] || new Set()).add(oComm);
        }
        const gameNumberOf = (away, home, commence) => {
          const arr = [...(commencesByMatchup[`${away}@${home}`] || [])].sort();
          const idx = arr.indexOf(commence);
          return idx >= 0 ? idx + 1 : 1;
        };
        const nowIso = new Date().toISOString();

        const dbRows = dedupedPerfRows.map((r) => {
        const mk = `${r[0]}|${r[3]}@${r[4]}|${r[6]}`;
        const meta = pickMetaMap[mk] || {};
        // --- identity (v2 CLV lifecycle) ---
        const away = r[3] || '', home = r[4] || '', commence = r[5] || '';
        const market = r[6] || '';
        const eventId = eventIdByGame[`${away}@${home}|${commence}`] || '';
        const gameNumber = gameNumberOf(away, home, commence);
        // 2026-08-02: was `commence.slice(0, 10)` — the UTC date, which stamps
        // any game starting after 8pm ET with the NEXT day's date. See
        // localGameDate() in norm.js for the full failure this caused.
        const gameDate = commence ? localGameDate(r[1], commence)
          : String(r[0] || '').replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2');
        const gKey = makeGameKey(eventId, r[1], away, home, gameDate, gameNumber);
        const daysToGame = commence
          ? Math.max(0, Math.round((new Date(commence).getTime() - Date.now()) / 864e5))
          : null;
        return ({
          date: String(r[0] || '').replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2'), // MM/DD/YYYY → YYYY-MM-DD
          league: r[1] || '',
          game: `${r[3]} @ ${r[4]}`,
          start_time: r[5] || null, // F: game start time (ISO); distinguishes doubleheader games + drives app display
          market: r[6] || '',
          pick: r[7] || '',
          line: parseFloat(r[8]) || null,
          odds: parseInt(r[9]) || null,
          // CLV baseline captured at lock: opening == last_seen at first write.
          open_line: parseFloat(r[8]) || null,
          open_odds: parseInt(r[9]) || null,
          last_seen_line: parseFloat(r[8]) || null,
          last_seen_odds: parseInt(r[9]) || null,
          last_seen_at: nowIso,
          confidence: parseInt(String(r[11]).replace('%', '')) || null,
          final_units: parseFloat(r[10]) || 0,
          modifier: getPerformanceModifier(r[1], r[6]),
          trigger_name: `trigger4_${sport}`,
          approval_status: r[21] || 'tracking_only',  // Sprint 3 (col V)
          predicted_prob: meta.predicted_prob || null,
          market_prob: meta.market_prob || null,
          // 2026-08-02: meta.market_prob is ALREADY the no-vig consensus
          // probability of the side we took (game-model.js runs removeVig() on
          // both outcomes before choosing). Persisting it here gives CLV a
          // de-vigged baseline at lock, so clv_prob_delta can be computed
          // no-vig-to-no-vig instead of on single-side implied prices that
          // carry 4-5% hold.
          //
          // 2026-08-04: the 0.5 rejection is MONEYLINE-ONLY. game-model.js:584
          // uses 0.5 as a "No ML odds available" sentinel, but on spread and
          // total 0.5000 is the genuine no-vig value of a -110/-110 pick-em —
          // extremely common. Rejecting it everywhere dropped real baselines
          // and silently demoted those tickets to the implied basis. A true
          // +100/+100 moneyline pick-em is still excluded here; that's rare,
          // and it degrades to implied rather than recording a wrong number.
          placed_novig_prob: (meta.market_prob && meta.market_prob > 0 && meta.market_prob < 1
            && !(String(market).toLowerCase() === 'moneyline' && meta.market_prob === 0.5))
            ? meta.market_prob : null,
          edge_driver: meta.edge_driver || 'base_model',
          pick_purpose: meta.pick_purpose || 'tracking',
          // 2026-08-08 — placed_book was NULL on every row, which made the
          // book-latency check in architecture S11.1 impossible to run: if
          // measured CLV is concentrated at one slow book, that is a latency
          // artifact and not a model edge. selectGradedPrice() gives the best
          // price only to `approved` picks, so tracking_only rows genuinely do
          // log the consensus median -- recorded honestly here rather than
          // pretending a book offered it.
          best_odds: meta.best_odds != null ? meta.best_odds : null,
          best_book: meta.best_book || null,
          placed_book: (meta.best_odds != null && parseInt(r[9]) === meta.best_odds)
            ? (meta.best_book || null)
            : 'consensus_median',
          // 2026-08-12 — mark tickets priced at a book we cannot actually bet.
          // usableOnly() deliberately falls back to the full book set when
          // neither Bovada nor BetOnline quotes a market, because dropping the
          // pick would violate the coverage rule. But the resulting price was
          // never obtainable, so counting it in net edge is the same error
          // that made moneyline look +0.133pp when the reachable figure was
          // about -0.38pp. Tagging at write time means analysis can exclude it
          // without re-deriving the book list months later.
          tradeable: (() => {
            const bk = (meta.best_odds != null && parseInt(r[9]) === meta.best_odds)
              ? String(meta.best_book || '').toLowerCase() : 'consensus_median';
            return bk === 'consensus_median' || USABLE_BOOKS.has(bk);
          })(),
          // 2026-08-31 — pre-registration of the candidate staking rule.
          // LABEL ONLY: this does not change which picks are staked or at what
          // size. The rule (plus money AND top-half model-vs-market
          // disagreement) was found by slicing the same 735 rows it was scored
          // on, so acting on it now would be fitting noise. Stamping it here
          // and staking nothing turns every forward pick into an out-of-sample
          // test of a rule written down in advance. null = not evaluable.
          // 2026-09-04 — share of the feature vector that carried real values.
          // Written to prediction_features since forever but never to the
          // ledger, so the measurement layer had no way to tell a pick built on
          // the whole model from one built on a third of it. NFL week 1 is the
          // case that forced it: 21 of 68 features populated, and the three
          // heaviest weights all exactly zero.
          data_completeness: meta.data_completeness != null ? meta.data_completeness : null,
          rule_c_eligible: isRuleCEligible({
            odds: parseInt(r[9]),
            bestOdds: meta.best_odds,
            predictedProb: meta.predicted_prob,
            marketProb: meta.market_prob,
          }),
          // R3.3 2026-08-31 — the model's output on a real probability scale.
          // REPORTING-ONLY: nothing reads this to select or size. It is logged
          // beside the raw value so the two can be watched against outcomes
          // before anything depends on it. null where no fitted map exists for
          // the league, or the inputs were out of range - never a silent
          // fallback to the raw number, which is the fiction being removed.
          calibrated_prob: calibrate(r[1], meta.predicted_prob, meta.market_prob, undefined, market),
          // --- v2 CLV lifecycle identity + lock metadata ---
          pick_id: (() => {
            const pid = makePickId(gKey, market);
            // Same shape the feature rows key on (see below): market + matchup.
            const fk = `${market}|${away}@${home}`;
            if (!pickIdByFeatureKey[fk]) { pickIdByFeatureKey[fk] = pid; gameKeyByFeatureKey[fk] = gKey; }
            return pid;
          })(),
          game_key: gKey,
          event_id: eventId || null,
          game_number: gameNumber,
          away_team: away,
          home_team: home,
          commence_time: commence || null,
          game_date: gameDate || null,
          locked_at: nowIso,
          // Phase C — which of Nick's two betting windows this ticket belongs
          // to, derived from the actual lock time in PT (GitHub jitter of
          // 0-76 min means the cron time is not the lock time). 'evening' =
          // the ~9:30 PM PT window, 'morning' = the ~6 AM PT window, 'other' =
          // anything else, which today is most rows since trigger4 fires
          // around 2 AM PT. This is the segmentation dimension the staking
          // gate will eventually need, and it is what makes the two-window
          // A/B readable at all.
          lock_window: lockWindowOf(nowIso),
          model_version: MODEL_VERSION,
          weights_hash: weightsHashFor(r[1]),
          days_to_game: daysToGame,
          season: seasonOf(r[1], gameDate),
          status: 'open',
          pick_regime: 'v2_clv',
          model_prob: meta.predicted_prob || null,
        });
        });
        const dwResult = await db.insertPerformanceRows(dbRows);
        if (dwResult && dwResult.ok) {
          console.log(`[predictions] Dual-wrote ${dwResult.inserted} ${sport} picks to Supabase`);
        } else {
          console.error(`[predictions] Supabase dual-write returned failure for ${sport}: ${dwResult && dwResult.reason}`);
        }
      } catch (err) {
        console.warn(`[predictions] Supabase dual-write threw for ${sport}:`, err.message);
      }
    }

    // Log feature vectors to Supabase for causal learning loops
    if (db.isEnabled() && picks && picks.length > 0) {
      try {
        const today = new Date();
        const isoDate = today.toISOString().slice(0, 10); // YYYY-MM-DD
        const featureRows = picks
          .filter(p => p._features && Object.keys(p._features).length > 0)
          .map(p => ({
            date: isoDate,
            league: sport,
            home_team: p._homeTeam || '',
            away_team: p._awayTeam || '',
            market: p.betType || '',
            pick: p.team || '',
            features: p._features,
            predicted_prob: p._modelProb || null,
            edge: p._edge || 0,
            final_units: p._units || 0,
            disagreement: p._disagreement || 0,
            variance: p._variance || 0,
            data_completeness: p._dataCompleteness || 0,
            edge_driver: p._edgeDriver || 'base_model',
            pick_purpose: p.pick_purpose || 'tracking',
            top_contributions: p._topContributions || [],
            // 2026-08-31 — the join key. null when the matching ledger row was
            // not written this run (a re-run whose picks already existed), which
            // is honest: an unjoinable feature row should be visibly unjoinable
            // rather than carry a guessed id that silently attributes CLV to the
            // wrong pick.
            // 2026-09-10 — normalise the market before keying.
            //
            // generateTotalPick sets betType to the DIRECTION ('over'/'under',
            // game-model.js:956), but the ledger keys this map on the market
            // ('total'). So every total pick looked up "over|away@home" against
            // a map that only ever holds "total|away@home", missed, and was
            // written with a null pick_id. Moneyline and spread matched by
            // luck: for those two, betType and market are the same word.
            //
            // Net effect: 127 of 127 MLB total picks since 2026-08-31 were
            // unjoinable, so feature->CLV attribution was structurally blind to
            // a third of the slate — and to the market the 8/31 analysis called
            // the worst. The `market` column keeps the direction, which is
            // information worth having; only the join key is normalised.
            pick_id: pickIdByFeatureKey[`${featureMarketKey(p.betType)}|${p._awayTeam || ''}@${p._homeTeam || ''}`] || null,
          }));
        if (featureRows.length > 0) {
          await db.insertPredictionFeatures(featureRows);
          console.log(`[predictions] Logged ${featureRows.length} ${sport} feature vectors to Supabase`);
        }
      } catch (err) {
        console.warn(`[predictions] Feature logging failed for ${sport}:`, err.message);
      }
    }
  }
}

// ── Daily Combos Writer (Sprint 3) ──────────────────────────────

/**
 * Write approved picks to the Daily_Combos sheet.
 * Only picks with approval_status === 'approved' are written here.
 * This sheet feeds the daily email's "Recommended Plays" section.
 *
 * Daily_Combos columns:
 *   A: date, B: league, C: market, D: away, E: home,
 *   F: pick, G: line, H: odds, I: units, J: confidence, K: edge
 */
async function writeApprovedToDailyCombos(picks, sport) {
  if (!picks || picks.length === 0) return;

  const approved = picks.filter(p => p.approval_status === 'approved');
  if (approved.length === 0) {
    console.log(`[predictions] ${sport}: no approved picks for Daily_Combos`);
    return;
  }

  const today = new Date();
  const mm = String(today.getMonth() + 1);
  const dd = String(today.getDate());
  const yyyy = today.getFullYear();
  const dateStr = `${mm}/${dd}/${yyyy}`;

  const rows = approved.map(p => [
    dateStr,
    sport,
    (p.betType || '').toLowerCase(),
    '',                            // away — filled at email time from perf log
    '',                            // home — filled at email time from perf log
    p.team || '',
    p.line || '',
    p._odds || -110,
    p._units || 0,
    `${p.confidence || 0}%`,
    p._edge !== undefined ? `${p._edge.toFixed(1)}%` : '',
  ]);

  try {
    await appendRows(SPREADSHEET_ID, SHEETS.DAILY_COMBOS, rows);
    console.log(`[predictions] ${sport}: wrote ${rows.length} approved picks to Daily_Combos`);
  } catch (err) {
    console.warn(`[predictions] ${sport}: Daily_Combos write failed:`, err.message);
  }
}

// ── CLV Snapshot ─────────────────────────────────────────────────

/**
 * Take a closing line value snapshot.
 * Trigger 3 (part of fetchOddsAndGrade).
 */
async function takeCLVSnapshot() {
  console.log('[predictions] Taking CLV snapshot...');
  const oddsRows = await dataStore.read('gameOdds');
  const ts = new Date().toISOString();
  const snapshotRows = oddsRows.slice(1).map(r => [ts, ...r]);
  if (snapshotRows.length > 0) {
    await appendRows(SPREADSHEET_ID, SHEETS.CLV_SNAPSHOT, snapshotRows);

    // Dual-write CLV snapshot to Supabase
    if (db.isEnabled() && snapshotRows.length > 0) {
      try {
        const dbRows = snapshotRows.map(r => ({
          snapshot_time: r[0] || new Date().toISOString(),
          league: r[2] || '',
          home_team: r[3] || '',
          away_team: r[4] || '',
          commence_time: r[5] || '',
          market: r[6] || '',
          outcome: r[7] || '',
          price: parseFloat(r[8]) || null,
          point: r[9] || '',
          book: r[10] || '',
        }));
        await db.insertCLVSnapshot(dbRows);
        console.log(`[predictions] Dual-wrote ${dbRows.length} CLV snapshots to Supabase`);
      } catch (err) {
        console.warn('[predictions] CLV Supabase dual-write failed:', err.message);
      }
    }
    console.log(`[predictions] CLV snapshot: ${snapshotRows.length} rows`);
  }
}

// ── Post-Game Grading ────────────────────────────────────────

/**
 * Calculate the unit return for a graded bet.
 * @param {'W'|'L'|'P'} result
 * @param {number} units - units wagered
 * @param {number} odds - American odds (e.g. -110, +150)
 * @param {string} market - 'moneyline', 'spread', or 'total'
 */
function calculateUnitReturn(result, units, odds, market) {
  if (result === 'P') return 0;
  if (result === 'L') return -units;
  // Win
  if (market.toLowerCase() === 'moneyline') {
    // Moneyline uses actual odds for payout
    return odds > 0 ? units * (odds / 100) : units * (100 / Math.abs(odds));
  }
  // Spread and total default to standard -110 juice (0.91 return)
  const effectiveOdds = odds || -110;
  return effectiveOdds > 0 ? units * (effectiveOdds / 100) : units * (100 / Math.abs(effectiveOdds));
}

/**
 * Determine bet result (W/L/P) based on market type and scores.
 * @param {string} market - 'moneyline', 'spread', or 'total'
 * @param {string} pick - team name or 'Over'/'Under'
 * @param {number} line - spread or total line
 * @param {string} homeTeam
 * @param {string} awayTeam
 * @param {number} homeScore
 * @param {number} awayScore
 */
function determineBetResult(market, pick, line, homeTeam, awayTeam, homeScore, awayScore) {
  const mkt = market.toLowerCase();

  if (mkt === 'moneyline') {
    const pickTeam = pick.trim();
    if (homeScore === awayScore) return 'P';
    if (awayScore > homeScore && pickTeam === awayTeam) return 'W';
    if (homeScore > awayScore && pickTeam === homeTeam) return 'W';
    return 'L';
  }

  if (mkt === 'spread') {
    const lineNum = parseFloat(line) || 0;
    // Determine which team was picked
    const pickTeam = pick.includes(awayTeam) ? awayTeam : homeTeam;
    let adjustedAway = awayScore;
    let adjustedHome = homeScore;
    if (pickTeam === awayTeam) {
      adjustedAway += lineNum;
    } else {
      adjustedHome += lineNum;
    }
    if (adjustedAway === adjustedHome) return 'P';
    if (pickTeam === awayTeam && adjustedAway > adjustedHome) return 'W';
    if (pickTeam === homeTeam && adjustedHome > adjustedAway) return 'W';
    return 'L';
  }

  if (mkt === 'total') {
    const totalLine = parseFloat(line) || 0;
    const actualTotal = homeScore + awayScore;
    const pickType = pick.toLowerCase();
    if (actualTotal === totalLine) return 'P';
    if (pickType.includes('over') && actualTotal > totalLine) return 'W';
    if (pickType.includes('under') && actualTotal < totalLine) return 'W';
    return 'L';
  }

  return ''; // Unknown market
}

/**
 * Build a lookup map from the Closing_Odds_Snapshot sheet.
 * Each row in the snapshot is [snapshot_ts, ...originalOddsRow], where the
 * original odds row is: [ts, sport, home, away, commence, market, outcome, price, point, bookmaker]
 * We pick the most recent snapshot per (sport|away|home|market|outcome) combo.
 */
function buildClosingOddsMap(snapshotRows) {
  const map = {};
  if (!snapshotRows || snapshotRows.length < 2) return map;
  for (const row of snapshotRows.slice(1)) {
    // row[0] = snapshot_ts (added by takeCLVSnapshot)
    const sport = row[2] || '';
    const home = row[3] || '';
    const away = row[4] || '';
    const mktRaw = row[6] || '';
    const outcome = row[7] || '';
    const price = parseFloat(row[8]);
    const point = row[9] || '';
    if (!isFinite(price)) continue;
    // Normalize market label from Odds API -> internal
    const market = mktRaw === 'h2h' ? 'moneyline'
                 : mktRaw === 'spreads' ? 'spread'
                 : mktRaw === 'totals' ? 'total' : mktRaw;
    const key = `${sport}|${away}|${home}|${market}|${outcome}`;
    // Keep the latest snapshot (closest to game time = closing line)
    const existing = map[key];
    if (!existing || String(row[0]) > String(existing.ts)) {
      map[key] = { ts: row[0], price, point };
    }
  }
  return map;
}

/**
 * Look up the closing line for a graded bet and compute a CLV grade.
 * Grades:
 *   'good' = we beat the close (our price was better than the closing price)
 *   'flat' = within 5 cents
 *   'bad'  = we took worse-than-closing odds
 */
function lookupClosingOdds(closingMap, league, away, home, market, pick, line) {
  if (!closingMap) return null;
  const mkt = String(market || '').toLowerCase();
  let outcome;
  if (mkt === 'moneyline' || mkt === 'spread') {
    // outcome is the team name we picked
    outcome = pick.includes(away) ? away : home;
  } else if (mkt === 'total') {
    // "Over 8.5" -> "Over"
    outcome = String(pick).trim().split(/\s+/)[0];
  } else {
    return null;
  }
  const key = `${league}|${away}|${home}|${mkt}|${outcome}`;
  const close = closingMap[key];
  if (!close) return null;

  // Compute CLV grade by comparing implied probabilities
  // (higher implied probability = worse price for the bettor)
  // We need the original odds for this bet, which the caller has but we don't here.
  // So we just return the closing price/point and let the caller decide; we compute
  // a simple text grade based on price movement sign when possible.
  const closeLine = mkt === 'total' || mkt === 'spread' ? (close.point || '') : '';
  return {
    closeLine,
    closeOdds: close.price,
    grade: '', // populated post-hoc by compareClv when the caller supplies open odds
  };
}

/**
 * Given the open price we took and the closing price, return a CLV grade.
 * Positive = we beat the close (took better-than-closing odds).
 */
function gradeClvNumeric(openOdds, closeOdds) {
  if (!isFinite(openOdds) || !isFinite(closeOdds)) return '';
  const openImp = openOdds > 0 ? 100 / (openOdds + 100) : Math.abs(openOdds) / (Math.abs(openOdds) + 100);
  const closeImp = closeOdds > 0 ? 100 / (closeOdds + 100) : Math.abs(closeOdds) / (Math.abs(closeOdds) + 100);
  // If the closing price has a HIGHER implied probability than the open we took,
  // the market moved toward our side -> we beat the close -> 'good'.
  const delta = closeImp - openImp;
  if (delta > 0.01) return 'good';
  if (delta < -0.01) return 'bad';
  return 'flat';
}

/**
 * Grade ungraded bets in the Performance Log using Yesterday_Results.
 * Matches ANY ungraded bet (not just yesterday's) against available results
 * by league + away team + home team. This handles backfills and missed days.
 * Trigger 12: 11:00 PM ET daily (post-game).
 *
 * Performance Log columns (0-indexed):
 *   0: date, 1: league, 2: market, 3: awayTeam, 4: homeTeam,
 *   7: pick, 8: line, 9: odds, 10: units, 16: result (W/L/P), 17: unit_return,
 *   19: Notes, 20: actual_result, 21: approval_status, 22: approval_reason
 */
async function gradePerformanceLog() {
  console.log('[predictions] Grading performance log from yesterday results...');

  // Read yesterday's results + closing-odds snapshot in parallel
  const [resultsRows, closingSnapRows] = await Promise.all([
    dataStore.read('yesterdayResults'),
    getValues(SPREADSHEET_ID, SHEETS.CLV_SNAPSHOT).catch(() => []),
  ]);
  const closingMap = buildClosingOddsMap(closingSnapRows);
  console.log(`[predictions] CLV snapshot keys loaded: ${Object.keys(closingMap).length}`);
  if (!resultsRows || resultsRows.length < 2) {
    console.log('[predictions] No yesterday results to grade against');
    return { graded: 0 };
  }

  // Build results lookup: key = "LEAGUE|away|home" (primary)
  // For doubleheaders, also keyed by "LEAGUE|away|home|gameDate|gameNum"
  const resultsMap = {};
  // Track team matchups to detect doubleheaders in results
  const resultMatchups = {}; // "LEAGUE|away|home|date" -> [rows]
  for (const row of resultsRows.slice(1)) {
    const league = row[0] || '';
    const gameDate = (row[1] || '').split('T')[0] || '';
    const away = row[2] || '';
    const home = row[3] || '';
    const status = row[6] || 'Final';
    const result = {
      awayScore: parseFloat(row[4]) || 0,
      homeScore: parseFloat(row[5]) || 0,
      status,
      commence: row[1] || '',
    };

    // Primary key (works for single games)
    const key = `${league}|${away}|${home}`;
    // Doubleheader key
    const dhGroupKey = `${key}|${gameDate}`;
    if (!resultMatchups[dhGroupKey]) resultMatchups[dhGroupKey] = [];
    resultMatchups[dhGroupKey].push({ row, result, commence: row[1] || '' });

    // For non-doubleheaders, the primary key works fine
    // For doubleheaders, we'll also set commence-specific keys below
    if (!resultsMap[key]) resultsMap[key] = result;
  }
  // Add commence-specific keys for doubleheader results
  for (const [dhKey, entries] of Object.entries(resultMatchups)) {
    if (entries.length > 1) {
      // Doubleheader — sort by commence time, assign Game 1/2 keys
      entries.sort((a, b) => (a.commence || '').localeCompare(b.commence || ''));
      entries.forEach((e, i) => {
        const parts = dhKey.split('|');
        const commenceKey = `${parts[0]}|${parts[1]}|${parts[2]}|${e.commence}`;
        resultsMap[commenceKey] = e.result;
      });
      console.log(`[predictions] Doubleheader in results: ${dhKey} — ${entries.length} games`);
    }
  }
  console.log(`[predictions] Loaded ${Object.keys(resultsMap).length} game results`);

  // Read Performance Log
  const perfRows = await dataStore.read('performanceRows');
  if (!perfRows || perfRows.length < 2) {
    console.log('[predictions] Performance Log is empty');
    return { graded: 0 };
  }

  let graded = 0;
  const gradedForDb = [];
  const maxRows = Math.min(500, perfRows.length);

  for (let i = 1; i < maxRows; i++) {
    const row = perfRows[i];
    if (!row || row.length < 11) continue;

    // Skip if already graded (column Q / index 16)
    const existingResult = (row[16] || '').toString().trim();
    if (existingResult === 'W' || existingResult === 'L' || existingResult === 'P') continue;

    const league = row[1] || '';
    const market = row[2] || '';
    const awayTeam = row[3] || '';
    const homeTeam = row[4] || '';
    const pick = row[7] || '';
    const line = row[8];
    const odds = parseFloat(row[9]) || -110;
    // Stake: accept legitimate zeros, skip garbage/NaN. Do NOT fall back to 1 —
    // that turned a stake-0 bug into phantom -1.00 losses in historical data.
    const unitsRaw = parseFloat(row[10]);
    const units = Number.isFinite(unitsRaw) ? unitsRaw : 0;

    if (!league || !awayTeam || !homeTeam || !pick) continue;

    // Find matching result — try commence-specific key first (doubleheader-safe)
    const commence = (row[5] || '').toString().trim();
    const commenceKey = `${league}|${awayTeam}|${homeTeam}|${commence}`;
    const simpleKey = `${league}|${awayTeam}|${homeTeam}`;
    const result = resultsMap[commenceKey] || resultsMap[simpleKey];
    if (!result) continue;
    // Skip grading if game was canceled/postponed
    if (result.status && result.status !== 'Final') {
      console.log(`[predictions] Skipping ${awayTeam} @ ${homeTeam} (${league}) — status: ${result.status}`);
      continue;
    }

    // Grade the bet
    const betResult = determineBetResult(market, pick, line, homeTeam, awayTeam, result.homeScore, result.awayScore);
    if (!betResult) continue;

    const unitReturn = calculateUnitReturn(betResult, units, odds, market);

    // CLV lookup: match this bet to the closing-odds snapshot.
    // Key format mirrors the snapshot row layout from takeCLVSnapshot.
    const clvInfo = lookupClosingOdds(closingMap, league, awayTeam, homeTeam, market, pick, line);

    // Write result + unit return back to the row
    // Column Q = index 16, Column R = index 17
    // Columns AE = 30 (close_line), AF = 31 (close_odds), AG = 32 (clv_grade)
    // Column 28 = Pulled Date, 29 = (blank). CLV triplet lives at 30/31/32.
    while (perfRows[i].length < 33) perfRows[i].push('');
    perfRows[i][16] = betResult;
    perfRows[i][17] = parseFloat(unitReturn.toFixed(2));
    if (clvInfo) {
      perfRows[i][30] = clvInfo.closeLine;
      perfRows[i][31] = clvInfo.closeOdds;
      perfRows[i][32] = gradeClvNumeric(odds, clvInfo.closeOdds);
    }

    graded++;
    // Collect for Supabase sync
    const rowDate = String(row[0] || '').trim();
    const dbDate = rowDate.replace(/(\d+)\/(\d+)\/(\d+)/, '$3-$1-$2'); // MM/DD/YYYY → YYYY-MM-DD
    gradedForDb.push({
      date: dbDate,
      league,
      game: `${awayTeam} @ ${homeTeam}`,
      market,
      pick,
      result: betResult,
      // 2026-07-07: unit_return was computed above and written to the Sheet
      // (col R) but never included here, so Supabase's performance_log.result
      // got graded while unit_return stayed permanently null for every row —
      // any Supabase-based ROI calc (e.g. the weekly threshold tuner) would
      // silently compute 0% ROI forever regardless of real performance.
      unit_return: parseFloat(unitReturn.toFixed(2)),
    });
    console.log(`[predictions] Row ${i + 1}: ${betResult} — ${awayTeam} @ ${homeTeam} (${market}) — ${unitReturn.toFixed(2)} units`);
  }

  if (graded > 0) {
    // Write back the full Performance Log with grades applied
    await setValues(SPREADSHEET_ID, SHEETS.PERFORMANCE, 'A1', perfRows);
    console.log(`[predictions] Grading complete: ${graded} bets graded`);

    // Sync graded results to Supabase so the optimizer has real data
    if (db.isEnabled() && gradedForDb.length > 0) {
      try {
        await db.updatePerformanceResults(gradedForDb);
      } catch (err) {
        console.warn('[predictions] Supabase grade sync failed:', err.message);
      }
    }
  } else {
    console.log('[predictions] No bets matched yesterday\'s results');
  }

  return { graded };
}

module.exports = {
  generateMLBPredictions,
  generateNBAPredictions,
  generateNHLPredictions,
  generateNFLPredictions,
  takeCLVSnapshot,
  gradePerformanceLog,
  writeApprovedToDailyCombos,
  // exported for tests / offline tools
  featureMarketKey,
  buildClosingOddsMap,
  lookupClosingOdds,
  gradeClvNumeric,
  calculateUnitReturn,
  determineBetResult,
};
