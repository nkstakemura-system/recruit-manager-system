// 募集案件（親）・掲載回・原稿版（第6弾）。共通ルール・API手順（メモリ保存先）を検証する。DBには接続しない。
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as jv from "../../shared/jobVacancies.mjs";
import * as jm from "../../shared/jobMarketing.mjs";

const require = createRequire(import.meta.url);
const vacancies = require("../jobVacancyService.js");
const postings = require("../jobPostingService.js");
const marketing = require("../jobMarketingService.js");
const selection = require("../selectionService.js");
const { createMemoryMarketingStore } = require("../jobMarketingMemoryStore.js");
const { createMemorySelectionStore } = require("../selectionMemoryStore.js");
const { createMemoryJobPostingStore } = require("../jobPostingMemoryStore.js");
const { createMemoryVacancyStore } = require("../jobVacancyMemoryStore.js");

const actor = "tester@web";
const today = jv.todayTokyo();
const rejectsWith = (promise, status, code) => assert.rejects(promise, err => err.status === status && (!code || err.code === code), `${status} ${code || ""}`);
const blank = { tel: [], email: [], contact_history: [], is_deleted: false, is_retired: false };

function setup({ candidates = [], failOn = null } = {}) {
  const list = candidates.map(c => ({ ...blank, ...c }));
  const marketingStore = createMemoryMarketingStore();
  const selectionStore = createMemorySelectionStore(list);
  const postingStore = createMemoryJobPostingStore({ marketingStore, candidates: list, selectionStore });
  const store = createMemoryVacancyStore({ postingStore, failOn });
  return { list, marketingStore, selectionStore, postingStore, store };
}
const cat = async (ms, name) => (await marketing.overview(ms)).categories.find(c => c.name === name).id;
const newVacancy = async (store, ms, extra = {}) => vacancies.createVacancy(store, { registered_on: "2026-11-24", department: "設計部", job_type: "CADオペレーター", recruit_class: "general", location: "ときがわ町", category_id: await cat(ms, "CADオペ（ときがわ）"), ...extra }, actor);
const version = async (store, id) => (await vacancies.detail(store, id)).vacancy.version;
const vis = async (store, pid) => (await postings.detail(store, pid)).posting.visibility;

// ---------- 共通ルール ----------

test("vacancy title is generated from department, job type and class; creator defaults to 人事; login IDs are not names", () => {
  assert.equal(jv.vacancyTitle({ department: "設計部", job_type: "CADオペレーター", recruit_class: "part" }), "設計部 CADオペレーター（パート）");
  const v = jv.validateVacancy({ department: "営業部", job_type: "営業", recruit_class: "manager", category_id: "1" }, { today: "2026-12-01" });
  assert.deepEqual([v.title, v.registered_on, v.creator_name], ["営業部 営業（管理職）", "2026-12-01", null]);
  // 部署は社内管理番号の接頭文字に使うため必須（項目ごとのエラーを返す）
  assert.throws(() => jv.validateVacancy({ job_type: "営業", recruit_class: "manager", category_id: "1" }, { today }), e => e.field_errors?.department === "部署を入力してください" && !e.field_errors.job_type);
  assert.throws(() => jv.validateVacancy({ department: "（）", job_type: "営業", recruit_class: "manager", category_id: "1" }, { today }), /文字または数字/);
  assert.equal(jv.creatorLabel(null), "人事");
  assert.equal(jv.creatorLabel("  "), "人事");
  assert.equal(jv.validateVacancy({ title: "手入力タイトル", department: "営業部", job_type: "営業", recruit_class: "general", category_id: "1" }, { today }).title, "手入力タイトル");
  assert.throws(() => jv.validateVacancy({ department: "営業部", job_type: "", recruit_class: "general", category_id: "1" }, { today }), /職種を入力/);
  assert.throws(() => jv.validateVacancy({ department: "営業部", job_type: "営業", recruit_class: "正社員", category_id: "1" }, { today }), /募集区分/);
  // 求人分析の職種は利用者に選ばせない（未指定でもよい。作成時にサーバーが職種から決める）。職種は50文字以内（旧職種マスタの職種名の上限）
  assert.equal(jv.validateVacancy({ department: "営業部", job_type: "営業", recruit_class: "general" }, { today }).category_id, null);
  assert.throws(() => jv.validateVacancy({ department: "営業部", job_type: "あ".repeat(51), recruit_class: "general" }, { today }), e => e.field_errors?.job_type === "職種は50文字以内で入力してください");
  assert.throws(() => jv.validateVacancy({ department: "営業部", job_type: "営業", recruit_class: "general", category_id: "x1" }, { today }), /求人分析の職種が正しくありません/);
  assert.throws(() => jv.validateVacancy({ department: "営業部", job_type: "営業", recruit_class: "general", category_id: "1", registered_on: "2026-02-30" }, { today }), /登録日/);
});

test("location suggestions match by prefix/contains without replacing what the user typed", () => {
  const names = ["ときがわ", "相模原市中央区", "ときがわ町"];
  assert.deepEqual(jv.locationSuggestions("と", names), ["ときがわ", "ときがわ町"]);
  assert.deepEqual(jv.locationSuggestions("相模原", names), ["相模原市中央区"]);
  assert.deepEqual(jv.locationSuggestions("中央", names), ["相模原市中央区"]);
  assert.equal(jv.isNewLocation("ときがわ町", ["ときがわ"]), true); // 別の表記として追加（置き換えない）
  assert.equal(jv.isNewLocation(" ときがわ ", ["ときがわ"]), false);
});

test("pasted job text is split into fields, keeping line breaks and bullets; missing fields stay empty", () => {
  const text = ["設備CADオペレーター（施工図）", "", "仕事内容", "・空調設備の施工図作成", "・現場との調整", "", "給与", "月給25万円〜35万円", "", "勤務時間：8:30〜17:30（休憩60分）", "【休日・休暇】", "土日祝", "年末年始"].join("\r\n");
  const r = jv.parseJobText(text);
  assert.equal(r.fields.title, "設備CADオペレーター（施工図）");
  assert.equal(r.fields.salary, "月給25万円〜35万円");
  assert.equal(r.fields.work_hours, "8:30〜17:30（休憩60分）");
  assert.equal(r.fields.holidays, "土日祝\n年末年始");
  assert.ok(r.fields.body.includes("・空調設備の施工図作成\n・現場との調整"));
  assert.equal(r.fields.contact_person, "");
  assert.ok(!r.found.includes("contact_person") && r.found.includes("salary"));
});

test("URL fetching is refused for Indeed and non-allowed hosts; robots.txt rules are honored; JSON-LD JobPosting is extracted", () => {
  assert.equal(jv.fetchPolicy("https://jp.indeed.com/viewjob?jk=abc", ["jp.indeed.com"]).ok, false); // 許可リストに入れても Indeed は取得しない
  assert.match(jv.fetchPolicy("https://jp.indeed.com/viewjob?jk=abc").message, /貼り付け/);
  assert.equal(jv.fetchPolicy("https://example.com/recruit/1").ok, false);
  assert.equal(jv.fetchPolicy("https://recruit.example.com/jobs/1", ["example.com"]).ok, true);
  assert.equal(jv.fetchPolicy("ftp://example.com/x", ["example.com"]).ok, false);
  assert.equal(jv.fetchPolicy("https://user:pw@example.com/x", ["example.com"]).ok, false);
  const robots = "User-agent: *\nDisallow: /viewjob\nDisallow: /rc/\nAllow: /\n";
  assert.equal(jv.robotsAllows(robots, "/viewjob?jk=1"), false);
  assert.equal(jv.robotsAllows(robots, "/jobs/1"), true);
  assert.equal(jv.robotsAllows("User-agent: nks-recruit-manager\nDisallow: /\n\nUser-agent: *\nAllow: /\n", "/jobs/1"), false);
  const html = `<html><script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "JobPosting", title: "架空：電気工事士", description: "<p>仕事内容</p><ul><li>太陽光の設置</li><li>配線</li></ul>",
    baseSalary: { "@type": "MonetaryAmount", currency: "JPY", value: { minValue: 250000, maxValue: 350000, unitText: "MONTH" } }, employmentType: "FULL_TIME", workHours: "8:00〜17:00",
    jobLocation: { address: { addressRegion: "埼玉県", addressLocality: "比企郡ときがわ町" } } })}</script></html>`;
  const r = jv.extractJobPosting(html);
  assert.equal(r.fields.title, "架空：電気工事士");
  assert.equal(r.fields.salary, "月給250,000〜350,000円");
  assert.equal(r.fields.location, "埼玉県比企郡ときがわ町");
  assert.match(r.fields.body, /・太陽光の設置\n・配線/);
  assert.equal(r.fields.employment_type, "正社員");
});

test("CSV error codes carry Japanese cause, action and admin details", () => {
  for (const code of ["duplicate_file", "same_period", "overlap", "posting_mismatch", "vacancy_mismatch", "media_mismatch", "voided_reregister", "posting_ended", "period", "posting_duplicate", "format", "stale"])
    assert.ok(jv.csvCodeOf(code), code);
  assert.equal(Object.keys(jv.CSV_ERRORS).length, 13); // CSV-E001〜E012 と、旧掲載の扱いの未確定（CSV-E013）
  const e = jv.csvErrorOf({ code: "same_period", message: "x", conflicts: [{ id: "9", period_start: "2026-10-01", period_end: "2026-10-31" }] });
  assert.equal(e.code, "CSV-E002");
  assert.ok(e.cause && e.action && e.admin);
  assert.deepEqual(e.details, ["実績#9（2026-10-01〜2026-10-31）"]);
});

