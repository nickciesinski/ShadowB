'use strict';
/**
 * src/xbot/voice.js — the attitude around each post, in Nick's voice.
 *
 * Uses Claude (ANTHROPIC_API_KEY) for the one or two lines of personality and
 * for reply drafts. The picks, lines, prices and records are built by
 * src/xbot/format.js and never pass through the model. If the API key is
 * missing or the model's text breaks a rule, a plain template is used instead,
 * so a post always goes out correct even when it's less funny.
 */
const fs = require('fs');
const path = require('path');

const MODEL = 'claude-opus-5-6';
const VOICE_FILE = path.join(__dirname, '..', '..', 'config', 'x-bot-voice.md');

const BANNED = /\b(lock|locks|guarantee[ds]?|free money|can'?t lose|tail (this|me|it)|promo|code|draftkings|fanduel|betmgm|caesars|bovada|betonline|mybookie|fanatics|espn ?bet|betrivers|hard ?rock|novig|#\w+)/i;
const SENSITIVE = /\b(rent|mortgage|bills?|debt|broke|bankrupt|addict\w*|gambling problem|1-800|suicid\w*|kill (my|him|her)self|self[- ]harm|lost (everything|my (house|job|savings))|my kids?|i'?m (1[0-7]|a minor)|underage|in high school)\b/i;
const ASKS_IF_BOT = /\b(are you|is this|r u|you('?re| are)) (a )?(bot|ai|chatgpt|gpt|claude|automated|real person|human)\b|\bbot account\b/i;

function loadVoice(extraExamples = []) {
  let v = '';
  try { v = fs.readFileSync(VOICE_FILE, 'utf8'); } catch (_) { v = ''; }
  if (extraExamples.length) {
    v += '\n\n## Nick\'s own recent posts (match this voice)\n'
      + extraExamples.slice(0, 20).map((t) => `- ${t.replace(/\s+/g, ' ').slice(0, 280)}`).join('\n');
  }
  return v;
}

/** Digits in `text` that don't appear in `facts` mean the model made a number up. */
function inventsNumbers(text, facts) {
  const allowed = new Set(String(facts).match(/\d+(\.\d+)?/g) || []);
  return (String(text).match(/\d+(\.\d+)?/g) || []).some((d) => !allowed.has(d));
}

function clean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

function okLine(s, facts, maxLen) {
  const t = clean(s);
  return t && t.length <= maxLen && !BANNED.test(t) && !inventsNumbers(t, facts);
}

let _client = null;
function client() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!_client) {
    const A = require('@anthropic-ai/sdk');
    const Anthropic = A.default || A;
    _client = new Anthropic();
  }
  return _client;
}

// Per-call Claude cost (Nick, 2026-12-29: "Add the logging"). Prices are the
// published per-million-token rates for the model that served the call.
const PRICES = {
  'claude-opus-5-6': { in: 4, out: 20, cacheRead: 0.2 },
  'claude-opus-4-8': { in: 5, out: 25, cacheRead: 0.5 },
};
const usageLog = [];
function logUsage(res) {
  const u = (res && res.usage) || {};
  const model = (res && res.model) || MODEL;
  const p = PRICES[model] || PRICES[MODEL];
  const inTok = Number(u.input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
  const cacheTok = Number(u.cache_read_input_tokens || 0);
  const outTok = Number(u.output_tokens || 0);
  const usd = (inTok * p.in + cacheTok * p.cacheRead + outTok * p.out) / 1e6;
  const entry = { model, input_tokens: inTok, cache_read_tokens: cacheTok, output_tokens: outTok, usd: Math.round(usd * 1e5) / 1e5 };
  usageLog.push(entry);
  console.log(`[xbot/voice] Claude ${model}: ${inTok} in + ${outTok} out tokens = $${entry.usd.toFixed(4)}`);
}
function takeUsage() { return usageLog.splice(0, usageLog.length); }

async function askJson({ system, user, schema, maxTokens = 2000 }) {
  const c = client();
  if (!c) return null;
  try {
    const res = await c.beta.messages.create({
      model: MODEL,
      max_tokens: maxTokens,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      system,
      messages: [{ role: 'user', content: user }],
    });
    logUsage(res);
    if (res.stop_reason !== 'end_turn') {
      console.warn(`[xbot/voice] model stopped with ${res.stop_reason}; using template`);
      return null;
    }
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return JSON.parse(text);
  } catch (e) {
    console.warn(`[xbot/voice] Claude call failed (${e && e.status ? e.status : ''} ${e && e.message}); using template`);
    return null;
  }
}

// ── Templates (used when Claude is off or its text breaks a rule) ──────────
function pickOne(arr, seed) { return arr[Math.abs(seed) % arr.length]; }
function seedOf(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return h; }

const T = {
  cardIntro: [
    'Tomorrow\'s card. The model likes these. The model has been wrong before.',
    'Picks are in. Grade me tomorrow, I\'ll be doing it anyway.',
    'Here\'s the card. Every one of these gets graded in public, no deletes.',
  ],
  cardIntroFallback: [
    'Nothing in the model is clearly working this week, so these are the least-bad ideas it has.',
    'Model\'s in a slump. These are the picks it hates the least.',
  ],
  cardOutro: ['Graded here in the morning.', 'Receipts tomorrow.', 'Same thread, results in the morning.'],
  pass: [
    'No card tonight. Nothing on the board passes this week\'s rules, and I\'m not posting picks the model has been losing with.',
    'Passing tonight. The model has opinions, and lately its opinions have been expensive.',
    'No picks. The model is on probation and tonight\'s slate is all its worst habits.',
  ],
  recapGood: ['Good night. The model would like everyone to remember this one.', 'That\'s how it\'s supposed to look.'],
  recapBad: ['Rough one. The model has been sent to its room.', 'Bad night. No excuses, just the receipts.'],
  recapEven: ['Split the card. Nobody gets a parade.', 'Even night. The model shrugs.'],
};

async function cardFlavor({ lines, weekRec, fallback, examples = [], date }) {
  const facts = `card for ${date}: ${lines.join(' | ')}. week so far: ${weekRec || 'n/a'}. fallback week: ${fallback}`;
  const seed = seedOf(date);
  const tmpl = {
    intro: pickOne(fallback ? T.cardIntroFallback : T.cardIntro, seed),
    outro: pickOne(T.cardOutro, seed),
    source: 'template',
  };
  const out = await askJson({
    system: loadVoice(examples),
    user: `Write the intro line and the closing line for tonight's picks post. The pick lines themselves are added for you, don't repeat them.\nFacts (use no other numbers): ${facts}\n${fallback ? 'This week nothing in the model has clearly worked; be honest about that.' : ''}\nIntro under 110 characters, closing under 70. Vary it from the usual.`,
    schema: { type: 'object', properties: { intro: { type: 'string' }, outro: { type: 'string' } }, required: ['intro', 'outro'], additionalProperties: false },
  });
  if (out && okLine(out.intro, facts, 110) && okLine(out.outro, facts, 70)) {
    return { intro: clean(out.intro), outro: clean(out.outro), source: 'claude' };
  }
  return tmpl;
}

async function passFlavor({ date, slateCount, examples = [] }) {
  const facts = `date ${date}. approved picks checked: ${slateCount}. none passed this week's rules.`;
  const tmpl = { text: pickOne(T.pass, seedOf(date)), source: 'template' };
  const out = await askJson({
    system: loadVoice(examples),
    user: `Tonight none of the model's picks pass this week's rules (the kinds of pick it has been losing money on), so there's no card. Write one short post saying so, in voice. Under 200 characters. Facts (use no other numbers): ${facts}`,
    schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  });
  if (out && okLine(out.text, facts, 200)) return { text: clean(out.text), source: 'claude' };
  return tmpl;
}

async function recapFlavor({ graded, nightRec, totalRec, bigWin, examples = [], date }) {
  const facts = `results for ${date}: ${graded.join(' | ')}. night: ${nightRec}. posted-picks record: ${totalRec}. big win: ${bigWin}`;
  const seed = seedOf(date);
  const w = graded.filter((g) => g.startsWith('W')).length;
  const l = graded.filter((g) => g.startsWith('L')).length;
  const bank = w > l ? T.recapGood : l > w ? T.recapBad : T.recapEven;
  const tmpl = { intro: pickOne(bank, seed), source: 'template' };
  const out = await askJson({
    system: loadVoice(examples),
    user: `Write one opening line for this morning's results post, replying under last night's picks. The graded lines and record are added for you.\nFacts (use no other numbers): ${facts}\n${bigWin ? 'It was a big night: celebrate loudly, one line.' : ''}${l > w ? 'It was a losing night: own it, roast the model.' : ''}\nUnder 120 characters.`,
    schema: { type: 'object', properties: { intro: { type: 'string' } }, required: ['intro'], additionalProperties: false },
  });
  if (out && okLine(out.intro, facts, 120)) return { intro: clean(out.intro), source: 'claude' };
  return tmpl;
}

/**
 * Draft a reply to someone who replied to one of our posts. Nick posts it
 * himself (X requires its approval for AI reply bots), so this only drafts.
 * Returns { skip, reason, reply }.
 */
async function replyDraft({ comment, author, ourPost, recordText, examples = [] }) {
  const c = String(comment || '');
  if (SENSITIVE.test(c)) return { skip: true, reason: 'mentions money trouble, addiction, self-harm or a minor' };
  if (ASKS_IF_BOT.test(c)) return { skip: true, reason: 'asks if this is a bot; yours to answer' };
  const facts = `our post: ${ourPost}. record: ${recordText}. their comment: ${c}`;
  const out = await askJson({
    system: loadVoice(examples),
    user: `@${author} replied to my post. Draft my reply: sarcastic, harsh, funny, under 200 characters. Roast the take, not the person's money or identity. If it's not worth replying to, or it's hateful or sensitive, set skip true.\nMy post: ${ourPost}\nMy record (only numbers you may use besides theirs): ${recordText}\nTheir comment: ${c}`,
    schema: { type: 'object', properties: { skip: { type: 'boolean' }, reason: { type: 'string' }, reply: { type: 'string' } }, required: ['skip', 'reason', 'reply'], additionalProperties: false },
  });
  if (!out) return { skip: true, reason: 'no draft (Claude not configured or failed)' };
  if (out.skip) return { skip: true, reason: clean(out.reason) || 'model chose to skip' };
  if (!okLine(out.reply, facts, 200)) return { skip: true, reason: 'draft broke a rule (number, banned word or length)' };
  return { skip: false, reason: '', reply: clean(out.reply) };
}

/**
 * Checks the fact and the line the nightly Claude scheduled task wrote before
 * they go out under Nick's name. Returns { ok, reason }.
 */
function checkDraft({ fact, line }) {
  for (const [name, v, max] of [['fact', fact, 200], ['line', line, 110]]) {
    const t = clean(v);
    if (!t) return { ok: false, reason: `${name} missing` };
    if (t.length > max) return { ok: false, reason: `${name} longer than ${max}` };
    if (/https?:\/\/|www\.|@\w|#\w/i.test(t)) return { ok: false, reason: `${name} has a link, mention or hashtag` };
    if (BANNED.test(t)) return { ok: false, reason: `${name} has a banned word or sportsbook name` };
  }
  return { ok: true, reason: '' };
}

/**
 * Claude writes the body of the pick-of-the-day tweet (Nick, 2026-12-27: the
 * only Claude API use, after the pick and the fact are settled for free).
 * The record line and the pick line are fixed by the bot; the body may use
 * no number that isn't in the fact. Returns { body, source }.
 */
async function composeBody({ fact, line, pickLine, record, examples = [], date, maxLen = 200 }) {
  const fallback = { body: [fact, line].filter(Boolean).join('\n\n'), source: 'template' };
  const facts = `${fact} ${pickLine} ${record}`;
  const out = await askJson({
    system: loadVoice(examples),
    user: `Write the body of tonight's pick-of-the-day tweet. The bot puts "${record}" and the pick line "${pickLine}" above it, so don't repeat them.\n`
      + `Supporting fact (keep every number exactly as written, add no other numbers): ${fact}\n`
      + (line ? `A line of attitude you may use or improve: ${line}\n` : '')
      + `Two short sentences at most: the fact in plain words, then one line of attitude. End with a short question that invites replies (for example "Tail or fade?"). Under ${maxLen} characters in total. No links, @mentions, hashtags or emoji.`,
    schema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false },
  });
  const t = out && String(out.body || '').trim();
  if (t && t.length <= maxLen && !/https?:\/\/|www\.|@\w|#\w/i.test(t) && !BANNED.test(t) && !inventsNumbers(t, facts)) {
    return { body: t, source: 'claude' };
  }
  if (out) console.warn('[xbot/voice] Claude body broke a rule; using the fact as written');
  return fallback;
}

const PICK_TEMPLATES = [
  'The model likes it. The model has been wrong before.',
  'One pick. Graded in public, no deletes.',
  'Model\'s pick. If it loses, I\'ll hear about it.',
];
function pickTemplate(date) { return pickOne(PICK_TEMPLATES, seedOf(date)); }

module.exports = { takeUsage, logUsage, composeBody, checkDraft, pickTemplate, MODEL, loadVoice, inventsNumbers, okLine, cardFlavor, passFlavor, recapFlavor, replyDraft, BANNED, SENSITIVE, ASKS_IF_BOT };
