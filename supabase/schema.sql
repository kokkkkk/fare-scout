-- Fare Scout — Supabase Database Schema & Row-Level Security (RLS)
-- Paste and run this entire script in: Supabase Dashboard -> SQL Editor -> New Query

-- 1. Per-user settings (alert email, currency, threshold preferences)
create table if not exists public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  alert_email text not null,
  telegram_chat_id text,
  connector_api_key text unique,
  plan text not null default 'free' check (plan in ('free', 'pro')),
  max_routes integer not null default 3 check (max_routes >= 1),
  currency text not null default 'CAD',
  home_airport text,
  points_wallet jsonb,
  min_data_points_for_sd integer not null default 14 check (min_data_points_for_sd >= 2),
  fallback_discount_pct numeric not null default 10 check (fallback_discount_pct > 0 and fallback_discount_pct < 100),
  updated_at timestamptz not null default now()
);

-- 2. Per-user tracked routes (simple one-way/round-trip or multi-city)
create table if not exists public.routes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  origin text,
  destination text,
  depart_date date,
  depart_date_end date,
  trip_days integer check (trip_days is null or (trip_days >= 1 and trip_days <= 365)),
  trip_days_max integer check (trip_days_max is null or (trip_days_max >= 1 and trip_days_max <= 365)),
  return_date date,
  legs jsonb,
  extra_legs jsonb,
  max_stops integer check (max_stops is null or max_stops in (0, 1, 2)),
  travel_class smallint not null default 1 check (travel_class between 1 and 4),
  adults smallint not null default 1 check (adults between 1 and 9),
  include_airlines text,
  exclude_airlines text,
  max_duration integer check (max_duration is null or (max_duration >= 60 and max_duration <= 3000)),
  outbound_times text,
  carry_on_bags smallint not null default 0 check (carry_on_bags between 0 and 2),
  checked_bags smallint not null default 0 check (checked_bags between 0 and 2),
  checked_bags_outbound smallint not null default 0 check (checked_bags_outbound between 0 and 2),
  checked_bags_return smallint not null default 0 check (checked_bags_return between 0 and 2),
  fallback_target_price numeric check (fallback_target_price is null or fallback_target_price > 0),
  booked_price numeric check (booked_price is null or booked_price > 0),
  is_paused boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_routes_user_id on public.routes (user_id);

-- 3. Shared anonymous price history keyed by normalized itinerary (saves SerpApi quota across users)
create table if not exists public.price_history (
  id bigint generated always as identity primary key,
  route_key text not null,
  checked_at timestamptz not null default now(),
  price numeric not null check (price > 0),
  typical_low numeric check (typical_low is null or typical_low > 0),
  details jsonb
);

create index if not exists idx_price_history_route_key_checked_at
  on public.price_history (route_key, checked_at);

-- =====================================================================
-- Row-Level Security (RLS)
-- =====================================================================

alter table public.user_settings enable row level security;
alter table public.routes enable row level security;
alter table public.price_history enable row level security;

-- user_settings: users can only read/write their own row
drop policy if exists "Users can view own settings" on public.user_settings;
create policy "Users can view own settings"
  on public.user_settings for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own settings" on public.user_settings;
create policy "Users can insert own settings"
  on public.user_settings for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own settings" on public.user_settings;
create policy "Users can update own settings"
  on public.user_settings for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete own settings" on public.user_settings;
create policy "Users can delete own settings"
  on public.user_settings for delete
  to authenticated
  using (auth.uid() = user_id);

-- routes: users can only read/write their own routes
drop policy if exists "Users can view own routes" on public.routes;
create policy "Users can view own routes"
  on public.routes for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own routes" on public.routes;
create policy "Users can insert own routes"
  on public.routes for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own routes" on public.routes;
create policy "Users can update own routes"
  on public.routes for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete own routes" on public.routes;
create policy "Users can delete own routes"
  on public.routes for delete
  to authenticated
  using (auth.uid() = user_id);

-- price_history: signed-in users can read price stats; only service_role (tracker.py) can write
drop policy if exists "Authenticated users can read price history" on public.price_history;
create policy "Authenticated users can read price history"
  on public.price_history for select
  to authenticated
  using (true);

-- =====================================================================
-- Table Privileges (required alongside RLS in Postgres)
-- =====================================================================

grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on public.user_settings to authenticated, service_role;
grant select, insert, update, delete on public.routes to authenticated, service_role;
grant select on public.price_history to authenticated;
grant all on public.price_history to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;

-- =====================================================================
-- Idempotent Migration for Existing Installations (safe to re-run)
-- =====================================================================

alter table public.user_settings
  add column if not exists home_airport text,
  add column if not exists points_wallet jsonb;

alter table public.routes
  add column if not exists trip_days_max integer check (trip_days_max is null or (trip_days_max >= 1 and trip_days_max <= 365)),
  add column if not exists travel_class smallint not null default 1 check (travel_class between 1 and 4),
  add column if not exists adults smallint not null default 1 check (adults between 1 and 9),
  add column if not exists include_airlines text,
  add column if not exists exclude_airlines text,
  add column if not exists max_duration integer check (max_duration is null or (max_duration >= 60 and max_duration <= 3000)),
  add column if not exists outbound_times text,
  add column if not exists booked_price numeric check (booked_price is null or booked_price > 0),
  add column if not exists is_paused boolean not null default false;
