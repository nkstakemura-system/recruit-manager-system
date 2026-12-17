// Indeed 求人分析（2026/12 改修）。DBに接続しない純粋関数のみ（画面・テストで共用）。
//
// 確認したいこと：月ごとの反響の推移／無料掲載と有料掲載の違い／求人原稿を更新した前後の違い。
// 既存の集計ルール（shared/jobMarketing.mjs）をそのまま使う：
// * 未取得は null（0件と区別する）。1日でも未取得があれば、その期間の合計も未取得。
// * 期間合計（月合計・JobsCampaigns など日別でない記録）は日割りしない。比較期間の途中で切れる期間合計がある場合は、その期間を集計しない。
// * 同じ掲載回（または掲載回を特定しない記録）の同じ日に2件以上の記録があれば重複として合算しない（CSVと手入力の二重計上を防ぐ）。
// * 掲載種別は掲載状態の履歴（無料・有料の変更日）を優先し、履歴の無い日は記録の掲載種別。
// 期は8月〜翌7月（2026年8月〜2027年7月が54期）。
import { METRICS, addDays, dayPlan, eachDay, isDate, monthOf, monthRange, rates, shiftMonth, spanDays, sumDaily, unitCost } from "./jobMarketing.mjs";
import { mediaKey } from "./jobPostings.mjs";

export const INDEED = "Indeed";
export const isIndeed = media => mediaKey(media) === INDEED;
// 比較期間（前後それぞれの日数）。"all" は切替の前後の掲載期間全体
export const WINDOW_OPTIONS = [7, 14, 15, 30];
export const DEFAULT_WINDOW = 15;
export const VIEW_METRICS = { applies: "応募完了", clicks: "クリック", impressions: "表示回数" };

// ---------- 期（8月〜翌7月） ----------
const TERM_BASE_YEAR = 1972; // 2026年8月〜 = 54期
export const termOf = month => {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return (m >= 8 ? y : y - 1) - TERM_BASE_YEAR;
};
export const termRange = term => ({ start: `${term + TERM_BASE_YEAR}-08`, end: `${term + TERM_BASE_YEAR + 1}-07` });
export const termLabel = term => {
  const r = termRange(term);
  return `${term}期（${Number(r.start.slice(0, 4))}年8月〜${Number(r.end.slice(0, 4))}年7月）`;
};
export const isTermStart = month => month.slice(5, 7) === "08";
export function monthsBetween(start, end) {
  const out = [];
  for (let m = start; m <= end; m = shiftMonth(m, 1)) out.push(m);
  return out;
}

// ---------- 日付の表示（西暦4桁） ----------
export const jpDate = date => date ? `${Number(date.slice(0, 4))}年${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日` : "";
export const mdLabel = date => date ? `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日` : "";
// 同じ年の期間は「2026年11月1日〜15日」「2026年10月20日〜11月5日」、年をまたぐ期間は両方に年を付ける
export function rangeLabel(start, end) {
  if (!start || !end) return "";
  if (start === end) return jpDate(start);
  if (start.slice(0, 4) !== end.slice(0, 4)) return `${jpDate(start)}〜${jpDate(end)}`;
  if (start.slice(0, 7) === end.slice(0, 7)) return `${jpDate(start)}〜${Number(end.slice(8, 10))}日`;
  return `${jpDate(start)}〜${mdLabel(end)}`;
}

