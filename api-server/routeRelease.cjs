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
// Single-use, service-scoped migration. Match the reviewed read-only snapshot without publishing its contents.
const crypto = require("node:crypto");
const expectedDigest = "0fc8b49750b52e8a4f2139d3388cf5b1f1b544f20223f2b766110b4fedb4f8bd";
const fingerprint = state => crypto.createHash("sha256").update(JSON.stringify(state)).digest("hex");
const ddl7 = "SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '30s';\nLOCK TABLE public.job_vacancies IN ACCESS EXCLUSIVE MODE;\n\n-- 006 と違う定義を誤って置き換えない。再実行もここで停止する。\nDO $$\nDECLARE\n  current_rule text;\nBEGIN\n  SELECT pg_get_expr(conbin, conrelid) INTO current_rule\n    FROM pg_constraint\n   WHERE conrelid = 'public.job_vacancies'::regclass AND contype = 'c'\n     AND conname = 'job_vacancies_recruit_class_check' AND convalidated;\n  IF current_rule IS DISTINCT FROM\n    $rule$(recruit_class = ANY (ARRAY['manager'::text, 'general'::text, 'part'::text, 'dispatch'::text]))$rule$ THEN\n    RAISE EXCEPTION '募集区分の制約が006の定義と一致しません。適用状況を確認してください。';\n  END IF;\nEND $$;\n\nALTER TABLE public.job_vacancies\n  DROP CONSTRAINT job_vacancies_recruit_class_check,\n  ADD CONSTRAINT job_vacancies_recruit_class_check\n    CHECK (recruit_class IN ('manager', 'general', 'part', 'dispatch', 'coop'));";
const ddl8 = "SET LOCAL lock_timeout = '5s';\nALTER TABLE public.candidates ADD COLUMN route_state jsonb\n  CONSTRAINT candidates_route_state_check CHECK (route_state IS NULL OR (\n    jsonb_typeof(route_state->'moves') = 'array'\n    AND jsonb_array_length(route_state->'moves') > 0\n    AND jsonb_typeof(route_state->'paused') = 'object'\n    AND (route_state->'moves'->-1->>'from_coop')::boolean <> is_coop\n  ) IS TRUE);";
const ready = s => s.rule === "007" && s.route_type === "jsonb" && s.route_check;
const eligible = s => s.rule === "006" && s.route_type === null && !s.route_check &&
  s.owner_ok && s.other_class === 0 && fingerprint(s) === expectedDigest;

async function apply(client) {
  const before = await preview(client);
  if (ready(before)) return "ALREADY_APPLIED";
  if (!eligible(before)) return "NOT_APPLIED_MISMATCH";
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout='20s'");
    await client.query("LOCK TABLE public.candidates, public.job_vacancies IN ACCESS EXCLUSIVE MODE");
    await client.query("LOCK TABLE public.candidate_selection_events, public.candidate_job_posting_links IN SHARE MODE");
    const locked = await inspect(client);
    if (!eligible(locked)) throw Error("snapshot_change");
    await client.query(ddl7);
    await client.query(ddl8);
    const after = await inspect(client);
    const expected = { ...before, rule: "007", route_type: "jsonb", route_check: true };
    if (fingerprint(after) !== fingerprint(expected)) throw Error("bad_definition_or_count");
    const added = await client.query("SELECT count(*)::int AS n FROM public.candidates WHERE route_state IS NOT NULL");
    if (added.rows[0].n !== 0) throw Error("unexpected_data");
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
  const result = await preview(client);
  if (!ready(result) || result.people_id !== before.people_id || result.jobs_id !== before.jobs_id) throw Error("postcheck");
  return "COMMITTED_VERIFIED " + JSON.stringify(result);
}
async function run(db) {
  const env = process.env;
  if (env.RENDER_SERVICE_ID !== service || env.RENDER_GIT_BRANCH !== "main" || env.IS_PULL_REQUEST === "true" ||
      !/^[0-9a-f]{40}$/.test(env.RENDER_GIT_COMMIT || "") || Date.now() > expires) return;
  const client = await db.connect();
  try {
    const status = await apply(client);
    console.log(label, env.RENDER_GIT_COMMIT, status);
  } finally { client.release(); }
}
module.exports = { run, preview, apply };
