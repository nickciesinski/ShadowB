'use strict';
// The nightly app check's result rides in the picks email (one email a night).
const test = require('node:test');
const assert = require('node:assert');
const { buildHtml, appCheckHtml } = require('../scripts/evening-digest');

test('no app-check arg: picks email unchanged (no box)', () => {
  assert.ok(!buildHtml('2026-12-26', []).includes('App check'));
});

test('app check that did not run says so', () => {
  assert.match(appCheckHtml(null), /didn't run/);
  assert.match(buildHtml('2026-12-26', [], null), /App check didn't run/);
});

test('all good shows one green line with timings', () => {
  const h = appCheckHtml({ problems: [], info: ['Data feed: 300 ms'] });
  assert.match(h, /all good/);
  assert.match(h, /Data feed: 300 ms/);
});

test('problems are listed and escaped', () => {
  const h = appCheckHtml({ problems: ['NBA A @ B is missing: total.', '<script>'], info: [] });
  assert.match(h, /found 2 problems/);
  assert.match(h, /missing: total/);
  assert.ok(!h.includes('<script>'));
});
