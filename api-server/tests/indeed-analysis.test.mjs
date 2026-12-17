// Indeed 求人分析（2026/12 改修）の集計。DB接続なし（純粋関数と、メモリ保存先の求人分析API）。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import * as jm from "../../shared/jobMarketing.mjs";
import * as ia from "../../shared/indeedAnalysis.mjs";

const require = createRequire(import.meta.url);
const service = require("../jobMarketingService.js");
const { createMemoryMarketingStore } = require("../jobMarketingMemoryStore.js");
const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "fixtures", "job-marketing");

// 架空の日別データ（start〜end。values(date) が null の項目は未取得）
const daily = (start, end, values) => jm.eachDay(start, end).map(date => ({ date, impressions: 10, clicks: 1, apply_starts: 0, applies: 0, cost: null, ...values(date) }));
let nextId = 1;
const rec = (fields) => ({ id: String(nextId++), kind: "metric", state: "active", category_id: "1", media: "Indeed", posting_id: "11", plan_type: "free", source: "indeed_csv", daily: null,
  impressions: null, clicks: null, apply_starts: null, applies: null, cost: null, ...fields });
const dailyRec = (start, end, values = () => ({}), extra = {}) => {
  const d = daily(start, end, values);
  return rec({ period_start: start, period_end: end, daily: d, ...Object.fromEntries([...jm.METRICS].map(k => [k, jm.sumDaily(d, k)])), cost: d.every(x => x.cost == null) ? null : jm.sumDaily(d, "cost"), ...extra });
};
const scope = { kind: "vacancy", key: "v1", postingIds: ["11"], categoryId: "1", postings: [{ id: "11", category_id: "1", media: "Indeed" }] };
const ev = (id, status, date, extra = {}) => ({ id: String(id), kind: "change", state: "active", category_id: "1", posting_id: "11", status, effective_date: date, ...extra });

test("期は8月〜翌7月（2026年8月から54期）。期をまたいでも月は連続する", () => {
  assert.equal(ia.termOf("2026-07"), 53);
  assert.equal(ia.termOf("2026-08"), 54);
  assert.equal(ia.termOf("2027-07"), 54);
  assert.equal(ia.termOf("2027-08"), 55);
  assert.deepEqual(ia.termRange(54), { start: "2026-08", end: "2027-07" });
  assert.equal(ia.termLabel(54), "54期（2026年8月〜2027年7月）");
  assert.deepEqual(ia.monthsBetween("2026-06", "2026-09"), ["2026-06", "2026-07", "2026-08", "2026-09"]);
  // 期を指定すると未到来の月は出さない。直近は12か月
  assert.deepEqual(ia.displayMonths({ asOf: "2026-10-15", term: 54 }), ["2026-08", "2026-09", "2026-10"]);
  assert.equal(ia.displayMonths({ asOf: "2026-10-15" }).length, 12);
  assert.equal(ia.displayMonths({ asOf: "2026-10-15" })[0], "2025-11");
  const rows = ia.monthlyRows([dailyRec("2026-07-01", "2026-08-31")], { months: ["2026-07", "2026-08"], asOf: "2026-12-17" });
  assert.deepEqual(rows.map(r => [r.month, r.term, r.term_start, r.totals.impressions]), [["2026-07", 53, false, 310], ["2026-08", 54, true, 310]]);
});

test("西暦4桁の日付表示", () => {
  assert.equal(ia.jpDate("2026-12-15"), "2026年12月15日");
  assert.equal(ia.rangeLabel("2026-11-01", "2026-11-15"), "2026年11月1日〜15日");
  assert.equal(ia.rangeLabel("2026-10-20", "2026-11-05"), "2026年10月20日〜11月5日");
  assert.equal(ia.rangeLabel("2026-12-20", "2027-01-05"), "2026年12月20日〜2027年1月5日");
});