test("posting-scope monthly totals never prorate monthly CSV, flag mid-month changes and compare only clean full months", () => {
  const rec = (id, pid, start, end, n, plan = "free") => ({ id, kind: "metric", posting_id: pid, category_id: "1", media: "Indeed", period_start: start, period_end: end, plan_type: plan, impressions: n, clicks: 1, apply_starts: 0, applies: 0, cost: 0 });
  const records = [rec("1", "10", "2026-08-01", "2026-08-31", 100), rec("2", "10", "2026-09-01", "2026-09-30", 200), rec("3", "11", "2026-09-01", "2026-09-30", 50),
    rec("4", "10", "2026-10-01", "2026-10-31", 300), rec("5", "10", "2026-11-01", "2026-11-30", 400), rec("6", "10", "2026-09-15", "2026-10-14", 999)];
  const planEvents = [{ id: "1", kind: "change", category_id: "1", posting_id: "10", status: "paid", effective_date: "2026-10-15" }];
  const planAt = jm.planResolver(jm.planEventStates(planEvents));
  const sep = jv.scopeAggregate(records, { postingIds: ["10", "11"], month: "2026-09", asOf: "2026-12-01", planAt });
  assert.equal(sep.totals.impressions, 250); // 2つの掲載回の合計（同時掲載は合算）
  assert.deepEqual(sep.spanning, ["6"]); // 月をまたぐ月間合計は按分しない
  const oct = jv.scopeAggregate(records, { postingIds: ["10"], month: "2026-10", asOf: "2026-12-01", planAt });
  assert.equal(oct.totals.impressions, 300);
  assert.equal(oct.plan, "mixed"); // 10/15 に有料へ切替（月間合計の内訳は作らない）
  const markers = jv.eventMarkers({ postingIds: ["10"], postings: [{ id: "10", category_id: "1" }], planEvents: jm.planEventStates(planEvents),
    visibility: [{ posting_id: "10", seq: 1, visibility: "public", effective_date: "2026-08-01" }],
    revisions: [{ posting_id: "10", revision_no: 1, created_at: "2026-08-01 09:00" }, { posting_id: "10", revision_no: 2, created_at: "2026-10-05 10:00", change_summary: "給与" }] });
  assert.deepEqual(markers.map(m => [m.date, m.kind]), [["2026-08-01", "start"], ["2026-10-05", "revision"], ["2026-10-15", "paid"]]);
  assert.equal(jv.changesInMonth(markers, "2026-10").length, 2);
  assert.equal(jv.changesInMonth(markers, "2026-08").length, 0); // 1日の掲載開始は月の途中の変更ではない
  const series = jv.scopeSeries(records, { postingIds: ["10"], endMonth: "2026-11", count: 4, asOf: "2026-12-01", planAt });
  const cmp = jv.revisionComparison(series, markers, "2026-10-05");
  // 9月は月をまたぐ月間合計（9/15〜10/14）があるため丸ごとの月にしない。変更を含む10月も使わない
  assert.deepEqual([cmp.before.month, cmp.after.month], ["2026-08", "2026-11"]);
  assert.equal(jv.revisionComparison(series.slice(2), markers, "2026-10-05"), null); // 前の丸ごとの月が無ければ比較しない
});

test("migration candidates rank by CSV location, old category and job type, without deciding", () => {
  const vs = [{ id: "1", location: "相模原市中央区", category_id: "3", job_type: "CADオペレーター" }, { id: "2", location: "ときがわ町", category_id: "2", job_type: "CADオペレーター" }];
  const c = jv.vacancyCandidates({ title: "CADオペレーター/設計補助", category_id: "3", csv_location: "埼玉県比企郡ときがわ町" }, vs);
  assert.equal(c[0].vacancy_id, "2"); // 勤務地の一致が旧職種より優先
  assert.ok(c[0].reasons.some(r => r.includes("勤務地")));
  assert.equal(c[1].vacancy_id, "1");
});

// ---------- 募集案件の登録・編集 ----------

test("create and edit a vacancy: history, new locations kept as typed, stale versions rejected", async () => {
  const { store, marketingStore } = setup();
  const a = await newVacancy(store, marketingStore, { location: "ときがわ" });
  await newVacancy(store, marketingStore, { location: "ときがわ町", job_type: "設計補助" });
  const view = await vacancies.overview(store);
  assert.deepEqual(view.locations, ["ときがわ", "ときがわ町"]);
  const v = view.vacancies.find(x => x.id === a.id);
  assert.deepEqual([v.title, v.creator_label, v.draft, v.status], ["設計部 CADオペレーター（一般）", "人事", true, "open"]); // 掲載未登録は下書き
  await vacancies.updateVacancy(store, a.id, { ...v, creator_name: "総務 山田", expected_version: v.version }, actor);
  await rejectsWith(vacancies.updateVacancy(store, a.id, { ...v, creator_name: "別人", expected_version: v.version }, actor), 409, "stale");
  const d = await vacancies.detail(store, a.id);
  assert.equal(d.vacancy.creator_label, "総務 山田");
  assert.deepEqual(d.events.map(e => e.kind), ["updated", "created"]);
  assert.deepEqual(d.events[0].after_value, { creator_name: "総務 山田" });
  await rejectsWith(vacancies.updateVacancy(store, a.id, { ...d.vacancy, expected_version: d.vacancy.version }, actor), 400); // 変更なし
});

// ---------- 掲載回の追加（A／B）・募集終了・再開 ----------

test("adding postings: first needs no relation; later ones require A (end old, confirmed) or B (keep old); history is kept", async () => {
  const { store, marketingStore } = setup();
  const { id } = await newVacancy(store, marketingStore);
  const first = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "OLD-1", title: "", body: "1行目\n・箇条書き" }, actor);
  const d1 = await postings.detail(store, first.id);
  assert.equal(d1.current.title, "設計部 CADオペレーター（一般）"); // タイトル未入力は管理用タイトル
  assert.equal(d1.current.body, "1行目\n・箇条書き");
  assert.equal(d1.posting.vacancy.id, id);
  assert.equal(d1.posting.visibility, "public");
  await rejectsWith(vacancies.addPosting(store, id, { media: "Indeed", job_id: "NEW-1", title: "新" }, actor), 400, "relation_required");
  await rejectsWith(vacancies.addPosting(store, id, { media: "Indeed", job_id: "NEW-1", title: "新", relation: { mode: "replace", old_posting_ids: [first.id] } }, actor), 400, "confirm_required");
  await rejectsWith(vacancies.addPosting(store, id, { media: "Indeed", job_id: "OLD-1", title: "同じID", relation: { mode: "parallel" } }, actor), 409, "duplicate"); // 同じIDは同じ掲載回
  const par = await vacancies.addPosting(store, id, { media: "ハローワーク", job_id: "HW-1", title: "同時掲載", relation: { mode: "parallel", reason: "併用" } }, actor);
  assert.equal(await vis(store, first.id), "public"); // B：旧掲載は維持
  const rep = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "NEW-1", title: "新しい掲載", relation: { mode: "replace", old_posting_ids: [first.id], confirm_end: true, reason: "求人ID変更" } }, actor);
  assert.deepEqual(rep.ended_posting_ids, [first.id]);
  assert.equal(await vis(store, first.id), "ended"); // A：旧掲載はNKS内部で終了
  assert.equal(await vis(store, par.id), "public");
  const d = await vacancies.detail(store, id);
  assert.deepEqual(d.successions.map(s => [s.old_posting_id, s.new_posting_id, s.mode]), [[first.id, par.id, "parallel"], [first.id, rep.id, "replace"]]);
  assert.equal(d.successions[0].reason, "併用");
  assert.deepEqual([d.vacancy.posting_count, d.vacancy.open_postings, d.vacancy.draft], [3, 2, false]);
});

test("closing a vacancy ends all open postings in one transaction; reopening does not republish them", async () => {
  const { store, marketingStore } = setup();
  const { id } = await newVacancy(store, marketingStore);
  const a = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "A", title: "A" }, actor);
  const b = await vacancies.addPosting(store, id, { media: "AirWORK", job_id: "B", title: "B", relation: { mode: "parallel" } }, actor);
  await postings.setVisibility(store, b.id, { expected_seq: 1, visibility: "private", reason: "一時停止" }, actor);
  await rejectsWith(vacancies.closeVacancy(store, id, { expected_version: await version(store, id) }, actor), 400, "confirm_required");
  const closed = await vacancies.closeVacancy(store, id, { expected_version: await version(store, id), confirm: true, reason: "採用充足" }, actor);
  assert.deepEqual(closed.ended_posting_ids.sort(), [a.id, b.id].sort());
  assert.equal(await vis(store, a.id), "ended");
  assert.equal(await vis(store, b.id), "ended");
  await rejectsWith(vacancies.addPosting(store, id, { media: "Indeed", job_id: "C", title: "C" }, actor), 409, "vacancy_closed");
  await rejectsWith(postings.setVisibility(store, a.id, { expected_seq: 2, visibility: "public", confirm_reopen: true, reason: "再募集" }, actor), 409, "vacancy_closed");
  await vacancies.reopenVacancy(store, id, { expected_version: await version(store, id), reason: "再募集" }, actor);
  assert.equal(await vis(store, a.id), "ended"); // 親の再開では再公開しない
  await rejectsWith(postings.setVisibility(store, a.id, { expected_seq: 2, visibility: "public" }, actor), 400, "confirm_required");
  await postings.setVisibility(store, a.id, { expected_seq: 2, visibility: "public", confirm_reopen: true, reason: "同じ求人で再募集" }, actor);
  assert.equal(await vis(store, a.id), "public");
  assert.equal(await vis(store, b.id), "ended");
  const d = await vacancies.detail(store, id);
  assert.deepEqual(d.events.map(e => e.kind), ["reopened", "closed", "created"]);
  assert.deepEqual(d.events[1].detail.ended_posting_ids.sort(), [a.id, b.id].sort());
});

test("a failure in the middle of adding a posting leaves nothing behind", async () => {
  const { store, marketingStore, postingStore } = setup({ failOn: "insertVacancyLink" });
  const { id } = await newVacancy(store, marketingStore);
  await assert.rejects(vacancies.addPosting(store, id, { media: "Indeed", job_id: "X", title: "X" }, actor), /simulated failure/);
  assert.equal((await postings.overview(postingStore)).postings.length, 0);
  assert.equal(store.dump().links.length, 0);
});

// ---------- 既存データの移行 ----------

test("migration appends membership history only; category mismatch needs confirmation; reassignment needs a reason", async () => {
  const { store, marketingStore, postingStore } = setup();
  const honsha = await cat(marketingStore, "CADオペ（本社）");
  const legacy = await postings.createPosting(postingStore, { category_id: honsha, media: "Indeed", job_id: "a072", title: "CADオペレーター/設計補助" }, actor);
  await postings.addRevision(postingStore, legacy.id, { expected_revision_no: 1, title: "CADオペレーター/設計補助", body: "改訂", change_summary: "本文" }, actor);
  const tokigawa = await newVacancy(store, marketingStore, { location: "ときがわ町" });
  const before = await postings.detail(store, legacy.id);
  await rejectsWith(vacancies.assignPosting(store, legacy.id, { vacancy_id: tokigawa.id, expected_seq: 0 }, actor), 409, "category_mismatch");
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: tokigawa.id, expected_seq: 0, confirm_category: true }, actor);
  const after = await postings.detail(store, legacy.id);
  assert.equal(after.posting.category_id, before.posting.category_id); // 旧職種は変更しない
  assert.equal(after.revisions.length, 2); // 版はそのまま
  assert.equal(after.posting.vacancy.id, tokigawa.id);
  const other = await newVacancy(store, marketingStore, { location: "相模原市中央区", category_id: honsha });
  await rejectsWith(vacancies.assignPosting(store, legacy.id, { vacancy_id: other.id, expected_seq: 1 }, actor), 400); // 理由が必要
  await rejectsWith(vacancies.assignPosting(store, legacy.id, { vacancy_id: other.id, expected_seq: 0, reason: "訂正" }, actor), 409, "stale");
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: other.id, expected_seq: 1, reason: "勤務地の確認により訂正" }, actor);
  const d = await vacancies.detail(store, tokigawa.id);
  assert.equal(d.postings.length, 0);
  assert.deepEqual(d.former_postings.map(x => x.id), [legacy.id]); // 過去に所属した掲載回として残る
  assert.equal(store.dump().links.length, 2);
  // 関係の記録（根拠が必要、同じ組み合わせは1回）
  const p2 = await postings.createPosting(postingStore, { category_id: honsha, media: "Indeed", job_id: "a073", title: "新ID" }, actor);
  await vacancies.assignPosting(store, p2.id, { vacancy_id: other.id, expected_seq: 0 }, actor);
  await rejectsWith(vacancies.addSuccession(store, other.id, { old_posting_id: legacy.id, new_posting_id: p2.id, mode: "replace" }, actor), 400);
  await vacancies.addSuccession(store, other.id, { old_posting_id: legacy.id, new_posting_id: p2.id, mode: "replace", reason: "Indeedの管理画面で確認", decided_on: today }, actor);
  await rejectsWith(vacancies.addSuccession(store, other.id, { old_posting_id: p2.id, new_posting_id: legacy.id, mode: "parallel", reason: "x" }, actor), 409, "duplicate");
  assert.equal(await vis(store, legacy.id), null); // 関係の記録だけでは旧掲載の状態は変えない
});

