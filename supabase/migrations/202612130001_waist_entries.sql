-- Waist circumference log (measured around the belly at navel height).
-- Stored in centimetres, one measurement per owner per Melbourne day; owner-only RLS.
create table if not exists public.waist_entries (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id),
  entry_date date not null,
  waist_cm numeric(5,1) not null check (waist_cm >= 30 and waist_cm <= 300),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, entry_date)
);
alter table public.waist_entries enable row level security;
alter table public.waist_entries force row level security;
revoke all on public.waist_entries from anon;
grant select, insert, update, delete on public.waist_entries to authenticated;
create policy waist_owner_select on public.waist_entries
  for select to authenticated using (owner_id = (select auth.uid()));
create policy waist_owner_insert on public.waist_entries
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy waist_owner_update on public.waist_entries
  for update to authenticated using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
create policy waist_owner_delete on public.waist_entries
  for delete to authenticated using (owner_id = (select auth.uid()));