// ---------- 分析の対象（求人） ----------
// 募集案件（配下の Indeed の掲載回）・未所属の Indeed の掲載回・掲載回を特定しない職種全体の実績を、それぞれ1つの対象にする。
// vacancies / vacancyPostings: 募集案件APIの一覧（掲載回は vacancy_id・media・code 付き）。募集案件のテーブルが無い場合は空。
// postings: 求人分析APIの求人原稿（category_id・media・job_id・title）。records: 有効な実績
export function buildScopes({ vacancies = [], vacancyPostings = [], postings = [], categories = [], records = [] }) {
  const scopes = [];
  const indeedPostings = (vacancyPostings.length ? vacancyPostings : postings).filter(p => isIndeed(p.media));
  const byVacancy = new Map();
  for (const p of indeedPostings) {
    if (p.vacancy_id == null) continue;
    const k = String(p.vacancy_id);
    if (!byVacancy.has(k)) byVacancy.set(k, []);
    byVacancy.get(k).push(p);
  }
  for (const v of vacancies) {
    const list = byVacancy.get(String(v.id)) || [];
    if (!list.length) continue;
    scopes.push({
      key: `v${v.id}`, kind: "vacancy", id: String(v.id), label: [v.code, v.title].filter(Boolean).join("　"), closed: v.status === "closed",
      postingIds: list.map(p => String(p.id)), categoryId: String(v.category_id ?? list[0].category_id), postings: list,
    });
  }
  // 募集案件に所属していない掲載回（募集案件のテーブルが無い場合は、すべての掲載回を個別の対象にする）
  const vacancyReady = vacancyPostings.length > 0;
  for (const p of indeedPostings) {
    if (p.vacancy_id != null && vacancies.some(v => String(v.id) === String(p.vacancy_id))) continue;
    scopes.push({
      key: `p${p.id}`, kind: "posting", id: String(p.id), label: `${vacancyReady ? "未所属　" : ""}${p.code || p.job_id || `求人#${p.id}`}　${p.title || p.csv_title || ""}`.trim(), closed: p.visibility === "ended",
      postingIds: [String(p.id)], categoryId: String(p.category_id), postings: [p],
    });
  }
  // 掲載回を特定しない記録（旧管理CSV・職種全体の手入力）がある職種
  const categoryIds = new Set(records.filter(r => r.posting_id == null && isIndeed(r.media)).map(r => String(r.category_id)));
  for (const c of categories) {
    if (!categoryIds.has(String(c.id))) continue;
    scopes.push({ key: `c${c.id}`, kind: "category", id: String(c.id), label: `${c.name}（掲載回の指定なし）`, closed: c.is_active === false, postingIds: [], categoryId: String(c.id), postings: [] });
  }
  return scopes;
}

// 対象の Indeed の有効な実績
export function scopeRecords(records, scope) {
  if (!scope) return [];
  const ids = new Set(scope.postingIds);
  return records.filter(r => r.kind !== "void" && (r.state == null || r.state === "active") && isIndeed(r.media)
    && (scope.kind === "category" ? r.posting_id == null && String(r.category_id) === scope.categoryId : r.posting_id != null && ids.has(String(r.posting_id))));
}