// ---------- 応募者 ----------

test("applicants: posting links count toward the parent, parent-only links are allowed, no double counting, offer counts as hire", async () => {
  const people = [1, 2, 3, 4, 5].map(id => ({ id, status: id === 1 ? 5 : 1, source_type: "求人", applied_at: "2026-11-01", name_kanji: `架空${id}` }));
  people.push({ id: 6, status: 1, source_type: "紹介", applied_at: "2026-11-01", name_kanji: "架空6" });
  const { store, marketingStore, selectionStore } = setup({ candidates: people });
  const { id } = await newVacancy(store, marketingStore);
  const a = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "A", title: "A" }, actor);
  const b = await vacancies.addPosting(store, id, { media: "AirWORK", job_id: "B", title: "B", relation: { mode: "parallel" } }, actor);
  const link = (cid, value, expected = null) => postings.setCandidateLink(store, cid, { ...value, expected_link_id: expected }, actor);
  await link(1, { posting_id: a.id });
  await link(2, { posting_id: b.id });
  await link(3, { vacancy_id: id }); // 掲載回が分からない応募者
  await rejectsWith(link(4, { posting_id: a.id, vacancy_id: id }), 400);
  await rejectsWith(link(6, { vacancy_id: id }), 400); // 応募経路が「求人」以外
  const cur = await postings.candidateLink(store, 3);
  assert.deepEqual([cur.current, cur.current_vacancy.id], [null, id]);
  // 親だけ → 掲載回へ（同じ応募者は1回だけ数える）
  await link(3, { posting_id: a.id }, cur.link_id);
  // 応募者1は内定（選考履歴が無い従来データは進捗 5＝内定。内定通知を採用決定として数える）
  const d = await vacancies.detail(store, id);
  assert.deepEqual([d.applicants.total, d.applicants.hires, d.applicants.via_vacancy], [3, 1, 0]);
  const list = await vacancies.candidates(store, id, "hired");
  assert.deepEqual(list.candidates.map(c => c.id), ["1"]);
  await link(4, { vacancy_id: id });
  const d2 = await vacancies.detail(store, id);
  assert.deepEqual([d2.applicants.total, d2.applicants.via_vacancy], [4, 1]);
  assert.equal((await postings.detail(store, a.id)).posting.applicants, 2); // 掲載回の応募者数は従来どおり
});

// ---------- CSV取込（登録先の掲載回・エラーコード） ----------

const HEADER = ["求人名", "参照番号", "勤務地", "表示回数", "クリック数", "クリック率", "応募開始数", "応募数", "費用", "通貨"];
function jobsEntries(rows, { categoryId, month = "2026-10", fileName = "JobsCampaigns_20261001_20261031.csv" }) {
  const parsed = jm.parseIndeedJobs([HEADER, ...rows], fileName);
  const range = jm.monthRange(month);
  return parsed.postings.map(p => jm.jobsPostingRecord(p, { categoryId, periodStart: range.start, periodEnd: range.end, planType: "free", periodConfirmed: true, filePeriod: { start: range.start, end: range.end } }));
}
const importJobs = (store, entries, hash = "a", extra = {}) => marketing.importCsv(store, { file_name: "JobsCampaigns_20261001_20261031.csv", file_hash: hash.repeat(64), format: "indeed_jobs", entries, ...extra }, actor);
const codesOf = async promise => { try { await promise; return null; } catch (err) { return (err.problems || [err]).map(p => p.csv_code); } };

test("CSV import: a reference number matching a posting is used; mismatching choices get CSV-E004/E005; new postings join the chosen vacancy with A/B", async () => {
  const { store, marketingStore } = setup();
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id } = await newVacancy(store, marketingStore);
  const old = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "OLD", title: "旧", effective_date: "2026-10-01" }, actor);
  const other = await newVacancy(store, marketingStore, { job_type: "別" });
  // 参照番号 OLD は既存の掲載回（OLD）に登録される
  const e1 = jobsEntries([["旧", "OLD", "埼玉県比企郡ときがわ町", "16", "6", "0.375", "0", "0", "0", "JPY"]], { categoryId: tok });
  assert.deepEqual(await codesOf(importJobs(store, e1.map(e => ({ ...e, target: { posting_id: "999" } })), "b")), ["CSV-E004"]);
  assert.deepEqual(await codesOf(importJobs(store, e1.map(e => ({ ...e, target: { vacancy_id: other.id } })), "b")), ["CSV-E005"]);
  await importJobs(store, e1.map(e => ({ ...e, target: { posting_id: old.id } })), "b");
  assert.equal((await codesOf(importJobs(store, e1, "b")))[0], "CSV-E001"); // 同じCSV（同じ期間の CSV-E002 も併せて表示）
  assert.deepEqual(await codesOf(importJobs(store, e1, "c")), ["CSV-E002"]); // 同じ掲載回・同じ期間
  // IDが変わった求人：同じ募集案件の新しい掲載回（A：旧掲載を終了）
  const e2 = jobsEntries([["新", "NEW", "埼玉県比企郡ときがわ町", "30", "3", "0.1", "1", "1", "0", "JPY"]], { categoryId: tok, month: "2026-11", fileName: "JobsCampaigns_20261101_20261130.csv" });
  assert.deepEqual(await codesOf(importJobs(store, e2.map(e => ({ ...e, target: { vacancy_id: id } })), "d")), ["CSV-E013"]); // 旧掲載の扱いが未選択
  assert.deepEqual(await codesOf(importJobs(store, e2.map(e => ({ ...e, target: { posting_id: old.id } })), "d")), ["CSV-E004"]); // ID違いの掲載回へは登録しない
  const res = await importJobs(store, e2.map(e => ({ ...e, target: { vacancy_id: id, relation: { mode: "replace", old_posting_ids: [old.id], confirm_end: true }, decided_on: "2026-11-01" } })), "d");
  assert.equal(res.postings_created.length, 1);
  assert.equal(await vis(store, old.id), "ended");
  const d = await vacancies.detail(store, id);
  assert.deepEqual(d.successions.map(s => [s.old_posting_id, s.new_posting_id, s.mode, s.decided_on]), [[old.id, res.postings_created[0], "replace", "2026-11-01"]]);
  // 終了済みの掲載回に終了後の期間（12月）を登録しようとすると CSV-E008（確認すれば登録できる）
  const e3 = jobsEntries([["旧", "OLD", "", "5", "1", "0.2", "0", "0", "0", "JPY"]], { categoryId: tok, month: "2026-12", fileName: "JobsCampaigns_20261201_20261231.csv" });
  assert.deepEqual(await codesOf(importJobs(store, e3, "e")), ["CSV-E008"]);
  // 同じ求人IDを別々の募集案件へ割り当てると CSV-E010
  const e4 = jobsEntries([["X", "DUP", "", "1", "0", "0", "0", "0", "0", "JPY"], ["X", "DUP", "", "1", "0", "0", "0", "0", "0", "JPY"]], { categoryId: tok });
  assert.ok((await codesOf(importJobs(store, [{ ...e4[0], target: { vacancy_id: id, relation: { mode: "parallel" } } }, { ...e4[1], target: { vacancy_id: other.id } }], "f"))).includes("CSV-E010"));
});

test("CSV re-import after voiding needs confirmation (CSV-E007) and does not double count", async () => {
  const { store, marketingStore } = setup();
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id } = await newVacancy(store, marketingStore);
  const p = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "R1", title: "R1" }, actor);
  const e = jobsEntries([["R1", "R1", "", "10", "1", "0.1", "0", "0", "0", "JPY"]], { categoryId: tok });
  const first = await importJobs(store, e, "1");
  await marketing.voidRecord(store, first.ids[0], { reason: "誤登録" }, actor);
  assert.deepEqual(await codesOf(importJobs(store, e, "1")), ["CSV-E007"]);
  await importJobs(store, e.map(x => ({ ...x, target: { posting_id: p.id, confirm_reregister: true } })), "1");
  const active = (await marketing.overview(store)).records.filter(r => r.state === "active");
  assert.equal(active.filter(r => String(r.posting_id) === p.id).length, 1);
});

test("a wrongly assigned record can be moved with an audit trail (original kept as superseded)", async () => {
  const { store, marketingStore } = setup();
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id } = await newVacancy(store, marketingStore);
  const a = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "M1", title: "M1" }, actor);
  const b = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "M2", title: "M2", relation: { mode: "parallel" } }, actor);
  const c = await vacancies.addPosting(store, id, { media: "AirWORK", title: "M3", relation: { mode: "parallel" } }, actor);
  const res = await importJobs(store, jobsEntries([["M1", "M1", "", "10", "1", "0.1", "0", "0", "0", "JPY"]], { categoryId: tok }), "2");
  await rejectsWith(marketing.moveRecord(store, res.ids[0], { posting_id: b.id }, actor), 400); // 理由が必要
  await rejectsWith(marketing.moveRecord(store, res.ids[0], { posting_id: b.id, reason: "誤り" }, actor), 409, "posting_mismatch"); // 参照番号と違う
  await rejectsWith(marketing.moveRecord(store, res.ids[0], { posting_id: c.id, reason: "誤り", confirm_reference: true }, actor), 409, "media_mismatch");
  const moved = await marketing.moveRecord(store, res.ids[0], { posting_id: b.id, reason: "参照番号の確認により訂正", confirm_reference: true }, actor);
  const states = (await marketing.overview(store)).records;
  assert.equal(states.find(r => r.id === res.ids[0]).state, "superseded");
  const now = states.find(r => r.id === moved.id);
  assert.deepEqual([now.posting_id, now.impressions, now.import_id, now.source_meta.moved.from_posting_id], [b.id, 10, res.import_id, a.id]);
});

