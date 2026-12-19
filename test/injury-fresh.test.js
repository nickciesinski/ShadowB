'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { computeFreshInjury, findPlayer, normalizeName, setInjuryScores, resetInjuryCache } = require('../src/injury-impact');
const { extractFeatures } = require('../src/game-features');

const lookup = {
  'NHL|kirill kaprizov': { team: 'MIN', league: 'NHL', rated: true, score: 98, tier: 'S' },
  'NBA|trey murphy': { team: 'NO', league: 'NBA', rated: true, score: 69, tier: 'A' },
  'NFL|josh allen': { team: 'BUF', league: 'NFL', rated: true, score: 95, tier: 'S' },
};

test('suffixes are dropped and last-name guesses never cross teams', () => {
  assert.strictEqual(normalizeName('Jimmy Butler III'), 'jimmy butler');
  assert.strictEqual(normalizeName('Jaime Jaquez Jr.'), 'jaime jaquez');
  assert.strictEqual(findPlayer(lookup, 'NBA', 'Jimmy Butler III', 'GS'), null);
  assert.strictEqual(findPlayer(lookup, 'NFL', 'Kaytron Allen', 'MIA'), null);
  assert.strictEqual(findPlayer(lookup, 'NFL', 'J. Allen', 'BUF').score, 95);
  assert.strictEqual(findPlayer(lookup, 'NFL', 'J. Allen'), null, 'no team, no guess');
});

test('fresh score: new IR star counts fully, a month-long absence barely', () => {
  const rows = [];
  // Kaprizov: injured reserve, first listed today
  rows.push({ date: '2026-12-19', league: 'NHL', team: 'MIN', player: 'Kirill Kaprizov', status: 'INJURED RESERVE' });
  // Unrated COL player out 30 straight days
  for (let i = 0; i <= 30; i++) {
    const d = new Date(Date.parse('2026-12-19T00:00:00Z') - i * 864e5).toISOString().slice(0, 10);
    rows.push({ date: d, league: 'NHL', team: 'COL', player: 'Some Depth Guy', status: 'OUT' });
  }
  const s = computeFreshInjury(rows, lookup);
  assert.strictEqual(s['NHL|MIN'], 0.5);
  assert.ok(s['NHL|COL'] < 0.01, String(s['NHL|COL']));
});

test('fresh diff reaches the feature vector (away minus home)', () => {
  setInjuryScores({}, {}, { 'NHL|MIN': 0.5 });
  const f = extractFeatures({ pct: '0.5' }, { pct: '0.5' }, null, 'NHL', { homeTeam: 'Colorado Avalanche', awayTeam: 'Minnesota Wild' });
  assert.strictEqual(f.injury_fresh_diff, 0.5);
  resetInjuryCache();
});