// ---------- 期間の集計 ----------
// records: scopeRecords 済み。start〜end（両端を含む）。asOf より後の日は「未到来」として未収集日に数えない。
// strict: 比較期間用。期間の途中で切れる期間合計があれば、その期間は集計しない（日割りしない）。
// 月の集計（strict でない）は従来の求人分析と同じく、月をまたぐ期間合計は計上せず spanning として返す。
const postingKey = r => r.posting_id == null ? "*" : String(r.posting_id);
export function rangeAggregate(records, { start, end, asOf = null, planAt = null, strict = false }) {
  const last = asOf && asOf < end ? asOf : end;
  const future = Boolean(asOf) && start > asOf;
  const parts = [];
  const spanning = [];
  for (const r of records) {
    if (r.period_end < start || r.period_start > end) continue;
    if (Array.isArray(r.daily) && r.daily.length) {
      const rows = r.daily.filter(d => d.date >= start && d.date <= end);
      if (rows.length) parts.push({ record: r, dates: rows.map(d => d.date), rows });
    } else if (r.period_start >= start && r.period_end <= end) {
      parts.push({ record: r, dates: eachDay(r.period_start, r.period_end), rows: null });
    } else {
      spanning.push(r);
    }
  }
  const seen = new Map();
  const overlapDates = new Set();
  for (const p of parts) {
    const key = postingKey(p.record);
    for (const date of p.dates) {
      const keys = seen.get(date) || new Set();
      if (keys.has(key) || keys.has("*") || (key === "*" && keys.size)) overlapDates.add(date);
      keys.add(key);
      seen.set(date, keys);
    }
  }
  const covered = [...seen.keys()].sort();
  const coveredSet = new Set(covered);
  const expected = future ? [] : eachDay(start, last);
  const missing = expected.filter(d => !coveredSet.has(d));
  const overlap = overlapDates.size > 0;
  const unsplit = strict && spanning.length > 0;
  const status = overlap ? "overlap" : unsplit ? "unsplit" : !parts.length ? "empty" : "ok";
  const totals = {};
  for (const key of [...METRICS, "cost"]) {
    if (status !== "ok") { totals[key] = null; continue; }
    let sum = 0;
    for (const p of parts) {
      const value = p.rows ? (key === "cost" && p.rows.every(d => d.cost == null) ? null : sumDaily(p.rows, key)) : p.record[key];
      if (value == null) { sum = null; break; }
      sum += value;
    }
    totals[key] = sum == null ? null : key === "cost" ? Math.round(sum * 100) / 100 : sum;
  }
  const plans = [...new Set(parts.flatMap(p => p.dates.map(d => dayPlan(planAt, p.record, d))))];
  return {
    start, end, status, totals, rates: rates(totals), unit_cost: unitCost(totals.cost, totals.applies),
    days: spanDays(start, end), expected_days: expected.length, covered_days: covered.length, missing_dates: missing,
    in_progress: Boolean(asOf) && !future && end > asOf, future,
    // 日別データの有無（日別：日ごとの値あり／期間合計：月合計など日別でない記録だけ／混在）
    data_kind: !parts.length ? null : parts.every(p => p.rows) ? "daily" : parts.every(p => !p.rows) ? "period" : "mixed",
    plan: plans.length === 0 ? null : plans.length === 1 ? plans[0] : "mixed",
    record_ids: parts.map(p => String(p.record.id)), spanning: spanning.map(r => String(r.id)), overlap_dates: [...overlapDates].sort(),
  };
}
// 1日平均（実績のある日数で割る。未取得は null）
export function perDay(agg) {
  const out = {};
  for (const key of [...METRICS, "cost"]) out[key] = agg.totals[key] == null || !agg.covered_days ? null : agg.totals[key] / agg.covered_days;
  return out;
}

// ---------- 掲載種別の推移（無料・有料） ----------
// 掲載状態の履歴（取消済みを除く）から、対象の掲載回（または職種全体）の日ごとの掲載種別を求める。
// 掲載回が複数あり種別が違う日は "mixed"。履歴の無い日は、その日の実績の記録の掲載種別（無料・有料のみ）。
export function planStatusOn(scope, date, planAt, dayRecords = []) {
  const statuses = new Set();
  if (planAt) {
    if (scope.kind === "category") {
      const e = planAt(scope.categoryId, null, date);
      if (e) statuses.add(e.status);
    } else {
      for (const p of scope.postings) {
        const e = planAt(p.category_id, p.id, date);
        if (e) statuses.add(e.status);
      }
    }
  }
  if (!statuses.size) for (const r of dayRecords) if (r.plan_type === "free" || r.plan_type === "paid") statuses.add(r.plan_type);
  if (!statuses.size) return null;
  return statuses.size === 1 ? [...statuses][0] : "mixed";
}

