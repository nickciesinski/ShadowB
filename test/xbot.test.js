'use strict';
const test = require('node:test');
const assert = require('node:assert');
const select = require('../src/xbot/select');
const fmt = require('../src/xbot/format');
const voice = require('../src/xbot/voice');
const xc = require('../src/xbot/x-client');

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

test('X token: reuses a fresh access token, refreshes a stale one and saves the new refresh token first', async () => {
  process.env.X_CLIENT_ID = 'cid'; process.env.X_CLIENT_SECRET = 'csec';
  const now = Date.parse('2026-12-26T12:00:00Z');
  let state = { x_access_token: 'A1', x_access_expires: '2026-12-26T13:00:00Z', x_refresh_token: 'R1' };
  const saves = [];
  xc.configure({ load: async () => ({ ...state }), save: async (o) => { saves.push(o); state = { ...state, ...o }; } });
  assert.strictEqual(await xc.accessToken({ now, fetchImpl: () => { throw new Error('should not refresh'); } }), 'A1');
  state.x_access_expires = '2026-12-26T12:02:00Z'; // under 5 minutes left
  let sent;
  const fakeFetch = async (url, opts) => { sent = { url, opts }; return { ok: true, status: 200, json: async () => ({ access_token: 'A2', refresh_token: 'R2', expires_in: 7200 }) }; };
  assert.strictEqual(await xc.accessToken({ now, fetchImpl: fakeFetch }), 'A2');
  assert.strictEqual(state.x_refresh_token, 'R2');
  assert.match(sent.opts.body, /grant_type=refresh_token/);
  assert.strictEqual(sent.opts.headers.Authorization, `Basic ${Buffer.from('cid:csec').toString('base64')}`);
  assert.strictEqual(saves.length, 1);
});

test('pick of the day follows league priority, then kept kinds, then stake, and skips started games', () => {
  const now = Date.parse('2026-12-27T20:00:00Z');
  const rules = { keep: ['NBA|total|8-9'], opts: {} };
  const slate = [
    { ...base, pick_id: 'n1', league: 'NHL', market: 'total', confidence: 8, odds: -110, final_units: 0.5, commence_time: '2026-12-28T01:00:00Z' },
    { ...base, pick_id: 'b1', league: 'NBA', market: 'spread', confidence: 10, odds: -110, final_units: 0.3, commence_time: '2026-12-28T01:00:00Z' },
    { ...base, pick_id: 'b2', league: 'NBA', market: 'total', confidence: 8, odds: -110, final_units: 0.1, commence_time: '2026-12-28T01:00:00Z' },
    { ...base, pick_id: 'f1', league: 'NFL', market: 'spread', confidence: 10, odds: -110, final_units: 0.2, commence_time: '2026-12-27T18:00:00Z' }, // started
    { ...base, pick_id: 'f2', league: 'NFL', market: 'moneyline', confidence: 10, odds: -400, final_units: 0.9, commence_time: '2026-12-28T01:00:00Z' }, // heavy chalk
  ];
  assert.strictEqual(select.pickOfDay(slate, rules, now).pick_id, 'b2');
  slate.push({ ...base, pick_id: 'f3', league: 'NFL', market: 'total', confidence: 7, odds: 105, final_units: 0.05, commence_time: '2026-12-28T01:00:00Z' });
  assert.strictEqual(select.pickOfDay(slate, rules, now).pick_id, 'f3');
  assert.strictEqual(select.pickOfDay([], rules, now), null);
});

test('drafted fact is checked before it goes out', () => {
  assert.ok(voice.checkDraft({ fact: 'The Raiders are 6-1 at home this season.', line: 'The model and I agree for once.' }).ok);
  assert.ok(!voice.checkDraft({ fact: 'See https://example.com', line: 'x' }).ok);
  assert.ok(!voice.checkDraft({ fact: 'Lock of the week.', line: 'x' }).ok);
  assert.ok(!voice.checkDraft({ fact: '', line: 'x' }).ok);
  assert.ok(!voice.checkDraft({ fact: 'Fine fact.', line: 'tag @someone' }).ok);
});