test("fetchContent: only allowed public pages, pinned to the checked address, honoring robots.txt; redirects, login pages, oversized and private addresses are refused", async () => {
  const pages = {
    "https://recruit.example.com/robots.txt": { status: 200, text: "User-agent: *\nDisallow: /private/\n" },
    "https://recruit.example.com/jobs/1": { status: 200, text: `<script type="application/ld+json">{"@type":"JobPosting","title":"架空：設計補助","description":"図面作成"}</script>` },
    "https://recruit.example.com/private/2": { status: 200, text: "secret" },
    "https://recruit.example.com/jobs/login": { status: 302, redirect: true, text: "" },
    "https://recruit.example.com/jobs/403": { status: 403, text: "" },
    "https://recruit.example.com/jobs/form": { status: 200, text: '<form><input name="id"><input type="password" name="pw"></form>' },
    "https://recruit.example.com/jobs/big": { status: 200, tooLarge: true, text: "" },
    "https://big.example.com/robots.txt": { status: 200, tooLarge: true, text: "" },
  };
  const calls = [];
  const request = async (url, address) => { calls.push([url, address.address]); return pages[url] || { status: 404, text: "" }; };
  const lookup = async host => host === "intranet.example.com" ? [{ address: "10.0.0.5", family: 4 }] : [{ address: "93.184.216.34", family: 4 }];
  const opts = { allowedHosts: ["example.com"], request, lookup };
  const ok = await vacancies.fetchContent({ url: "https://recruit.example.com/jobs/1" }, opts);
  assert.deepEqual([ok.ok, ok.source, ok.fields.title, ok.fields.body], [true, "json-ld", "架空：設計補助", "図面作成"]);
  assert.ok(calls.every(([, ip]) => ip === "93.184.216.34")); // 確認したアドレスに固定して接続（名前解決をやり直さない）
  const code = async url => (await vacancies.fetchContent({ url }, opts)).code;
  assert.equal(await code("https://recruit.example.com/private/2"), "robots_disallow");
  assert.equal(await code("https://recruit.example.com/jobs/login"), "redirect");
  assert.equal(await code("https://recruit.example.com/jobs/403"), "auth_required");
  assert.equal(await code("https://recruit.example.com/jobs/form"), "auth_required"); // HTTP 200 でもログイン画面は取得しない
  assert.equal(await code("https://recruit.example.com/jobs/big"), "too_large"); // 上限超過は途中までの内容を使わない
  assert.equal(await code("https://big.example.com/jobs/1"), "robots_unavailable"); // 不完全な robots.txt では判定しない
  assert.equal(await code("https://intranet.example.com/jobs/1"), "not_allowed");
  const before = calls.length;
  assert.equal((await vacancies.fetchContent({ url: "https://jp.indeed.com/viewjob?jk=1" }, { ...opts, allowedHosts: ["indeed.com"] })).code, "not_allowed");
  assert.equal(calls.length, before); // Indeed には接続しない
  assert.ok(!calls.some(([u]) => u === "https://recruit.example.com/private/2")); // robots.txt で禁止されたページは取得しない
});

test("Codex指摘への対応：訂正済み実績の再取込で二重計上しない・既存形式の再登録は従来どおり・同じ募集案件への複数の新規掲載回は CSV-E013・終了日は繰り上げない", async () => {
  const { store, marketingStore } = setup();
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id } = await newVacancy(store, marketingStore);
  const a = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "M1", title: "M1", effective_date: "2026-09-01" }, actor);
  const b = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "M2", title: "M2", relation: { mode: "parallel" }, effective_date: "2026-09-01" }, actor);
  const e = jobsEntries([["M1", "M1", "", "10", "1", "0.1", "0", "0", "0", "JPY"]], { categoryId: tok });
  const res = await importJobs(store, e, "7");
  await marketing.moveRecord(store, res.ids[0], { posting_id: b.id, reason: "訂正", confirm_reference: true }, actor);
  assert.equal((await codesOf(importJobs(store, e, "7")))[0], "CSV-E001"); // 同じCSV（参照番号で判定）
  assert.deepEqual(await codesOf(importJobs(store, e, "8")), ["CSV-E002"]); // 別ファイルでも同じ参照番号・期間は二重計上しない
  // 同じ募集案件に、1回の取込で新しい掲載回を2件：CSV-E013
  const two = jobsEntries([["N1", "N1", "", "1", "0", "0", "0", "0", "0", "JPY"], ["N2", "N2", "", "1", "0", "0", "0", "0", "0", "JPY"]], { categoryId: tok });
  const codes = await codesOf(importJobs(store, two.map(x => ({ ...x, target: { vacancy_id: id, relation: { mode: "parallel" } } })), "9"));
  assert.ok(codes.includes("CSV-E013"), codes.join(","));
  assert.deepEqual(await codesOf(importJobs(store, two.slice(0, 1).map(x => ({ ...x, target: { vacancy_id: id } })), "9")), ["CSV-E013"]); // A／B 未選択
  // 終了日が直前の切替日より前：繰り上げずに止める
  await rejectsWith(vacancies.closeVacancy(store, id, { expected_version: await version(store, id), confirm: true, effective_date: "2026-08-01" }, actor), 400);
  assert.equal(await vis(store, a.id), "public");
  // EngagementSummary（日別）：取消後の同じ内容の再登録は従来どおり（CSV-E007 の確認は JobsCampaigns だけ）
  const sales = await cat(marketingStore, "営業");
  const daily = [{ date: "2026-10-01", impressions: 5, clicks: 1, apply_starts: 0, applies: 0, cost: null }];
  const entry = { record: { category_id: sales, media: "Indeed", period_start: "2026-10-01", period_end: "2026-10-01", plan_type: "free", daily }, posting: { job_id: "ES-1", job_title: "架空" } };
  const first = await marketing.importCsv(store, { file_name: "EngagementSummary_20261001_20261001.csv", file_hash: "d".repeat(64), format: "indeed", entries: [entry] }, actor);
  await marketing.voidRecord(store, first.ids[0], { reason: "誤登録" }, actor);
  await marketing.importCsv(store, { file_name: "EngagementSummary_20261001_20261001.csv", file_hash: "d".repeat(64), format: "indeed", entries: [entry] }, actor);
});

test("pinnedRequest connects to the checked address (not a new DNS lookup) and aborts oversized responses", async () => {
  const http = await import("node:http");
  const big = "x".repeat(2 * 1024 * 1024 + 10);
  const seen = [];
  // /stream：32MB を少しずつ送り続ける。上限を超えた時点で接続を切れば、送り終わる前に接続が閉じられる
  const stream = { sent: 0, closedEarly: null };
  const server = http.createServer((req, res) => {
    seen.push(req.headers.host);
    if (req.url === "/big") { res.writeHead(200); res.end(big); return; }
    if (req.url === "/stream") {
      const chunk = "x".repeat(256 * 1024); const total = 32 * 1024 * 1024;
      res.writeHead(200);
      res.on("close", () => { stream.closedEarly = stream.sent < total; });
      const pump = () => { while (stream.sent < total && !res.destroyed) { stream.sent += chunk.length; if (!res.write(chunk)) { res.once("drain", pump); return; } } if (!res.destroyed) res.end(); };
      pump(); return;
    }
    res.writeHead(200, { "Content-Type": "text/html" }); res.end("<h1>ok</h1>");
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    // 存在しないホスト名でも、確認済みのアドレス（127.0.0.1）に接続する＝名前解決をやり直さない
    const ok = await vacancies.pinnedRequest(`http://recruit.invalid:${port}/jobs/1`, { address: "127.0.0.1", family: 4 });
    assert.deepEqual([ok.status, ok.text], [200, "<h1>ok</h1>"]);
    assert.equal(seen[0], `recruit.invalid:${port}`);
    const tooBig = await vacancies.pinnedRequest(`http://recruit.invalid:${port}/big`, { address: "127.0.0.1", family: 4 });
    assert.deepEqual([tooBig.tooLarge, tooBig.text], [true, ""]);
    // 上限を超えた時点で接続を切る（受信を続けない）
    const streamed = await vacancies.pinnedRequest(`http://recruit.invalid:${port}/stream`, { address: "127.0.0.1", family: 4 });
    assert.equal(streamed.tooLarge, true);
    for (let i = 0; i < 50 && stream.closedEarly == null; i += 1) await new Promise(r => setTimeout(r, 40));
    assert.equal(stream.closedEarly, true, `送信途中で接続が切られていない（送信済み ${stream.sent} バイト）`);
  } finally { server.closeAllConnections?.(); server.close(); }
});

test("参照番号の後からの登録：求人IDなしの掲載回に1回だけ登録でき、CSV取込はその掲載回に照合される（求人原稿の行は変更しない）", async () => {
  const { store, marketingStore } = setup();
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id } = await newVacancy(store, marketingStore);
  const p = await vacancies.addPosting(store, id, { media: "Indeed", title: "架空：URLから登録", url: "https://jp.indeed.com/viewjob?jk=0123456789abcdef", media_job_id: "0123456789abcdef", effective_date: "2026-10-01" }, actor);
  assert.equal((await postings.detail(store, p.id)).posting.job_id, null);
  await rejectsWith(vacancies.addPostingJobId(store, p.id, { job_id: "REF-LATER" }, actor), 400, "confirm_required");
  await rejectsWith(vacancies.addPostingJobId(store, p.id, { job_id: "  ", confirm: true }, actor), 400);
  await vacancies.addPostingJobId(store, p.id, { job_id: " REF-LATER ", reason: "管理画面で確認", confirm: true }, actor);
  const d = await postings.detail(store, p.id);
  assert.equal(d.posting.job_id, "REF-LATER");
  assert.ok(d.posting.job_id_added_at);
  await rejectsWith(vacancies.addPostingJobId(store, p.id, { job_id: "OTHER", confirm: true }, actor), 409, "job_id_exists");
  // 別の掲載回に同じ番号は登録できない
  const q = await vacancies.addPosting(store, id, { media: "Indeed", title: "架空：もう1件", effective_date: "2026-10-01", relation: { mode: "parallel" } }, actor);
  await rejectsWith(vacancies.addPostingJobId(store, q.id, { job_id: "REF-LATER", confirm: true }, actor), 409, "duplicate");
  // CSV の参照番号 REF-LATER は、この掲載回の実績として登録される（新しい掲載回を作らない）
  const before = (await postings.overview(store)).postings.length;
  const res = await importJobs(store, jobsEntries([["架空：URLから登録", "REF-LATER", "埼玉県比企郡ときがわ町", "16", "6", "0.375", "0", "0", "0", "JPY"]], { categoryId: tok }), "e");
  assert.equal((await postings.overview(store)).postings.length, before);
  const recs = (await postings.detail(store, p.id)).records;
  assert.equal(recs.length, 1, JSON.stringify(res));
});

