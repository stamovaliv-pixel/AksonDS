-- DockSlot: configured number of warehouse gates for the admin day dashboard.
-- Safe to apply more than once.
begin;

alter table public.app_settings
  add column if not exists gate_count integer not null default 10;

update public.app_settings
set gate_count = 10
where gate_count is null;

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

commit;
