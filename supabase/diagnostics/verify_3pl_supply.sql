-- Read-only verification for the 3PL supply type in DockSlot.
select 'enum_supply_type' as check_name, enumlabel as result
from pg_enum
where enumtypid = 'public.supply_type'::regtype
  and enumlabel = '3pl'
union all
select 'app_settings.supply_types', item::text
from public.app_settings s
cross join lateral jsonb_array_elements(coalesce(s.supply_types::jsonb, '[]'::jsonb)) item
where s.id = 1 and item->>'id' = '3pl'
union all
select 'validate_booking_server_side()',
       case when position('''3pl''' in pg_get_functiondef('public.validate_booking_server_side()'::regprocedure)) > 0
            then '3pl rule present' else '3pl rule missing' end
union all
select 'get_slot_occupancy(date)',
       case when position('''3pl''' in pg_get_functiondef('public.get_slot_occupancy(date)'::regprocedure)) > 0
            then '3pl rule present' else '3pl rule missing' end;
