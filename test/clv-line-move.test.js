'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { closeProbAtTicketLine } = require('../src/clv');

test('spread: holding the better number raises our close probability', () => {
  // Magic -7.5 locked, close -9 at 50% -> our -7.5 is worth more than 50%
  const p = closeProbAtTicketLine({ league: 'NBA', market: 'spread', pick: 'Orlando Magic', ticketLine: -7.5, closeLine: -9, closeProb: 0.5 });
  assert.ok(p > 0.53 && p < 0.57, String(p));
  // Pistons +5.5 locked, close +4.5 -> also better
  assert.ok(closeProbAtTicketLine({ league: 'NBA', market: 'spread', pick: 'Detroit Pistons', ticketLine: 5.5, closeLine: 4.5, closeProb: 0.5 }) > 0.5);
  // line moved against us
  assert.ok(closeProbAtTicketLine({ league: 'NBA', market: 'spread', pick: 'X', ticketLine: -3, closeLine: -1.5, closeProb: 0.5 }) < 0.5);
});

test('total: over wants lower number, under wants higher', () => {
  assert.ok(closeProbAtTicketLine({ league: 'NBA', market: 'total', pick: 'Over 220.5', ticketLine: 220.5, closeLine: 223.5, closeProb: 0.5 }) > 0.5);
  assert.ok(closeProbAtTicketLine({ league: 'NBA', market: 'total', pick: 'Under 220.5', ticketLine: 220.5, closeLine: 223.5, closeProb: 0.5 }) < 0.5);
});

test('no move, moneyline or unknown league: unchanged', () => {
  assert.strictEqual(closeProbAtTicketLine({ league: 'NBA', market: 'spread', pick: 'X', ticketLine: -3, closeLine: -3, closeProb: 0.52 }), 0.52);
  assert.strictEqual(closeProbAtTicketLine({ league: 'NBA', market: 'moneyline', pick: 'X', ticketLine: null, closeLine: null, closeProb: 0.52 }), 0.52);
  assert.strictEqual(closeProbAtTicketLine({ league: 'EPL', market: 'spread', pick: 'X', ticketLine: -0.5, closeLine: -1, closeProb: 0.52 }), 0.52);
});
