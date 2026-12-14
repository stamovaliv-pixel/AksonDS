import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization,x-client-info,apikey,content-type",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const auth = req.headers.get("Authorization") || "";
  const userClient = createClient(url, anon, { global: { headers: { Authorization: auth } } });
  const { data: userData, error: userError } = await userClient.auth.getUser();
  if (userError || !userData.user) return json({ error: "Требуется авторизация." }, 401);

  const db = createClient(url, service, { auth: { persistSession: false } });
  const { data: profile } = await db.from("profiles").select("role,is_blocked")
    .eq("id", userData.user.id).maybeSingle();
  if (!profile || profile.is_blocked || !["admin", "operator"].includes(profile.role)) {
    return json({ error: "Недостаточно прав." }, 403);
  }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const bookingId = String(body.booking_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) return json({ error: "Invalid booking_id" }, 400);

  const { data: link, error: linkError } = await db.from("puls_booking_links")
    .select("puls_request_id,registry_file_name")
    .eq("dockslot_booking_id", bookingId)
    .maybeSingle();
  if (linkError) return json({ error: linkError.message }, 500);
  if (!link) return json({ ok: true, not_linked: true });

  const webhookUrl = Deno.env.get("PULS_WEBHOOK_URL") || "";
  const secret = Deno.env.get("PULS_WEBHOOK_SECRET") || "";
  if (!webhookUrl || !secret) return json({ error: "PULSE webhook is not configured" }, 503);

  const action = String(body.action || "upsert");
  const payload: Record<string, unknown> = {
    action,
    request_id: link.puls_request_id,
  };

  if (action !== "cancel") {
    const { data: booking, error } = await db.from("bookings")
      .select("slot_date,slot_hour,comment,registry_file_url,status")
      .eq("id", bookingId)
      .maybeSingle();
    if (error || !booking) return json({ error: "DockSlot booking not found" }, 404);

    if (booking.status !== "active") {
      payload.action = "cancel";
      // Cancelling a booking never means deleting the registry on either side.
      payload.registry_action = "keep";
    } else {
      const path = typeof booking.registry_file_url === "string" ? booking.registry_file_url.trim() : "";
      const requestedRegistryAction = typeof body.registry_action === "string"
        ? body.registry_action.trim().toLowerCase()
        : "";
      if (requestedRegistryAction && !["keep", "replace", "delete"].includes(requestedRegistryAction)) {
        return json({ error: "Invalid registry_action. Use keep, replace or delete." }, 400);
      }
      if (requestedRegistryAction === "delete" && path) {
        return json({ error: "Сначала удалите реестр из записи DockSlot, затем отправьте явное удаление в ПУЛЬС." }, 409);
      }
      if (requestedRegistryAction === "replace" && !path) {
        return json({ error: "registry_action=replace requires an attached DockSlot registry." }, 409);
      }
      payload.arrival_date = booking.slot_date;
      payload.slot_hour = booking.slot_hour;
      payload.comment = booking.comment || "";

      if (requestedRegistryAction === "delete") {
        payload.registry_action = "delete";
      } else if (requestedRegistryAction === "keep") {
        payload.registry_action = "keep";
      } else if (path) {
        const { data: signed, error: signError } = await db.storage.from("registries").createSignedUrl(path, 120);
        if (signError || !signed?.signedUrl) return json({ error: "Не удалось подготовить ссылку на реестр." }, 502);
        payload.registry_action = "replace";
        payload.registry_url = signed.signedUrl;
        payload.registry_name = link.registry_file_name || path.split("/").pop() || "registry.xlsx";
      } else {
        // Empty registry_file_url means no new file was supplied, not a delete request.
        payload.registry_action = "keep";
      }
    }
  }

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-dockslot-webhook-secret": secret },
    body: JSON.stringify(payload),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return json({ error: result.error || `PULSE HTTP ${response.status}` }, 502);

  await db.from("puls_booking_links").update({
    last_source: "dockslot",
    sync_version: Date.now(),
    updated_at: new Date().toISOString(),
  }).eq("dockslot_booking_id", bookingId);

  return json({ ok: true, result, registry_action: payload.registry_action || "keep" });
});