test("保存経路の重複判定：旧求人登録APIも送信キー・同じURLで二重登録しない／版の追加で別の掲載回と同じURLに変更しない／006 適用前は終了を保存しない", async () => {
  const { store, marketingStore, postingStore } = setup();
  const category_id = await cat(marketingStore, "電気工事士");
  const base = { category_id, media: "Indeed", title: "架空：旧API", client_key: "oldapikey0000001" };
  const a = await postings.createPosting(store, base, actor);
  await rejectsWith(postings.createPosting(store, base, actor), 409, "already_saved");
  const b = await postings.createPosting(store, { ...base, client_key: "oldapikey0000002", url: "https://example.com/job/1" }, actor);
  await rejectsWith(postings.createPosting(store, { ...base, client_key: "oldapikey0000003", url: "https://example.com/job/1" }, actor), 409, "duplicate_url");
  await rejectsWith(postings.addRevision(store, a.id, { title: "架空：旧API", url: "https://example.com/job/1", change_summary: "URL", expected_revision_no: 1 }, actor), 409, "duplicate_url");
  // URLを変えない編集は止めない
  await postings.addRevision(store, b.id, { title: "架空：旧API（修正）", url: "https://example.com/job/1", change_summary: "タイトル", expected_revision_no: 1 }, actor);
  // migration 006 適用前（求人一覧の保存先のみ）：終了・アーカイブは分かる理由で止める
  await rejectsWith(postings.setVisibility(postingStore, a.id, { visibility: "ended", effective_date: today, expected_seq: 0 }, actor), 409);
});

test("後付けの参照番号は、求人分析の取得・割当の訂正でも同じ番号として扱う（保存先の読み取りを統一）", async () => {
  const { store, marketingStore } = setup();
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id } = await newVacancy(store, marketingStore);
  const a = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "REF-A", title: "架空：A", effective_date: "2026-10-01" }, actor);
  const b = await vacancies.addPosting(store, id, { media: "Indeed", title: "架空：B（後付け）", effective_date: "2026-10-01", relation: { mode: "parallel" } }, actor);
  await vacancies.addPostingJobId(store, b.id, { job_id: "REF-B", confirm: true }, actor);
  const ov = await marketing.overview(store);
  assert.equal(ov.postings.find(p => String(p.id) === String(b.id)).job_id, "REF-B");
  const res = await importJobs(store, jobsEntries([["架空：A", "REF-A", "埼玉県比企郡ときがわ町", "16", "6", "0.375", "0", "0", "0", "JPY"]], { categoryId: tok }), "f");
  const recId = res.ids[0];
  // 参照番号 REF-A の実績を、後付けで REF-B を持つ掲載回へ移す：番号が違うため確認が必要
  await assert.rejects(marketing.moveRecord(store, recId, { posting_id: b.id, reason: "検証" }, actor), err => err.status === 409 && err.csv_code === "CSV-E004");
});

// ---------- 社内管理番号（募集案件：部署名の先頭の1文字＋連番、掲載回：番号＋英字） ----------

test("社内管理番号の規則：接頭文字・最低3桁（999超も可）・A〜Z→AA・検索・求人分析の職種の自動判定", () => {
  assert.deepEqual(["省エネ環境部", "営業部", "設計部", " 【総務部】", "it推進部", "２課"].map(jv.codePrefixOf), ["省", "営", "設", "総", "I", "2"]);
  assert.equal(jv.codePrefixOf("（）・"), "");
  assert.deepEqual([jv.vacancyCode("省", 26, 1), jv.vacancyCode("省", 26, 999), jv.vacancyCode("省", 26, 1000), jv.vacancyCode("省", 27, 12345), jv.vacancyCode("営", 5, 1)], ["省26001", "省26999", "省261000", "省2712345", "営05001"]);
  assert.deepEqual(["2026-12-31", "2027-01-01", "2005-04-01", "2100-01-01"].map(jv.codeYearOf), [26, 27, 5, 0]);
  assert.deepEqual([1, 2, 3, 26, 27, 28, 52, 53, 702, 703].map(jv.postingLetters), ["A", "B", "C", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"]);
  assert.throws(() => jv.postingLetters(0));
  assert.equal(jv.postingCode("省26001", 2), "省26001-B");
  assert.ok(jv.matchesQuery("省26001", ["省26001-B", "タイトル"]) && jv.matchesQuery("省26001-b", ["省26001-B"]) && jv.matchesQuery("ｃａｄ 本社", ["CADオペ", "本社"]) && !jv.matchesQuery("営26001", ["省26001"]));
  const cats = [{ id: 1, name: "CADオペ（本社）" }, { id: 2, name: "CADオペ（ときがわ）" }, { id: 3, name: "営業" }, { id: 4, name: "電気工事士", is_active: false }];
  // 集計先の決め方（resolveCategory）：職種名が旧職種マスタの職種名と同じ場合だけ既存の職種。勤務地・似た名前では紐づけない（無ければ職種名のまま追加）
  assert.deepEqual(jv.resolveCategory({ job_type: "営業" }, cats), { id: "3", create: null, ambiguous: null, reason: "職種名が一致" });
  assert.equal(jv.resolveCategory({ job_type: " 営業 " }, cats).id, "3");
  assert.equal(jv.resolveCategory({ job_type: "CADオペ（ときがわ）" }, cats).id, "2", "拠点付きの職種は、その名前で入力した場合だけ");
  assert.equal(jv.resolveCategory({ job_type: "CADオペ", location: "埼玉県ときがわ町" }, cats).create, "CADオペ", "勤務地が拠点名を含んでも、拠点付きの職種には紐づけない");
  assert.equal(jv.resolveCategory({ job_type: "営業", location: "東京都府中市以外" }, [{ id: 7, name: "営業（府中市）" }]).create, "営業", "勤務地の部分一致では紐づけない");
  assert.equal(jv.resolveCategory({ job_type: "CADオペレーター", location: "ときがわ町" }, cats).create, "CADオペレーター");
  assert.equal(jv.resolveCategory({ job_type: "ルート営業" }, cats).create, "ルート営業");
  assert.equal(jv.resolveCategory({ job_type: "営業事務" }, cats).create, "営業事務");
  assert.equal(jv.resolveCategory({ job_type: "電気工事士" }, cats).id, "4", "同じ名前の職種は募集停止中でも同じ職種として使う（重複して作らない）");
  assert.equal(jv.resolveCategory({ job_type: "ＣＡＤオペ（本社）" }, cats).id, "1", "全角・半角の違いは同じ名前");
  // 同じ名前とみなす職種が複数（DBの一意索引は全角・半角を区別するため起こり得る）→ 決めない。完全に同じ名前があればそれを使う
  const dup = [{ id: 11, name: "ＣＡＤ" }, { id: 12, name: "ＣAD" }];
  assert.equal(jv.resolveCategory({ job_type: "ＣＡＤ" }, dup).id, "11", "完全に同じ名前があればそれを使う");
  const amb = jv.resolveCategory({ job_type: "CAD" }, dup);
  assert.deepEqual([amb.id, amb.create, amb.ambiguous], [null, null, ["ＣＡＤ", "ＣAD"]], "同じ名前とみなす職種が複数なら決めない・追加もしない");
});

test("募集案件の番号：部署別の連番・同じ接頭文字の部署でも重複しない・部署名を変えても番号は変わらない・募集終了しても再利用しない", async () => {
  const { store, marketingStore } = setup();
  const sales = await cat(marketingStore, "営業");
  const mk = (department, extra = {}) => vacancies.createVacancy(store, { registered_on: "2026-11-24", department, job_type: "営業", recruit_class: "general", category_id: sales, ...extra }, actor);
  const codes = [];
  for (const d of ["省エネ環境部", "省エネ環境部", "営業部", "設計部", "省エネ環境部", "営繕部", "営業部"]) codes.push((await mk(d)).code);
  assert.deepEqual(codes, ["省26001", "省26002", "営26001", "設26001", "省26003", "営26002", "営26003"]);
  const ov = await vacancies.overview(store);
  assert.equal(new Set(ov.vacancies.map(v => v.code)).size, ov.vacancies.length);
  assert.ok(ov.vacancies.every(v => !("client_key" in v)), "送信キーは画面に返さない");
  // 部署名を変更しても番号は変わらない
  const target = ov.vacancies.find(v => v.code === "省26002");
  await vacancies.updateVacancy(store, target.id, { ...target, department: "営業部", reason: "部署の統合", expected_version: target.version }, actor);
  assert.equal((await vacancies.detail(store, target.id)).vacancy.code, "省26002");
  assert.equal((await mk("営業部")).code, "営26004");
  // 募集終了しても番号は残り、再利用しない
  const last = ov.vacancies.find(v => v.code === "省26003");
  await vacancies.closeVacancy(store, last.id, { expected_version: last.version, confirm: true }, actor);
  assert.equal((await vacancies.detail(store, last.id)).vacancy.code, "省26003");
  assert.equal((await mk("省エネ環境部")).code, "省26004");
  // 部署が空・記号だけは登録できない（項目のエラー）
  await assert.rejects(mk(""), e => e.status === 400 && e.field_errors?.department === "部署を入力してください");
  await assert.rejects(mk("（）"), e => e.status === 400 && Boolean(e.field_errors?.department));
  // 求人分析の職種は選ばせない：一致する職種があればその職種
  const auto = await vacancies.createVacancy(store, { registered_on: "2026-11-24", department: "営業部", job_type: "営業", recruit_class: "part" }, actor);
  assert.equal((await vacancies.detail(store, auto.id)).vacancy.category_id, String(sales));
  // 旧職種マスタに無い職種は、職種名のまま新しい職種として追加して登録できる（エラーにしない）
  const fresh = await vacancies.createVacancy(store, { registered_on: "2026-11-24", department: "設計部", job_type: "CADオペレーター", recruit_class: "part" }, actor);
  assert.equal(fresh.category_created, "CADオペレーター");
});

test("掲載回の番号：媒体が違っても同じ募集案件で A,B,C…Z,AA,AB と連番・版を追加しても変わらない", async () => {
  const { store, marketingStore } = setup();
  const { id, code } = await newVacancy(store, marketingStore, { department: "省エネ環境部" });
  assert.equal(code, "省26001");
  const got = [];
  for (let i = 1; i <= 28; i += 1) {
    const res = await vacancies.addPosting(store, id, { media: i % 2 ? "Indeed" : "ハローワーク", title: `掲載${i}`, client_key: `letters${String(i).padStart(8, "0")}`, relation: { mode: "parallel" } }, actor);
    got.push(res.code);
  }
  assert.deepEqual([got[0], got[1], got[2], got[25], got[26], got[27]], ["省26001-A", "省26001-B", "省26001-C", "省26001-Z", "省26001-AA", "省26001-AB"]);
  const d = await vacancies.detail(store, id);
  assert.deepEqual(d.postings.map(p => p.code).sort(), [...got].sort());
  // 原稿の版を追加しても番号は変わらない
  const a = d.postings.find(p => p.code === "省26001-A");
  await postings.addRevision(store, a.id, { title: "掲載1（第2版）", change_summary: "タイトル変更", expected_revision_no: 1 }, actor);
  const pd = await postings.detail(store, a.id);
  assert.deepEqual([pd.posting.code, pd.current.revision_no, pd.posting.vacancy.code], ["省26001-A", 2, "省26001"]);
});

test("同時登録でも番号は重複しない（募集案件・掲載回）", async () => {
  const { store, marketingStore } = setup();
  const sales = await cat(marketingStore, "営業");
  const created = await Promise.all([1, 2, 3, 4, 5, 6].map(i => vacancies.createVacancy(store, { registered_on: "2026-11-24", department: i % 2 ? "営業部" : "営繕部", job_type: "営業", recruit_class: "general", category_id: sales, client_key: `concurrent${String(i).padStart(6, "0")}` }, actor)));
  assert.deepEqual(created.map(c => c.code).sort(), ["営26001", "営26002", "営26003", "営26004", "営26005", "営26006"]);
  const vid = created[0].id;
  const posts = await Promise.all([1, 2, 3, 4].map(i => vacancies.addPosting(store, vid, { media: i % 2 ? "Indeed" : "AirWORK", title: `同時${i}`, client_key: `cposting${String(i).padStart(8, "0")}`, relation: { mode: "parallel" } }, actor)));
  const v = created[0].code;
  assert.deepEqual(posts.map(p => p.code).sort(), [`${v}-A`, `${v}-B`, `${v}-C`, `${v}-D`]);
});

test("登録失敗・再送：途中で失敗したら番号も残らない／同じ送信キーの再送は二重に作らない", async () => {
  // 掲載回の番号の登録で失敗 → 掲載回・版・所属・番号のどれも残らない（番号を消費しない）
  const failing = setup({ failOn: "insertPostingCode" });
  const fv = await newVacancy(failing.store, failing.marketingStore, { department: "省エネ環境部" });
  await assert.rejects(vacancies.addPosting(failing.store, fv.id, { media: "Indeed", title: "失敗", client_key: "failkey000000001" }, actor));
  assert.equal((await vacancies.detail(failing.store, fv.id)).postings.length, 0);
  assert.equal((await postings.overview(failing.postingStore)).postings.length, 0);
  assert.equal(failing.store.dump().codes.length, 0);
  // 募集案件の登録で失敗 → 番号を消費しない（次の登録が 001）
  const vfail = setup({ failOn: "insertVacancy" });
  await assert.rejects(newVacancy(vfail.store, vfail.marketingStore));
  assert.equal(vfail.store.dump().vacancies.length, 0);
  // 再送（応答が届かなかった場合など）：同じ送信キーは 409 already_saved（登録済みの募集案件を返す）
  const { store, marketingStore } = setup();
  const body = { department: "設計部", job_type: "CADオペレーター", recruit_class: "general", location: "ときがわ町", category_id: await cat(marketingStore, "CADオペ（ときがわ）"), client_key: "retrykey00000001" };
  const first = await vacancies.createVacancy(store, body, actor);
  await assert.rejects(vacancies.createVacancy(store, body, actor), e => e.status === 409 && e.code === "already_saved" && e.vacancy_id === first.id);
  assert.equal((await vacancies.overview(store)).vacancies.length, 1);
  assert.equal((await vacancies.createVacancy(store, { registered_on: "2026-11-24", ...body, client_key: "retrykey00000002" }, actor)).code, "設26002");
  // 掲載回：同じ送信キーの再送は 409（番号を進めない）
  const p1 = await vacancies.addPosting(store, first.id, { media: "Indeed", title: "再送", client_key: "postretry0000001" }, actor);
  await rejectsWith(vacancies.addPosting(store, first.id, { media: "Indeed", title: "再送", client_key: "postretry0000001", relation: { mode: "parallel" } }, actor), 409, "already_saved");
  const p2 = await vacancies.addPosting(store, first.id, { media: "Indeed", title: "次", client_key: "postretry0000002", relation: { mode: "parallel" } }, actor);
  assert.deepEqual([p1.code, p2.code], ["設26001-A", "設26001-B"]);
});

test("既存の未所属求人：移行で番号を付ける・所属の訂正／解除でも番号は変えない・求人原稿の行は変更しない", async () => {
  const { store, marketingStore, postingStore } = setup();
  const honsha = await cat(marketingStore, "CADオペ（本社）");
  const v1 = await newVacancy(store, marketingStore, { department: "設計部", category_id: honsha, location: "相模原市" });
  const v2 = await newVacancy(store, marketingStore, { department: "営業部", job_type: "営業", category_id: await cat(marketingStore, "営業") });
  const a = await vacancies.addPosting(store, v1.id, { media: "Indeed", title: "新規", client_key: "migrate000000001" }, actor);
  const legacy = await postings.createPosting(postingStore, { category_id: honsha, media: "Indeed", job_id: "LEG-1", title: "既存の求人" }, actor);
  const before = (await postingStore.transaction(tx => tx.listPostings())).find(p => p.id === legacy.id);
  assert.equal((await vacancies.overview(store)).postings.find(p => p.id === legacy.id).code, null, "未所属の間は番号なし");
  const r1 = await vacancies.assignPosting(store, legacy.id, { vacancy_id: v1.id, expected_seq: 0 }, actor);
  assert.equal(r1.code, "設26001-B");
  // 訂正（別の募集案件へ）・解除・再所属でも番号は変えない
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: v2.id, expected_seq: 1, reason: "所属の訂正", confirm_category: true }, actor);
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: null, expected_seq: 2, reason: "解除" }, actor);
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: v1.id, expected_seq: 3, reason: "戻す" }, actor);
  const ov = await vacancies.overview(store);
  assert.equal(ov.postings.find(p => p.id === legacy.id).code, "設26001-B");
  // 元の募集案件の番号は再利用しない（次は C）
  assert.equal((await vacancies.addPosting(store, v1.id, { media: "AirWORK", title: "次の掲載", client_key: "migrate000000002", relation: { mode: "parallel" } }, actor)).code, "設26001-C");
  assert.equal(ov.postings.find(p => p.id === a.id).code, "設26001-A");
  // 求人原稿の行（job_marketing_postings）は変更していない（番号は別の表に追記）
  const after = (await postingStore.transaction(tx => tx.listPostings())).find(p => p.id === legacy.id);
  assert.deepEqual(after, before);
  assert.ok(!("code" in after));
  assert.equal(store.dump().codes.length, 3);
});

