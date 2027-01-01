#!/usr/bin/env node
'use strict';
/**
 * x-bot.js — posts Shadow Bets picks and results to Nick's X account.
 *
 *   --mode=card     tonight's picks for tomorrow's slate (run ~10 PM PT,
 *                   after Nick's 9-9:30 PM betting window)
 *   --mode=recap    grades last night's card, replies under it (run ~8 AM PT)
 *   --mode=rules    rebuilds the week's pick rules (run Mondays)
 *   --mode=replies  drafts snarky replies to people who replied to the bot and
 *                   emails them to Nick with tap-to-post links. Never posts.
 *   --mode=learn-voice  saves Nick's own recent posts so the voice matches his.
 *
 * SAFE BY DEFAULT. Nothing is posted, saved or emailed unless X_BOT_LIVE=1 is
 * set AND --dry-run is absent. Dry runs print exactly what would happen.
 *
 *   node scripts/x-bot.js --mode=card --dry-run [--date=YYYY-MM-DD] [--fixture=file.json]
 *
 * Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY (voice),
 *      X_CLIENT_ID, X_CLIENT_SECRET (Nick connects once at /api/x/connect),
 *      GMAIL_USER, GMAIL_APP_PASSWORD, EMAIL_RECIPIENTS (reply drafts), X_BOT_LIVE.
 */
try { require('dotenv').config(); } catch (_) { /* CI provides env */ }

const fs = require('fs');
const select = require('../src/xbot/select');
const fmt = require('../src/xbot/format');
const voice = require('../src/xbot/voice');
const x = require('../src/xbot/x-client');

const TZ = 'America/Los_Angeles';
// X pay-per-use price for one post without a link (docs read 2026-12-24).
const X_POST_USD = 0.015;
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/);
  return m ? [m[1], m[2] === undefined ? true : m[2]] : [a, true];
}));
const LIVE = process.env.X_BOT_LIVE === '1' && !args['dry-run'];
const fixture = args.fixture ? JSON.parse(fs.readFileSync(args.fixture, 'utf8')) : null;

const PICK_COLS = 'pick_id, league, date, game_date, game, away_team, home_team, market, pick, selection, line, odds, final_units, unit_return, confidence, approval_status, pick_purpose, tradeable, locked_at, commence_time, start_time, result, status, clv_beat_close';

