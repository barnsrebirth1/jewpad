-- Drop history shown on the JewPad site. Anyone can read; only the bot (secret key) can write.
create table if not exists public.jewpad_drops (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  spent_sol numeric,
  burned numeric,
  dropped numeric,
  holders int,
  sigs text[]
);
alter table public.jewpad_drops enable row level security;
drop policy if exists "anyone can read drops" on public.jewpad_drops;
create policy "anyone can read drops" on public.jewpad_drops for select to anon using (true);
