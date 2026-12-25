-- User blocking and reports on comments, chat messages and stories.
-- Safe to run more than once. Only the server (service role) reads this table.
create table if not exists public.user_blocks (
  id uuid primary key default gen_random_uuid(),
  blocker_subscription_id uuid not null references public.subscriptions(id) on delete cascade,
  blocked_subscription_id uuid not null references public.subscriptions(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (blocker_subscription_id, blocked_subscription_id),
  check (blocker_subscription_id <> blocked_subscription_id)
);
create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_subscription_id);
alter table public.user_blocks enable row level security;
revoke all on public.user_blocks from anon, authenticated;

alter table public.company_reports
  add column if not exists content_type text,
  add column if not exists content_id text;
