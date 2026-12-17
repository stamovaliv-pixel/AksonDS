-- DockSlot: ensure app_settings.gate_count exists and is visible to the Supabase REST API.
-- Safe to execute more than once, including after the initial gate-count migration.
begin;

alter table public.app_settings
  add column if not exists gate_count integer;

alter table public.app_settings
  alter column gate_count set default 10;

update public.app_settings
set gate_count = 10
where gate_count is null;

alter table public.app_settings
  alter column gate_count set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.app_settings'::regclass
      and conname = 'app_settings_gate_count_range_check'
  ) then
    alter table public.app_settings
      add constraint app_settings_gate_count_range_check
      check (gate_count between 1 and 10);
  end if;
end
$$;

-- Ask PostgREST (Supabase REST API) to reload its schema cache after commit.
notify pgrst, 'reload schema';

commit;
