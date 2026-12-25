// Nightly app check — opens the LIVE app the way Nick does, right before his
// 9 PM PT betting window, and emails him only if something is wrong.
//
// Added 2026-11-22 after a review found the app taking ~5s to open and default
// filters silently hiding picks. Nothing here changes data — it only reads the
// public app and ESPN's public scoreboard.
//
// Checks:
//   1. /api/data answers, and fast enough
//   2. the app shows picks fast (first open, and again with the saved copy)
//   3. the app opens on ALL leagues, and every league with picks has a chip
//   4. every tomorrow game the model picked has ML + spread + total
//   5. every tomorrow ESPN game in a sport we cover has picks at all
//   6. no page errors
//
// Morning mode (--morning, 2026-12-03): runs at the end of final-card.yml,
// right after the 4:30 AM PT top-up, for TODAY's games. Same pick checks, no
// browser, plus: the odds feed must have been refreshed in the last 2 hours.
// It exists because the evening check only notes games still waiting for a
// line — this is the check that they really did get picked in the morning.
//
// Evening mode is no longer its own email (2026-12-25, Nick: "consolidate the
// emails"). evening-digest.yml runs it with --out=<file>, which saves the result
// instead of emailing, and the picks email shows it at the top. Morning mode
// still emails on its own, and only when something is wrong.
//
// Run: APP_URL=https://... node scripts/app-check.js [--morning] [--out=file.json]
// Needs `playwright` (the workflow installs it; not a repo dependency).

const nodemailer = require('nodemailer');

const APP_URL = (process.env.APP_URL || 'https://shadow-b-5x.vercel.app').replace(/\/$/, '');
const LIMITS = {
  apiMs: 4000,        // /api/data response
  firstOpenMs: 6000,  // fresh phone, nothing saved
  reopenMs: 2000,     // saved copy should show near-instantly
};
const US = ['NBA', 'NHL', 'NFL', 'MLB'];
const MORNING = process.argv.includes('--morning');
const OUT = (process.argv.find(a => a.startsWith('--out=')) || '').slice(6);
const DAY = MORNING ? 'today' : 'tomorrow';
const FEED_MAX_AGE_H = 2; // morning: odds snapshot older than this = top-up didn't run
const ESPN = { NBA: 'basketball/nba', NHL: 'hockey/nhl', NFL: 'football/nfl', MLB: 'baseball/mlb' };

const ptDate = (offsetDays = 0) => {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
};
const nick = (team) => (team || '').trim().split(/\s+/).pop().toLowerCase();
const marketOf = (p) => {
  const m = (p.betType || p.market || '').toLowerCase();
  return m === 'moneyline' ? 'ML' : m === 'spread' ? 'spread' : m === 'total' ? 'total' : null;
};

async function checkApi(problems, info) {
  const t0 = Date.now();
  let res, body;
  try {
    res = await fetch(`${APP_URL}/api/data`, { headers: { 'cache-control': 'no-cache' } });
    body = await res.json();
  } catch (e) {
    problems.push(`The app's data feed didn't answer (${e.message}).`);
    return null;
  }
  const ms = Date.now() - t0;
  info.push(`Data feed: ${ms} ms`);
  if (!res.ok || body.error) { problems.push(`The app's data feed returned an error: ${body.error || res.status}.`); return null; }
  if (ms > LIMITS.apiMs) problems.push(`The app's data feed is slow: ${(ms / 1000).toFixed(1)}s (limit ${LIMITS.apiMs / 1000}s).`);
  if (!Array.isArray(body.todayPicks)) { problems.push('The data feed came back without any picks list.'); return null; }
  return body.todayPicks;
}

function checkCoverage(picks, date, problems, info) {
  const games = {};
  for (const p of picks) {
    if (p.isoDate !== date || !US.includes(p.league)) continue;
    const k = `${p.league} ${p.away} @ ${p.home}`;
    (games[k] = games[k] || new Set()).add(marketOf(p));
  }
  info.push(`${MORNING ? 'Today' : 'Tomorrow'} (${date}): ${Object.keys(games).length} US games with picks`);
  for (const [g, ms] of Object.entries(games)) {
    const missing = ['ML', 'spread', 'total'].filter(m => !ms.has(m));
    if (missing.length) problems.push(`${g} is missing: ${missing.join(', ')}.`);
  }
  return games;
}