test("未取得と0件を区別する（未取得の日がある期間は合計も未取得。0は0のまま）", () => {
  const zero = dailyRec("2026-09-01", "2026-09-10", () => ({ applies: 0, cost: 0 }));
  const a = ia.rangeAggregate([zero], { start: "2026-09-01", end: "2026-09-10" });
  assert.equal(a.status, "ok");
  assert.equal(a.totals.applies, 0);
  assert.equal(a.totals.cost, 0);
  assert.equal(a.unit_cost, null, "応募0件の単価は計算しない");
  const missingValue = dailyRec("2026-09-01", "2026-09-10", date => (date === "2026-09-05" ? { clicks: null } : {}));
  const b = ia.rangeAggregate([missingValue], { start: "2026-09-01", end: "2026-09-10" });
  assert.equal(b.totals.clicks, null);
  assert.equal(b.rates.ctr, null);
  assert.equal(b.totals.impressions, 100);
  // 記録の無い日は0件扱いしない（未収集日）
  const partial = dailyRec("2026-09-01", "2026-09-05");
  const c = ia.rangeAggregate([partial], { start: "2026-09-01", end: "2026-09-10" });
  assert.equal(c.covered_days, 5);
  assert.deepEqual(c.missing_dates, jm.eachDay("2026-09-06", "2026-09-10"));
  assert.equal(c.totals.impressions, 50);
  assert.equal(ia.perDay(c).impressions, 10, "1日平均は実績のある日数で割る");
  // 費用が空欄の日だけの期間は「未入力」（0円ではない）
  assert.equal(ia.rangeAggregate([partial], { start: "2026-09-01", end: "2026-09-05" }).totals.cost, null);
  // 実績が無い期間
  assert.equal(ia.rangeAggregate([], { start: "2026-09-01", end: "2026-09-10" }).status, "empty");
});

test("期間合計は日割りしない（比較期間の途中で切れる期間合計があれば集計しない）", () => {
  const month = rec({ period_start: "2026-09-01", period_end: "2026-09-30", impressions: 900, clicks: 30, applies: 2, source: "indeed_csv" });
  // 月全体なら計上する
  const whole = ia.rangeAggregate([month], { start: "2026-09-01", end: "2026-09-30", strict: true });
  assert.equal(whole.status, "ok");
  assert.equal(whole.totals.impressions, 900);
  assert.equal(whole.data_kind, "period");
  // 15日間の比較期間では、月合計を半分にしない
  const half = ia.rangeAggregate([month], { start: "2026-09-01", end: "2026-09-15", strict: true });
  assert.equal(half.status, "unsplit");
  assert.equal(half.totals.impressions, null);
  // 月別の集計では、月をまたぐ期間合計（9/7〜10/7）はどちらの月にも計上しない
  const spanning = rec({ period_start: "2026-09-07", period_end: "2026-10-07", impressions: 500, clicks: 20, source: "legacy_csv" });
  const rows = ia.monthlyRows([spanning], { months: ["2026-09", "2026-10"], asOf: "2026-12-17" });
  assert.deepEqual(rows.map(r => [r.status, r.totals.impressions, r.spanning.length]), [["empty", null, 1], ["empty", null, 1]]);
  // 日別の記録は月の途中でも日単位で分けられる
  const d = dailyRec("2026-09-01", "2026-09-30");
  assert.equal(ia.rangeAggregate([d], { start: "2026-09-16", end: "2026-09-30", strict: true }).totals.impressions, 150);
});

test("期間重複：CSVと手入力が同じ掲載回・同じ日にあれば合算しない（二重計上の防止）", () => {
  const csv = dailyRec("2026-10-01", "2026-10-31");
  const manual = rec({ period_start: "2026-10-01", period_end: "2026-10-31", impressions: 310, clicks: 31, source: "manual" });
  const a = ia.rangeAggregate([csv, manual], { start: "2026-10-01", end: "2026-10-31" });
  assert.equal(a.status, "overlap");
  assert.equal(a.totals.impressions, null);
  assert.equal(a.overlap_dates.length, 31);
  // 別の掲載回どうしは同じ日でも重複ではない（同時掲載として合算）
  const other = dailyRec("2026-10-01", "2026-10-31", () => ({}), { posting_id: "12" });
  const b = ia.rangeAggregate([csv, other], { start: "2026-10-01", end: "2026-10-31" });
  assert.equal(b.status, "ok");
  assert.equal(b.totals.impressions, 620);
  // 掲載回を特定しない記録は、同じ日のどの記録とも重複
  const whole = rec({ posting_id: null, period_start: "2026-10-01", period_end: "2026-10-31", impressions: 1, source: "legacy_csv" });
  assert.equal(ia.rangeAggregate([csv, whole], { start: "2026-10-01", end: "2026-10-31" }).status, "overlap");
});