// 対象の掲載種別の区間（start〜end）。区間は同じ種別が続く日の範囲
export function planSegments(scope, records, { planEvents = [], planAt, asOf }) {
  const dates = [];
  for (const r of records) { dates.push(r.period_start); }
  const catIds = new Set(scope.kind === "category" ? [scope.categoryId] : scope.postings.map(p => String(p.category_id)));
  const pids = new Set(scope.postingIds);
  const events = planEvents.filter(e => e.kind !== "void" && e.state !== "voided" && catIds.has(String(e.category_id))
    && (scope.kind === "category" ? e.posting_id == null : e.posting_id == null || pids.has(String(e.posting_id))));
  for (const e of events) dates.push(e.effective_date);
  const valid = dates.filter(isDate).sort();
  if (!valid.length || !asOf) return [];
  const first = valid[0];
  if (first > asOf) return [];
  // 日ごとの記録（期間合計の記録は期間内の各日に含める。掲載種別の判定だけに使い、数値は日割りしない）
  const byDate = new Map();
  for (const r of records) {
    const days = Array.isArray(r.daily) && r.daily.length ? r.daily.map(d => d.date) : eachDay(r.period_start, r.period_end > asOf ? asOf : r.period_end);
    for (const d of days) { if (!byDate.has(d)) byDate.set(d, []); byDate.get(d).push(r); }
  }
  const segments = [];
  for (const date of eachDay(first, asOf)) {
    const status = planStatusOn(scope, date, planAt, byDate.get(date) || []);
    const last = segments[segments.length - 1];
    if (last && last.status === status) last.end = date;
    else segments.push({ status, start: date, end: date });
  }
  return segments;
}

// 無料⇔有料の切替（隣り合う区間が無料と有料）。date は新しい種別の初日
export function planSwitches(segments) {
  const out = [];
  for (let i = 1; i < segments.length; i += 1) {
    const a = segments[i - 1], b = segments[i];
    if ((a.status === "free" && b.status === "paid") || (a.status === "paid" && b.status === "free"))
      out.push({ date: b.start, from: a.status, to: b.status, before: a, after: b });
  }
  return out;
}

// 前後の比較期間。days: 日数（"all" は区間全体）。後の期間は asOf まで。前の期間は floor 以降
export function compareWindows(date, { days = DEFAULT_WINDOW, asOf, floor = null, ceil = null }) {
  const all = days === "all";
  let bStart = all ? floor : addDays(date, -Number(days));
  if (floor && (!bStart || bStart < floor)) bStart = floor;
  const bEnd = addDays(date, -1);
  let aEnd = all ? ceil : addDays(date, Number(days) - 1);
  if (ceil && (!aEnd || aEnd > ceil)) aEnd = ceil;
  if (asOf && aEnd > asOf) aEnd = asOf;
  return {
    before: bStart && bStart <= bEnd ? { start: bStart, end: bEnd } : null,
    after: aEnd && date <= aEnd ? { start: date, end: aEnd } : null,
  };
}

// 前後の比較（集計・増減）。perDayMode: 1日平均で比べる
export function compareRanges(records, windows, { asOf, planAt }) {
  const agg = w => w ? rangeAggregate(records, { start: w.start, end: w.end, asOf, planAt, strict: true }) : null;
  const before = agg(windows.before);
  const after = agg(windows.after);
  return { before, after, comparable: Boolean(before && after && before.status === "ok" && after.status === "ok") };
}

export function diffRow(before, after, { perDayMode = false } = {}) {
  if (!before || !after) return null;
  const val = (agg, key) => perDayMode ? perDay(agg)[key] : agg.totals[key];
  const out = {};
  for (const key of [...METRICS, "cost"]) {
    const a = val(before, key), b = val(after, key);
    out[key] = a == null || b == null ? null : b - a;
  }
  out.ctr = before.rates.ctr == null || after.rates.ctr == null ? null : after.rates.ctr - before.rates.ctr;
  out.unit_cost = before.unit_cost == null || after.unit_cost == null ? null : after.unit_cost - before.unit_cost;
  out.covered_days = after.covered_days - before.covered_days;
  return out;
}