test("番号の表示：求人一覧・求人詳細・応募者の求人選択・求人分析・CSV取込（新しい掲載回にも採番）", async () => {
  const people = [{ id: 1, status: 1, source_type: "求人", applied_at: "2026-11-01", name_kanji: "架空1" }, { id: 2, status: 1, source_type: "求人", applied_at: "2026-11-01", name_kanji: "架空2" }];
  const { store, marketingStore } = setup({ candidates: people });
  const tok = await cat(marketingStore, "CADオペ（ときがわ）");
  const { id, code } = await newVacancy(store, marketingStore, { department: "省エネ環境部" });
  const old = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "OLD", title: "旧", effective_date: "2026-10-01" }, actor);
  // 求人一覧・求人詳細
  const list = await postings.overview(store);
  assert.deepEqual([list.postings[0].code, list.postings[0].vacancy.code], [`${code}-A`, code]);
  assert.equal((await postings.detail(store, old.id)).posting.code, `${code}-A`);
  // 応募者の求人選択（現在のひも付けの表示）
  await postings.setCandidateLink(store, 1, { posting_id: old.id, expected_link_id: null }, actor);
  await postings.setCandidateLink(store, 2, { vacancy_id: id, expected_link_id: null }, actor);
  assert.deepEqual([(await postings.candidateLink(store, 1)).current.code, (await postings.candidateLink(store, 2)).current_vacancy.code], [`${code}-A`, code]);
  // CSV取込で新しい掲載回を追加 → 同じ規則で採番。求人分析の取得にも番号が含まれる
  const e2 = jobsEntries([["新", "NEW", "埼玉県比企郡ときがわ町", "30", "3", "0.1", "1", "1", "0", "JPY"]], { categoryId: tok, month: "2026-11", fileName: "JobsCampaigns_20261101_20261130.csv" });
  const res = await importJobs(store, e2.map(e => ({ ...e, target: { vacancy_id: id, relation: { mode: "parallel" } }, decided_on: "2026-11-01" })), "e");
  const mk = await marketing.overview(store);
  assert.equal(mk.postings.find(p => p.id === res.postings_created[0]).code, `${code}-B`);
  assert.equal(mk.postings.find(p => p.id === old.id).code, `${code}-A`);
});

test("送信キー：形式が違うキーは黙って捨てずに止める・画面からの新規登録ではキーが必須", async () => {
  const { store, marketingStore } = setup();
  const sales = await cat(marketingStore, "営業");
  const body = { department: "営業部", job_type: "営業", recruit_class: "general", category_id: sales };
  await rejectsWith(vacancies.createVacancy(store, { registered_on: "2026-11-24", ...body, client_key: "short" }, actor), 400, "invalid_client_key");
  await rejectsWith(vacancies.createVacancy(store, { registered_on: "2026-11-24", ...body, client_key: "has space in key!" }, actor), 400, "invalid_client_key");
  await rejectsWith(vacancies.createVacancy(store, body, actor, { requireKey: true }), 400, "client_key_required");
  assert.equal((await vacancies.overview(store)).vacancies.length, 0);
  const ok = await vacancies.createVacancy(store, { registered_on: "2026-11-24", ...body, client_key: "validkey00000001" }, actor, { requireKey: true });
  assert.equal(ok.code, "営26001");
  await rejectsWith(vacancies.addPosting(store, ok.id, { media: "Indeed", title: "x", client_key: "bad key" }, actor), 400, "invalid_client_key");
  assert.equal((await vacancies.detail(store, ok.id)).postings.length, 0);
});