test("無料→有料→無料（月途中の切替を含む）の区間と切替", () => {
  const records = [dailyRec("2026-09-01", "2026-12-10", date => (date >= "2026-11-16" && date < "2026-12-01" ? { impressions: 30, clicks: 3, applies: date.endsWith("0") ? 1 : 0, cost: 1000 } : {}))];
  const events = [ev(1, "free", "2026-09-01"), ev(2, "paid", "2026-11-16", { budget: 15000 }), ev(3, "free", "2026-12-01")];
  const planAt = jm.planResolver(events);
  const segments = ia.planSegments(scope, records, { planEvents: events, planAt, asOf: "2026-12-10" });
  assert.deepEqual(segments.map(s => [s.status, s.start, s.end]), [["free", "2026-09-01", "2026-11-15"], ["paid", "2026-11-16", "2026-11-30"], ["free", "2026-12-01", "2026-12-10"]]);
  const switches = ia.planSwitches(segments);
  assert.deepEqual(switches.map(s => [s.date, s.from, s.to]), [["2026-11-16", "free", "paid"], ["2026-12-01", "paid", "free"]]);
  // 前後15日（区間の外にはみ出さない・今日より後は含めない）
  const w1 = ia.compareWindows("2026-11-16", { days: 15, asOf: "2026-12-10", floor: switches[0].before.start, ceil: switches[0].after.end });
  assert.deepEqual(w1, { before: { start: "2026-11-01", end: "2026-11-15" }, after: { start: "2026-11-16", end: "2026-11-30" } });
  const w2 = ia.compareWindows("2026-12-01", { days: 15, asOf: "2026-12-10", floor: switches[1].before.start, ceil: switches[1].after.end });
  assert.deepEqual(w2, { before: { start: "2026-11-16", end: "2026-11-30" }, after: { start: "2026-12-01", end: "2026-12-10" } });
  const cmp = ia.compareRanges(records, w1, { asOf: "2026-12-10", planAt });
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.before.totals.impressions, 150);
  assert.equal(cmp.after.totals.impressions, 450);
  assert.equal(cmp.after.totals.cost, 15000);
  assert.equal(cmp.after.plan, "paid");
  assert.equal(cmp.before.plan, "free");
  const diff = ia.diffRow(cmp.before, cmp.after);
  assert.equal(diff.impressions, 300);
  assert.equal(diff.clicks, 30);
  // 期間が違う場合は1日平均で比べる（w2：前15日・後10日）
  const cmp2 = ia.compareRanges(records, w2, { asOf: "2026-12-10", planAt });
  assert.equal(cmp2.before.covered_days, 15);
  assert.equal(cmp2.after.covered_days, 10);
  const perDay = ia.diffRow(cmp2.before, cmp2.after, { perDayMode: true });
  assert.equal(perDay.impressions, -20);
  // 「期間全体」は切替前後の区間全体
  const all = ia.compareWindows("2026-11-16", { days: "all", asOf: "2026-12-10", floor: switches[0].before.start, ceil: switches[0].after.end });
  assert.deepEqual(all, { before: { start: "2026-09-01", end: "2026-11-15" }, after: { start: "2026-11-16", end: "2026-11-30" } });
  // 月別：11月は無料と有料の混在（切替の印あり）
  const rows = ia.monthlyRows(records, { months: ["2026-10", "2026-11", "2026-12"], asOf: "2026-12-10", planAt, switches });
  assert.deepEqual(rows.map(r => [r.month, r.plan, r.switches.length, r.in_progress]), [["2026-10", "free", 0, false], ["2026-11", "mixed", 1, false], ["2026-12", "free", 1, true]]);
});

