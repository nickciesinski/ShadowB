'use strict';
/**
 * src/xbot/x-client.js — the few X API v2 calls the bot needs, as Nick's own
 * account, using OAuth 2.0 user tokens.
 *
 * 2026-12-26: X turned off OAuth 1.0a for newly created apps (and retires it
 * for everyone on 2027-03-31), so a new app only has a Client ID + Secret.
 * Nick approves the bot once at /api/x/connect on the web app; the callback
 * saves the tokens to Supabase `x_bot_state`. Access tokens last 2 hours and
 * refresh tokens are SINGLE-USE: every refresh returns a new one, which is
 * saved before anything else happens. Workflow concurrency (x-bot.yml) keeps
 * two runs from refreshing at once.
 *
 * Env: X_CLIENT_ID, X_CLIENT_SECRET. Pricing (read 2026-12-24): post $0.015,
 * post with a link $0.20, own mentions/posts $0.001 each. No links are posted.
 */
const API = 'https://api.x.com/2';
const TOKEN_URL = 'https://api.x.com/2/oauth2/token';

let store = null; // { load(keys) -> {key: value}, save(rowsObj) }
function configure(s) { store = s; }

function clientCreds() {
  const id = process.env.X_CLIENT_ID;
  const secret = process.env.X_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

async function refresh(refreshToken, fetchImpl = fetch) {
  const c = clientCreds();
  if (!c) throw new Error('X_CLIENT_ID / X_CLIENT_SECRET not set');
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${c.id}:${c.secret}`).toString('base64')}`,
    },
    body: new URLSearchParams({ refresh_token: refreshToken, grant_type: 'refresh_token' }).toString(),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`X token refresh failed (${res.status}): ${(json && (json.error_description || json.error)) || 'no token'} — open /api/x/connect again`);
  }
  return json;
}

/** A valid access token, refreshing (and saving the new refresh token) when needed. */
async function accessToken({ now = Date.now(), fetchImpl = fetch } = {}) {
  if (!store) throw new Error('x-client: no token store configured');
  const s = await store.load(['x_access_token', 'x_access_expires', 'x_refresh_token']);
  const exp = Date.parse(s.x_access_expires || 0);
  if (s.x_access_token && Number.isFinite(exp) && exp - now > 5 * 60 * 1000) return s.x_access_token;
  if (!s.x_refresh_token) throw new Error('X bot is not connected yet — open /api/x/connect on the web app');
  const tok = await refresh(s.x_refresh_token, fetchImpl);
  // Save first: the old refresh token is already dead.
  await store.save({
    x_refresh_token: tok.refresh_token || s.x_refresh_token,
    x_access_token: tok.access_token,
    x_access_expires: new Date(now + (Number(tok.expires_in) || 7200) * 1000).toISOString(),
  });
  return tok.access_token;
}

async function call(method, pathname, { query = {}, body } = {}) {
  const token = await accessToken();
  const qs = Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
  const res = await fetch(`${API}${pathname}${qs}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
  if (!res.ok) throw new Error(`X API ${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

async function me() { return (await call('GET', '/users/me')).data; }

async function postTweet(text, { replyTo } = {}) {
  const body = { text };
  if (replyTo) body.reply = { in_reply_to_tweet_id: String(replyTo) };
  return (await call('POST', '/tweets', { body })).data; // { id, text }
}

async function mentions(userId, { sinceId, max = 50 } = {}) {
  const query = {
    max_results: String(Math.min(Math.max(max, 5), 100)),
    'tweet.fields': 'author_id,conversation_id,in_reply_to_user_id,referenced_tweets,created_at',
    expansions: 'author_id',
    'user.fields': 'username',
  };
  if (sinceId) query.since_id = String(sinceId);
  return call('GET', `/users/${userId}/mentions`, { query });
}

async function myRecentPosts(userId, max = 50) {
  const query = { max_results: String(Math.min(Math.max(max, 5), 100)), exclude: 'retweets,replies' };
  return call('GET', `/users/${userId}/tweets`, { query });
}

module.exports = { configure, clientCreds, refresh, accessToken, postTweet, mentions, myRecentPosts, me };
