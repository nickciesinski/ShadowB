import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

// X sends Nick back here after he approves the bot (see ../connect). X's code
// expires in 30 seconds, so it is swapped for tokens right away. The tokens
// are saved to Supabase `x_bot_state` (service role only) and never shown.
export const dynamic = 'force-dynamic';

const page = (title, body, status = 200) => new NextResponse(
  `<!doctype html><html><body style="font-family:-apple-system,Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;">`
  + `<h2>${title}</h2><p>${body}</p></body></html>`,
  { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export async function GET(request) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const err = url.searchParams.get('error');
  if (err) return page('Not connected', `X said: ${esc(err)}. Nothing was saved.`, 400);

  const verifier = request.cookies.get('x_pkce_verifier')?.value;
  const expectedState = request.cookies.get('x_oauth_state')?.value;
  if (!code || !state || !verifier || !expectedState || state !== expectedState) {
    return page('Not connected', 'This link expired or was opened in another browser. Open the connect link again.', 400);
  }

  const clientId = process.env.X_CLIENT_ID;
  const clientSecret = process.env.X_CLIENT_SECRET;
  const wantUser = String(process.env.X_BOT_USERNAME || '').replace(/^@/, '').toLowerCase();
  const sbUrl = process.env.SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!clientId || !clientSecret || !wantUser || !sbUrl || !sbKey) {
    return page('Not connected', 'Vercel is missing X_CLIENT_ID, X_CLIENT_SECRET, X_BOT_USERNAME or the Supabase settings.', 500);
  }
  const callback = process.env.X_CALLBACK_URL || `${url.origin}/api/x/callback`;

  const tokenRes = await fetch('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams({ code, grant_type: 'authorization_code', redirect_uri: callback, code_verifier: verifier }).toString(),
  });
  const tok = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tok.access_token || !tok.refresh_token) {
    return page('Not connected', `X refused the login (${tokenRes.status}). Open the connect link again.`, 502);
  }

  const meRes = await fetch('https://api.x.com/2/users/me', { cache: 'no-store', headers: { Authorization: `Bearer ${tok.access_token}` } });
  const me = (await meRes.json().catch(() => ({}))).data || {};
  if (String(me.username || '').toLowerCase() !== wantUser) {
    return page('Not connected', `That was @${esc(me.username)}, not @${esc(wantUser)}. Nothing was saved. Sign in to X as @${esc(wantUser)} and open the link again.`, 403);
  }

  const sb = createClient(sbUrl, sbKey, {
    auth: { persistSession: false },
    global: { fetch: (u, o) => fetch(u, { ...o, cache: 'no-store' }) },
  });
  const now = new Date();
  const rows = [
    { key: 'x_refresh_token', value: tok.refresh_token, updated_at: now.toISOString() },
    { key: 'x_access_token', value: tok.access_token, updated_at: now.toISOString() },
    { key: 'x_access_expires', value: new Date(now.getTime() + (Number(tok.expires_in) || 7200) * 1000).toISOString(), updated_at: now.toISOString() },
    { key: 'x_user_id', value: me.id, updated_at: now.toISOString() },
    { key: 'x_username', value: me.username, updated_at: now.toISOString() },
  ];
  const { error } = await sb.from('x_bot_state').upsert(rows, { onConflict: 'key' });
  if (error) return page('Not connected', `Couldn't save the login: ${esc(error.message)}`, 500);

  const res = page('Connected', `The Shadow Bets bot is connected to @${esc(me.username)}. Nothing has been posted. You can close this tab.`);
  res.cookies.set('x_pkce_verifier', '', { path: '/api/x', maxAge: 0 });
  res.cookies.set('x_oauth_state', '', { path: '/api/x', maxAge: 0 });
  return res;
}
