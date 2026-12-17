"use strict";
const fs=require("node:fs");
const path=require("node:path");
const service="srv-d7ndsogg4nts73b435f0";
const probe=`SELECT to_regclass('public.recruit_feedback') IS NOT NULL AS present,
  'public.candidates'::regclass::oid AS people,
  'public.job_vacancies'::regclass::oid AS jobs,
  EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.candidates'::regclass
    AND conname='candidates_route_state_check' AND convalidated) AS ready,
  has_schema_privilege('public','CREATE') AS can_create`;
const verify=`SELECT relrowsecurity AS rls,
  has_table_privilege('public.recruit_feedback','INSERT') AND has_table_privilege('public.recruit_feedback','SELECT') AS writable,
  (SELECT count(*) FROM pg_attribute WHERE attrelid=c.oid AND NOT attisdropped AND attname IN
  ('id','author','request_id','received_at','content','image','digest_id','digest_started_at','sent_at','receipt'))::int AS fields,
  NOT EXISTS(SELECT FROM pg_roles WHERE rolname IN ('anon','authenticated') AND
    has_table_privilege(oid,'public.recruit_feedback','SELECT,INSERT,UPDATE,DELETE')) AS private
  FROM pg_class c WHERE c.oid='public.recruit_feedback'::regclass`;
async function prepare(pool,env,log=console.log){
  if(env.RENDER_SERVICE_ID!==service)return false;
  const c=await pool.connect();
  try{
    await c.query("BEGIN READ ONLY");
    if((await c.query("SHOW transaction_read_only")).rows[0].transaction_read_only!=="on")throw Error("read-only");
    const info=(await c.query(probe)).rows[0];
    await c.query("ROLLBACK");
    const stamp=info.people+"-"+info.jobs;
    log("NKS_FEEDBACK_CHECK "+JSON.stringify({stamp,present:info.present,ready:info.ready,canCreate:info.can_create}));
    if(!info.ready||env.FEEDBACK_ENABLED!=="true")return false;
    const create= !info.present;
    if(create && (!info.can_create || !/^[a-f0-9]{40}$/.test(env.RENDER_GIT_COMMIT||"") ||
      env.FEEDBACK_CREATE_ONCE!==env.RENDER_GIT_COMMIT+"-"+stamp ||
      Date.now()>=Date.parse("2026-12-19T00:00:00Z")))return false;
    await c.query(create?"BEGIN":"BEGIN READ ONLY");
    await c.query("SET LOCAL lock_timeout='3s'");
    await c.query("SET LOCAL statement_timeout='10s'");
    if(create){
      await c.query("SELECT pg_advisory_xact_lock(72121710)");
      const again=(await c.query(probe)).rows[0];
      if(again.present||!again.ready||again.people!==info.people||again.jobs!==info.jobs)throw Error("target changed");
      const sql=fs.readFileSync(path.join(__dirname,"migrations/009_feedback.sql"),"utf8");
      const body=sql.match(/^BEGIN;([\s\S]+?)COMMIT;\s*$/m);
      if(!body)throw Error("migration");
      await c.query(body[1]);
      if((await c.query("SELECT count(*)::int AS n FROM public.recruit_feedback")).rows[0].n!==0)throw Error("not empty");
    }
    const v=(await c.query(verify)).rows[0];
    if(!v?.rls||!v.writable||v.fields!==10||!v.private)throw Error("verification");
    await c.query(create?"COMMIT":"ROLLBACK");
    log("NKS_FEEDBACK_READY "+(create?"created rows=0":"existing")+" rls=on");
    return true;
  }catch(err){
    await c.query("ROLLBACK").catch(()=>{});
    log("NKS_FEEDBACK_DISABLED "+(/^[0-9A-Z]{5}$/.test(err.code||"")?err.code:"check"));
    return false;
  }finally{c.release()}
}
module.exports={prepare};