test("掲載状態の履歴が無い場合は、記録の掲載種別で区間を分ける。取消した履歴は使わない", () => {
  const records = [
    dailyRec("2026-09-01", "2026-09-30", () => ({}), { plan_type: "free" }),
    dailyRec("2026-10-01", "2026-10-31", () => ({}), { plan_type: "paid" }),
  ];
  const segments = ia.planSegments(scope, records, { planEvents: [], planAt: jm.planResolver([]), asOf: "2026-10-31" });
  assert.deepEqual(ia.planSwitches(segments).map(s => [s.date, s.from, s.to]), [["2026-10-01", "free", "paid"]]);
  const voided = [ev(1, "paid", "2026-09-15", { state: "voided" })];
  const s2 = ia.planSegments(scope, records, { planEvents: voided, planAt: jm.planResolver(voided), asOf: "2026-10-31" });
  assert.deepEqual(ia.planSwitches(s2).map(s => s.date), ["2026-10-01"]);
});

test("原稿の複数回更新：変更日・前後15日・同時の切替（原稿だけの効果と判断できない）", () => {
  const revisions = [
    { id: "1", posting_id: "11", revision_no: 1, title: "電気工事スタッフ", created_at: "2026-07-01 09:00" },
    { id: "2", posting_id: "11", revision_no: 2, title: "電気工事スタッフ（太陽光）", change_summary: "見出しに工事内容を追加", created_at: "2026-09-16 10:00" },
    { id: "3", posting_id: "11", revision_no: 3, title: "電気工事スタッフ（太陽光・蓄電池）", change_summary: "仕事内容を冒頭に移動", created_at: "2026-11-16 08:30" },
    { id: "9", posting_id: "99", revision_no: 2, title: "別の求人", created_at: "2026-10-01 10:00" },
  ];
  const changes = ia.revisionChanges(scope, revisions);
  assert.deepEqual(changes.map(c => [c.date, c.revision_no, c.summary, c.previous?.revision_no]), [["2026-09-16", 2, "見出しに工事内容を追加", 1], ["2026-11-16", 3, "仕事内容を冒頭に移動", 2]]);
  const w = ia.compareWindows("2026-09-16", { days: 15, asOf: "2026-12-17" });
  assert.deepEqual(w, { before: { start: "2026-09-01", end: "2026-09-15" }, after: { start: "2026-09-16", end: "2026-09-30" } });
  for (const days of ia.WINDOW_OPTIONS) {
    const x = ia.compareWindows("2026-09-16", { days, asOf: "2026-12-17" });
    assert.equal(jm.spanDays(x.before.start, x.before.end), days);
    assert.equal(jm.spanDays(x.after.start, x.after.end), days);
  }
  // 更新後がまだ短い（今日まで）
  assert.deepEqual(ia.compareWindows("2026-12-10", { days: 15, asOf: "2026-12-17" }).after, { start: "2026-12-10", end: "2026-12-17" });
  // 9/16の更新：期間内に他の要因なし
  const switches = [{ date: "2026-11-16", from: "free", to: "paid" }];
  assert.deepEqual(ia.confounders({ change: changes[0], windows: w, switches, changes }), []);
  // 11/16の更新：同じ日に有料化（同時）→ 原稿だけの効果と判断できない
  const w3 = ia.compareWindows("2026-11-16", { days: 15, asOf: "2026-12-17" });
  assert.deepEqual(ia.confounders({ change: changes[1], windows: w3, switches, changes }).map(c => c.kind), ["plan"]);
  // 30日では、前の原稿更新とも重ならない（9/16は範囲外）／60日相当なら重なる
  assert.deepEqual(ia.confounders({ change: changes[1], windows: ia.compareWindows("2026-11-16", { days: 30, asOf: "2026-12-17" }), changes }).map(c => c.kind), []);
  assert.deepEqual(ia.confounders({ change: changes[1], windows: ia.compareWindows("2026-11-16", { days: 61, asOf: "2026-12-17" }), changes }).map(c => c.kind), ["revision"]);
  // 掲載の停止・再開
  const vis = [{ posting_id: "11", visibility: "private", effective_date: "2026-09-20" }];
  assert.deepEqual(ia.confounders({ change: changes[0], windows: w, visibility: vis }).map(c => c.label), ["掲載の停止"]);
  // 月別の印
  const rows = ia.monthlyRows([], { months: ["2026-09", "2026-10", "2026-11"], asOf: "2026-12-17", changes });
  assert.deepEqual(rows.map(r => r.changes.length), [1, 0, 1]);
});

