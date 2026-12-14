"use strict";
// Temporary release check only. No HTTP handler, applicant data, connection details or SQL text in logs.
const service = "srv-d7ndsogg4nts73b435f0";
const expires = Date.parse("2026-12-14T07:20:00Z");
const label = "NKS_ROUTE_20261214";
const oldCheck = "(recruit_class = ANY (ARRAY['manager'::text, 'general'::text, 'part'::text, 'dispatch'::text]))";
const newCheck = oldCheck.replace("'dispatch'::text", "'dispatch'::text, 'coop'::text");
const sql = `
SELECT
  'public.candidates'::regclass::oid AS people_id,
  'public.job_vacancies'::regclass::oid AS jobs_id,
  (SELECT count(*)::int FROM public.candidates) AS people,
  (SELECT count(*)::int FROM public.job_vacancies) AS jobs,
  (SELECT count(*)::int FROM public.candidate_selection_events) AS steps,
  (SELECT count(*)::int FROM public.candidate_job_posting_links) AS links,
  (SELECT count(*)::int FROM public.job_vacancies WHERE recruit_class NOT IN ('manager','general','part','dispatch')) AS other_class,
  (SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint
    WHERE conrelid='public.job_vacancies'::regclass AND conname='job_vacancies_recruit_class_check' AND contype='c' AND convalidated) AS rule,
  (SELECT atttypid::regtype::text FROM pg_attribute
    WHERE attrelid='public.candidates'::regclass AND attname='route_state' AND attnum>0 AND NOT attisdropped) AS route_type,
  EXISTS(SELECT FROM pg_constraint WHERE conrelid='public.candidates'::regclass
    AND conname='candidates_route_state_check' AND convalidated AND contype='c') AS route_check,
  (SELECT bool_and(pg_has_role(relowner,'USAGE')) FROM pg_class WHERE oid IN
    ('public.candidates'::regclass,'public.job_vacancies'::regclass)) AS owner_ok,
  (SELECT string_agg(attname||':'||atttypid::regtype::text,',' ORDER BY attname) FROM pg_attribute
    WHERE attrelid='public.candidates'::regclass AND attnum>0 AND NOT attisdropped AND attname IN
    ('status','is_coop','qa_1','qa_2','contact_history','offer_date','expected_join_date','interview_1_date','interview_2_date','applied_at')) AS types`;
async function inspect(client) {
  const row = (await client.query(sql)).rows[0];
  row.rule = row.rule === oldCheck ? "006" : row.rule === newCheck ? "007" : "unexpected";
  return row;
}
async function preview(client) {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    if ((await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only !== "on") throw Error("not_readonly");
    await client.query("SET LOCAL statement_timeout='8s'");
    return await inspect(client);
  } finally {
    await client.query("ROLLBACK");
  }
}
async function run(db) {
  const env = process.env;
  if (env.RENDER_SERVICE_ID !== service || env.RENDER_GIT_BRANCH !== "main" || env.IS_PULL_REQUEST === "true" ||
      !/^[0-9a-f]{40}$/.test(env.RENDER_GIT_COMMIT || "") || Date.now() > expires) return;
  const client = await db.connect();
  try {
    const state = await preview(client);
    console.log(label, "READ_ONLY_ROLLED_BACK", env.RENDER_GIT_COMMIT, JSON.stringify(state));
  } finally { client.release(); }
}
module.exports = { run, preview };