test('pick of the day text starts with the 30-day record', () => {
  const rec = select.record([{ result: 'W', odds: -110 }, { result: 'L', odds: -110 }, { result: 'P', odds: -110 }, { result: 'W', odds: 120 }, { result: null }]);
  assert.strictEqual(fmt.thirtyDayLine(rec), '2-1 over last 30, +1.11units');
  const t = fmt.buildPickOfDayText({ recordLine: '2-1 over past 30', line: 'NFL Raiders ML (-157)', body: 'Fact. Line.' });
  assert.strictEqual(t, '2-1 over past 30\n\nNFL Raiders ML (-157)\n\nFact. Line.');
});

test('composed body falls back to the fact when Claude is off', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const r = await voice.composeBody({ fact: 'The Raiders are 6-1 at home.', line: 'Fine.', pickLine: 'NFL Raiders ML (-157)', record: '2-1 over past 30', date: '2026-12-28' });
  assert.strictEqual(r.source, 'template');
  assert.strictEqual(r.body, 'The Raiders are 6-1 at home.\n\nFine.');
});

test('Claude usage is priced per call', () => {
  voice.takeUsage();
  voice.logUsage({ model: 'claude-opus-5-6', usage: { input_tokens: 1000, output_tokens: 500 } });
  const u = voice.takeUsage();
  assert.strictEqual(u.length, 1);
  assert.strictEqual(u[0].usd, 0.014); // 1000*$4/M + 500*$20/M
  assert.strictEqual(voice.takeUsage().length, 0);
});

test('30-day line shows flat 1-unit results', () => {
  // Dec 28 Lions W (0.33u at -115, graded +0.29) and Dec 29 Thunder L (0.2u).
  const rec = select.record([{ result: 'W', odds: -115, final_units: 0.33, unit_return: 0.29 }, { result: 'L', odds: -105, final_units: 0.2, unit_return: null }, { result: null, final_units: 0.09 }]);
  assert.strictEqual(rec.modelUnits, 0.09);
  assert.strictEqual(fmt.thirtyDayLine(rec), '1-1 over last 30, -.13units');
  assert.strictEqual(fmt.unitsText(-0.67), '-.67units');
  assert.strictEqual(fmt.unitsText(1.5), '+1.50units');
  assert.strictEqual(fmt.playLine('NHL Oilers ML (-120)'), 'Play of the day: NHL Oilers ML (-120)');
});

test('last result line and ending question', () => {
  const row = { league: 'NHL', market: 'moneyline', pick: 'San Jose Sharks', home_team: 'San Jose Sharks', away_team: 'Vegas Golden Knights', odds: 110, result: 'L', game_date: '2027-01-01' };
  assert.strictEqual(fmt.lastResultLine(row, '2027-01-02'), 'Last night: Sharks ML \u274C');
  assert.strictEqual(fmt.lastResultLine({ ...row, result: 'W', game_date: '2026-12-30' }, '2027-01-02'), 'Last play: Sharks ML \u2705');
  assert.strictEqual(fmt.lastResultLine({ ...row, result: null }, '2027-01-02'), null);
  assert.strictEqual(fmt.withQuestion('Fine. Tail or fade?', '2027-01-02'), 'Fine. Tail or fade?');
  assert.ok(/\?$/.test(fmt.withQuestion('Fine.', '2027-01-02')));
  const t = fmt.buildPickOfDayText({ recordLine: '2-2 over last 30, -.30units', lastLine: 'Last night: Sharks ML \u274C', line: 'Play of the day: NFL Bengals -11 (-114)', body: 'Fact. Tail or fade?' });
  assert.strictEqual(t, '2-2 over last 30, -.30units\nLast night: Sharks ML \u274C\n\nPlay of the day: NFL Bengals -11 (-114)\n\nFact. Tail or fade?');
});