test("分析の対象：Indeedの掲載回だけ。募集案件・未所属・掲載回の指定なしを区別する", () => {
  const vacancies = [{ id: "1", code: "省26001", title: "省エネ環境部 電気工事士", category_id: "4", status: "open" }, { id: "2", code: "営26001", title: "営業部 営業", category_id: "1", status: "open" }];
  const vacancyPostings = [
    { id: "11", vacancy_id: "1", media: "Indeed", category_id: "4", code: "省26001-A", title: "電気工事スタッフ" },
    { id: "12", vacancy_id: "1", media: "ハローワーク", category_id: "4", code: "省26001-B", title: "電気工事士" },
    { id: "13", vacancy_id: "2", media: "AirWORK", category_id: "1", code: "営26001-A", title: "営業" },
    { id: "14", vacancy_id: null, media: "インディード", category_id: "1", job_id: "J-1", title: "旧求人" },
  ];
  const records = [rec({ posting_id: null, category_id: "3", period_start: "2026-09-01", period_end: "2026-09-30" }), rec({ posting_id: null, category_id: "1", media: "ハローワーク", period_start: "2026-09-01", period_end: "2026-09-30" })];
  const categories = [{ id: "1", name: "営業" }, { id: "3", name: "CADオペ（本社）" }, { id: "4", name: "電気工事士" }];
  const scopes = ia.buildScopes({ vacancies, vacancyPostings, categories, records });
  assert.deepEqual(scopes.map(s => [s.kind, s.label, s.postingIds]), [
    ["vacancy", "省26001　省エネ環境部 電気工事士", ["11"]],
    ["posting", "未所属　J-1　旧求人", ["14"]],
    ["category", "CADオペ（本社）（掲載回の指定なし）", []],
  ]);
  // 他媒体の実績は Indeed 分析に含めない。置換・取消済みも含めない
  const all = [
    rec({ posting_id: "11", period_start: "2026-09-01", period_end: "2026-09-30", impressions: 1 }),
    rec({ posting_id: "12", media: "ハローワーク", period_start: "2026-09-01", period_end: "2026-09-30", impressions: 2 }),
    rec({ posting_id: "11", period_start: "2026-08-01", period_end: "2026-08-31", impressions: 3, state: "superseded" }),
    rec({ posting_id: "11", period_start: "2026-07-01", period_end: "2026-07-31", impressions: 4, state: "voided" }),
  ];
  assert.deepEqual(ia.scopeRecords(all, scopes[0]).map(r => r.impressions), [1]);
  assert.deepEqual(ia.scopeRecords([...records, rec({ posting_id: "11", category_id: "3", period_start: "2026-09-01", period_end: "2026-09-30" })], scopes[2]).length, 1);
  // 募集案件のテーブルが無い場合は、求人分析の求人原稿を個別の対象にする（「未所属」と表示しない）
  const fallback = ia.buildScopes({ postings: [{ id: "21", media: "Indeed", category_id: "1", job_id: "J-9", title: "求人" }, { id: "22", media: "エアワーク", category_id: "1" }] });
  assert.deepEqual(fallback.map(s => s.label), ["J-9　求人"]);
});

test("実績のある期の一覧と、先頭の空の月を除く", () => {
  const records = [rec({ period_start: "2025-07-01", period_end: "2025-07-31" })];
  assert.deepEqual(ia.termsWithData(records, { asOf: "2026-12-17" }), [54, 52]);
  const rows = ia.monthlyRows([dailyRec("2026-09-01", "2026-09-30")], { months: ia.displayMonths({ asOf: "2026-12-17" }), asOf: "2026-12-17" });
  assert.deepEqual(ia.trimLeadingEmpty(rows).map(r => r.month), ["2026-09", "2026-10", "2026-11", "2026-12"]);
  assert.deepEqual(ia.trimLeadingEmpty(ia.monthlyRows([], { months: ["2026-11", "2026-12"], asOf: "2026-12-17" })).map(r => r.month), ["2026-12"]);
});

