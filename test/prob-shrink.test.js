'use strict';
// 2026-11-16 — sizing uses the edge pulled toward the market.
// 2026-12-20 — NBA/NHL pulled 85% of the way (their claimed edge was not real); NFL/MLB stay at half.
const test = require('node:test');
const assert = require('node:assert');
const { sizingEdge, shrinkShare, calcUnits } = require('../src/market-pricing');

test('shipped config: NBA/NHL keep 15% of the edge for sizing, NFL/MLB keep half', () => {
  for (const lg of ['NHL', 'NBA']) assert.strictEqual(shrinkShare(lg), 0.85);
  for (const lg of ['NFL', 'MLB']) assert.strictEqual(shrinkShare(lg), 0.5);
  assert.ok(Math.abs(sizingEdge(20, 'NHL') - 3) < 1e-9);
  assert.strictEqual(sizingEdge(8, 'NFL'), 4);
  assert.strictEqual(sizingEdge(-3, 'NBA'), 0);
});

test('a smaller sizing edge means a smaller stake, never below the floor', () => {
  const full = calcUnits(8, 0.2, 0.9, 1, 1);
  const half = calcUnits(sizingEdge(8, 'NHL'), 0.2, 0.9, 1, 1);
  assert.ok(half < full);
  assert.ok(calcUnits(sizingEdge(0.1, 'NHL'), 0.2, 0.9, 1, 1) >= 0.01);
});
