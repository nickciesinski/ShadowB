import { NextResponse } from 'next/server';
import crypto from 'crypto';

// One-time "connect the X bot" link. Opens X's own approval page for the bot's
// account (OAuth 2.0 with PKCE — X turned off the older key type for new apps).
// The callback (../callback) stores the login in Supabase for scripts/x-bot.js.
// Safe to leave live: anyone who opens it can only approve their OWN X account,
// and the callback refuses any account other than X_BOT_USERNAME.
//
// Vercel env: X_CLIENT_ID, X_CLIENT_SECRET, X_BOT_USERNAME, SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY. Optional X_CALLBACK_URL (defaults to this site's
// /api/x/callback; must match the Callback URI set in X's console exactly).
export const dynamic = 'force-dynamic';

const SCOPES = 'tweet.read tweet.write users.read offline.access';
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function GET(request) {
  const clientId = process.env.X_CLIENT_ID;
  if (!clientId || !process.env.X_BOT_USERNAME) {
    return new NextResponse('X_CLIENT_ID and X_BOT_USERNAME must be set in Vercel first.', { status: 500 });
  }
  const callback = process.env.X_CALLBACK_URL || `${new URL(request.url).origin}/api/x/callback`;
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  const url = new URL('https://x.com/i/oauth2/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: callback,
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();

  const res = NextResponse.redirect(url.toString());
  const cookie = { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/x', maxAge: 600 };
  res.cookies.set('x_pkce_verifier', verifier, cookie);
  res.cookies.set('x_oauth_state', state, cookie);
  return res;
}