// Matchups our own odds feed has a line for (latest gameOdds snapshot), as
// "LEAGUE|away|home" on team nicknames. null when the feed can't be read.
async function ourFeedGames() {
  try {
    const sb = require('../src/db').getClient();
    if (!sb) return null;
    const { data } = await sb.from('sheet_snapshots').select('rows, captured_at')
      .eq('entity', 'gameOdds').order('captured_at', { ascending: false }).limit(1);
    const rows = data && data[0] && data[0].rows;
    if (!Array.isArray(rows) || rows.length < 2) return null;
    const set = new Set();
    for (const r of rows.slice(1)) set.add(`${r[1]}|${nick(r[3])}|${nick(r[2])}`);
    set.capturedAt = data[0].captured_at;
    return set;
  } catch { return null; }
}

async function checkEspn(games, date, problems, info) {
  const picked = Object.keys(games).map(k => k.toLowerCase());
  // 2026-12-03: ESPN shows odds from its own book, which posts earlier than the
  // books we price from. So "ESPN has odds" wrongly read as "a line is up but we
  // made no picks", and fired an alert most nights for games the 4:30 AM run
  // then picked normally. Ask our own feed instead: no line there = not yet
  // pickable (a note, no alert); a line there but no picks = a real problem.
  const feed = await ourFeedGames();
  const waiting = [];
  if (MORNING && feed && feed.capturedAt) {
    const ageH = (Date.now() - new Date(feed.capturedAt).getTime()) / 3.6e6;
    if (ageH > FEED_MAX_AGE_H) problems.push(`The morning odds refresh didn't run: the newest odds are ${ageH.toFixed(1)} h old. Games that got their line overnight have no picks.`);
  }
  for (const lg of US) {
    let j;
    try {
      const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${ESPN[lg]}/scoreboard?dates=${date.replace(/-/g, '')}`);
      if (!r.ok) continue;
      j = await r.json();
    } catch { continue; } // ESPN hiccup is not Nick's problem
    for (const ev of j.events || []) {
      const st = ev.status?.type?.name || '';
      if (/POSTPONED|CANCELED|CANCELLED/.test(st)) continue;
      const c = ev.competitions?.[0]?.competitors || [];
      const away = c.find(x => x.homeAway === 'away')?.team?.displayName;
      const home = c.find(x => x.homeAway === 'home')?.team?.displayName;
      if (!away || !home) continue;
      const hit = picked.some(k => k.startsWith(lg.toLowerCase()) && k.includes(nick(away)) && k.includes(nick(home)));
      if (hit) continue;
      if (feed) {
        if (feed.has(`${lg}|${nick(away)}|${nick(home)}`)) {
          problems.push(`${lg} ${away} @ ${home} (${DAY}) has a line at our books but no picks.`);
        } else {
          waiting.push(`${lg} ${away} @ ${home}`);
        }
        continue;
      }
      // Feed unreadable: fall back to ESPN's odds as before.
      const noLine = !(ev.competitions?.[0]?.odds || []).length;
      problems.push(noLine
        ? `${lg} ${away} @ ${home} (${DAY}) has no picks yet — betting sites haven't posted a line. The 4:30 AM PT run should add it; check before the 5:30 AM window.`
        : `${lg} ${away} @ ${home} (${DAY}) has no picks at all.`);
    }
  }
  if (waiting.length) {
    info.push(MORNING
      ? `Still no line at our books this morning (can't be bet yet): ${waiting.join('; ')}`
      : `No line at our books yet (the 4:30 AM PT run picks these up): ${waiting.join('; ')}`);
  }
}

// Tap the Picks tab until it's actually selected — a tap that lands before the
// app has finished starting up is silently lost.
async function openPicks(page, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    await page.click('.tabs button:has-text("Picks")', { timeout }).catch(() => {});
    if (await page.locator('.tabs button.on:has-text("Picks")').count()) return;
    await page.waitForTimeout(100);
  }
  throw new Error('could not open the Picks tab');
}

