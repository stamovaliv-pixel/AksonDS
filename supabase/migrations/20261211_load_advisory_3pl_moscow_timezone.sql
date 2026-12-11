-- DockSlot: unify 3PL reserve classification and forecasting timezone.
-- Run once in Supabase SQL Editor against the production database.
-- The patch reads the current live function definitions and changes only verified fragments.
-- It preserves function signatures, SECURITY DEFINER settings, ownership and existing grants.

DO $patch_load_advisory_20261211$
DECLARE
  v_definition text;
  v_old text;
  v_new text;
  v_count integer;
BEGIN
  v_definition := pg_get_functiondef(
    'public.load_advisory_forecast_for_period(date,integer,smallint,text,integer)'::regprocedure
  );

  -- Current/actual and historical classifications must match get_slot_occupancy():
  -- only a single-type orders_im or 3pl booking consumes the reserve pool.
  v_old := $old$and (to_jsonb(b) -> 'supply_types' ->> 0) = 'orders_im'$old$;
  v_new := $new$and (to_jsonb(b) -> 'supply_types' ->> 0) in ('orders_im', '3pl')$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'Ожидалось 2 проверки supply_types для bookings alias b, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$coalesce(to_jsonb(b) ->> 'supply_type', '') = 'orders_im'$old$;
  v_new := $new$coalesce(to_jsonb(b) ->> 'supply_type', '') in ('orders_im', '3pl')$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 4 THEN
    RAISE EXCEPTION 'Ожидалось 4 проверки supply_type для bookings alias b, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$and (to_jsonb(bx) -> 'supply_types' ->> 0) = 'orders_im'$old$;
  v_new := $new$and (to_jsonb(bx) -> 'supply_types' ->> 0) in ('orders_im', '3pl')$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Ожидалась 1 историческая проверка supply_types для alias bx, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$coalesce(to_jsonb(bx) ->> 'supply_type', '') = 'orders_im'$old$;
  v_new := $new$coalesce(to_jsonb(bx) ->> 'supply_type', '') in ('orders_im', '3pl')$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'Ожидалось 2 исторические проверки supply_type для alias bx, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  -- Use the same warehouse/business timezone as get_slot_occupancy().
  v_old := $old$timezone('Asia/Almaty', now())::date$old$;
  v_new := $new$timezone('Europe/Moscow', now())::date$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Ожидалась 1 проверка текущей даты в load_advisory_forecast_for_period, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  v_old := $old$timezone('Asia/Almaty', bx.created_at)::date$old$;
  v_new := $new$timezone('Europe/Moscow', bx.created_at)::date$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Ожидалась 1 проверка исторической даты created_at, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  EXECUTE v_definition;

  -- The outer snapshot function also derives its allowed date horizon from v_today.
  v_definition := pg_get_functiondef(
    'public.get_load_advisory_snapshot(date,date,boolean)'::regprocedure
  );
  v_old := $old$timezone('Asia/Almaty', now())::date$old$;
  v_new := $new$timezone('Europe/Moscow', now())::date$new$;
  v_count := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'Ожидалась 1 проверка текущей даты в get_load_advisory_snapshot, найдено %. Миграция остановлена без изменений.', v_count;
  END IF;
  v_definition := replace(v_definition, v_old, v_new);

  EXECUTE v_definition;

  -- Final guard: fail the transaction if any stale timezone or reserve predicate remains.
  v_definition := pg_get_functiondef(
    'public.load_advisory_forecast_for_period(date,integer,smallint,text,integer)'::regprocedure
  );
  IF position('Asia/Almaty' in v_definition) > 0
     OR position($check$= 'orders_im'$check$ in v_definition) > 0
     OR position($check$in ('orders_im', '3pl')$check$ in v_definition) = 0 THEN
    RAISE EXCEPTION 'Проверка load_advisory_forecast_for_period не пройдена. Транзакция будет отменена.';
  END IF;

  v_definition := pg_get_functiondef(
    'public.get_load_advisory_snapshot(date,date,boolean)'::regprocedure
  );
  IF position('Asia/Almaty' in v_definition) > 0
     OR position($check$timezone('Europe/Moscow', now())::date$check$ in v_definition) = 0 THEN
    RAISE EXCEPTION 'Проверка get_load_advisory_snapshot не пройдена. Транзакция будет отменена.';
  END IF;
END;
$patch_load_advisory_20261211$;

-- Read-only verification after the migration:
SELECT
  p.oid::regprocedure AS function_signature,
  position('Asia/Almaty' in pg_get_functiondef(p.oid)) = 0 AS no_almaty_timezone,
  CASE WHEN p.proname = 'load_advisory_forecast_for_period'
       THEN position($check$in ('orders_im', '3pl')$check$ in pg_get_functiondef(p.oid)) > 0
       ELSE NULL
  END AS includes_3pl_reserve
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('load_advisory_forecast_for_period', 'get_load_advisory_snapshot')
ORDER BY p.proname;
