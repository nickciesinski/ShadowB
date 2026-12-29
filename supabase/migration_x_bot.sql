-- 2026-12-24 — tables for the X (Twitter) bot (scripts/x-bot.js).
-- New tables only; nothing existing is touched. Idempotent.

create table if not exists public.x_posts (
  id          bigserial primary key,
  kind        text not null check (kind in ('card', 'recap')),
  slate_date  date not null,
  tweet_id    text unique,
  reply_to    text,
  pick_ids    text[] not null default '{}',
  body        text not null,
  rules_week  date,
  created_at  timestamptz not null default now()
);
create index if not exists x_posts_slate_idx on public.x_posts (kind, slate_date);

create table if not exists public.x_bot_rules (
  week_start  date primary key,
  rules       jsonb not null,
  created_at  timestamptz not null default now()
);

create table if not exists public.x_reply_drafts (
  mention_id   text primary key,
  author       text,
  comment      text,
  in_reply_to  text,
  draft        text,
  skipped      boolean not null default false,
  reason       text,
  created_at   timestamptz not null default now(),
  emailed_at   timestamptz
);

create table if not exists public.x_bot_voice (
  tweet_id    text primary key,
  body        text not null,
  created_at  timestamptz not null default now()
);

create table if not exists public.x_bot_state (
  key         text primary key,
  value       text,
  updated_at  timestamptz not null default now()
);

alter table public.x_posts        enable row level security;
alter table public.x_bot_rules    enable row level security;
alter table public.x_reply_drafts enable row level security;
alter table public.x_bot_voice    enable row level security;
alter table public.x_bot_state    enable row level security;

-- 2026-12-27 — pick of the day + the fact a Claude scheduled task writes for it.
create table if not exists public.x_post_drafts (
  slate_date       date primary key,
  pick_id          text not null,
  chosen_at        timestamptz not null default now(),
  fact             text,
  line             text,
  fact_source      text,
  fact_written_at  timestamptz
);
alter table public.x_post_drafts enable row level security;

-- 2026-12-29 — per-post cost (X post + Claude tokens), Nick asked for the logging.
alter table public.x_posts add column if not exists cost jsonb;
