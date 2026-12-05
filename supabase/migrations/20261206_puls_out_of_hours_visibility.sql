-- PULSE return-from-BE bookings may exist outside the regular DockSlot timetable.
-- They remain visible operational records, but do not consume standard slot capacity.
-- Only service-role writes with the dedicated integration type use this exception.
do $migration$
declare
  v_definition text;
  v_marker text := $marker$  if new.status is distinct from 'active' then
    return new;
  end if;

  select slot_start_hour, slot_end_hour, slots_per_hour, reserve_slots_per_hour,$marker$;
  v_replacement text := $replacement$  if new.status is distinct from 'active' then
    return new;
  end if;

  -- Dedicated PULSE integration records are operational visibility entries, not
  -- capacity reservations. They may use hours outside app_settings timetable.
  -- The dedicated type guard and service-role-only Edge Function protect this path.
  if v_role = 'service'
     and coalesce(to_jsonb(new) -> 'supply_types', '[]'::jsonb) = '["puls_return_be"]'::jsonb then
    select slot_start_hour, slot_end_hour into v_start_hour, v_end_hour
    from public.app_settings where id = 1 for share;
    if new.slot_hour < coalesce(v_start_hour, 9) or new.slot_hour > coalesce(v_end_hour, 16) then
      if new.slot_date is null or new.slot_hour is null or new.profile_id is null
         or new.slot_hour < 0 or new.slot_hour > 23 then
        raise exception 'Некорректные дата, время или профиль интеграционной записи.' using errcode = '23514';
      end if;
      if coalesce(new.order_type, '') not in ('order', 'upd', 'etrn') then
        raise exception 'Недопустимый тип документа.' using errcode = '23514';
      end if;
      if length(coalesce(new.order_number, '')) > 200 or length(coalesce(new.comment, '')) > 5000 then
        raise exception 'Номер документа или комментарий превышает допустимую длину.' using errcode = '23514';
      end if;
      v_path := new.registry_file_url;
      if v_path is not null and (v_path ~* '^https?://' or v_path ~ '(^|/)\.\.(/|$)' or left(v_path, 1) = '/' or position(chr(92) in v_path) > 0) then
        raise exception 'В поле реестра должен храниться путь объекта приватного хранилища.' using errcode = '23514';
      end if;
      return new;
    end if;
  end if;

  select slot_start_hour, slot_end_hour, slots_per_hour, reserve_slots_per_hour,$replacement$;
begin
  select pg_get_functiondef('public.validate_booking_server_side()'::regprocedure) into v_definition;
  if position(v_marker in v_definition) = 0 then
    raise exception 'Не найден ожидаемый фрагмент validate_booking_server_side(); миграция остановлена.';
  end if;
  if position('Dedicated PULSE integration records are operational visibility entries' in v_definition) > 0 then
    raise notice 'PULSE out-of-hours exception already installed.';
    return;
  end if;
  v_definition := replace(v_definition, v_marker, v_replacement);
  execute v_definition;
end;
$migration$;
