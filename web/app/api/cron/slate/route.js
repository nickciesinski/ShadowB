import { NextResponse } from 'next/server';

// Fires the slate build on time, which GitHub's own scheduler does not.
//
// Measured GitHub scheduled-run lag on this repo: 39 min one night, 393 min
// the next, 13.6 h at worst. workflow_dispatch runs are exempt from that
// delay entirely — they start immediately. Vercel Hobby cron is ±59 min,
// which is bounded and predictable, so scheduling an hour early lands the
// slate before it is needed. See reference_github_cron_lag.
//
// Env required (Vercel project settings):
//   CRON_SECRET        Vercel sends this as `Authorization: Bearer <secret>`
//   GH_DISPATCH_TOKEN  GitHub PAT with `actions: write` on nickciesinski/ShadowB
export const dynamic = 'force-dynamic';

const REPO = 'nickciesinski/ShadowB';
// 2026-12-02 — the soccer system's closing-price job had the same GitHub-lag
// problem (scheduled before kickoffs, run after them). ?repo=soccer starts a
// workflow there instead. GH_DISPATCH_TOKEN needs actions:write on that repo too.
const SOCCER_REPO = 'nickciesinski/ShadowB-Soccer';
const SOCCER_ALLOWED = new Set(['snapshot.yml']);
const DEFAULT_WORKFLOW = 'morning-chain.yml';

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  const auth = request.headers.get('authorization');
  // Fail closed. An unset secret must not leave the route open — this endpoint
  // can start a pipeline, so an unauthenticated caller could spam builds.
  if (!secret || auth !== `Bearer ${secret}`) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  const token = process.env.GH_DISPATCH_TOKEN;
  if (!token) {
    return NextResponse.json({ ok: false, error: 'GH_DISPATCH_TOKEN not set' }, { status: 500 });
  }

  const url = new URL(request.url);
  const workflow = url.searchParams.get('workflow') || DEFAULT_WORKFLOW;
  const soccer = url.searchParams.get('repo') === 'soccer';
  const repo = soccer ? SOCCER_REPO : REPO;
  // Allowlist: this route may only start the pipeline workflows, never an
  // arbitrary one supplied in a query string.
  const ALLOWED = new Set(['morning-chain.yml', 'evening-digest.yml', 'final-card.yml', 'app-check.yml', 'trigger19.yml', 'x-bot.yml']);
  if (!(soccer ? SOCCER_ALLOWED : ALLOWED).has(workflow)) {
    return NextResponse.json({ ok: false, error: `workflow not allowed: ${workflow}` }, { status: 400 });
  }

  // 2026-11-30 — Pacific-time gate. Vercel cron only speaks UTC, so a fixed
  // "9 PM PT" job drifted to 8 PM when clocks fell back. Each evening job is now
  // listed twice in vercel.json (once per UTC offset) with ?ptHour=N, and only
  // the copy that lands in hour N Pacific actually starts the workflow. Vercel
  // fires within the scheduled hour, so this holds all year. No ptHour = always run.
  // ?ukHour=N does the same on UK time, for the soccer kickoff windows.
  for (const [param, timeZone] of [['ptHour', 'America/Los_Angeles'], ['ukHour', 'Europe/London']]) {
    const raw = url.searchParams.get(param);
    if (raw === null) continue;
    const want = Number(raw);
    const nowHour = Number(new Intl.DateTimeFormat('en-US', {
      timeZone, hour: 'numeric', hourCycle: 'h23',
    }).format(new Date()));
    if (nowHour !== want) {
      return NextResponse.json({ ok: true, workflow, skipped: `${param} is ${nowHour}, runs at ${want}` });
    }
  }

  // 2026-12-25 — never start the same workflow twice in a row. Vercel sometimes
  // fires a cron well after its listed time (the 03:30 UTC app-check copy landed
  // at 04:16 = 8:16 PM PT every night), so BOTH copies of a ptHour pair passed
  // the gate above and Nick got the alert email twice. If this workflow already
  // started in the last 90 min, skip. The closest legit repeats are 2 h apart.
  const gh = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  // 2026-12-31 — x-bot.yml is exempt: a hand-run test of the bot (a dry run)
  // within 90 min of the 9 AM post made this check skip the real post that day.
  // The bot itself never posts twice for a date (it checks x_posts first).
  if (workflow !== 'x-bot.yml') try {
    const since = new Date(Date.now() - 90 * 60e3).toISOString().replace(/\.\d+Z$/, 'Z');
    const r = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/runs?created=%3E%3D${since}&per_page=1`,
      { headers: gh, cache: 'no-store' }
    );
    if (r.ok) {
      const j = await r.json();
      if (j.total_count > 0) {
        return NextResponse.json({ ok: true, workflow, skipped: 'already started in the last 90 min' });
      }
    } // can't check -> start it anyway; a missed run is worse than a double one
  } catch (_) { /* same: fall through and start it */ }

  try {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`,
      {
        method: 'POST',
        headers: { ...gh, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main' }),
      }
    );
    // 204 No Content is success for this endpoint.
    if (res.status !== 204) {
      const body = await res.text();
      return NextResponse.json(
        { ok: false, workflow, status: res.status, error: body.slice(0, 500) },
        { status: 502 }
      );
    }
    return NextResponse.json({ ok: true, workflow, dispatchedAt: new Date().toISOString() });
  } catch (err) {
    return NextResponse.json({ ok: false, workflow, error: String(err && err.message) }, { status: 502 });
  }
}
