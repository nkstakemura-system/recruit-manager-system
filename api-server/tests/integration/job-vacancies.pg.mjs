// 募集案件（第6弾）のPostgreSQL結合テスト。migration 003・004・005 を適用した検証用DBに、実際のAPI（server.js）を通して操作し、
// migration 006 の適用前後の互換性・追記専用・募集終了の一括終了・CSV取込の照合とエラーコード・応募者のひも付けを確認する。
// 検証専用のDBだけを使う。本番・共有DBでは実行しない（接続先が localhost で、DB名が _test で終わる場合だけ実行する）。
// 応募者テーブルは検証用の架空の表（本番と同じ列構成）を作る。既に応募者テーブルがあるDBでは、このテストが作った印（COMMENT）が無い限り中止する。
//
// 使い方（api-server フォルダで）:
//   JV_PG_TEST_URL=postgres://postgres@127.0.0.1:<port>/<name>_test node --test tests/integration/job-vacancies.pg.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import * as jm from "../../../shared/jobMarketing.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, "..", "..");
const FIXTURE_MARK = "nks-job-postings-integration-fixture";
// 接続先の検証：postgres(ql):// で、localhost・DB名が _test で終わり、接続先を上書きする指定（?host= 等）が無いこと
export function testTarget(value) {
  if (!value) return null;
  let u;
  try { u = new URL(value); } catch { throw new Error("JV_PG_TEST_URL を読み取れません"); }
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!["postgres:", "postgresql:"].includes(u.protocol) || u.search || u.hash || !["127.0.0.1", "localhost"].includes(u.hostname) || !/^[A-Za-z0-9_]+_test$/.test(database))
    throw new Error("JV_PG_TEST_URL は localhost の、名前が _test で終わる検証用DBだけを指定してください（?host= などの指定は不可）");
  const config = { host: u.hostname, port: Number(u.port || 5432), database, user: decodeURIComponent(u.username || "postgres"), password: decodeURIComponent(u.password || "") || undefined };
  const auth = encodeURIComponent(config.user) + (config.password ? ":" + encodeURIComponent(config.password) : "");
  return { config, url: `postgres://${auth}@${config.host}:${config.port}/${config.database}` };
}
const target = testTarget(process.env.JV_PG_TEST_URL || "");
const skip = !target && "JV_PG_TEST_URL（localhost の *_test データベース）が未指定のため実行しません";

test("the integration test refuses non-local or non-test databases (no DB connection)", () => {
  for (const bad of ["postgres://localhost/a_test?host=remote.example.invalid", "postgres://db.example.invalid/x_test", "postgres://localhost/production", "http://localhost/a_test"])
    assert.throws(() => testTarget(bad), /検証用DB|読み取れません/, bad);
});

const { Client } = require("pg");
const bcrypt = require("bcryptjs");
const PORT = 5000 + Math.floor(Math.random() * 300) + 1100;
const base = `http://127.0.0.1:${PORT}`;
const user = "it-user";
const password = crypto.randomBytes(12).toString("hex");
let server;
let db;
let cookie = "";
// 募集案件の新規登録（API）は送信キーが必須（画面と同じく、登録ごとに別のキーを送る）
let ckSeq = 0;
const ck = () => `pgkey${String(++ckSeq).padStart(8, "0")}`;

async function call(pathname, { method = "GET", body, auth = true } = {}) {
  const headers = { Origin: base };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && cookie) headers.Cookie = cookie;
  const res = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  let data = null; try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}
const q = async (sql, params) => (await db.query(sql, params)).rows;
const migration = name => fs.readFileSync(path.join(apiDir, "migrations", name), "utf8");

const CANDIDATES_DDL = `CREATE TABLE public.candidates (
  id SERIAL PRIMARY KEY, name_kanji varchar, name_kana varchar, age integer, birth_year integer, birth_date date, experience text,
  tel jsonb, email jsonb, status integer, primary_contact varchar, applied_at timestamp without time zone, expected_join_date date, decline_reason text,
  interview_1_date date, interview_2_date date, is_deleted boolean DEFAULT false, is_retired boolean DEFAULT false, retirement_date date,
  created_at timestamp without time zone DEFAULT now(), motivation_memo text, prev_salary text, desired_salary text, commute_method text, experience_memo text,
  available_date text, other_selection_status text, other_memo text, qa_1 jsonb, qa_2 jsonb, interview_2_memo text, agent_name text, resume_memo text,
  zip_code text, address text, address_banchi text, address_building text, address_room text, emerg_zip_code text, emerg_address text,
  emerg_address_banchi text, emerg_address_building text, emerg_address_room text, emerg_tel text, emerg_name text, emerg_relation text, education text,
  graduation_year text, work_history jsonb, licenses jsonb, family jsonb, commute_time text, contact_history jsonb, interview_2_attendee text,
  is_coop boolean, company_name text, introducer text, internal_contact text, desired_dept text, subcontract_status text, source_type varchar,
  introducer_fee integer, job_title text, planned_department text, employment_type text, offer_date date
); COMMENT ON TABLE public.candidates IS '${FIXTURE_MARK}';`;

