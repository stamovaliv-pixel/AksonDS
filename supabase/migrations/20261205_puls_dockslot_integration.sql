-- PULSE <-> DockSlot integration foundation.
-- Apply only after reviewing the deployment guide. All timestamps use Moscow calendar dates.
begin;

create table if not exists public.puls_be_profile_map (
  puls_business_unit_id uuid primary key,
  dockslot_profile_id uuid not null references public.profiles(id),
  display_name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.puls_be_profile_map enable row level security;
revoke all on public.puls_be_profile_map from anon, authenticated;
grant select, insert, update, delete on public.puls_be_profile_map to service_role;

create table if not exists public.puls_booking_links (
  id uuid primary key default gen_random_uuid(),
  puls_request_id uuid not null unique,
  puls_request_no bigint,
  dockslot_booking_id uuid not null unique references public.bookings(id) on delete cascade,
  puls_business_unit_id uuid not null,
  arrival_date date not null,
  slot_hour integer not null check (slot_hour between 0 and 23),
  display_name text not null,
  registry_file_name text,
  sync_version bigint not null default 1,
  last_source text not null default 'puls' check (last_source in ('puls','dockslot')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists puls_booking_links_arrival_idx
  on public.puls_booking_links(arrival_date, slot_hour);
alter table public.puls_booking_links enable row level security;
revoke all on public.puls_booking_links from anon, authenticated;
grant select, insert, update, delete on public.puls_booking_links to service_role;

-- Reserve a dedicated type in the settings catalogue. Supplier UI must filter it out;
-- a server-side trigger below also prevents supplier-created use.
update public.app_settings
set supply_types = (
  select coalesce(jsonb_agg(item), '[]'::jsonb)
  from (
    select value as item
    from jsonb_array_elements(coalesce(supply_types::jsonb, '[]'::jsonb))
    where coalesce(value->>'id','') <> 'puls_return_be'
    union all
    select '{"id":"puls_return_be","name":"Возврат с БЕ","integration_only":true}'::jsonb
  ) t
)
where id = 1;

create or replace function public.guard_puls_return_be_type()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_types jsonb;
  v_has_puls_type boolean := false;
begin
  v_types := coalesce(to_jsonb(new)->'supply_types', '[]'::jsonb);
  if jsonb_typeof(v_types) = 'array' then
    v_has_puls_type := v_types @> '["puls_return_be"]'::jsonb;
  end if;
  v_has_puls_type := v_has_puls_type
    or coalesce(to_jsonb(new)->>'supply_type','') = 'puls_return_be';

  if v_has_puls_type and auth.uid() is not null then
    if tg_op = 'UPDATE'
       and coalesce(to_jsonb(old)->'supply_types', '[]'::jsonb) @> '["puls_return_be"]'::jsonb
       and exists (
         select 1 from public.puls_booking_links l
         where l.dockslot_booking_id = old.id
       )
       and coalesce(public.current_app_role(), '') in ('admin','operator') then
      null; -- Editing an existing, linked integration booking is permitted for staff.
    else
      raise exception 'Тип «Возврат с БЕ» доступен только интеграции ПУЛЬС.'
        using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.guard_puls_return_be_type() from public, anon, authenticated;
drop trigger if exists bookings_guard_puls_return_be on public.bookings;
create trigger bookings_guard_puls_return_be
before insert or update of supply_type, supply_types on public.bookings
for each row execute function public.guard_puls_return_be_type();

-- The per-supplier active-booking cap is not applicable to service-role integration
-- writes. Slot capacity remains enforced by validate_booking_server_side().
create or replace function public.check_user_booking_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_count bigint;
  v_today date := timezone('Europe/Moscow', now())::date;
begin
  if auth.uid() is null then
    return new;
  end if;
  if new.profile_id is null then
    raise exception 'Не указан поставщик для бронирования.' using errcode = '23514';
  end if;
  perform pg_advisory_xact_lock(hashtext(new.profile_id::text), 841031);
  select count(*) into v_count
  from public.bookings b
  where b.profile_id = new.profile_id
    and b.slot_date >= v_today
    and b.status = 'active';
  if v_count >= 30 then
    raise exception 'Превышен лимит активных записей (максимум 30)' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.check_user_booking_limit() from public, anon, authenticated;

commit;
