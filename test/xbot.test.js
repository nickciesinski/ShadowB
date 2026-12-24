'use strict';
const test = require('node:test');
const assert = require('node:assert');
const select = require('../src/xbot/select');
const fmt = require('../src/xbot/format');
const voice = require('../src/xbot/voice');
const { authHeader } = require('../src/xbot/x-client');

const base = { pick_purpose: 'bet', approval_status: 'approved', locked_at: '2026-12-24T03:11:00Z', tradeable: true };

test('flat units: W at -110 pays 0.909, W at +150 pays 1.5, L is -1, P is 0', () => {
  assert.ok(Math.abs(select.flatUnits('W', -110) - 0.9091) < 1e-3);
  assert.strictEqual(select.flatUnits('W', 150), 1.5);
  assert.strictEqual(select.flatUnits('L', -200), -1);
  assert.strictEqual(select.flatUnits('P', -110), 0);
});

test('weekly rules keep profitable segments with enough picks, and fall back when none', () => {
  const segs = [
    { key: 'NFL|spread|10', n: 60, roi: 0.05, beatClose: 0.5 },
    { key: 'NHL|total|8-9', n: 80, roi: 0.02, beatClose: 0.55 },
    { key: 'NBA|spread|8-9', n: 10, roi: 0.4, beatClose: 0.6 },   // too few picks
    { key: 'NBA|spread|10', n: 300, roi: -0.12, beatClose: 0.43 }, // losing
  ];
  const r = select.buildWeeklyRules({ segments: segs });
  assert.deepStrictEqual(r.keep.sort(), ['NFL|spread|10', 'NHL|total|8-9']);
  assert.strictEqual(r.fallback, false);
  const bad = select.buildWeeklyRules({ segments: [{ key: 'A|b|10', n: 50, roi: -0.1, beatClose: 0.4 }] });
  assert.strictEqual(bad.fallback, true);
});

test('card skips heavy chalk, non-tradeable picks, other segments, and repeats a game at most once', () => {
  const rules = select.buildWeeklyRules({ segments: [{ key: 'NFL|spread|10', n: 60, roi: 0.05, beatClose: 0.5 }, { key: 'NFL|moneyline|10', n: 60, roi: 0.04, beatClose: 0.5 }], opts: { minSegmentsBeforeFallback: 1 } });
  const slate = [
    { ...base, pick_id: '1', league: 'NFL', market: 'spread', confidence: 10, odds: -110, game: 'A @ B', final_units: 0.1 },
    { ...base, pick_id: '2', league: 'NFL', market: 'moneyline', confidence: 10, odds: -110, game: 'A @ B', final_units: 0.2 },
    { ...base, pick_id: '3', league: 'NFL', market: 'moneyline', confidence: 10, odds: -340, game: 'C @ D', final_units: 0.3 },
    { ...base, pick_id: '4', league: 'NFL', market: 'spread', confidence: 10, odds: -110, game: 'E @ F', tradeable: false },
    { ...base, pick_id: '5', league: 'NBA', market: 'spread', confidence: 10, odds: -110, game: 'G @ H' },
  ];
  const card = select.pickCard(slate, rules);
  assert.deepStrictEqual(card.map((r) => r.pick_id), ['1']);
});

test('pick lines read like a person wrote them', () => {
  assert.strictEqual(fmt.pickLine({ league: 'NBA', market: 'spread', pick: 'Los Angeles Lakers', line: -7.5, odds: -105 }), 'NBA Lakers -7.5 (-105)');
  assert.strictEqual(fmt.pickLine({ league: 'NFL', market: 'total', pick: 'Under 35.5', line: 35.5, odds: -110, away_team: 'Houston Texans', home_team: 'Philadelphia Eagles' }), 'NFL Texans/Eagles Under 35.5 (-110)');
  assert.strictEqual(fmt.pickLine({ league: 'NHL', market: 'moneyline', pick: 'Toronto Maple Leafs', odds: 120 }), 'NHL Maple Leafs ML (+120)');
  assert.strictEqual(fmt.pickLine({ league: 'NBA', market: 'spread', pick: 'Portland Trail Blazers', line: 0, odds: -110 }), 'NBA Trail Blazers PK (-110)');
});

test('voice guard rejects made-up numbers, banned words and sportsbook names', () => {
  const facts = 'record 12-9, +1.4u';
  assert.ok(voice.okLine('12-9 and still annoying people.', facts, 120));
  assert.ok(!voice.okLine('Went 14-2 this week.', facts, 120));
  assert.ok(!voice.okLine('Lock of the century.', facts, 120));
  assert.ok(!voice.okLine('Get it at DraftKings.', facts, 120));
});

test('reply drafts skip money trouble and "are you a bot" without calling Claude', async () => {
  const a = await voice.replyDraft({ comment: 'lost my rent on this', author: 'x', ourPost: '', recordText: '' });
  assert.strictEqual(a.skip, true);
  const b = await voice.replyDraft({ comment: 'is this a bot?', author: 'x', ourPost: '', recordText: '' });
  assert.strictEqual(b.skip, true);
});

test('OAuth header is well formed', () => {
  const h = authHeader('POST', 'https://api.x.com/2/tweets', {}, { key: 'k', secret: 's', token: 't', tokenSecret: 'ts' });
  assert.match(h, /^OAuth oauth_consumer_key="k", oauth_nonce="[0-9a-f]+", oauth_signature="[^"]+", oauth_signature_method="HMAC-SHA1"/);
});
