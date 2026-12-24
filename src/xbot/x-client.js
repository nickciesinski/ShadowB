'use strict';
/**
 * src/xbot/x-client.js — the few X API v2 calls the bot needs, signed with
 * OAuth 1.0a user context (Nick's own account).
 *
 * Env (GitHub secrets): X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET.
 * Pricing (pay-per-use, read 2026-12-24): post $0.015, post with a link $0.20,
 * reading your own mentions/posts $0.001 each. The bot never posts links.
 */
const crypto = require('crypto');

const API = 'https://api.x.com/2';

function creds() {
  const c = {
    key: process.env.X_API_KEY, secret: process.env.X_API_SECRET,
    token: process.env.X_ACCESS_TOKEN, tokenSecret: process.env.X_ACCESS_SECRET,
  };
  return (c.key && c.secret && c.token && c.tokenSecret) ? c : null;
}

const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

function authHeader(method, url, query, c) {
  const oauth = {
    oauth_consumer_key: c.key,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: c.token,
    oauth_version: '1.0',
  };
  const params = { ...query, ...oauth };
  const paramStr = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(String(params[k]))}`).join('&');
  const base = [method.toUpperCase(), enc(url), enc(paramStr)].join('&');
  const signingKey = `${enc(c.secret)}&${enc(c.tokenSecret)}`;
  oauth.oauth_signature = crypto.createHmac('sha1', signingKey).update(base).digest('base64');
  return 'OAuth ' + Object.keys(oauth).sort().map((k) => `${enc(k)}="${enc(oauth[k])}"`).join(', ');
}

async function call(method, pathname, { query = {}, body } = {}) {
  const c = creds();
  if (!c) throw new Error('X API keys not set (X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_SECRET)');
  const url = `${API}${pathname}`;
  const qs = Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
  const res = await fetch(url + qs, {
    method,
    headers: {
      Authorization: authHeader(method, url, query, c),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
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

module.exports = { creds, authHeader, postTweet, mentions, myRecentPosts, me };