test("掲載回の再送：1回目の保存で旧掲載を終了していても、同じ送信キーの再送は「登録済み」（旧掲載の扱いの確認より先に判定）", async () => {
  const { store, marketingStore } = setup();
  const { id } = await newVacancy(store, marketingStore, { department: "省エネ環境部" });
  const old = await vacancies.addPosting(store, id, { media: "Indeed", title: "旧", client_key: "resendold0000001" }, actor);
  const body = { media: "Indeed", title: "新", client_key: "resendnew0000001", relation: { mode: "replace", old_posting_ids: [old.id], confirm_end: true } };
  const first = await vacancies.addPosting(store, id, body, actor);
  // 旧掲載は終了済み → 同じ内容の再送でも stale ではなく already_saved（保存済みの掲載回を返す）
  await assert.rejects(vacancies.addPosting(store, id, body, actor), e => e.status === 409 && e.code === "already_saved" && e.posting_id === first.id);
  // 1件目のときと同じく、関係を指定しない再送も already_saved
  await assert.rejects(vacancies.addPosting(store, id, { media: "Indeed", title: "旧", client_key: "resendold0000001" }, actor), e => e.code === "already_saved" && e.posting_id === old.id);
  assert.equal((await vacancies.detail(store, id)).postings.length, 2);
});

test("掲載回の再送：同じ送信キーなら、媒体・参照番号を変えた再送でも新しく作らない（送信キーを番号の表に記録）", async () => {
  const { store, marketingStore } = setup();
  const { id } = await newVacancy(store, marketingStore, { department: "省エネ環境部" });
  const first = await vacancies.addPosting(store, id, { media: "Indeed", title: "初回", client_key: "samekey000000001" }, actor);
  await assert.rejects(vacancies.addPosting(store, id, { media: "ハローワーク", title: "初回", client_key: "samekey000000001", relation: { mode: "parallel" } }, actor),
    e => e.status === 409 && e.code === "already_saved" && e.posting_id === first.id);
  await assert.rejects(vacancies.addPosting(store, id, { media: "Indeed", job_id: "REF-1", title: "初回", client_key: "samekey000000001", relation: { mode: "parallel" } }, actor),
    e => e.code === "already_saved" && e.posting_id === first.id);
  assert.equal((await vacancies.detail(store, id)).postings.length, 1);
  assert.equal(store.dump().codes[0].client_key, "samekey000000001");
  // 送信キーの無い追加・移行の番号は送信キーを記録しない
  const second = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "REF-2", title: "2件目", relation: { mode: "parallel" } }, actor);
  assert.equal(store.dump().codes.find(c => c.posting_id === second.id).client_key, null);
});

test("登録年つきの番号：2026→2027年の切替・過去の登録日・同じ接頭文字の部署・登録日／部署の変更でも不変・再送・999超", async () => {
  const { store, marketingStore } = setup();
  const sales = await cat(marketingStore, "営業");
  const mk = (department, registered_on, extra = {}) => vacancies.createVacancy(store, { registered_on, department, job_type: "営業", recruit_class: "general", category_id: sales, ...extra }, actor);
  const seq = [];
  for (const [d, date] of [["省エネ環境部", "2026-12-01"], ["省エネ環境部", "2026-12-31"], ["営業部", "2026-12-31"], ["省力化推進部", "2026-12-31"],
    ["省エネ環境部", "2027-01-01"], ["省エネ環境部", "2027-01-02"], ["営業部", "2027-01-01"], ["省エネ環境部", "2025-03-31"], ["省エネ環境部", "2026-06-01"]]) seq.push((await mk(d, date)).code);
  // 年ごとに001から。2027年の後に過去（2025・2026年）の登録日で登録しても、その年の系列の次の番号。同じ接頭文字の部署（省力化推進部）は同じ年の系列を共有
  assert.deepEqual(seq, ["省26001", "省26002", "営26001", "省26003", "省27001", "省27002", "営27001", "省25001", "省26004"]);
  // 登録日（年をまたぐ変更）・部署名を変更しても番号は変わらない。番号は再利用しない
  const ov = await vacancies.overview(store);
  const t = ov.vacancies.find(v => v.code === "省26002");
  await vacancies.updateVacancy(store, t.id, { ...t, registered_on: "2027-02-01", department: "営業部", reason: "登録日の訂正", expected_version: t.version }, actor);
  assert.deepEqual([(await vacancies.detail(store, t.id)).vacancy.code, (await vacancies.detail(store, t.id)).vacancy.registered_on], ["省26002", "2027-02-01"]);
  assert.equal((await mk("省エネ環境部", "2026-12-01")).code, "省26005");
  assert.equal((await mk("営業部", "2027-03-01")).code, "営27002");
  // 掲載回は親の番号＋英字（年を含む）
  const p = await vacancies.addPosting(store, t.id, { media: "Indeed", title: "掲載", client_key: "yearposting00001" }, actor);
  assert.equal(p.code, "省26002-A");
  // 再送（同じ送信キー）は二重に作らず、番号も進めない
  const body = { registered_on: "2027-04-01", department: "省エネ環境部", job_type: "営業", recruit_class: "general", category_id: sales, client_key: "yearresend000001" };
  const first = await vacancies.createVacancy(store, body, actor);
  await assert.rejects(vacancies.createVacancy(store, body, actor), e => e.code === "already_saved" && e.vacancy_id === first.id);
  assert.equal(first.code, "省27003");
  assert.equal((await mk("省エネ環境部", "2027-04-02")).code, "省27004");
  assert.equal(new Set((await vacancies.overview(store)).vacancies.map(v => v.code)).size, (await vacancies.overview(store)).vacancies.length);
});

test("登録年つきの番号：同時登録（年が混在）でも重複しない・999件を超えても切り詰めない", async () => {
  const { store, marketingStore } = setup();
  const sales = await cat(marketingStore, "営業");
  const res = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(i => vacancies.createVacancy(store, { registered_on: i % 2 ? "2026-12-31" : "2027-01-01",
    department: i % 3 ? "営業部" : "営繕部", job_type: "営業", recruit_class: "general", category_id: sales, client_key: `yearconc${String(i).padStart(8, "0")}` }, actor)));
  assert.deepEqual(res.map(r => r.code).sort(), ["営26001", "営26002", "営26003", "営26004", "営27001", "営27002", "営27003", "営27004"]);
  // 999件の後（メモリ保存先に直接999件目を置いて確認）
  const big = setup();
  const s2 = await cat(big.marketingStore, "営業");
  await big.store.transaction(tx => tx.insertVacancy({ title: "x", department: "営業部", job_type: "営業", recruit_class: "general", registered_on: "2026-01-01", category_id: s2, code_prefix: "営", code_year: 26, code_seq: 999, code: "営26999" }));
  assert.equal((await vacancies.createVacancy(big.store, { registered_on: "2026-05-01", department: "営業部", job_type: "営業", recruit_class: "general", category_id: s2 }, actor)).code, "営261000");
  // 年が登録日と合わない番号は保存先でも拒否される
  await assert.rejects(big.store.transaction(tx => tx.insertVacancy({ title: "x", department: "営業部", job_type: "営業", recruit_class: "general", registered_on: "2026-12-31", category_id: s2, code_prefix: "営", code_year: 27, code_seq: 5, code: "営27005" })));
});

test("登録年つきの番号：登録日は2000〜2099年に限る（下2桁が同じ別の世紀の年を同じ系列に入れない）", async () => {
  const { store, marketingStore } = setup();
  const sales = await cat(marketingStore, "営業");
  const mk = registered_on => vacancies.createVacancy(store, { registered_on, department: "省エネ環境部", job_type: "営業", recruit_class: "general", category_id: sales }, actor);
  assert.equal((await mk("2026-04-01")).code, "省26001");
  for (const d of ["1926-04-01", "2126-04-01", "1999-12-31", "2100-01-01"])
    await assert.rejects(mk(d), e => e.status === 400 && e.field_errors?.registered_on === "登録日は2000年〜2099年の日付を入力してください", d);
  assert.deepEqual([(await mk("2000-01-01")).code, (await mk("2099-12-31")).code], ["省00001", "省99001"]);
  assert.equal((await vacancies.overview(store)).vacancies.length, 3);
});

test("旧職種マスタに無い職種：募集案件の登録で職種を1回入力するだけ → 旧マスタに追加・掲載回・CSV取込・新旧の分析まで一貫（推測で別の職種にしない）", async () => {
  const { store, marketingStore } = setup();
  const before = (await marketing.overview(marketingStore)).categories.map(c => c.name);
  const body = { registered_on: "2026-12-01", department: "省エネ環境部", job_type: "省エネ診断員", recruit_class: "general", location: "ときがわ町", client_key: "newjobtype000001" };
  const v1 = await vacancies.createVacancy(store, body, actor);
  assert.deepEqual([v1.code, v1.category_created], ["省26001", "省エネ診断員"]);
  // 再送は「登録済み」。職種も二重に追加しない
  await assert.rejects(vacancies.createVacancy(store, body, actor), e => e.code === "already_saved");
  // 同じ職種の2件目（同時登録を含む）は、追加済みの職種を使う（重複して追加しない）
  const [v2, v3] = await Promise.all([1, 2].map(i => vacancies.createVacancy(store, { ...body, client_key: `newjobtype00000${i + 1}` }, actor)));
  const cats = (await marketing.overview(marketingStore)).categories;
  const added = cats.filter(c => c.name === "省エネ診断員");
  assert.equal(added.length, 1);
  assert.deepEqual(cats.map(c => c.name).filter(n => !before.includes(n)), ["省エネ診断員"]);
  for (const v of [v1, v2, v3]) assert.equal((await vacancies.detail(store, v.id)).vacancy.category_id, String(added[0].id));
  // 旧職種の変更履歴に「作成」を記録（職種の管理と同じ記録）
  assert.ok((await marketing.overview(marketingStore)).category_events.some(e => String(e.category_id) === String(added[0].id) && e.kind === "created"));
  // 掲載回 → 求人原稿の職種は追加した職種。番号は 省26001-A
  const p = await vacancies.addPosting(store, v1.id, { media: "Indeed", job_id: "SHINDAN-1", title: "省エネ診断員（未経験歓迎）", client_key: "newjobposting001" }, actor);
  assert.equal(p.code, "省26001-A");
  const pd = await postings.detail(store, p.id);
  assert.deepEqual([pd.posting.category_id, pd.posting.category_name], [String(added[0].id), "省エネ診断員"]);
  // CSV取込：参照番号が一致する掲載回に登録 → 実績の職種も追加した職種（新しい分析は募集案件・掲載回、旧分析は職種で集計できる）
  const e1 = jobsEntries([["省エネ診断員（未経験歓迎）", "SHINDAN-1", "埼玉県比企郡ときがわ町", "40", "4", "0.1", "1", "1", "0", "JPY"]], { categoryId: String(added[0].id), month: "2026-11", fileName: "JobsCampaigns_20261101_20261130.csv" });
  await importJobs(store, e1.map(e => ({ ...e, target: { posting_id: p.id } })), "a");
  const mk = await marketing.overview(store);
  const rec = mk.records.find(r => String(r.posting_id) === p.id && r.kind === "metric");
  assert.deepEqual([String(rec.category_id), rec.clicks], [String(added[0].id), 4]);
  // 新しい分析（募集案件別）：配下の掲載回の実績として集計される
  const ov = await vacancies.overview(store);
  assert.equal(ov.postings.find(x => x.id === p.id).record_count, 1);
  // 旧・職種別分析：追加した職種として表示・集計（既存の職種の実績・求人原稿は変わらない）
  assert.ok(mk.categories.some(c => c.name === "省エネ診断員" && c.is_active));
  assert.deepEqual(mk.records.filter(r => r.kind === "metric" && String(r.category_id) !== String(added[0].id)).length, 0);
  // 職種名を編集しても、集計先の職種は変えない（既存・新規の掲載回の集計先が分かれない）
  const d = (await vacancies.detail(store, v1.id)).vacancy;
  await vacancies.updateVacancy(store, v1.id, { ...d, job_type: "省エネ診断スタッフ", category_id: "999", expected_version: d.version }, actor);
  assert.equal((await vacancies.detail(store, v1.id)).vacancy.category_id, String(added[0].id));
  assert.equal((await marketing.overview(marketingStore)).categories.filter(c => c.name.startsWith("省エネ診断")).length, 1);
});

