'use strict';
/**
 * src/xbot/format.js — the fixed parts of every post (pick lines, records,
 * footer). The voice (src/xbot/voice.js) only writes the one or two lines of
 * attitude around them; it never touches a team, line or price.
 */

// 2026-12-27: Nick asked to drop the "21+ | Gambling problem?" line from posts.
const FOOTER = '';

// Team nicknames that are two words. Everything else uses the last word.
const TWO_WORD = ['Red Sox', 'White Sox', 'Blue Jays', 'Trail Blazers', 'Maple Leafs', 'Blue Jackets',
  'Golden Knights', 'Red Wings', 'Football Team'];
const LEAGUE_TAG = { NBA: 'NBA', NFL: 'NFL', NHL: 'NHL', MLB: 'MLB', NCAAF: 'CFB', NCAAB: 'CBB' };

function nickname(team) {
  const t = String(team || '').trim();
  for (const two of TWO_WORD) if (t.endsWith(two)) return two;
  const parts = t.split(/\s+/);
  return parts[parts.length - 1] || t;
}

function fmtOdds(o) {
  const n = Number(o);
  if (!Number.isFinite(n)) return '';
  return n > 0 ? `+${n}` : `${n}`;
}

function fmtLine(l) {
  const n = Number(l);
  if (!Number.isFinite(n)) return '';
  if (n === 0) return 'PK';
  return n > 0 ? `+${n}` : `${n}`;
}

function teamsOf(r) {
  if (r.away_team && r.home_team) return [r.away_team, r.home_team];
  const m = String(r.game || '').split(' @ ');
  return m.length === 2 ? m : [r.game || '', ''];
}

/** "NBA Lakers -7.5 (-105)" / "NFL Texans/Eagles Under 35.5 (-110)" / "NHL Kings ML (+120)" */
function pickLine(r) {
  const tag = LEAGUE_TAG[r.league] || r.league;
  const odds = fmtOdds(r.odds);
  if (r.market === 'total') {
    const [a, h] = teamsOf(r);
    const side = /under/i.test(r.pick || r.selection || '') ? 'Under' : 'Over';
    return `${tag} ${nickname(a)}/${nickname(h)} ${side} ${r.line} (${odds})`;
  }
  if (r.market === 'spread') return `${tag} ${nickname(r.pick)} ${fmtLine(r.line)} (${odds})`;
  return `${tag} ${nickname(r.pick)} ML (${odds})`;
}

function resultMark(r) {
  return r.result === 'W' ? 'W' : r.result === 'L' ? 'L' : r.result === 'P' ? 'Push' : 'pending';
}

function fmtUnits(u) {
  const n = Math.round(Number(u) * 100) / 100;
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}u`;
}

function fmtRecord(rec) {
  return `${rec.w}-${rec.l}${rec.p ? `-${rec.p}` : ''}, ${fmtUnits(rec.units)}`;
}

/**
 * X counts most characters as 1 and emoji / CJK as 2; URLs are 23.
 * This is a conservative approximation of the "weighted length".
 */
function weightedLength(text) {
  let n = 0;
  for (const ch of Array.from(String(text))) {
    const cp = ch.codePointAt(0);
    n += (cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f)
      || (cp >= 0x2032 && cp <= 0x2037)) ? 1 : 2;
  }
  return n;
}

function fits(text, limit = 280) { return weightedLength(text) <= limit; }

function buildCardText({ intro, lines, outro }) {
  return [intro, '', ...lines, '', outro, FOOTER].filter((x) => x !== undefined && x !== null)
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Pick-of-the-day post: 30-day record, the pick, then the body (fact + attitude). */
function buildPickOfDayText({ recordLine, line, body }) {
  return [recordLine, '', line, '', body]
    .filter((x) => x !== undefined && x !== null && x !== false)
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** "x-y over past 30" — wins and losses only; pushes and pending don't count. */
// Nick, 2026-12-31: "1-1 over last 30, -.67units", one unit per pick (flat), same as the sheet.
function unitsText(u) {
  const n = Math.round(Number(u || 0) * 100) / 100;
  if (n === 0) return '0units';
  const abs = Math.abs(n).toFixed(2).replace(/^0(?=\.)/, '');
  return `${n > 0 ? '+' : '-'}${abs}units`;
}
function thirtyDayLine(rec) { return `${rec.w}-${rec.l} over last 30, ${unitsText(rec.units)}`; }
// Nick, 2026-12-31: the tweet calls it the play of the day.
function playLine(line) { return `Play of the day: ${line}`; }

function buildRecapText({ intro, graded, rec, since }) {
  const lines = graded.map((r) => `${resultMark(r)}: ${pickLine(r)}`);
  return [intro, '', ...lines, '', `Posted-picks record: ${fmtRecord(rec)} since ${since}`]
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { FOOTER, nickname, fmtOdds, fmtLine, pickLine, resultMark, fmtUnits, fmtRecord,
  weightedLength, fits, buildCardText, buildPickOfDayText, thirtyDayLine, unitsText, playLine, buildRecapText };
