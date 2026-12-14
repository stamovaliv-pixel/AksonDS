import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-puls-integration-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const isoDate = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
const safeText = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
const sha256Hex = async (bytes: Uint8Array) => {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const expected = Deno.env.get("PULS_DOCKSLOT_SHARED_SECRET") || "";
  const supplied = req.headers.get("x-puls-integration-secret") || "";
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
    crypto.subtle.digest("SHA-256", enc.encode(supplied)),
  ]);
  const same = expected.length > 0 && supplied.length > 0 &&
    Array.from(new Uint8Array(a)).every((v, i) => v === new Uint8Array(b)[i]);
  if (!same) return json({ error: "Unauthorized" }, 401);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const db = createClient(url, serviceKey, { auth: { persistSession: false } });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const action = safeText(body.action, 24);
  const requestId = safeText(body.request_id, 64);
  if (!requestId || !/^[0-9a-f-]{36}$/i.test(requestId)) return json({ error: "Invalid request_id" }, 400);

  if (action === "availability") {
    const arrivalDate = body.arrival_date;
    if (!isoDate(arrivalDate)) return json({ error: "Invalid arrival_date" }, 400);
    const { data: settings, error: settingsError } = await db.from("app_settings")
      .select("slot_start_hour,slot_end_hour,slots_per_hour,reserve_slots_per_hour,booking_excluded_dates,available_days")
      .eq("id", 1).single();
    if (settingsError || !settings) return json({ error: "Не удалось получить настройки DockSlot" }, 503);
    const day = new Date(`${arrivalDate}T12:00:00+03:00`).getDay();
    const availableDays = Array.isArray(settings.available_days) ? settings.available_days : [1,2,3,4,5];
    if (!availableDays.includes(day)) return json({ slots: [], message: "РЦ не принимает машины в этот день." });
    if ((settings.booking_excluded_dates || []).includes(arrivalDate)) return json({ slots: [], message: "На эту дату приёмка закрыта." });

    const { data: bookings, error } = await db.from("bookings")
      .select("slot_hour,supply_type,supply_types")
      .eq("slot_date", arrivalDate).eq("status", "active");
    if (error) return json({ error: "Не удалось проверить занятость DockSlot" }, 503);
    const byHour = new Map<number, { regular: number; reserveEligible: number }>();
    for (const b of bookings || []) {
      const h = Number(b.slot_hour);
      const entry = byHour.get(h) || { regular: 0, reserveEligible: 0 };
      const types = Array.isArray(b.supply_types) && b.supply_types.length ? b.supply_types : [b.supply_type];
      const reserveEligibleOnly = types.length === 1 && ["orders_im", "3pl"].includes(String(types[0] || ""));
      if (reserveEligibleOnly) entry.reserveEligible++; else entry.regular++;
      byHour.set(h, entry);
    }
    const start = Number(settings.slot_start_hour ?? 9);
    const end = Number(settings.slot_end_hour ?? 16);
    const mainCap = Number(settings.slots_per_hour ?? 5);
    const reserveCap = Number(settings.reserve_slots_per_hour ?? 3);
    const slots = [];
    for (let h = start; h <= end; h++) {
      const used = byHour.get(h) || { regular: 0, reserveEligible: 0 };
      const mainUsed = used.regular + Math.max(used.reserveEligible - reserveCap, 0);
      const reserveUsed = Math.min(used.reserveEligible, reserveCap);
      const free = Math.max(0, mainCap - mainUsed) + Math.max(0, reserveCap - reserveUsed);
      if (free > 0) slots.push({ slot_hour: h, time: `${String(h).padStart(2,"0")}:00–${String(h+1).padStart(2,"0")}:00`, remaining: free });
    }
    return json({ arrival_date: arrivalDate, standard_start_hour: start, standard_end_hour: end, slots });
  }

  if (action === "reserve" || action === "update") {
    const arrivalDate = body.arrival_date;
    const slotHour = Number(body.slot_hour);
    const businessUnitId = safeText(body.business_unit_id, 64);
    const comment = safeText(body.comment, 2000);
    const requestNo = Number(body.request_no || 0);
    if (!isoDate(arrivalDate) || !Number.isInteger(slotHour) || slotHour < 0 || slotHour > 23 ||
        !/^[0-9a-f-]{36}$/i.test(businessUnitId)) return json({ error: "Invalid booking fields" }, 400);

    const { data: mapping, error: mapError } = await db.from("puls_be_profile_map")
      .select("dockslot_profile_id,display_name").eq("puls_business_unit_id", businessUnitId).eq("is_active", true).maybeSingle();
    if (mapError || !mapping) return json({ error: "Для этой БЕ не настроено соответствие профилю DockSlot." }, 409);

    const registryUrl = safeText(body.registry_url, 4000);
    const registryName = safeText(body.registry_name, 180);
    const requestedRegistryAction = safeText(body.registry_action, 16).toLowerCase();
    if (requestedRegistryAction && !["keep", "replace", "delete"].includes(requestedRegistryAction)) {
      return json({ error: "Invalid registry_action. Use keep, replace or delete." }, 400);
    }

    // Old PULSE versions send only registry_url/name. An empty URL means KEEP,
    // never delete. Explicit deletion is supported only with registry_action=delete.
    const registryAction = requestedRegistryAction || (registryUrl ? "replace" : "keep");
    if (registryAction === "replace" && !registryUrl) {
      return json({ error: "registry_action=replace requires registry_url." }, 400);
    }
    if (registryAction !== "replace" && registryUrl) {
      return json({ error: `registry_url must be omitted when registry_action=${registryAction}.` }, 400);
    }
    if (action === "reserve" && registryAction === "delete") {
      return json({ error: "A registry cannot be deleted while creating a new booking." }, 400);
    }

    let registryPath: string | null = null;
    if (registryAction === "replace") {
      const ext = (registryName.split(".").pop() || "").toLowerCase();
      if (!registryName || !["xlsx", "xls", "csv", "ods"].includes(ext)) {
        return json({ error: "Недопустимый формат реестра или не указано имя файла." }, 400);
      }
      const fileResponse = await fetch(registryUrl);
      if (!fileResponse.ok) return json({ error: "Не удалось получить реестр из ПУЛЬС." }, 502);
      const file = new Uint8Array(await fileResponse.arrayBuffer());
      if (!file.length || file.length > 20 * 1024 * 1024) return json({ error: "Реестр пустой или превышает 20 МБ." }, 413);

      // Content-addressed path prevents repeated sync deliveries from creating
      // one duplicate object per retry/update.
      const contentHash = await sha256Hex(file);
      registryPath = `puls/${requestId}/${contentHash}.${ext}`;
      const { error: uploadError } = await db.storage.from("registries").upload(registryPath, file, {
        upsert: true,
        contentType: fileResponse.headers.get("content-type") || "application/octet-stream",
      });
      if (uploadError) return json({ error: "Не удалось сохранить реестр в DockSlot." }, 502);
    }

    const { data: existingLink, error: linkLookupError } = await db.from("puls_booking_links")
      .select("dockslot_booking_id,registry_file_name").eq("puls_request_id", requestId).maybeSingle();
    if (linkLookupError) {
      if (registryPath) await db.storage.from("registries").remove([registryPath]);
      return json({ error: linkLookupError.message }, 500);
    }

    if (action === "update" && existingLink?.dockslot_booking_id) {
      const { data: oldBooking, error: oldBookingError } = await db.from("bookings")
        .select("registry_file_url").eq("id", existingLink.dockslot_booking_id).maybeSingle();
      if (oldBookingError || !oldBooking) {
        if (registryPath) await db.storage.from("registries").remove([registryPath]);
        return json({ error: oldBookingError?.message || "Существующая бронь DockSlot не найдена." }, 404);
      }

      const updatePayload: Record<string, unknown> = {
        slot_date: arrivalDate,
        slot_hour: slotHour,
        comment,
      };
      // The key safety rule: KEEP omits registry_file_url from the UPDATE entirely.
      if (registryAction === "replace") updatePayload.registry_file_url = registryPath;
      if (registryAction === "delete") updatePayload.registry_file_url = null;

      const { error: updateError } = await db.from("bookings").update(updatePayload)
        .eq("id", existingLink.dockslot_booking_id);
      if (updateError) {
        if (registryPath && registryPath !== oldBooking.registry_file_url) {
          const { data: pathInUse, error: checkError } = await db.from("bookings")
            .select("id").eq("registry_file_url", registryPath).limit(1).maybeSingle();
          if (!checkError && !pathInUse) await db.storage.from("registries").remove([registryPath]);
        }
        return json({ error: updateError.message }, 409);
      }

      const linkUpdate: Record<string, unknown> = {
        arrival_date: arrivalDate,
        slot_hour: slotHour,
        last_source: "puls",
        sync_version: Date.now(),
        updated_at: new Date().toISOString(),
      };
      if (registryAction === "replace") linkUpdate.registry_file_name = registryName;
      if (registryAction === "delete") linkUpdate.registry_file_name = null;
      const { error: linkUpdateError } = await db.from("puls_booking_links")
        .update(linkUpdate).eq("puls_request_id", requestId);
      if (linkUpdateError) {
        // Keep both objects if the metadata update fails; do not destroy the old copy.
        return json({ error: linkUpdateError.message, booking_updated: true, registry_cleanup: "skipped" }, 500);
      }

      // Remove the previous file only after the booking and integration link are saved.
      let cleanupWarning: string | null = null;
      const oldPath = oldBooking.registry_file_url;
      if ((registryAction === "replace" || registryAction === "delete") && oldPath && oldPath !== registryPath) {
        const { error: removeError } = await db.storage.from("registries").remove([oldPath]);
        if (removeError) cleanupWarning = removeError.message;
      }

      return json({
        ok: true,
        booking_id: existingLink.dockslot_booking_id,
        arrival_date: arrivalDate,
        slot_hour: slotHour,
        registry_action: registryAction,
        ...(cleanupWarning ? { registry_cleanup_warning: cleanupWarning } : {}),
      });
    }

    if (existingLink?.dockslot_booking_id) {
      if (registryPath) await db.storage.from("registries").remove([registryPath]);
      return json({ error: "Для заявки уже существует бронь DockSlot. Используйте update." }, 409);
    }

    const { data: booking, error: bookingError } = await db.from("bookings").insert({
      profile_id: mapping.dockslot_profile_id,
      slot_date: arrivalDate,
      slot_hour: slotHour,
      supply_type: "puls_return_be",
      supply_types: ["puls_return_be"],
      order_type: "order",
      order_number: String(requestNo || requestId.slice(0, 8)),
      registry_file_url: registryPath,
      is_tk: false,
      comment,
      status: "active",
    }).select("id").single();
    if (bookingError || !booking) {
      if (registryPath) await db.storage.from("registries").remove([registryPath]);
      return json({ error: bookingError?.message || "Не удалось создать бронь." }, 409);
    }

    const { error: createLinkError } = await db.from("puls_booking_links").insert({
      puls_request_id: requestId,
      puls_request_no: requestNo || null,
      dockslot_booking_id: booking.id,
      puls_business_unit_id: businessUnitId,
      arrival_date: arrivalDate,
      slot_hour: slotHour,
      display_name: mapping.display_name,
      registry_file_name: registryPath ? registryName : null,
    });
    if (createLinkError) {
      await db.from("bookings").update({ status: "cancelled" }).eq("id", booking.id);
      if (registryPath) await db.storage.from("registries").remove([registryPath]);
      return json({ error: "Бронь создана, но связь не сохранена: " + createLinkError.message }, 500);
    }
    return json({ ok: true, booking_id: booking.id, arrival_date: arrivalDate, slot_hour: slotHour, registry_action: registryPath ? "replace" : "keep" });
  }

  if (action === "cancel") {
    const { data: link } = await db.from("puls_booking_links")
      .select("dockslot_booking_id").eq("puls_request_id", requestId).maybeSingle();
    if (!link) return json({ ok: true, already_cancelled: true });
    const { error } = await db.from("bookings").update({ status: "cancelled" }).eq("id", link.dockslot_booking_id);
    if (error) return json({ error: error.message }, 409);
    await db.from("puls_booking_links").delete().eq("puls_request_id", requestId);
    return json({ ok: true, cancelled: true });
  }

  return json({ error: "Unsupported action" }, 400);
});
