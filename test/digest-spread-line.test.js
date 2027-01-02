'use strict';
// Spread picks in the picks email show the number, not just the team.
const test = require('node:test');
const assert = require('node:assert');
const { buildHtml } = require('../scripts/evening-digest');

const show = (market, pick, line) =>
  buildHtml('2027-01-02', [{ league: 'NBA', game: 'A @ B', market, pick, line, odds: -110 }])
    .match(/<strong>([^<]*)<\/strong><\/td>/)[1];

test('spread shows a signed line', () => {
  assert.equal(show('spread', 'Denver Nuggets', '-4.5'), 'Denver Nuggets -4.5');
  assert.equal(show('spread', 'Orlando Magic', '7.5'), 'Orlando Magic +7.5');
  assert.equal(show('spread', 'Orlando Magic', '0'), 'Orlando Magic PK');
});

test('number is never added twice, and a team name ending in digits still gets one', () => {
  assert.equal(show('spread', 'Everton +0.5', '0.5'), 'Everton +0.5');
  assert.equal(show('spread', 'Philadelphia 76ers', '-10.5'), 'Philadelphia 76ers -10.5');
});

test('moneyline, total and missing line are unchanged', () => {
  assert.equal(show('moneyline', 'Denver Nuggets', null), 'Denver Nuggets');
  assert.equal(show('total', 'Over 225.5', '225.5'), 'Over 225.5');
  assert.equal(show('spread', 'Denver Nuggets', null), 'Denver Nuggets');
});

test('soccer totals stored as a bare Over/Under get their number', () => {
  assert.equal(show('total', 'Over', '2.5'), 'Over 2.5');
});
