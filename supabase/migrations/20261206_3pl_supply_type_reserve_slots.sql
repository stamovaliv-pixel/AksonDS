-- Add the dedicated 3PL supply type and make it reserve-slot eligible exactly like Заказ ИМ.
-- Run once in Supabase SQL Editor for the DockSlot project.
-- Existing bookings and supplier registration rules are not changed.

alter type public.supply_type add value if not exists '3pl';

-- Publish the new type in the editable DockSlot supply-type catalogue.
update public.app_settings
set supply_types = coalesce(supply_types, '[]'::jsonb) || jsonb_build_array(
  jsonb_build_object('id', '3pl', 'name', '3PL')
)
where id = 1
  and not coalesce(supply_types, '[]'::jsonb) @> '[{"id":"3pl"}]'::jsonb;

-- Extend the live server-side capacity logic without replacing its current definitions:
-- a booking consumes a reserve slot only when its sole supply type is orders_im or 3pl.
do $migration$
declare
  v_definition text;
  v_old_token text := '= ''orders_im''';
  v_new_token text := 'in (''orders_im'', ''3pl'')';
  v_old_count integer;
begin
  -- Booking validator: include 3PL in eligible reserve-only types.
  v_definition := pg_get_functiondef('public.validate_booking_server_side()'::regprocedure);

  -- The supply_type column is an enum; cast to text before coalescing with an empty string.
  v_definition := replace(
    v_definition,
    'coalesce(new.supply_type, '''') = ''orders_im''',
    'coalesce(new.supply_type::text, '''') = ''orders_im'''
  );
  v_old_count := (length(v_definition) - length(replace(v_definition, v_old_token, ''))) / length(v_old_token);

  if v_old_count > 0 then
    v_definition := replace(v_definition, v_old_token, v_new_token);
    execute v_definition;
  elsif position(v_new_token in v_definition) = 0 then
    raise exception 'Не найдены проверки orders_im в validate_booking_server_side(); обновление остановлено.';
  end if;

  -- Supplier occupancy RPC must calculate reserve_used/main_used using the same rule.
  v_definition := pg_get_functiondef('public.get_slot_occupancy(date)'::regprocedure);
  v_old_count := (length(v_definition) - length(replace(v_definition, v_old_token, ''))) / length(v_old_token);

  if v_old_count > 0 then
    v_definition := replace(v_definition, v_old_token, v_new_token);
    execute v_definition;
  elsif position(v_new_token in v_definition) = 0 then
    raise exception 'Не найдены проверки orders_im в get_slot_occupancy(); обновление остановлено.';
  end if;
end;
$migration$;

-- Verify the catalogue contains 3PL. Capacity function checks are verified by inspecting
-- the live definitions; the migration preserves all other validation and permission logic.
do $verify$
declare
  v_types jsonb;
  v_validate text;
  v_occupancy text;
begin
  select supply_types::jsonb into v_types
  from public.app_settings
  where id = 1;

  if not coalesce(v_types, '[]'::jsonb) @> '[{"id":"3pl","name":"3PL"}]'::jsonb then
    raise exception 'Тип поставки 3PL не найден в app_settings.supply_types.';
  end if;

  v_validate := pg_get_functiondef('public.validate_booking_server_side()'::regprocedure);
  v_occupancy := pg_get_functiondef('public.get_slot_occupancy(date)'::regprocedure);

  if position('''3pl''' in v_validate) = 0 or position('''3pl''' in v_occupancy) = 0 then
    raise exception 'Не удалось подтвердить правило резервных слотов для 3PL.';
  end if;
end;
$verify$;