async function checkBrowser(picks, date, problems, info) {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, timezoneId: 'America/Los_Angeles',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 ShadowBetsAppCheck',
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    // First open: nothing saved on the phone.
    let t0 = Date.now();
    await page.goto(APP_URL, { waitUntil: 'commit' });
    await openPicks(page, LIMITS.firstOpenMs * 3);
    await page.waitForSelector('.aleagues', { timeout: LIMITS.firstOpenMs * 3 });
    let ms = Date.now() - t0;
    info.push(`First open: ${ms} ms`);
    if (ms > LIMITS.firstOpenMs) problems.push(`The app took ${(ms / 1000).toFixed(1)}s to show picks on a fresh open (limit ${LIMITS.firstOpenMs / 1000}s).`);
    if (await page.getByText('LOAD FAILED').count()) problems.push('The app showed "LOAD FAILED".');

    // Opens on ALL leagues?
    const sel = (await page.locator('.aleagues button.sel').first().innerText().catch(() => '')).trim();
    if (!/^ALL/.test(sel)) problems.push(`The app opened filtered to "${sel.split('\n')[0]}" instead of ALL leagues.`);

    // Every league with picks in the shown range has a chip. Look at Tomorrow
    // (the night-before window) regardless of what the app defaulted to.
    await page.click('button:text-is("Tomorrow")').catch(() => {});
    const leagues = [...new Set(picks.filter(p => p.isoDate === date).map(p => p.league).filter(Boolean))];
    let chips = '';
    for (let i = 0; i < 10; i++) { // give the screen a few seconds to settle
      await page.waitForTimeout(500);
      chips = (await page.locator('.aleagues').first().innerText()).toUpperCase();
      if (leagues.every(lg => chips.includes(lg))) break;
    }
    for (const lg of leagues) if (!chips.includes(lg)) problems.push(`${lg} has picks tomorrow but no ${lg} button shows on the Picks tab (buttons: ${chips.replace(/\s+/g, " ")}).`);

    // Reopen: the saved copy should show near-instantly.
    await page.waitForTimeout(1500); // let the fresh copy save
    t0 = Date.now();
    await page.reload({ waitUntil: 'commit' });
    await openPicks(page, 15000);
    await page.waitForSelector('.aleagues', { timeout: 15000 });
    ms = Date.now() - t0;
    info.push(`Reopen: ${ms} ms`);
    if (ms > LIMITS.reopenMs) problems.push(`Reopening the app took ${(ms / 1000).toFixed(1)}s (limit ${LIMITS.reopenMs / 1000}s) — the saved copy may not be working.`);
  } catch (e) {
    problems.push(`The app didn't finish opening: ${e.message.split('\n')[0]}`);
  } finally {
    await browser.close();
  }
  for (const e of [...new Set(errors)].slice(0, 5)) problems.push(`Page error: ${e}`);
}

async function email(problems, info) {
  const { GMAIL_USER, GMAIL_APP_PASSWORD } = process.env;
  const to = (process.env.EMAIL_RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD || !to.length) { console.warn('[app-check] email not configured — skipping.'); return; }
  const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = `<p><b>${MORNING ? "This morning's" : "Tonight's"} app check found ${problems.length} problem(s):</b></p>
<ul>${problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>
<p style="color:#666">${info.map(esc).join(' · ')}</p>
<p style="color:#666">Paste this email into a Claude session to get it fixed.</p>`;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } });
  await t.sendMail({ from: GMAIL_USER, to: to.join(', '), subject: `⚠️ Shadow Bets ${MORNING ? 'morning ' : ''}app check: ${problems.length} problem(s)`, html });
  console.log('[app-check] alert email sent.');
}

async function main() {
  const problems = [], info = [];
  const tomorrow = ptDate(MORNING ? 0 : 1); // the day being checked
  const picks = await checkApi(problems, info);
  if (picks) {
    const games = checkCoverage(picks, tomorrow, problems, info);
    await checkEspn(games, tomorrow, problems, info);
  }
  if (!MORNING) await checkBrowser(picks || [], tomorrow, problems, info);

  console.log(info.join('\n'));
  if (OUT) {
    // Picks email shows this — no separate email, and don't fail the job.
    require('fs').writeFileSync(OUT, JSON.stringify({ problems, info, ranAt: new Date().toISOString() }, null, 2));
    console.log(`[app-check] ${problems.length} problem(s) saved to ${OUT} for the picks email.`);
    return;
  }
  if (!problems.length) { console.log('[app-check] all good — no email.'); return; }
  console.log(`[app-check] ${problems.length} problem(s):\n- ${problems.join('\n- ')}`);
  await email(problems, info);
  process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