// ---------- 既存のCSV取込・手入力との回帰（メモリ保存先の求人分析API） ----------
const rowsOf = name => jm.parseCsv(jm.decodeCsv(fs.readFileSync(path.join(fixtures, name))).text);

test("CSV取込の回帰：EngagementSummary（日別）・JobsCampaigns（期間合計）・手入力がIndeed分析に反映され、二重計上しない", async () => {
  const store = createMemoryMarketingStore();
  const actor = "test@local";
  const { categories } = await service.overview(store);
  const cat = name => categories.find(c => c.name === name).id;
  // EngagementSummary（求人IDなし＝掲載回の指定なし）
  const ES = "EngagementSummary_20260901_20260930_fictional.csv";
  const g = jm.parseIndeed(rowsOf(ES), ES).groups[0];
  await service.importCsv(store, { file_name: ES, file_hash: "1".repeat(64), format: "indeed",
    entries: [{ record: { category_id: cat("営業"), media: "Indeed", period_start: g.period.start, period_end: g.period.end, plan_type: "free", daily: g.daily } }] }, actor);
  // JobsCampaigns（求人別・期間合計）
  const JC = "JobsCampaigns_20261001_20261031_fictional.csv";
  const parsed = jm.parseIndeedJobs(rowsOf(JC), JC);
  const entries = parsed.postings.map(p => jm.jobsPostingRecord(p, { categoryId: cat("営業"), periodStart: "2026-10-01", periodEnd: "2026-10-31", planType: "free", periodConfirmed: true, filePeriod: parsed.file_period }));
  await service.importCsv(store, { file_name: JC, file_hash: "2".repeat(64), format: "indeed_jobs", entries }, actor);
  const view = await service.overview(store);
  const active = view.records.filter(r => r.state === "active");
  const scopes = ia.buildScopes({ postings: view.postings, categories: view.categories, records: active });
  const whole = scopes.find(s => s.kind === "category" && s.categoryId === cat("営業"));
  const jobs = scopes.find(s => s.kind === "posting");
  assert.ok(whole && jobs, "日別CSV（求人IDなし）と求人別CSVの両方が対象になる");
  const sept = ia.rangeAggregate(ia.scopeRecords(active, whole), { start: "2026-09-01", end: "2026-09-30", asOf: "2026-12-17" });
  const expected = g.daily.reduce((s, d) => s + d.impressions, 0);
  assert.equal(sept.totals.impressions, expected);
  assert.equal(sept.data_kind, "daily");
  const oct = ia.rangeAggregate(ia.scopeRecords(active, jobs), { start: "2026-10-01", end: "2026-10-31", asOf: "2026-12-17" });
  assert.deepEqual([oct.totals.impressions, oct.totals.clicks, oct.totals.applies, oct.data_kind], [52, 6, 1, "period"]);
  // JobsCampaigns の10月合計は、10月後半だけの比較には使わない（日割りしない）
  assert.equal(ia.rangeAggregate(ia.scopeRecords(active, jobs), { start: "2026-10-16", end: "2026-10-31", strict: true }).status, "unsplit");
  // 同じ掲載回・同じ期間の手入力はAPIが止める（二重計上を防ぐ）
  const manual = { category_id: cat("営業"), posting_id: jobs.postingIds[0], media: "Indeed", period_start: "2026-10-01", period_end: "2026-10-31", plan_type: "free", impressions: 52, clicks: 6 };
  await assert.rejects(service.saveRecord(store, { record: manual }, actor), e => e.status === 409);
  // 期間が重ならない手入力は、そのまま月別に加わる
  await service.saveRecord(store, { record: { ...manual, period_start: "2026-11-01", period_end: "2026-11-30", impressions: 40, clicks: 2, applies: 0, cost: null } }, actor);
  const after = (await service.overview(store)).records.filter(r => r.state === "active");
  const rows = ia.monthlyRows(ia.scopeRecords(after, jobs), { months: ["2026-10", "2026-11"], asOf: "2026-12-17" });
  assert.deepEqual(rows.map(r => [r.totals.impressions, r.totals.applies, r.totals.cost]), [[52, 1, 0], [40, 0, null]]);
});