test.before(async () => {
  if (skip) return;
  db = new Client({ ...target.config, ssl: { rejectUnauthorized: false } });
  await db.connect();
  const [who] = (await db.query(`SELECT current_database() AS db, host(inet_server_addr()) AS addr,
    to_regclass('public.candidates') IS NOT NULL AS has_candidates, obj_description(to_regclass('public.candidates'), 'pg_class') AS mark`)).rows;
  if (who.db !== target.config.database || !["127.0.0.1", "::1", null].includes(who.addr) || (who.has_candidates && who.mark !== FIXTURE_MARK))
    throw new Error(`検証用DBではないため中止しました（${who.db} / ${who.addr}）`);
  await db.query(`DROP TABLE IF EXISTS public.job_posting_codes, public.job_posting_job_ids, public.job_posting_successions, public.job_vacancy_posting_links, public.job_vacancy_events, public.job_locations,
    public.candidate_job_posting_links, public.job_vacancies, public.job_marketing_posting_revisions, public.job_marketing_posting_visibility,
    public.candidate_selection_events, public.job_marketing_references, public.job_marketing_records, public.job_marketing_imports, public.job_marketing_plan_events,
    public.job_marketing_postings, public.job_marketing_category_events, public.job_marketing_categories, public.candidates CASCADE;
    DROP FUNCTION IF EXISTS public.job_marketing_append_only() CASCADE; DROP FUNCTION IF EXISTS public.candidate_selection_events_append_only() CASCADE;
    DROP FUNCTION IF EXISTS public.candidate_job_posting_links_append_only() CASCADE;
    DROP FUNCTION IF EXISTS public.job_vacancy_code_immutable() CASCADE; DROP FUNCTION IF EXISTS public.job_posting_code_check() CASCADE;
    DROP FUNCTION IF EXISTS public.job_posting_code_letters(integer) CASCADE;`);
  await db.query(CANDIDATES_DDL);
  await db.query(migration("003_candidate_selection_events.sql"));
  await db.query(migration("004_job_marketing.sql"));
  await db.query(migration("005_job_postings.sql"));
  const env = {
    ...process.env, NODE_ENV: "development", PORT: String(PORT), DATABASE_URL: target.url, ALLOWED_ORIGINS: base, JOB_FETCH_ALLOWED_HOSTS: "",
    AUTH_USERNAME: user, AUTH_PASSWORD_HASH: bcrypt.hashSync(password, 10), AUTH_SESSION_SECRET: crypto.randomBytes(48).toString("hex"),
  };
  server = spawn(process.execPath, ["server.js"], { cwd: apiDir, env, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stdout.on("data", d => { log += d; });
  server.stderr.on("data", d => { log += d; });
  for (let i = 0; i < 360; i += 1) { // 初回起動が遅い環境でも待つ（最大90秒）
    try { await fetch(base + "/api/job-vacancies"); return; } catch { await new Promise(r => setTimeout(r, 250)); }
  }
  throw new Error("APIサーバーが起動しませんでした: " + log);
});
test.after(async () => {
  if (server) server.kill();
  if (db) await db.end();
});

const login = () => call("/api/auth/login", { method: "POST", body: { username: user, password } });
const cats = async () => Object.fromEntries((await q("SELECT id::text, name FROM job_marketing_categories")).map(r => [r.name, r.id]));
const visOf = async pid => (await q("SELECT visibility FROM job_marketing_posting_visibility WHERE posting_id = $1 ORDER BY seq DESC LIMIT 1", [pid]))[0]?.visibility ?? null;
const vacancy = async id => (await call(`/api/job-vacancies/${id}`)).data;
const ids = {};
const snapshot = async () => ({
  postings: await q("SELECT id, category_id, media, external_key, job_id, title FROM job_marketing_postings ORDER BY id"),
  revisions: await q("SELECT id, posting_id, revision_no, title FROM job_marketing_posting_revisions ORDER BY id"),
  records: await q("SELECT id, kind, category_id, posting_id, supersedes_id, impressions FROM job_marketing_records ORDER BY id"),
  visibility: await q("SELECT id, posting_id, seq, visibility FROM job_marketing_posting_visibility ORDER BY id"),
});
const HEADER = ["求人名", "参照番号", "勤務地", "表示回数", "クリック数", "クリック率", "応募開始数", "応募数", "費用", "通貨"];
function jobsEntries(rows, categoryId, month, fileName) {
  const parsed = jm.parseIndeedJobs([HEADER, ...rows], fileName);
  const range = jm.monthRange(month);
  return parsed.postings.map(p => jm.jobsPostingRecord(p, { categoryId, periodStart: range.start, periodEnd: range.end, planType: "free", periodConfirmed: true, filePeriod: { start: range.start, end: range.end } }));
}
const importJobs = (entries, hash, fileName = "JobsCampaigns_20261001_20261031.csv") => call("/api/job-marketing/imports", { method: "POST", body: { file_name: fileName, file_hash: hash.repeat(64), format: "indeed_jobs", entries } });

test("before migration 006: existing APIs keep working, vacancies report not ready, parent-only links are refused", { skip }, async () => {
  assert.equal((await call("/api/job-vacancies", { auth: false })).status, 401);
  assert.equal((await login()).status, 200);
  assert.equal((await call("/api/job-vacancies")).data.ready, false);
  assert.equal((await call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", job_type: "x", recruit_class: "general", category_id: "1" } })).status, 503);
  const c = await cats();
  // 本番と同じ形の既存データ（CAD の2つの求人原稿：職種の割当が勤務地と逆）
  const a072 = await call("/api/job-postings", { method: "POST", body: { category_id: c["CADオペ（本社）"], media: "Indeed", job_id: "a072ed3f", title: "CADオペレーター/設計補助" } });
  const b89 = await call("/api/job-postings", { method: "POST", body: { category_id: c["CADオペ（ときがわ）"], media: "Indeed", job_id: "89b62a17", title: "設備CADオペレーター(施工図)" } });
  assert.deepEqual([a072.status, b89.status], [200, 200]);
  ids.a072 = a072.data.id; ids.b89 = b89.data.id;
  const imp = await importJobs(jobsEntries([["CADオペレーター/設計補助", "a072ed3f", "埼玉県比企郡ときがわ町", "16", "6", "0.375", "0", "0", "0", "JPY"]], c["CADオペ（本社）"], "2026-10", "JobsCampaigns_20261001_20261031.csv"), "1");
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  const cand = await call("/api/candidates", { method: "POST", body: { name_kanji: "架空・適用前", source_type: "求人", agent_name: "Indeed" } });
  ids.cand = cand.data.id;
  const bad = await call(`/api/candidates/${ids.cand}`, { method: "PUT", body: { name_kanji: "架空・適用前", source_type: "求人", job_posting: { vacancy_id: "1", expected_link_id: null } } });
  assert.equal(bad.status, 400); // 募集案件のテーブルが無い間は募集案件だけのひも付けを保存しない
  assert.equal((await call(`/api/candidates/${ids.cand}/job-posting`)).data.vacancy_ready, false);
  // 原稿の詳細項目の列が無い間：画面には出さず、値が送られた場合は黙って捨てずに止める
  assert.equal((await call("/api/job-postings")).data.revision_ext, false);
  const ext = await call("/api/job-postings", { method: "POST", body: { category_id: c["電気工事士"], media: "Indeed", title: "架空：詳細項目", break_time: "60分" } });
  assert.deepEqual([ext.status, ext.data.code], [409, "revision_ext_unavailable"]);
});

test("migration 006 applies once, keeps every existing row, and refuses to run twice", { skip }, async () => {
  const before = await snapshot();
  await db.query(migration("006_job_vacancies.sql"));
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(db.query(migration("006_job_vacancies.sql")), /既に存在します/);
  await db.query("ROLLBACK").catch(() => {});
  const defs = Object.fromEntries((await q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.job_marketing_posting_visibility'::regclass`)).map(r => [r.conname, r.def]));
  assert.match(defs.job_marketing_posting_visibility_visibility_check, /ended/);
  assert.equal((await q("SELECT count(*)::int AS n FROM candidate_job_posting_links WHERE vacancy_id IS NOT NULL"))[0].n, 0);
  assert.equal((await call("/api/job-vacancies")).data.ready, true);
  // 既存の版は詳細項目が NULL のまま。詳細項目の列が使えるようになる
  assert.equal((await q("SELECT count(*)::int AS n FROM job_marketing_posting_revisions WHERE media_job_id IS NOT NULL OR job_description IS NOT NULL OR break_time IS NOT NULL"))[0].n, 0);
  assert.equal((await call("/api/job-postings")).data.revision_ext, true);
});

test("vacancy lifecycle through the API: create (location kept as typed), first posting, A/B relations, close ends all, reopen does not republish", { skip }, async () => {
  const c = await cats();
  const v1 = await call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", department: "設計部", job_type: "CADオペレーター", recruit_class: "general", location: "ときがわ町", category_id: c["CADオペ（ときがわ）"] } });
  assert.equal(v1.status, 200, JSON.stringify(v1.data));
  ids.tokigawa = v1.data.id;
  const v2 = await call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", department: "設計部", job_type: "CADオペレーター", recruit_class: "general", location: "相模原市中央区", category_id: c["CADオペ（本社）"], creator_name: "総務" } });
  ids.honsha = v2.data.id;
  // 社内管理番号：部署名の先頭の1文字＋連番（サーバーで採番）
  assert.deepEqual([v1.data.code, v2.data.code], ["設26001", "設26002"]);
  const view = (await call("/api/job-vacancies")).data;
  assert.deepEqual(view.vacancies.filter(v => [ids.tokigawa, ids.honsha].includes(v.id)).map(v => v.code).sort(), ["設26001", "設26002"]);
  assert.ok(view.vacancies.every(v => !("client_key" in v)));
  assert.deepEqual(view.locations, ["ときがわ町", "相模原市中央区"]);
  assert.equal(view.vacancies.find(v => v.id === ids.tokigawa).creator_label, "人事");
  assert.equal(view.vacancies.find(v => v.id === ids.tokigawa).draft, true);
  assert.equal(view.unassigned, 2);
  const p1 = await call(`/api/job-vacancies/${ids.tokigawa}/postings`, { method: "POST", body: { media: "Indeed", job_id: "T-1", title: "架空：施工図", body: "1行目\n・箇条書き", effective_date: "2026-11-01" } });
  assert.equal(p1.status, 200, JSON.stringify(p1.data));
  const p2bad = await call(`/api/job-vacancies/${ids.tokigawa}/postings`, { method: "POST", body: { media: "Indeed", job_id: "T-2", title: "架空：施工図（新）" } });
  assert.deepEqual([p2bad.status, p2bad.data.code], [400, "relation_required"]);
  const p2 = await call(`/api/job-vacancies/${ids.tokigawa}/postings`, { method: "POST", body: { media: "Indeed", job_id: "T-2", title: "架空：施工図（新）", relation: { mode: "replace", old_posting_ids: [p1.data.id], confirm_end: true, reason: "求人ID変更" } } });
  assert.equal(p2.status, 200);
  assert.equal(await visOf(p1.data.id), "ended");
  const p3 = await call(`/api/job-vacancies/${ids.tokigawa}/postings`, { method: "POST", body: { media: "ハローワーク", job_id: "HW-1", title: "架空：施工図（HW）", relation: { mode: "parallel" } } });
  // 掲載回の番号：媒体が違っても同じ募集案件で A,B,C（旧掲載を終了しても番号は残る）
  assert.deepEqual([p1.data.code, p2.data.code, p3.data.code], ["設26001-A", "設26001-B", "設26001-C"]);
  assert.equal(await visOf(p2.data.id), "public");
  assert.deepEqual((await q("SELECT mode FROM job_posting_successions ORDER BY id")).map(r => r.mode), ["replace", "parallel"]);
  const body = (await q("SELECT body FROM job_marketing_posting_revisions WHERE posting_id = $1", [p1.data.id]))[0].body;
  assert.equal(body, "1行目\n・箇条書き");
  // 同時に募集終了を2回送ると、片方だけが成功する（version の確認）
  const ver = (await vacancy(ids.tokigawa)).vacancy.version;
  const [x, y] = await Promise.all([1, 2].map(() => call(`/api/job-vacancies/${ids.tokigawa}/close`, { method: "POST", body: { expected_version: ver, confirm: true, reason: "充足" } })));
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  for (const pid of [p1.data.id, p2.data.id, p3.data.id]) assert.equal(await visOf(pid), "ended");
  const closed = (await q("SELECT detail FROM job_vacancy_events WHERE vacancy_id = $1 AND kind = 'closed'", [ids.tokigawa]))[0].detail;
  assert.deepEqual(closed.ended_posting_ids.sort(), [p2.data.id, p3.data.id].sort()); // 既に終了の p1 は対象外
  const reopen = await call(`/api/job-vacancies/${ids.tokigawa}/reopen`, { method: "POST", body: { expected_version: (await vacancy(ids.tokigawa)).vacancy.version } });
  assert.equal(reopen.status, 200);
  for (const pid of [p2.data.id, p3.data.id]) assert.equal(await visOf(pid), "ended"); // 勝手に再公開しない
  const seq = (await q("SELECT max(seq)::int AS s FROM job_marketing_posting_visibility WHERE posting_id = $1", [p2.data.id]))[0].s;
  assert.equal((await call(`/api/job-postings/${p2.data.id}/visibility`, { method: "POST", body: { expected_seq: seq, visibility: "public" } })).status, 400);
  assert.equal((await call(`/api/job-postings/${p2.data.id}/visibility`, { method: "POST", body: { expected_seq: seq, visibility: "public", confirm_reopen: true, reason: "再募集" } })).status, 200);
  ids.open = p2.data.id;
  // 分析用の版の一覧は、最新の版だけでなくすべての版を返す（第2版・第3版を追加して確認）
  for (const [no, summary] of [[1, "給与を明記"], [2, "勤務時間を修正"]])
    assert.equal((await call(`/api/job-postings/${p2.data.id}/revisions`, { method: "POST", body: { expected_revision_no: no, title: "架空：施工図（新）", body: "改訂" + no, change_summary: summary } })).status, 200);
  const revs = (await call("/api/job-vacancies")).data.revisions.filter(r => r.posting_id === p2.data.id).map(r => r.revision_no);
  assert.deepEqual(revs, [1, 2, 3]);
});

test("new tables are append-only (vacancies allow only UPDATE), and the visibility check accepts only the three states", { skip }, async () => {
  for (const sql of ["UPDATE job_vacancy_posting_links SET reason = 'x'", "DELETE FROM job_vacancy_events", "DELETE FROM job_vacancies", "UPDATE job_locations SET name = 'x'", "DELETE FROM job_posting_successions", "TRUNCATE job_vacancies CASCADE"])
    await assert.rejects(db.query(sql), /追記専用/, sql);
  await assert.rejects(db.query("INSERT INTO job_marketing_posting_visibility (posting_id, seq, visibility, previous_visibility, effective_date) VALUES ($1, 99, 'deleted', 'public', '2026-12-01')", [ids.open]), /violates check constraint|制約/);
  // 社内管理番号：掲載回の番号は追記専用。募集案件の番号は UPDATE で変更できない（部署名などの編集はできる）
  for (const sql of ["UPDATE job_posting_codes SET code = 'X'", "DELETE FROM job_posting_codes", "TRUNCATE job_posting_codes"]) await assert.rejects(db.query(sql), /追記専用/, sql);
  for (const sql of ["UPDATE job_vacancies SET code = '設26999', code_seq = 999 WHERE id = $1", "UPDATE job_vacancies SET code_prefix = '営', code = '営26001' WHERE id = $1",
    "UPDATE job_vacancies SET code_year = 27, code = '設27001' WHERE id = $1", "UPDATE job_vacancies SET client_key = 'abcdefgh1234' WHERE id = $1"])
    await assert.rejects(db.query(sql, [ids.tokigawa]), /社内管理番号は変更できません/, sql);
  const cat0 = (await q("SELECT category_id FROM job_vacancies WHERE id = $1", [ids.tokigawa]))[0].category_id;
  const ins = (prefix, year, seq, code, date = "2026-12-01") => db.query(`INSERT INTO job_vacancies (title, department, job_type, recruit_class, registered_on, category_id, code_prefix, code_year, code_seq, code)
    VALUES ('x', 'x', 'x', 'general', $5::date, $1, $2, $3, $4, $6)`, [cat0, prefix, year, seq, date, code]);
  const inTx = async work => { await db.query("BEGIN"); try { return await work(); } finally { await db.query("ROLLBACK"); } };
  await inTx(() => assert.rejects(ins("設", 26, 1, "設26001"), /job_vacancies_code_seq_unique|重複/)); // 同じ接頭文字・同じ年・連番
  await inTx(() => assert.rejects(ins("設", 26, 1000, "設26100"), /job_vacancies_code_format/)); // 999を超える連番は4桁以上（切り詰めない）
  await inTx(() => assert.rejects(ins("設", 26, 3, "設003"), /job_vacancies_code_format/)); // 年の無い形式は不可
  await inTx(() => assert.rejects(ins("設計", 26, 3, "設計26003"), /check constraint/)); // 接頭文字は1文字
  await inTx(() => assert.rejects(ins("設", 27, 1, "設27001", "2026-12-31"), /登録日の年と一致しません/)); // 年は登録日の西暦年
  await inTx(async () => { await ins("設", 27, 1, "設27001", "2027-01-01"); }); // 別の年は001から（同じ連番でも重複しない）
  await inTx(async () => { await ins("検", 26, 1000, "検261000"); });
  await inTx(() => assert.rejects(ins("設", 26, 9, "設26009", "2126-01-01"), /check constraint|registered_on/)); // 別の世紀の同じ下2桁は登録できない
  await inTx(() => assert.rejects(ins("設", 99, 9, "設99009", "1999-01-01"), /check constraint|registered_on/));
  // 登録日・部署名の変更はできるが、番号は変わらない
  await inTx(async () => {
    await db.query("UPDATE job_vacancies SET registered_on = '2025-04-01', department = '営業部' WHERE id = $1", [ids.tokigawa]);
    assert.deepEqual((await q("SELECT code, code_year FROM job_vacancies WHERE id = $1", [ids.tokigawa]))[0], { code: "設26001", code_year: 26 });
  });
  const pcode = (posting, vac, seq, code) => db.query("INSERT INTO job_posting_codes (posting_id, vacancy_id, seq, code) VALUES ($1, $2, $3, $4)", [posting, vac, seq, code]);
  await inTx(() => assert.rejects(pcode(ids.a072, ids.tokigawa, 9, "設26002-I"), /募集案件の番号と一致しません/)); // 親の番号と違う
  await inTx(() => assert.rejects(pcode(ids.a072, ids.tokigawa, 9, "設26001-J"), /check constraint|一致しません/)); // 英字と連番が違う
  await inTx(() => assert.rejects(pcode(ids.a072, ids.tokigawa, 1, "設26001-A"), /job_posting_codes_seq_unique|重複/)); // 同じ募集案件の同じ連番
  await inTx(async () => { await pcode(ids.a072, ids.tokigawa, 27, "設26001-AA"); });
  assert.deepEqual((await q("SELECT public.job_posting_code_letters(n) AS s FROM unnest(ARRAY[1, 26, 27, 52, 53, 702, 703]) n")).map(r => r.s), ["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
  await assert.rejects(db.query("INSERT INTO candidate_job_posting_links (candidate_id, seq, posting_id, vacancy_id) VALUES ($1, 99, $2, $3)", [ids.cand, ids.open, ids.tokigawa]), /target_check|制約/);
});

test("migration UI path: existing postings are assigned by appending history only; category mismatch needs confirmation", { skip }, async () => {
  const before = await snapshot();
  const r1 = await call(`/api/job-postings/${ids.a072}/vacancy`, { method: "POST", body: { vacancy_id: ids.tokigawa, expected_seq: 0 } });
  assert.deepEqual([r1.status, r1.data.code], [409, "category_mismatch"]); // 本番の a072 は旧職種「本社」だが勤務地はときがわ町
  const r2 = await call(`/api/job-postings/${ids.a072}/vacancy`, { method: "POST", body: { vacancy_id: ids.tokigawa, expected_seq: 0, confirm_category: true, reason: "原本CSVの勤務地（ときがわ町）で確認" } });
  assert.equal(r2.status, 200);
  assert.equal((await call(`/api/job-postings/${ids.b89}/vacancy`, { method: "POST", body: { vacancy_id: ids.honsha, expected_seq: 0, confirm_category: true } })).status, 200);
  assert.deepEqual(await snapshot(), before); // 求人原稿・版・実績・公開状態は変更しない
  // 既存の未所属求人：所属させた募集案件で採番（その募集案件の次の英字）。求人原稿の行は変更しない
  assert.equal(r2.data.code, "設26001-D");
  assert.equal((await q("SELECT code FROM job_posting_codes WHERE posting_id = $1", [ids.b89]))[0].code, "設26002-A");
  const d = await vacancy(ids.tokigawa);
  assert.ok(d.postings.some(p => p.id === ids.a072 && p.category_id === before.postings.find(x => String(x.id) === ids.a072).category_id));
  const unassigned = (await call("/api/job-vacancies")).data.unassigned;
  assert.equal(unassigned, 0);
});

test("CSV import through the API returns CSV error codes and registers a new posting inside the chosen vacancy", { skip }, async () => {
  const c = await cats();
  const tok = c["CADオペ（ときがわ）"];
  const rows = [["架空：施工図（新）", "T-2", "", "40", "4", "0.1", "1", "1", "0", "JPY"]];
  const e = jobsEntries(rows, tok, "2026-11", "JobsCampaigns_20261101_20261130.csv");
  const wrong = await importJobs(e.map(x => ({ ...x, target: { vacancy_id: ids.honsha } })), "2", "JobsCampaigns_20261101_20261130.csv");
  assert.equal(wrong.status, 409);
  assert.equal(wrong.data.problems[0].csv_code, "CSV-E005");
  const ok = await importJobs(e.map(x => ({ ...x, target: { posting_id: ids.open } })), "2", "JobsCampaigns_20261101_20261130.csv");
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const dup = await importJobs(e, "2", "JobsCampaigns_20261101_20261130.csv");
  assert.equal(dup.data.problems[0].csv_code, "CSV-E001");
  const idChanged = jobsEntries([["架空：施工図（ID変更）", "T-9", "", "8", "1", "0.1", "0", "0", "0", "JPY"]], tok, "2026-11", "JobsCampaigns_20261101_20261130.csv");
  const noRel = await importJobs(idChanged.map(x => ({ ...x, target: { vacancy_id: ids.tokigawa } })), "3", "JobsCampaigns_20261101_20261130.csv");
  assert.equal(noRel.data.problems[0].csv_code, "CSV-E013"); // 旧掲載の扱いが未選択
  const created = await importJobs(idChanged.map(x => ({ ...x, target: { vacancy_id: ids.tokigawa, relation: { mode: "parallel", reason: "同時掲載" } } })), "3", "JobsCampaigns_20261101_20261130.csv");
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const pid = created.data.postings_created[0];
  assert.equal((await q("SELECT vacancy_id::text FROM job_vacancy_posting_links WHERE posting_id = $1", [pid]))[0].vacancy_id, ids.tokigawa);
  // CSV取込で追加した掲載回にも、同じ規則で番号を付ける（求人分析の取得・CSV取込の選択肢に表示）
  assert.equal((await q("SELECT code FROM job_posting_codes WHERE posting_id = $1", [pid]))[0].code, "設26001-E");
  assert.equal((await call("/api/job-marketing")).data.postings.find(p => p.id === pid).code, "設26001-E");
  assert.equal(await visOf(ids.open), "public"); // 同時掲載：旧掲載は終了しない
  // 誤って登録した実績の訂正（元の実績は置き換え済みとして残る）
  const rec = (await q("SELECT id::text FROM job_marketing_records WHERE posting_id = $1 AND kind = 'metric'", [pid]))[0].id;
  const moved = await call(`/api/job-marketing/records/${rec}/move`, { method: "POST", body: { posting_id: ids.open, reason: "参照番号の確認", confirm_reference: true } });
  assert.equal(moved.status, 409); // 同じ掲載回の11月の有効な実績と重なる（二重計上しない）
  assert.equal(moved.data.problems[0].csv_code, "CSV-E002");
});

test("applicants: parent-only links and posting links are saved through the candidate API and counted once", { skip }, async () => {
  const put = await call(`/api/candidates/${ids.cand}`, { method: "PUT", body: { name_kanji: "架空・適用前", source_type: "求人", job_posting: { vacancy_id: ids.tokigawa, expected_link_id: null } } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const link = (await call(`/api/candidates/${ids.cand}/job-posting`)).data;
  assert.deepEqual([link.current, link.current_vacancy.id], [null, ids.tokigawa]);
  assert.equal((await vacancy(ids.tokigawa)).applicants.total, 1);
  const put2 = await call(`/api/candidates/${ids.cand}`, { method: "PUT", body: { name_kanji: "架空・適用前", source_type: "求人", job_posting: { posting_id: ids.open, expected_link_id: link.link_id } } });
  assert.equal(put2.status, 200);
  const d = await vacancy(ids.tokigawa);
  assert.deepEqual([d.applicants.total, d.applicants.via_vacancy], [1, 0]);
  assert.deepEqual((await q("SELECT posting_id::text, vacancy_id::text FROM candidate_job_posting_links WHERE candidate_id = $1 ORDER BY seq", [ids.cand])),
    [{ posting_id: null, vacancy_id: ids.tokigawa }, { posting_id: ids.open, vacancy_id: null }]);
  // 応募経路を「求人」以外へ変える保存は、ひも付けを外す指定が無ければ止める（第5弾と同じ）
  assert.equal((await call(`/api/candidates/${ids.cand}`, { method: "PUT", body: { name_kanji: "架空・適用前", source_type: "紹介" } })).status, 409);
});

test("new applicants (POST) can be linked to the vacancy only, in the same transaction", { skip }, async () => {
  const created = await call("/api/candidates", { method: "POST", body: { name_kanji: "架空・新規親のみ", source_type: "求人", agent_name: "Indeed", job_posting: { posting_id: null, vacancy_id: ids.tokigawa } } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const link = (await call(`/api/candidates/${created.data.id}/job-posting`)).data;
  assert.deepEqual([link.current, link.current_vacancy?.id], [null, ids.tokigawa]);
  const bad = await call("/api/candidates", { method: "POST", body: { name_kanji: "架空・存在しない親", source_type: "求人", job_posting: { vacancy_id: "999999" } } });
  assert.equal(bad.status, 400);
  assert.equal((await q("SELECT count(*)::int AS n FROM candidates WHERE name_kanji = '架空・存在しない親'"))[0].n, 0); // 応募者も保存しない（同一トランザクション）
});

test("URL content fetching is refused for Indeed and non-allowed hosts (no outbound request is needed)", { skip }, async () => {
  const r = await call("/api/job-vacancies/fetch-content", { method: "POST", body: { url: "https://jp.indeed.com/viewjob?jk=1" } });
  assert.deepEqual([r.status, r.data.ok, r.data.code], [200, false, "not_allowed"]);
  const r2 = await call("/api/job-vacancies/fetch-content", { method: "POST", body: { url: "https://example.com/jobs/1" } });
  assert.equal(r2.data.code, "not_allowed");
});

test("Indeed URL + full manuscript: register → read back → edit → new version; full text kept; double submit and duplicates are refused", { skip }, async () => {
  const ms = await import("../../../shared/jobManuscript.mjs");
  const url = "https://jp.indeed.com/cmp/%E6%97%A5%E6%9C%AC%E7%92%B0%E5%A2%83%E8%A8%AD%E5%82%99%E6%A0%AA%E5%BC%8F%E4%BC%9A%E7%A4%BE-1/jobs?jk=7581be4f9d269a49&start=0&clearPrefilter=1";
  const body = fs.readFileSync(path.join(apiDir, "tests", "fixtures", "manuscripts", "indeed-long.txt"), "utf8");
  const c = await cats();
  const vac = await call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", department: "工事部", job_type: "電気工事スタッフ", recruit_class: "general", location: "相模原", category_id: c["電気工事士"] } });
  assert.equal(vac.status, 200, JSON.stringify(vac.data));
  const u = ms.parseJobUrl(url);
  const fields = ms.parseManuscript(body).fields;
  const payload = { media: u.media, url: u.url, media_job_id: u.media_job_id, body, ...fields, client_key: "pgclientkey000001" };
  // 連続クリック相当：同じ送信キーで2回同時に送る → 1件だけ登録
  const [a, b] = await Promise.all([1, 2].map(() => call(`/api/job-vacancies/${vac.data.id}/postings`, { method: "POST", body: payload })));
  const okOne = [a, b].filter(x => x.status === 200);
  assert.equal(okOne.length, 1, JSON.stringify([a.status, a.data, b.status, b.data]));
  assert.ok([a, b].some(x => x.status === 409 || x.status === 400));
  const pid = okOne[0].data.id;
  assert.equal((await q("SELECT count(*)::int AS n FROM job_vacancy_posting_links WHERE vacancy_id = $1", [vac.data.id]))[0].n, 1);
  const d = (await call(`/api/job-postings/${pid}`)).data;
  assert.equal(d.posting.media, "Indeed");
  assert.equal(d.posting.media_job_id, "7581be4f9d269a49");
  assert.equal(d.posting.job_id, null);
  assert.equal(d.current.url, url);
  assert.equal(d.current.title, "電気工事スタッフ（太陽光・蓄電池・エコキュート）");
  const [row] = await q("SELECT body, salary, fixed_overtime, break_time, location, employment_type, contact_person FROM job_marketing_posting_revisions WHERE posting_id = $1", [pid]);
  assert.equal(row.body, body.replace(/\r\n?/g, "\n").trim(), "原稿全文をそのまま保存");
  assert.match(row.salary, /固定残業代30,000〜120,000円（20時間相当分）を含む/);
  assert.match(row.salary, /20時間を超える残業代は別途支給/);
  assert.equal(row.fixed_overtime, fields.fixed_overtime);
  assert.equal(row.break_time, "120分");
  assert.match(row.location, /^神奈川県 相模原市中央区 上溝\n\n〒252-0243\n/);
  assert.equal(row.employment_type, "正社員");
  assert.equal(row.contact_person, null);
  assert.equal((await vacancy(vac.data.id)).vacancy.recruit_class, "general");
  assert.ok((await call("/api/job-vacancies")).data.locations.includes("神奈川県 相模原市中央区 上溝"), "勤務地の候補は住所の1行目");
  // 編集 → 第2版（第1版は残る）。同じ版番号での再送は保存しない
  const edit = { ...d.current, break_time: "90分", requirements: d.current.requirements + "\n第二種電気工事士（歓迎）", change_summary: "休憩と応募条件を修正", expected_revision_no: 1 };
  const [e1, e2] = await Promise.all([1, 2].map(() => call(`/api/job-postings/${pid}/revisions`, { method: "POST", body: edit })));
  assert.deepEqual([e1.status, e2.status].sort(), [200, 409]);
  const d2 = (await call(`/api/job-postings/${pid}`)).data;
  assert.equal(d2.current.revision_no, 2);
  assert.deepEqual(d2.revisions[0].changes.map(x => x.key), ["break_time", "requirements"]);
  assert.equal(d2.revisions[1].break_time, "120分");
  assert.deepEqual((await q("SELECT revision_no, break_time FROM job_marketing_posting_revisions WHERE posting_id = $1 ORDER BY revision_no", [pid])).map(r => [r.revision_no, r.break_time]), [[1, "120分"], [2, "90分"]]);
  await assert.rejects(db.query("UPDATE job_marketing_posting_revisions SET break_time = 'x' WHERE posting_id = $1", [pid]), /追記専用|append|変更/);
  // 同じ求人ID（URL）・同じURLの二重登録は止める
  const dupId = await call(`/api/job-vacancies/${vac.data.id}/postings`, { method: "POST", body: { ...payload, url: "", client_key: "pgclientkey000002", relation: { mode: "parallel" } } });
  assert.deepEqual([dupId.status, dupId.data.code], [409, "duplicate_media_job_id"]);
  const dupUrl = await call(`/api/job-vacancies/${vac.data.id}/postings`, { method: "POST", body: { ...payload, media_job_id: "", client_key: "pgclientkey000003", relation: { mode: "parallel" } } });
  assert.deepEqual([dupUrl.status, dupUrl.data.code], [409, "duplicate_url"]);
  assert.equal((await q("SELECT count(*)::int AS n FROM job_vacancy_posting_links WHERE vacancy_id = $1", [vac.data.id]))[0].n, 1);
});

test("reference number added later: appended once (append-only), used by CSV import matching; the posting row itself is unchanged", { skip }, async () => {
  const c = await cats();
  const vac = await call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", department: "設計部", job_type: "架空：後付け", recruit_class: "general", category_id: c["CADオペ（ときがわ）"] } });
  const p = await call(`/api/job-vacancies/${vac.data.id}/postings`, { method: "POST", body: { media: "Indeed", title: "架空：参照番号なし", client_key: "pgjobidkey0000001" } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const [rowBefore] = await q("SELECT job_id, external_key FROM job_marketing_postings WHERE id = $1", [p.data.id]);
  assert.equal(rowBefore.job_id, null);
  const add = await call(`/api/job-postings/${p.data.id}/job-id`, { method: "POST", body: { job_id: "fic-later-1", confirm: true } });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.equal((await call(`/api/job-postings/${p.data.id}/job-id`, { method: "POST", body: { job_id: "x", confirm: true } })).status, 409);
  assert.deepEqual(await q("SELECT job_id, external_key FROM job_marketing_postings WHERE id = $1", [p.data.id]), [rowBefore], "求人原稿の行は変更しない");
  assert.equal((await call(`/api/job-postings/${p.data.id}`)).data.posting.job_id, "fic-later-1");
  assert.equal((await call("/api/job-marketing")).data.postings.find(x => x.id === String(p.data.id)).job_id, "fic-later-1", "求人分析の取得も同じ番号");
  await assert.rejects(db.query("UPDATE job_posting_job_ids SET job_id = 'y'"), /追記専用|append|変更/);
  const imp = await importJobs(jobsEntries([["架空：参照番号なし", "fic-later-1", "埼玉県比企郡ときがわ町", "10", "2", "0.2", "0", "0", "0", "JPY"]], c["CADオペ（ときがわ）"], "2026-10", "JobsCampaigns_20261001_20261031.csv"), "7");
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  const recs = await q("SELECT posting_id::text FROM job_marketing_records WHERE source_meta->>'reference' = 'fic-later-1' OR posting_id = $1", [p.data.id]);
  assert.ok(recs.length >= 1 && recs.every(r => r.posting_id === String(p.data.id)), JSON.stringify(recs));
  assert.equal((await q("SELECT count(*)::int AS n FROM job_marketing_postings WHERE external_key = 'id:fic-later-1'"))[0].n, 0, "新しい掲載回を作らない");
});

test("社内管理番号：同時登録（APIの同時送信）でも重複しない・同じ送信キーの二重送信は1件だけ・部署名の変更で番号は変わらない", { skip }, async () => {
  const c = await cats();
  const body = i => ({ registered_on: "2026-11-24", department: i % 2 ? "省エネ環境部" : "省力化推進部", job_type: "営業", recruit_class: "general", category_id: c["営業"], client_key: `pgconcurrent${String(i).padStart(4, "0")}` });
  const res = await Promise.all([1, 2, 3, 4, 5, 6].map(i => call("/api/job-vacancies", { method: "POST", body: body(i) })));
  assert.deepEqual(res.map(r => r.status), [200, 200, 200, 200, 200, 200]);
  assert.deepEqual(res.map(r => r.data.code).sort(), ["省26001", "省26002", "省26003", "省26004", "省26005", "省26006"]);
  // 同じ送信キーを同時に2回：1件だけ作られ、もう1件は登録済み（already_saved）
  const twice = await Promise.all([1, 2].map(() => call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", ...body(9), department: "営業部" } })));
  assert.deepEqual(twice.map(r => r.status).sort(), [200, 409]);
  const conflict = twice.find(r => r.status === 409).data;
  assert.equal(conflict.code, "already_saved");
  assert.equal(conflict.vacancy_id, twice.find(r => r.status === 200).data.id);
  assert.equal((await q("SELECT count(*)::int AS n FROM job_vacancies WHERE client_key = $1", ["pgconcurrent0009"]))[0].n, 1);
  // 掲載回の同時登録
  const vid = res[0].data.id; const vcode = res[0].data.code;
  const posts = await Promise.all([1, 2, 3, 4].map(i => call(`/api/job-vacancies/${vid}/postings`, { method: "POST", body: { media: i % 2 ? "Indeed" : "AirWORK", title: `同時${i}`, client_key: `pgposting${String(i).padStart(8, "0")}`, relation: { mode: "parallel" } } })));
  assert.deepEqual(posts.map(r => r.status), [200, 200, 200, 200]);
  assert.deepEqual(posts.map(r => r.data.code).sort(), ["A", "B", "C", "D"].map(x => `${vcode}-${x}`));
  // 同じ送信キーの再送は、媒体・参照番号を変えても新しく作らない（送信キーは番号の表に記録。DBでも一意）
  const resend = await call(`/api/job-vacancies/${vid}/postings`, { method: "POST", body: { media: "ハローワーク", job_id: "PG-RESEND", title: "同時1", client_key: "pgposting00000001", relation: { mode: "parallel" } } });
  assert.deepEqual([resend.status, resend.data.code, resend.data.posting_id], [409, "already_saved", posts[0].data.id]);
  assert.equal((await q("SELECT count(*)::int AS n FROM job_posting_codes WHERE client_key IS NOT NULL AND vacancy_id = $1", [vid]))[0].n, 4);
  const idx = (await q("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'job_posting_codes_client_key_unique'"))[0]?.indexdef || "";
  assert.ok(idx.includes("UNIQUE INDEX") && idx.includes("(client_key) WHERE (client_key IS NOT NULL)"), idx);
  // 部署名を変更しても番号は変わらない
  const v = (await vacancy(vid)).vacancy;
  const put = await call(`/api/job-vacancies/${vid}`, { method: "PUT", body: { ...v, department: "営業部", expected_version: v.version, reason: "部署名の変更" } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal((await vacancy(vid)).vacancy.code, vcode);
  // 送信キーの無い新規登録は保存しない（応答が届かずに再送した場合の二重登録を防げないため）
  const noKey = await call("/api/job-vacancies", { method: "POST", body: { department: "営業部", job_type: "営業", recruit_class: "general", category_id: c["営業"] } });
  assert.deepEqual([noKey.status, noKey.data.code], [400, "client_key_required"]);
  // 部署が空の場合は、項目ごとのエラーを返す
  const bad = await call("/api/job-vacancies", { method: "POST", body: { client_key: ck(), registered_on: "2026-11-24", job_type: "営業", recruit_class: "general", category_id: c["営業"] } });
  assert.deepEqual([bad.status, bad.data.field_errors?.department], [400, "部署を入力してください"]);
  // 求人一覧・応募者の選択肢（求人一覧の取得）にも番号が含まれる
  const list = (await call("/api/job-postings")).data.postings.find(p => p.id === posts[0].data.id);
  assert.deepEqual([list.code, list.vacancy.code], [posts[0].data.code, vcode]);
});

test("登録年つきの番号（API・PostgreSQL）：年の切替・過去の登録日・年が混在する同時登録・登録日の変更でも不変", { skip }, async () => {
  const c = await cats();
  const post = (department, registered_on, key) => call("/api/job-vacancies", { method: "POST", body: { client_key: key || ck(), registered_on, department, job_type: "営業", recruit_class: "general", category_id: c["営業"] } });
  const codes = [];
  for (const [d, date] of [["監査部", "2026-12-31"], ["監理部", "2027-01-01"], ["監査部", "2027-01-01"], ["監査部", "2024-07-01"], ["監理部", "2026-01-05"]]) {
    const r = await post(d, date);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    codes.push(r.data.code);
  }
  assert.deepEqual(codes, ["監26001", "監27001", "監27002", "監24001", "監26002"]);
  const many = await Promise.all([1, 2, 3, 4, 5, 6].map(i => post("監視部", i % 2 ? "2026-12-31" : "2027-01-01")));
  assert.deepEqual(many.map(r => r.status), [200, 200, 200, 200, 200, 200]);
  assert.deepEqual(many.map(r => r.data.code).sort(), ["監26003", "監26004", "監26005", "監27003", "監27004", "監27005"]);
  const v = (await vacancy(many[0].data.id)).vacancy;
  const put = await call(`/api/job-vacancies/${v.id}`, { method: "PUT", body: { ...v, registered_on: "2025-01-01", department: "総務部", expected_version: v.version, reason: "登録日の訂正" } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal((await vacancy(v.id)).vacancy.code, many[0].data.code);
  const resend = await post("監査部", "2027-05-01", "pgyearresend0001");
  const again = await post("監査部", "2027-05-01", "pgyearresend0001");
  assert.deepEqual([again.status, again.data.code, again.data.vacancy_id], [409, "already_saved", resend.data.id]);
  assert.equal(resend.data.code, "監27006");
  assert.equal((await q("SELECT count(*)::int AS n FROM job_vacancies WHERE code_prefix = '監' AND code_year = 27"))[0].n, 6); // 再送で増えない
});

test("旧職種マスタに無い職種（API・PostgreSQL）：職種を選ばずに登録 → 旧マスタに追加・掲載回・CSV取込（新しい掲載回）・新旧の分析", { skip }, async () => {
  const before = await cats();
  const body = { client_key: "pgnewjobtype0001", registered_on: "2026-12-01", department: "省エネ環境部", job_type: "省エネ診断員", recruit_class: "general", location: "ときがわ町" };
  const v = await call("/api/job-vacancies", { method: "POST", body });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.ok(/^省26\d{3}$/.test(v.data.code), v.data.code); // 2026年の「省」の系列の次の番号
  assert.equal(v.data.category_created, "省エネ診断員");
  const vc = v.data.code;
  const again = await call("/api/job-vacancies", { method: "POST", body });
  assert.deepEqual([again.status, again.data.code], [409, "already_saved"]);
  const v2 = await call("/api/job-vacancies", { method: "POST", body: { ...body, client_key: "pgnewjobtype0002" } });
  assert.equal(v2.data.category_created, null); // 2件目は追加済みの職種を使う
  const after = await cats();
  assert.deepEqual(Object.keys(after).filter(n => !(n in before)), ["省エネ診断員"]);
  const cid = after["省エネ診断員"];
  assert.equal((await q("SELECT count(*)::int AS n FROM job_marketing_category_events WHERE category_id = $1 AND kind = 'created'", [cid]))[0].n, 1);
  // 掲載回（求人原稿の職種は追加した職種）
  const p = await call(`/api/job-vacancies/${v.data.id}/postings`, { method: "POST", body: { media: "Indeed", job_id: "PG-SHINDAN-1", title: "省エネ診断員", client_key: "pgnewjobpost0001" } });
  assert.deepEqual([p.status, p.data.code], [200, vc + "-A"]);
  assert.equal((await q("SELECT category_id::text FROM job_marketing_postings WHERE id = $1", [p.data.id]))[0].category_id, cid);
  // CSV取込：参照番号が一致する掲載回へ／参照番号が無い求人は同じ募集案件の新しい掲載回（B：同時掲載）として登録
  const rows = [["省エネ診断員", "PG-SHINDAN-1", "埼玉県比企郡ときがわ町", "40", "4", "0.1", "1", "1", "0", "JPY"], ["省エネ診断員（新）", "PG-SHINDAN-2", "埼玉県比企郡ときがわ町", "20", "2", "0.1", "0", "0", "0", "JPY"]];
  const e = jobsEntries(rows, cid, "2026-11", "JobsCampaigns_20261101_20261130.csv");
  const imp = await importJobs([{ ...e[0], target: { posting_id: p.data.id } }, { ...e[1], target: { vacancy_id: v.data.id, relation: { mode: "parallel" } }, decided_on: "2026-11-01" }], "7", "JobsCampaigns_20261101_20261130.csv");
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  const newPid = imp.data.postings_created[0];
  assert.equal((await q("SELECT code FROM job_posting_codes WHERE posting_id = $1", [newPid]))[0].code, vc + "-B");
  assert.deepEqual((await q("SELECT DISTINCT category_id::text AS c FROM job_marketing_records WHERE posting_id IN ($1, $2) AND kind = 'metric'", [p.data.id, newPid])).map(r => r.c), [cid]);
  // 新しい分析（募集案件別）・旧・職種別分析（求人分析の取得）の両方に表示
  const vd = (await call(`/api/job-vacancies/${v.data.id}`)).data;
  assert.deepEqual(vd.postings.map(x => x.code).sort(), [vc + "-A", vc + "-B"]);
  const jm = (await call("/api/job-marketing")).data;
  assert.ok(jm.categories.some(c => c.id === cid && c.name === "省エネ診断員"));
  assert.equal(jm.records.filter(r => String(r.category_id) === cid && r.kind === "metric").length, 2);
  // 既存の職種の求人原稿・実績の職種は変わらない
  assert.equal((await q("SELECT count(*)::int AS n FROM job_marketing_postings WHERE category_id = $1", [cid]))[0].n, 2);
});

test("旧職種マスタに無い職種の初回の同時登録（API・PostgreSQL）：職種は1件だけ追加され、全件が同じ職種を使う", { skip }, async () => {
  const res = await Promise.all([1, 2, 3, 4].map(i => call("/api/job-vacancies", { method: "POST", body: { client_key: `pgfirstconc${String(i).padStart(5, "0")}`, registered_on: "2026-12-01", department: "品質管理部", job_type: "PG初回同時職種", recruit_class: "general" } })));
  assert.deepEqual(res.map(r => r.status), [200, 200, 200, 200]);
  const rows = await q("SELECT id::text FROM job_marketing_categories WHERE name = 'PG初回同時職種'");
  assert.equal(rows.length, 1);
  assert.deepEqual([...new Set(res.map(r => r.data.category_id))], [rows[0].id]);
  assert.equal(res.filter(r => r.data.category_created).length, 1);
  // 勤務地が拠点名を含んでも、拠点付きの職種には紐づけない（職種名のまま追加）
  const loc = await call("/api/job-vacancies", { method: "POST", body: { client_key: "pglocnomatch0001", registered_on: "2026-12-01", department: "設計部", job_type: "CADオペ", location: "埼玉県比企郡ときがわ町", recruit_class: "general" } });
  assert.equal(loc.status, 200, JSON.stringify(loc.data));
  assert.equal(loc.data.category_created, "CADオペ");
});

test("007 adds only coop, preserves rows and original posting terms, and refuses a second run", { skip }, async () => {
  const before = await q("SELECT * FROM public.job_vacancies ORDER BY id");
  assert.ok(before.length);
  const migration007 = migration("007_coop_recruit_class.sql");
  await db.query(migration007);
  assert.deepEqual(await q("SELECT * FROM public.job_vacancies ORDER BY id"), before);
  await assert.rejects(db.query(migration007), /006の定義と一致しません/);
  await db.query("ROLLBACK");
  const body = { client_key: ck(), registered_on: "2026-12-01", department: "工事部", job_type: "電気工事士", recruit_class: "coop" };
  const created = await call("/api/job-vacancies", { method: "POST", body });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.id;
  assert.equal((await vacancy(id)).vacancy.recruit_class_label, "協力業者");
  const post = await call(`/api/job-vacancies/${id}/postings`, { method: "POST", body: {
    media: "Indeed", job_id: "COOP-TEST-1", title: "架空：協力業者", employment_type: "原稿の表記",
  } });
  assert.equal(post.status, 200, JSON.stringify(post.data));
  assert.equal((await call(`/api/job-postings/${post.data.id}`)).data.current.employment_type, "原稿の表記");
  const company = { name_kanji: "架空担当", company_name: "架空協力会社", is_coop: true, source_type: "求人", status: 1 };
  const create = vacancy_id => call("/api/candidates", { method: "POST", body: { ...company, job_posting: { vacancy_id } } });
  assert.equal((await create(ids.tokigawa)).status, 400);
  const createdCompany = await create(id);
  assert.equal(createdCompany.status, 200, JSON.stringify(createdCompany.data));
  assert.equal((await q("SELECT count(*)::int AS n FROM candidates WHERE company_name = '架空協力会社'"))[0].n, 1);
  const path = "/api/candidates/" + createdCompany.data.id;
  const current = (await call(path + "/job-posting")).data;
  assert.equal(current.current_vacancy.id, id);
  const put = fields => call(path, { method: "PUT", body: { ...company, ...fields } });
  assert.equal((await put({ job_posting: { posting_id: post.data.id, expected_link_id: current.link_id } })).status, 200);
  assert.equal((await put({ expected_join_date: "2027-02-01" })).status, 200);
  assert.equal((await put({ source_type: "紹介" })).status, 409);
  assert.deepEqual((await vacancy(id)).applicants, { total: 1, via_vacancy: 0, hires: 0 });
  const posted = (await call("/api/job-postings/" + post.data.id)).data.posting;
  assert.deepEqual([posted.applicants, posted.hires], [1, 0]);
  await assert.rejects(db.query("UPDATE public.job_vacancies SET recruit_class = 'other' WHERE id = $1", [id]),
    err => err.code === "23514" && err.constraint === "job_vacancies_recruit_class_check");
});

test("008 適用前は移行停止。面接実施→個人事業主→社員選考を1人分の求人・履歴・実績で管理", { skip }, async () => {
  const created = await call("/api/candidates", { method: "POST", body: {
    name_kanji: "架空・移行", name_kana: "カクウイコウ", source_type: "求人", agent_name: "Indeed",
    applied_at: "2026-10-08T12:00:00", job_posting: { vacancy_id: ids.tokigawa } } });
  assert.equal(created.status, 200);
  const id = created.data.id;
  const path = "/api/candidates/" + id;
  const get = async () => (await call(path)).data;
  const send = body => call(path + "/transfer", { method: "POST", body });
  const link = async () => (await call(path + "/job-posting")).data.link_id;
  const initialLink = await link();
  assert.ok(initialLink);
  assert.equal((await send({})).status, 503);
  const before = await q("SELECT * FROM candidates ORDER BY id");
  await db.query(migration("008_candidate_route.sql"));
  assert.deepEqual(await q("SELECT * FROM candidates ORDER BY id"), before.map(c=>({...c,route_state:null})));
  const add = async kind => {
    const expected_version = (await call(path + "/selection")).data.version;
    const result = await call(path + "/selection/events", { method: "POST", body: { kind, event_date:"2026-10-20", expected_version } });
    assert.equal(result.status,200,JSON.stringify(result.data));
  };
  const report = async () => {
    const r = await call("/api/meeting/hr-summary?month=2026-10");
    assert.equal(r.status,200);
    return r.data;
  };
  const history = () => q("SELECT * FROM candidate_selection_events WHERE candidate_id=$1 ORDER BY seq",[id]);
  await add("interview_scheduled");
  await add("interview_completed");
  const old = await get(), original = await history(), hr = await report();
  const body = { date:"2026-10-25", to_coop:true, expected_version:old.route_version, expected_count:0, note:"架空移行" };
  const both = await Promise.all([send(body), send(body)]);
  assert.deepEqual(both.map(r=>r.status).sort(),[200,409],JSON.stringify(both));
  const coop = await get();
  assert.deepEqual([coop.origin_coop,coop.is_coop,coop.name_kana,coop.interview_1_date,coop.route_count],[false,true,"個人事業主",null,1]);
  assert.equal(coop.route_state,undefined);
  assert.equal((await call(path,{method:"PUT",body:old})).status,409);
  const save = await call(path,{method:"PUT",body:{...coop, internal_contact:"担当", status:9,
    interview_1_date:"2026-10-28",expected_join_date:"2026-12-21",applied_at:"2026-11-05" }});
  assert.equal(save.status,200,JSON.stringify(save.data));
  assert.equal(await link(),initialLink);
  const after = await report();
  assert.deepEqual(after.monthly,hr.monthly);
  assert.equal(after.current.in_selection,hr.current.in_selection-1);
  assert.deepEqual(after.planned_joiners,hr.planned_joiners);
  const facts = (await call("/api/dashboard/facts")).data.facts.find(c=>c.id===String(id));
  assert.deepEqual(facts.interviews,[{stage:1,date:"2026-10-20"}]);
  assert.equal(facts.ended,null);
  const row = (await call("/api/candidates")).data.find(c=>c.id===id);
  assert.equal(row.selection_label,undefined);
  assert.equal(row.route_state,undefined);
  assert.equal(row.origin_coop,false);
  assert.equal(row.applied_at,old.applied_at);
  const back = { date:"2026-11-01",to_coop:false,expected_count:1,expected_version:coop.route_version };
  assert.equal((await send(back)).status,409);
  const result = await send({...back,expected_version:(await get()).route_version});
  assert.equal(result.status,200,JSON.stringify(result.data));
  const employee = await get();
  assert.equal(employee.name_kana,"カクウイコウ");
  assert.equal(employee.paused.expected_join_date,"2026-12-21");
  assert.equal(employee.interview_1_date,old.interview_1_date);
  assert.deepEqual(await history(),original);
  assert.deepEqual((await call(path+"/selection")).data.sync_issues,[]);
  assert.equal(await link(),initialLink);
  assert.deepEqual((await report()).monthly,hr.monthly);
  assert.equal((await q("SELECT count(*)::int n FROM candidates"))[0].n,before.length);
});

test("008 最初から協力業者の人を社員選考へ移行。受付の付け替えと商談日転記を防ぐ", { skip }, async () => {
  const [c] = await q("SELECT * FROM candidates WHERE company_name='架空協力会社'");
  const path = "/api/candidates/" + c.id;
  const get = async () => (await call(path)).data;
  const prior = await get();
  const link = (await call(path+"/job-posting")).data;
  const move = await call(path+"/transfer",{method:"POST",body:{to_coop:false, date: new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Tokyo"}).format(new Date()), expected_count:0,expected_version:prior.route_version,kana:"カクウタントウ"}});
  assert.equal(move.status,200,JSON.stringify(move.data));
  const employee = await get();
  assert.deepEqual([employee.origin_coop,employee.is_coop,employee.status,employee.expected_join_date,employee.name_kana],[true,false,1,null,"カクウタントウ"]);
  const facts = (await call("/api/dashboard/facts")).data.facts.find(f=>f.id===String(c.id));
  assert.equal(facts.coop,true);
  assert.deepEqual(facts.interviews,[]);
  assert.equal((await call(path+"/job-posting")).data.link_id,link.link_id);
  for(const k of require("../../selectionFlow.js").SELECTION_OWNED_FIELDS) delete employee[k];
  assert.equal((await call(path,{method:"PUT",body:employee})).status,200);
  const invalid = await call(path,{method:"PUT",body:{...employee,job_posting:{vacancy_id:ids.tokigawa,expected_link_id:link.link_id}}});
  assert.equal(invalid.status,400);
  assert.equal((await call(path+"/job-posting")).data.link_id,link.link_id);
});

test("010 posting deadline migration, authenticated API, persisted overrides and protected history", { skip }, async () => {
  await db.query("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF; END $$");
  const beforeMigration = await snapshot();
  await db.query(migration("010_posting_deadlines.sql"));
  assert.deepEqual(await snapshot(), beforeMigration);
  const perms = (await q("SELECT relrowsecurity, has_table_privilege('anon','public.job_posting_deadlines','SELECT') AS anon_select, has_table_privilege('authenticated','public.job_posting_deadlines','INSERT') AS auth_insert FROM pg_class WHERE oid='public.job_posting_deadlines'::regclass"))[0];
  assert.deepEqual(perms,{relrowsecurity:true,anon_select:false,auth_insert:false});
  const category = Object.values(await cats())[0];
  const [{id}] = await q("INSERT INTO public.job_marketing_postings(category_id,media,external_key,title) VALUES($1,'Indeed','nks:deadline-test','架空期限テスト') RETURNING id::text",[category]);
  await q("INSERT INTO public.job_marketing_posting_visibility(posting_id,seq,visibility,effective_date) VALUES($1,1,'public','2026-10-18')",[id]);
  await q("INSERT INTO public.job_marketing_plan_events(kind,category_id,posting_id,status,effective_date) VALUES('change',$1,$2,'free','2026-10-18')",[category,id]);
  const endpoint = "/api/job-postings/"+id+"/deadline";
  assert.equal((await call("/api/posting-deadlines",{auth:false})).status,401);
  assert.equal((await call(endpoint,{method:"POST",auth:false,body:{}})).status,401);
  const get = async()=>{const res=await call("/api/posting-deadlines"); assert.equal(res.status,200,JSON.stringify(res.data));return res.data.deadlines.find(r=>r.id===id);};
  const initial=await get();
  const before=await snapshot();
  const body={deadline:"2026-12-31",expected_version:initial.version,expected_seq:initial.visibility_seq};
  assert.equal((await call(endpoint,{method:"POST",body})).status,200);
  const saved=await get();assert.equal(saved.deadline,"2026-12-31");assert.equal(saved.manual,true);
  assert.equal((await call(endpoint,{method:"POST",body})).status,409);
  assert.equal((await call(endpoint,{method:"POST",body:{...body,deadline:null,expected_version:saved.version}})).status,200);
  assert.equal((await get()).manual,false);
  assert.deepEqual(await snapshot(),before);
});