// ---------- 原稿の更新 ----------
// revisions: 原稿版（posting_id・revision_no・created_at・title・change_summary）。第2版以降が「更新」。日付は版の登録日（日本時間）
export function revisionChanges(scope, revisions = []) {
  const ids = new Set(scope?.postingIds || []);
  const byPosting = new Map(scope?.postings?.map(p => [String(p.id), p]) || []);
  return revisions.filter(r => ids.has(String(r.posting_id)) && Number(r.revision_no) >= 2 && isDate(String(r.created_at || "").slice(0, 10)))
    .map(r => ({
      id: String(r.id), posting_id: String(r.posting_id), revision_no: Number(r.revision_no), date: String(r.created_at).slice(0, 10),
      title: r.title || "", summary: r.change_summary || "", posting: byPosting.get(String(r.posting_id)) || null,
      previous: revisions.find(x => String(x.posting_id) === String(r.posting_id) && Number(x.revision_no) === Number(r.revision_no) - 1) || null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.revision_no - b.revision_no);
}

// 原稿更新の前後比較で、原稿の変更だけの効果と判断できない要因（同じ期間の掲載種別の切替・別の原稿更新・掲載の停止／再開）
export function confounders({ change, windows, switches = [], changes = [], visibility = [] }) {
  const from = windows.before?.start || change.date;
  const to = windows.after?.end || change.date;
  const within = d => d >= from && d <= to;
  const out = [];
  for (const s of switches) if (within(s.date)) out.push({ kind: "plan", date: s.date, label: `${s.from === "free" ? "無料→有料" : "有料→無料"}の切替` });
  for (const c of changes) if (c.id !== change.id && c.posting_id === change.posting_id && within(c.date)) out.push({ kind: "revision", date: c.date, label: `別の原稿更新（第${c.revision_no}版）` });
  for (const v of visibility) {
    if (String(v.posting_id) !== change.posting_id || !isDate(v.effective_date) || !within(v.effective_date)) continue;
    out.push({ kind: "visibility", date: v.effective_date, label: v.visibility === "public" ? "掲載の開始・再開" : v.visibility === "ended" ? "掲載の終了" : "掲載の停止" });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ---------- 月別推移 ----------
// 月ごとの集計に、掲載種別の切替・原稿更新の印を付ける
export function monthlyRows(records, { months, asOf, planAt, switches = [], changes = [] }) {
  return months.map(month => {
    const range = monthRange(month);
    const agg = rangeAggregate(records, { start: range.start, end: range.end, asOf, planAt });
    return {
      month, term: termOf(month), term_start: isTermStart(month), ...agg,
      switches: switches.filter(s => monthOf(s.date) === month),
      changes: changes.filter(c => monthOf(c.date) === month),
    };
  });
}

// 表示する月：期を指定した場合はその期（未到来の月は除く）。直近は asOf の月までの12か月から、実績・変更の無い先頭の月を除く
export function displayMonths({ asOf, term = null, rows = null, count = 12 }) {
  const nowMonth = asOf.slice(0, 7);
  if (term != null) {
    const r = termRange(term);
    return monthsBetween(r.start, r.end < nowMonth ? r.end : nowMonth);
  }
  return monthsBetween(shiftMonth(nowMonth, -(count - 1)), nowMonth);
}
export function trimLeadingEmpty(rows) {
  const i = rows.findIndex(r => r.status !== "empty" || r.spanning.length || r.switches.length || r.changes.length);
  return i < 0 ? rows.slice(-1) : rows.slice(i);
}
// 実績・変更のある期（新しい順）
export function termsWithData(records, { asOf, extraDates = [] }) {
  const set = new Set([termOf(asOf.slice(0, 7))]);
  for (const r of records) { set.add(termOf(r.period_start.slice(0, 7))); set.add(termOf(r.period_end.slice(0, 7))); }
  for (const d of extraDates) if (isDate(d)) set.add(termOf(d.slice(0, 7)));
  return [...set].filter(t => termRange(t).start <= asOf.slice(0, 7)).sort((a, b) => b - a);
}