function ptDate(offsetDays = 0, now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(now).reduce((o, x2) => (o[x2.type] = x2.value, o), {});
  const d = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
function mondayOf(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}
function shortDate(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

let _sb = null;
function sb() {
  if (_sb) return _sb;
  const db = require('../src/db');
  _sb = db.getClient();
  if (!_sb) throw new Error('Supabase not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).');
  return _sb;
}
// Token store for X logins (refresh tokens rotate on every use).
x.configure({
  async load(keys) {
    const rows = await q(sb().from('x_bot_state').select('key, value').in('key', keys));
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  },
  async save(obj) {
    const at = new Date().toISOString();
    await q(sb().from('x_bot_state').upsert(Object.entries(obj).map(([key, value]) => ({ key, value, updated_at: at })), { onConflict: 'key' }).select('key'));
  },
});

async function q(promise) {
  const { data, error } = await promise;
  if (error) throw new Error(error.message);
  return data || [];
}

// ── Data access (fixture-aware) ─────────────────────────────────────────────
async function loadHistory(endDate, days) {
  if (fixture) return { rows: fixture.history || null, segments: fixture.segments || null };
  const start = new Date(`${endDate}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - days);
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = await q(sb().from('performance_log').select('league, market, confidence, odds, result, clv_beat_close')
      .eq('pick_purpose', 'bet').eq('approval_status', 'approved').eq('status', 'graded')
      .not('locked_at', 'is', null)
      .gte('game_date', start.toISOString().slice(0, 10)).lt('game_date', endDate)
      .range(from, from + 999));
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return { rows, segments: null };
}
async function loadSlate(dateStr) {
  if (fixture) return fixture.slate || [];
  return q(sb().from('performance_log').select(PICK_COLS)
    .eq('game_date', dateStr).eq('pick_purpose', 'bet').eq('approval_status', 'approved'));
}
async function loadPicksById(ids) {
  if (fixture) return (fixture.graded || []).filter((r) => ids.includes(r.pick_id));
  if (!ids.length) return [];
  return q(sb().from('performance_log').select(PICK_COLS).in('pick_id', ids));
}
async function getRules(weekStart) {
  if (fixture && fixture.rules) return fixture.rules;
  if (!fixture) {
    try {
      const rows = await q(sb().from('x_bot_rules').select('rules').eq('week_start', weekStart).limit(1));
      if (rows.length) return rows[0].rules;
    } catch (e) {
      if (LIVE) throw e; // live needs the tables; a dry run can build the rules fresh
      console.log(`[x-bot] (dry run) saved rules not readable: ${e.message}; building fresh`);
    }
  }
  return buildRules(weekStart, { save: LIVE });
}
async function buildRules(weekStart, { save }) {
  const hist = await loadHistory(weekStart, select.DEFAULTS.lookbackDays);
  const rules = select.buildWeeklyRules({ rows: hist.rows, segments: hist.segments, weekStart });
  if (save) await q(sb().from('x_bot_rules').upsert({ week_start: weekStart, rules }, { onConflict: 'week_start' }).select('week_start'));
  return rules;
}
async function voiceExamples() {
  if (fixture || !LIVE && !process.env.SUPABASE_URL) return [];
  try {
    const rows = await q(sb().from('x_bot_voice').select('body').order('created_at', { ascending: false }).limit(20));
    return rows.map((r) => r.body);
  } catch (_) { return []; }
}
// Posted picks whose games fall in the 30 days before the slate date.
async function thirtyDayRecord(date) {
  if (fixture) return select.record(fixture.last30 || []);
  const from = new Date(`${date}T12:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 30);
  const cards = (await cardsSince()).filter((c) => c.pick_ids && c.pick_ids.length);
  const picks = await loadPicksById(cards.flatMap((c) => c.pick_ids));
  return select.record(picks.filter((p) => (p.game_date || '') >= from.toISOString().slice(0, 10) && (p.game_date || '') < date));
}

async function lastPostedPick(date) {
  const prev = (await cardsSince()).filter((c) => c.slate_date < date && c.pick_ids && c.pick_ids.length).pop();
  if (!prev) return null;
  return (await loadPicksById(prev.pick_ids))[0] || null;
}
async function cardsSince() {
  if (fixture) return fixture.cards || [];
  return q(sb().from('x_posts').select('slate_date, tweet_id, pick_ids, created_at').eq('kind', 'card').order('slate_date'));
}

// ── Modes ───────────────────────────────────────────────────────────────────
async function modeRules() {
  const weekStart = args.week || mondayOf(ptDate(0));
  const rules = await buildRules(weekStart, { save: LIVE });
  console.log(`[x-bot] rules for week of ${weekStart}${rules.fallback ? ' (FALLBACK: nothing clearly profitable)' : ''}`);
  for (const s of rules.segments) {
    const kept = rules.keep.includes(s.key) ? 'KEEP' : '    ';
    console.log(`  ${kept} ${s.key.padEnd(24)} n=${String(s.n).padStart(4)}  roi=${(s.roi * 100).toFixed(1).padStart(6)}%  beatClose=${s.beatClose == null ? ' n/a' : (s.beatClose * 100).toFixed(1) + '%'}`);
  }
  return rules;
}

async function loadDraft(date) {
  if (fixture) return fixture.draft || null;
  try {
    return (await q(sb().from('x_post_drafts').select('*').eq('slate_date', date).limit(1)))[0] || null;
  } catch (e) { console.log(`[x-bot] no draft table/row: ${e.message}`); return null; }
}

// The nightly Claude scheduled task (~8:30 PM PT) normally chooses the pick
// with the same rule (league priority, then this week's kept kinds of pick,
// then stake, then confidence) and saves it with its fact. This mode does the
// choosing alone, by hand, e.g. to check what the task should pick.
async function modeChoose() {
  const date = args.date || ptDate(0);
  const existing = await loadDraft(date);
  if (existing && existing.pick_id) { console.log(`[x-bot] ${date} pick already chosen: ${existing.pick_id}`); return existing; }
  const rules = await getRules(mondayOf(date));
  const slate = await loadSlate(date);
  const pick = select.pickOfDay(slate, rules);
  if (!pick) { console.log(`[x-bot] ${date}: no eligible pick among ${slate.length} approved`); return null; }
  console.log(`[x-bot] ${date} pick of the day: ${fmt.pickLine(pick)} (${pick.pick_id})`);
  if (LIVE) await q(sb().from('x_post_drafts').upsert({ slate_date: date, pick_id: pick.pick_id }, { onConflict: 'slate_date', ignoreDuplicates: true }).select('slate_date'));
  else console.log('[x-bot] DRY RUN: choice not saved');
  return { slate_date: date, pick_id: pick.pick_id };
}

// ~9 AM PT: post today's pick of the day, with the fact if one is ready and clean.
// No Claude API calls (Nick, 2026-12-27): the fact and line come from the
// scheduled task; without them the post uses a plain line.
async function modeCard() {
  const date = args.date || ptDate(0);
  if (LIVE) {
    const existing = await q(sb().from('x_posts').select('tweet_id').eq('kind', 'card').eq('slate_date', date).limit(1));
    if (existing.length) { console.log(`[x-bot] ${date} already posted (${existing[0].tweet_id}); skipping`); return; }
  }
  const slate = await loadSlate(date);
  let draft = await loadDraft(date);
  let pick = draft && slate.find((r) => r.pick_id === draft.pick_id);
  if (pick && Date.parse(pick.commence_time || '') <= Date.now()) pick = null; // already started
  if (!pick) {
    if (draft) console.log(`[x-bot] saved pick ${draft.pick_id} no longer usable; choosing again`);
    draft = null;
    const rules = await getRules(mondayOf(date));
    pick = select.pickOfDay(slate, rules);
  }
  if (!pick) { console.log(`[x-bot] ${date}: no eligible pick among ${slate.length} approved; no post`); return; }

  const line = fmt.pickLine(pick);
  // 2026-12-31: a one-off post of text Nick approved word for word (the Dec 31
  // catch-up). No Claude call; the text goes out exactly as approved.
  const approved = (process.env.X_BOT_TEXT || '').trim();
  if (approved) {
    if (!fmt.fits(approved)) throw new Error('approved text is over 280');
    console.log(`\n----- APPROVED TEXT (${fmt.weightedLength(approved)}/280) -----\n${approved}\n---------------------------\n`);
    if (!LIVE) { console.log('[x-bot] DRY RUN: not posted'); return; }
    const posted = await x.postTweet(approved);
    const cost = { x_post_usd: X_POST_USD, claude_usd: 0, claude_calls: [], total_usd: X_POST_USD };
    await q(sb().from('x_posts').insert({ kind: 'card', slate_date: date, tweet_id: posted.id, pick_ids: [pick.pick_id], body: approved, rules_week: mondayOf(date), cost }).select('id'));
    console.log(`[x-bot] posted ${posted.id} (approved text)`);
    return;
  }
  const check = draft ? voice.checkDraft(draft) : { ok: false, reason: 'no fact written yet' };
  const rec30 = await thirtyDayRecord(date);
  const recordLine = fmt.thirtyDayLine(rec30);
  console.log(`[x-bot] last 30: ${rec30.w}-${rec30.l}-${rec30.p}, ${rec30.modelUnits}u at the model's stakes (${rec30.pending} pending)`);
  const lastLine = fmt.lastResultLine(await lastPostedPick(date), date);
  const playLine = fmt.playLine(line);
  // Room left for the body once the record, last result and play line are set.
  const maxLen = Math.min(200, 280 - fmt.weightedLength(fmt.buildPickOfDayText({ recordLine, lastLine, line: playLine, body: '' })) - 2);
  let body;
  if (check.ok) {
    // Only Claude API call in the bot: turn the free, checked fact into the tweet body.
    const composed = await voice.composeBody({ fact: draft.fact.trim(), line: draft.line && draft.line.trim(), pickLine: line, record: recordLine, examples: await voiceExamples(), date, maxLen });
    body = composed.body;
    console.log(`[x-bot] fact: used (${draft.fact_source || 'no source noted'}); body by ${composed.source}`);
  } else {
    body = voice.pickTemplate(date);
    console.log(`[x-bot] fact: not used (${check.reason}); plain line, no Claude call`);
  }
  let text = fmt.buildPickOfDayText({ recordLine, lastLine, line: playLine, body: fmt.withQuestion(body, date) });
  if (!fmt.fits(text)) {
    console.log('[x-bot] over 280; posting without the fact');
    text = fmt.buildPickOfDayText({ recordLine, lastLine, line: playLine, body: fmt.withQuestion(voice.pickTemplate(date), date) });
  }
  if (!fmt.fits(text)) text = fmt.buildPickOfDayText({ recordLine, line: playLine, body: fmt.withQuestion(voice.pickTemplate(date), date) });
  console.log(`\n----- PLAY OF THE DAY (${fmt.weightedLength(text)}/280) -----\n${text}\n---------------------------\n`);
  if (!LIVE) { console.log('[x-bot] DRY RUN: not posted'); return; }
  const posted = await x.postTweet(text);
  const claude = voice.takeUsage();
  const claudeUsd = claude.reduce((a, c) => a + c.usd, 0);
  const cost = { x_post_usd: X_POST_USD, claude_usd: Math.round(claudeUsd * 1e5) / 1e5, claude_calls: claude,
    total_usd: Math.round((X_POST_USD + claudeUsd) * 1e5) / 1e5 };
  await q(sb().from('x_posts').insert({ kind: 'card', slate_date: date, tweet_id: posted.id, pick_ids: [pick.pick_id], body: text, rules_week: mondayOf(date), cost }).select('id'));
  console.log(`[x-bot] posted ${posted.id}`);
  console.log(`[x-bot] cost: X $${X_POST_USD.toFixed(3)} + Claude $${cost.claude_usd.toFixed(4)} = $${cost.total_usd.toFixed(4)}`);
}

// Nothing passed this week's rules: say so instead of posting picks the model
// has been losing with. Not part of the record. One per slate date at most.
async function passPost(date, rules, slateCount) {
  console.log(`[x-bot] nothing on the ${date} slate passes this week's rules (${slateCount} approved picks checked)`);
  if (args['no-pass']) return;
  const examples = await voiceExamples();
  const flavor = await voice.passFlavor({ date, slateCount, examples });
  const text = `${shortDate(date)}. ${flavor.text}${fmt.FOOTER ? `\n\n${fmt.FOOTER}` : ''}`;
  console.log(`[x-bot] voice: ${flavor.source}`);
  console.log(`\n----- NO-CARD POST (${fmt.weightedLength(text)}/280) -----\n${text}\n---------------------------\n`);
  if (!LIVE) { console.log('[x-bot] DRY RUN: not posted'); return; }
  const posted = await x.postTweet(text);
  await q(sb().from('x_posts').insert({ kind: 'card', slate_date: date, tweet_id: posted.id, pick_ids: [], body: text, rules_week: mondayOf(date) }).select('id'));
  console.log(`[x-bot] posted no-card note ${posted.id}`);
}

async function modeRecap() {
  const date = args.date || ptDate(-1);
  const cards = await cardsSince();
  const card = (fixture && fixture.card) || cards.find((c) => c.slate_date === date);
  if (!card) { console.log(`[x-bot] no card was posted for ${date}; nothing to recap`); return; }
  if (!card.pick_ids || !card.pick_ids.length) { console.log(`[x-bot] ${date} was a no-card night; nothing to recap`); return; }
  if (LIVE) {
    const done = await q(sb().from('x_posts').select('tweet_id').eq('kind', 'recap').eq('slate_date', date).limit(1));
    if (done.length) { console.log(`[x-bot] recap for ${date} already posted; skipping`); return; }
  }
  const graded = await loadPicksById(card.pick_ids);
  const pending = graded.filter((r) => !['W', 'L', 'P'].includes(r.result));
  if (pending.length && !args.force) {
    console.log(`[x-bot] ${pending.length} pick(s) not graded yet; will try again next run`);
    return;
  }
  const night = select.record(graded);
  // Running record of every posted pick.
  const allIds = cards.filter((c) => c.slate_date <= date).flatMap((c) => c.pick_ids);
  if (fixture) allIds.push(...card.pick_ids.filter((id) => !allIds.includes(id)));
  const allPicks = fixture ? graded : await loadPicksById(allIds);
  const total = select.record(allPicks);
  const firstReal = cards.find((c) => c.pick_ids && c.pick_ids.length);
  const since = shortDate((firstReal && firstReal.slate_date) || date);
  const examples = await voiceExamples();
  const flavor = await voice.recapFlavor({
    graded: graded.map((r) => `${fmt.resultMark(r)} ${fmt.pickLine(r)}`),
    nightRec: fmt.fmtRecord(night), totalRec: fmt.fmtRecord(total), bigWin: night.units >= 2, examples, date,
  });
  const text = fmt.buildRecapText({ intro: flavor.intro, graded, rec: total, since });
  console.log(`[x-bot] voice: ${flavor.source}`);
  console.log(`\n----- RECAP, reply to ${card.tweet_id || '(card)'} (${fmt.weightedLength(text)}/280) -----\n${text}\n---------------------------\n`);
  if (!LIVE) { console.log('[x-bot] DRY RUN: not posted'); return; }
  const posted = await x.postTweet(text, { replyTo: card.tweet_id });
  await q(sb().from('x_posts').insert({ kind: 'recap', slate_date: date, tweet_id: posted.id, reply_to: card.tweet_id, pick_ids: card.pick_ids, body: text }).select('id'));
  console.log(`[x-bot] posted recap ${posted.id}`);
}

function intentLink(inReplyTo, text) {
  return `https://x.com/intent/post?in_reply_to=${encodeURIComponent(inReplyTo)}&text=${encodeURIComponent(text)}`;
}

async function modeReplies() {
  let items = [];
  let recordText = 'n/a';
  if (fixture) {
    items = fixture.mentions || [];
  } else {
    const meUser = await x.me();
    const state = await q(sb().from('x_bot_state').select('key, value').in('key', ['mentions_since_id']));
    const sinceId = (state.find((s) => s.key === 'mentions_since_id') || {}).value;
    const res = await x.mentions(meUser.id, { sinceId });
    const ours = new Map((await q(sb().from('x_posts').select('tweet_id, body').not('tweet_id', 'is', null))).map((p) => [p.tweet_id, p.body]));
    const users = new Map(((res.includes && res.includes.users) || []).map((u) => [u.id, u.username]));
    for (const t of res.data || []) {
      const parent = (t.referenced_tweets || []).find((r) => r.type === 'replied_to');
      if (!parent || !ours.has(parent.id) || t.author_id === meUser.id) continue; // only people who replied to the bot
      items.push({ id: t.id, author: users.get(t.author_id) || t.author_id, text: t.text, inReplyTo: parent.id, ourPost: ours.get(parent.id) });
    }
    if (LIVE && res.meta && res.meta.newest_id) {
      await q(sb().from('x_bot_state').upsert({ key: 'mentions_since_id', value: res.meta.newest_id, updated_at: new Date().toISOString() }, { onConflict: 'key' }).select('key'));
    }
    const cards = await cardsSince();
    recordText = fmt.fmtRecord(select.record(await loadPicksById(cards.flatMap((c) => c.pick_ids))));
  }
  const examples = await voiceExamples();
  const drafts = [];
  for (const m of items.slice(0, 25)) {
    const d = await voice.replyDraft({ comment: m.text, author: m.author, ourPost: m.ourPost || '', recordText, examples });
    drafts.push({ ...m, ...d });
    console.log(`\n@${m.author}: ${m.text}\n  -> ${d.skip ? `SKIP (${d.reason})` : d.reply}`);
  }
  console.log(`\n[x-bot] ${drafts.filter((d) => !d.skip).length} draft(s), ${drafts.filter((d) => d.skip).length} skipped`);
  if (!drafts.some((d) => !d.skip)) return;
  const html = '<h2>Reply drafts for Shadow Bets</h2><p>Tap a draft to open it in X, edit if you like, then post it yourself.</p>'
    + drafts.filter((d) => !d.skip).map((d) => `<div style="margin:14px 0;padding:10px;border:1px solid #ddd;border-radius:6px;">`
      + `<div style="color:#666;font-size:13px;">@${esc(d.author)} said:</div><div>${esc(d.text)}</div>`
      + `<div style="margin-top:8px;"><a href="${intentLink(d.id, d.reply)}">${esc(d.reply)}</a></div></div>`).join('')
    + (drafts.some((d) => d.skip) ? `<p style="color:#888;font-size:12px;">Skipped ${drafts.filter((d) => d.skip).length}: ${drafts.filter((d) => d.skip).map((d) => `@${esc(d.author)} (${esc(d.reason)})`).join('; ')}</p>` : '');
  if (!LIVE) { console.log('[x-bot] DRY RUN: email not sent'); return; }
  for (const d of drafts) {
    await q(sb().from('x_reply_drafts').upsert({ mention_id: d.id, author: d.author, comment: d.text, in_reply_to: d.inReplyTo, draft: d.reply || null, skipped: !!d.skip, reason: d.reason || null, emailed_at: new Date().toISOString() }, { onConflict: 'mention_id' }).select('mention_id'));
  }
  const nodemailer = require('nodemailer');
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
  await t.sendMail({ from: process.env.GMAIL_USER, to: process.env.EMAIL_RECIPIENTS, subject: `🗣️ ${drafts.filter((d) => !d.skip).length} reply drafts for X`, html });
  console.log('[x-bot] emailed reply drafts');
}
const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function modeLearnVoice() {
  const meUser = await x.me();
  const res = await x.myRecentPosts(meUser.id, 100);
  const botIds = new Set((await q(sb().from('x_posts').select('tweet_id'))).map((p) => p.tweet_id));
  const mine = (res.data || []).filter((t) => !botIds.has(t.id) && !/https?:\/\//.test(t.text) && t.text.length > 20);
  console.log(`[x-bot] ${mine.length} of Nick's own posts to learn the voice from`);
  if (!LIVE) { mine.slice(0, 10).forEach((t) => console.log(`  - ${t.text}`)); console.log('[x-bot] DRY RUN: not saved'); return; }
  await q(sb().from('x_bot_voice').upsert(mine.map((t) => ({ tweet_id: t.id, body: t.text })), { onConflict: 'tweet_id' }).select('tweet_id'));
}

// ── Google Sheet of the account's posted picks (Nick, 2026-12-27) ──────────
// Rewrites the whole tab each run from x_posts + performance_log, so it is
// always exactly the public record: every pick the account posted, graded.
async function modeSheet() {
  const id = process.env.X_SHEET_ID;
  if (!id) { console.log('[x-bot] X_SHEET_ID not set; skipping sheet'); return; }
  const cards = (await cardsSince()).filter((c) => c.pick_ids && c.pick_ids.length);
  const picks = await loadPicksById(cards.flatMap((c) => c.pick_ids));
  const byId = new Map(picks.map((p) => [p.pick_id, p]));
  let handle = null;
  if (!fixture) {
    try { handle = (await q(sb().from('x_bot_state').select('value').eq('key', 'x_username').limit(1)))[0]?.value || null; } catch (_) { /* no link column then */ }
  }
  const header = ['Posted (PT)', 'Game date', 'League', 'Game', 'Pick', 'Odds', 'Result', 'Units (1u flat)', 'Running units', 'Post'];
  const rows = [header];
  let running = 0;
  for (const c of cards) {
    const posted = c.created_at ? new Date(c.created_at).toLocaleString('en-US', { timeZone: TZ, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : c.slate_date;
    for (const pid of c.pick_ids) {
      const r = byId.get(pid);
      if (!r) continue;
      const graded = ['W', 'L', 'P'].includes(r.result);
      const u = graded ? Math.round(select.flatUnits(r.result, r.odds) * 100) / 100 : '';
      if (graded) running = Math.round((running + u) * 100) / 100;
      rows.push([posted, r.game_date || c.slate_date, r.league, r.game, fmt.pickLine(r).replace(/^\S+ /, '').replace(/ \([^)]*\)$/, ''),
        fmt.fmtOdds(r.odds), graded ? fmt.resultMark(r) : 'pending', u, graded ? running : '',
        c.tweet_id && handle ? `https://x.com/${handle}/status/${c.tweet_id}` : '']);
    }
  }
  console.log(`[x-bot] sheet: ${rows.length - 1} posted picks, running ${running >= 0 ? '+' : ''}${running}u`);
  if (!LIVE) { rows.slice(0, 6).forEach((r) => console.log('  ' + r.join(' | '))); console.log('[x-bot] DRY RUN: sheet not written'); return; }
  const { getSheetsClient } = require('../src/sheets');
  const sheets = await getSheetsClient();
  try {
    await sheets.spreadsheets.values.clear({ spreadsheetId: id, range: 'A:J' });
    await sheets.spreadsheets.values.update({ spreadsheetId: id, range: 'A1', valueInputOption: 'USER_ENTERED', requestBody: { values: rows } });
  } catch (e) {
    let who = '';
    try { who = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}').client_email || ''; } catch (_) { /* ignore */ }
    throw new Error(`sheet write failed (${e.message}). Share the sheet with ${who || 'the service account'} as Editor.`);
  }
  console.log('[x-bot] sheet updated');
}

// Vercel Cron starts the workflow with no inputs, so "auto" decides by the
// Pacific hour: evening = tonight's card, morning = recap (+ new rules on
// Mondays). Reply drafts run both times; they only email Nick.
async function modeAuto() {
  // 2026-12-30 (Nick: "Move it to 9 AM"): one pick-of-the-day post at ~9 AM PT
  // for TODAY's slate, so the 30-day record includes last night's graded
  // results. The evening run is gone; any run outside the morning does nothing.
  // The fact task here writes today's x_post_drafts row at 7:53 AM PT.
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
  const dow = new Date(`${ptDate(0)}T12:00:00Z`).getUTCDay();
  const steps = [];
  if (hour >= 8 && hour <= 11) {
    if (dow === 1) steps.push(modeRules);
    steps.push(modeCard);
  } else {
    console.log(`[x-bot] ${hour}:00 PT is outside the 9 AM posting window; nothing to do`);
  }
  for (const step of steps) {
    try { await step(); } catch (e) { console.error(`[x-bot] ${step.name} failed: ${e.message}`); process.exitCode = 1; }
  }
}

async function main() {
  console.log(`[x-bot] mode=${args.mode} ${LIVE ? 'LIVE' : 'DRY RUN'}${fixture ? ` fixture=${args.fixture}` : ''}`);
  const modes = { auto: modeAuto, choose: modeChoose, sheet: modeSheet, card: modeCard, recap: modeRecap, rules: modeRules, replies: modeReplies, 'learn-voice': modeLearnVoice };
  const fn = modes[args.mode];
  if (!fn) throw new Error(`unknown --mode (use ${Object.keys(modes).join(', ')})`);
  await fn();
}

if (require.main === module) {
  main().catch((e) => { console.error('[x-bot] FAILED:', e.message); process.exit(1); });
}
module.exports = { ptDate, mondayOf, intentLink };