test("既存の職種名と同じ職種は既存の職種を使い、既存の求人原稿・実績・応募者のひも付けは変更しない", async () => {
  const people = [{ id: 1, status: 1, source_type: "求人", applied_at: "2026-11-01", name_kanji: "架空1" }];
  const { store, marketingStore, postingStore } = setup({ candidates: people });
  const sales = await cat(marketingStore, "営業");
  const legacy = await postings.createPosting(postingStore, { category_id: sales, media: "Indeed", job_id: "LEG-SALES", title: "既存の営業" }, actor);
  await postings.setCandidateLink(store, 1, { posting_id: legacy.id, expected_link_id: null }, actor);
  const n0 = (await marketing.overview(marketingStore)).categories.length;
  const v = await vacancies.createVacancy(store, { registered_on: "2026-12-01", department: "営業部", job_type: "営業", recruit_class: "general" }, actor);
  assert.deepEqual([v.category_id, v.category_created], [String(sales), null]);
  assert.equal((await marketing.overview(marketingStore)).categories.length, n0);
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: v.id, expected_seq: 0 }, actor);
  const after = await postings.detail(store, legacy.id);
  assert.deepEqual([after.posting.category_id, after.posting.code], [String(sales), "営26001-A"]);
  assert.equal((await postings.candidateLink(store, 1)).current.id, legacy.id);
});

test("旧職種マスタに無い職種：初回の同時登録でも職種は1件だけ追加・停止中の同名職種は再開せずに使う・同名とみなす職種が複数なら保存しない", async () => {
  const { store, marketingStore } = setup();
  const n0 = (await marketing.overview(marketingStore)).categories.length;
  const res = await Promise.all([1, 2, 3, 4].map(i => vacancies.createVacancy(store, { registered_on: "2026-12-01", department: i % 2 ? "省エネ環境部" : "設計部", job_type: "初回同時職種", recruit_class: "general", client_key: `firstconc${String(i).padStart(7, "0")}` }, actor)));
  const cats = (await marketing.overview(marketingStore)).categories;
  assert.equal(cats.length, n0 + 1);
  const added = cats.find(c => c.name === "初回同時職種");
  assert.deepEqual(res.map(r => r.category_id), res.map(() => String(added.id)));
  assert.equal(res.filter(r => r.category_created).length, 1);
  // 停止中の同名職種：同じ職種として使い、停止中のまま（勝手に再開しない）
  const elec = cats.find(c => c.name === "電気工事士");
  await marketing.updateCategory(marketingStore, elec.id, { is_active: false }, actor);
  const e = await vacancies.createVacancy(store, { registered_on: "2026-12-01", department: "電気工事部", job_type: "電気工事士", recruit_class: "part" }, actor);
  assert.deepEqual([e.category_id, e.category_created], [String(elec.id), null]);
  assert.equal((await marketing.overview(marketingStore)).categories.find(c => c.id === elec.id).is_active, false);
  // 全角・半角だけが違う同名の職種が複数ある（DBの一意索引は区別する）→ 推測で選ばず、職種の欄にエラーを返して保存しない
  await marketingStore.transaction(async tx => { await tx.insertCategory({ name: "ＣＡＤ", sort_order: 900 }); await tx.insertCategory({ name: "ＣAD", sort_order: 910 }); });
  const before = (await vacancies.overview(store)).vacancies.length;
  await assert.rejects(vacancies.createVacancy(store, { registered_on: "2026-12-01", department: "設計部", job_type: "CAD", recruit_class: "general" }, actor),
    err => err.status === 409 && err.code === "category_ambiguous" && Boolean(err.field_errors?.job_type));
  assert.equal((await vacancies.overview(store)).vacancies.length, before);
  assert.equal((await marketing.overview(marketingStore)).categories.filter(c => c.name.normalize("NFKC") === "CAD").length, 2);
});

test("職種の照合は入力どおりの名前（前後の空白だけ除く）で、完全に同じ名前の職種を優先する", async () => {
  const { store, marketingStore } = setup();
  const ids = await marketingStore.transaction(async tx => [await tx.insertCategory({ name: "CAD  設計", sort_order: 900 }), await tx.insertCategory({ name: "CAD 設計", sort_order: 910 })]);
  const a = await vacancies.createVacancy(store, { registered_on: "2026-12-01", department: "設計部", job_type: " CAD  設計 ", recruit_class: "general" }, actor);
  const b = await vacancies.createVacancy(store, { registered_on: "2026-12-01", department: "設計部", job_type: "CAD 設計", recruit_class: "general" }, actor);
  assert.deepEqual([a.category_id, b.category_id], [String(ids[0].id), String(ids[1].id)]);
});

test("協力業者 is a recruitment class, separate from employment type", async () => {
  assert.deepEqual(Object.values(jv.RECRUIT_CLASSES), ["管理職", "一般", "パート", "派遣", "協力業者"]);
  for (const [recruit_class, label] of Object.entries(jv.RECRUIT_CLASSES)) {
    const data = jv.validateVacancy({ department: "工事部", job_type: "電気工事士", recruit_class }, { today });
    assert.equal(data.title, "工事部 電気工事士（" + label + "）");
    assert.equal(data.employment_type, undefined);
  }
  const { store, marketingStore } = setup();
  const created = await newVacancy(store, marketingStore, { recruit_class: "coop" });
  const view = await vacancies.detail(store, created.id);
  assert.equal(view.vacancy.recruit_class_label, "協力業者");
  assert.equal(view.vacancy.hires, 0);
});

test("協力業者の親・掲載回の選択、別区分への変更防止、採用数から除外", async () => {
  const { store, marketingStore } = setup({ candidates: [
    { id: 1, is_coop: true, company_name: "架空工業", source_type: "求人", status: 6 },
    { id: 2, is_coop: true, source_type: "紹介", status: 1 },
    { id: 3, is_coop: false, source_type: "求人", status: 5 },
  ] });
  const coop = await newVacancy(store, marketingStore, { recruit_class: "coop" });
  const ordinary = await newVacancy(store, marketingStore);
  const post = await vacancies.addPosting(store, coop.id, { media: "Indeed", job_id: "C1", title: "架空工事" }, actor);
  const other = await vacancies.addPosting(store, ordinary.id, { media: "Indeed", job_id: "N1", title: "一般募集" }, actor);
  const link = (cid, value, expected_link_id = null) => postings.setCandidateLink(store, cid, { ...value, expected_link_id }, actor);
  const last = async () => (await postings.candidateLink(store, 1)).link_id;
  await rejectsWith(link(1, { vacancy_id: ordinary.id }), 400);
  await rejectsWith(link(1, { posting_id: other.id }), 400);
  await rejectsWith(link(2, { vacancy_id: coop.id }), 400);
  await link(3, { posting_id: other.id });
  await link(1, { vacancy_id: coop.id });
  const { vacancy, applicants } = await vacancies.detail(store, coop.id);
  assert.deepEqual(applicants, { total: 1, via_vacancy: 1, hires: 0 });
  const changeClass = () => vacancies.updateVacancy(store, coop.id,
    { ...vacancy, recruit_class: "general", expected_version: vacancy.version }, actor);
  await rejectsWith(changeClass(), 409, "coop_linked");
  await rejectsWith(link(1, { posting_id: post.id }), 409, "link_stale");
  await link(1, { posting_id: post.id }, await last());
  assert.deepEqual((await vacancies.detail(store, coop.id)).applicants, { total: 1, via_vacancy: 0, hires: 0 });
  assert.equal((await postings.candidates(store, post.id, "applied")).candidates[0].name, "架空工業");
  assert.equal((await postings.candidates(store, post.id, "hired")).candidates.length, 0);
  assert.equal((await vacancies.candidates(store, coop.id, "applied")).candidates[0].selection_label, "協力業者");
  assert.equal((await vacancies.detail(store, ordinary.id)).applicants.hires, 1);
  await rejectsWith(changeClass(), 409, "coop_linked");
  const move = vacancy_id => vacancies.assignPosting(store, post.id, { vacancy_id, expected_seq: 1, reason: "架空の訂正" }, actor);
  await rejectsWith(move(ordinary.id), 409, "coop_linked");
  await rejectsWith(move(null), 409, "coop_linked");
  await link(1, { posting_id: null }, await last());
  await changeClass();
  await move(ordinary.id);
  assert.equal((await postings.candidateLink(store, 1)).history.length, 3);
  assert.equal((await vacancies.detail(store, coop.id)).applicants.total, 0);
});

test("求人一覧では単独登録を防ぎ、募集案件からの登録と未所属の後付けは両画面に反映する", async () => {
  const { store, marketingStore, postingStore } = setup();
  const { id, category_id } = await newVacancy(store, marketingStore);
  const input = { category_id, media: "Indeed", title: "架空：施工", job_id: "TEST-LINK" };
  await rejectsWith(postings.createStandalone(store, input, actor), 409, "vacancy_required");
  assert.equal((await postings.overview(store)).postings.length, 0);
  const legacy = await postings.createStandalone(postingStore, input, actor);
  const current = await vacancies.addPosting(store, id, { media: "Indeed", job_id: "NEW-LINK", title: "架空：新規" }, actor);
  assert.equal((await postings.detail(store, current.id)).posting.vacancy.id, id);
  assert.equal((await vacancies.overview(store)).unassigned, 1);
  await vacancies.assignPosting(store, legacy.id, { vacancy_id: id, expected_seq: 0 }, actor);
  assert.equal((await vacancies.detail(store, id)).postings.length, 2);
  const list = await postings.overview(store);
  assert.equal(list.vacancy_ready, true);
  assert.ok(list.postings.every(p => p.vacancy.id === id));
});
