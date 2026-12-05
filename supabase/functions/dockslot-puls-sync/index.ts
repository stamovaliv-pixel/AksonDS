import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors={ "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"authorization,x-client-info,apikey,content-type", "Access-Control-Allow-Methods":"POST,OPTIONS" };
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
Deno.serve(async(req)=>{
  if(req.method==="OPTIONS") return new Response("ok",{headers:cors});
  if(req.method!=="POST") return json({error:"Method not allowed"},405);
  const url=Deno.env.get("SUPABASE_URL")!, anon=Deno.env.get("SUPABASE_ANON_KEY")!, service=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const auth=req.headers.get("Authorization")||"";
  const userClient=createClient(url,anon,{global:{headers:{Authorization:auth}}});
  const {data:userData,error:userError}=await userClient.auth.getUser();
  if(userError||!userData.user) return json({error:"Требуется авторизация."},401);
  const db=createClient(url,service,{auth:{persistSession:false}});
  const {data:profile}=await db.from("profiles").select("role,is_blocked").eq("id",userData.user.id).maybeSingle();
  if(!profile||profile.is_blocked||!["admin","operator"].includes(profile.role)) return json({error:"Недостаточно прав."},403);
  let body:Record<string,unknown>; try{body=await req.json()}catch{return json({error:"Invalid JSON"},400)}
  const bookingId=String(body.booking_id||"");
  if(!/^[0-9a-f-]{36}$/i.test(bookingId)) return json({error:"Invalid booking_id"},400);
  const {data:link}=await db.from("puls_booking_links").select("puls_request_id,registry_file_name").eq("dockslot_booking_id",bookingId).maybeSingle();
  if(!link) return json({ok:true,not_linked:true});
  const webhookUrl=Deno.env.get("PULS_WEBHOOK_URL")||"", secret=Deno.env.get("PULS_WEBHOOK_SECRET")||"";
  if(!webhookUrl||!secret) return json({error:"PULSE webhook is not configured"},503);
  const action=String(body.action||"upsert");
  let payload:Record<string,unknown>={action,request_id:link.puls_request_id};
  if(action!=="cancel"){
    const {data:booking,error}=await db.from("bookings").select("slot_date,slot_hour,comment,registry_file_url,status").eq("id",bookingId).maybeSingle();
    if(error||!booking) return json({error:"DockSlot booking not found"},404);
    if(booking.status!=="active") payload={...payload,action:"cancel"};
    else {
      let registryUrl="";
      const path=typeof booking.registry_file_url==="string"?booking.registry_file_url:"";
      if(path){
        const {data:signed,error:signError}=await db.storage.from("registries").createSignedUrl(path,120);
        if(signError||!signed?.signedUrl) return json({error:"Не удалось подготовить ссылку на реестр."},502);
        registryUrl=signed.signedUrl;
      }
      payload={...payload,arrival_date:booking.slot_date,slot_hour:booking.slot_hour,comment:booking.comment||"",registry_url:registryUrl,registry_name:link.registry_file_name||path.split("/").pop()||""};
    }
  }
  const response=await fetch(webhookUrl,{method:"POST",headers:{"Content-Type":"application/json","x-dockslot-webhook-secret":secret},body:JSON.stringify(payload)});
  const result=await response.json().catch(()=>({}));
  if(!response.ok) return json({error:result.error||`PULSE HTTP ${response.status}`},502);
  await db.from("puls_booking_links").update({last_source:"dockslot",sync_version:Date.now(),updated_at:new Date().toISOString()}).eq("dockslot_booking_id",bookingId);
  return json({ok:true,result});
});
