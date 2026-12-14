"use strict";
// 募集案件（親）・掲載回・原稿版（第6弾）の読み書き手順。保存先（PostgreSQL / テスト・プレビュー用メモリ）は store で差し替える。
//
// * 募集案件 → 掲載媒体 → 掲載回（既存の求人原稿＝求人ID・URL単位）→ 原稿版（既存の版）・掲載条件（既存の掲載状態）
// * 掲載回の所属・旧掲載との関係・勤務地の候補・募集案件の変更は、すべて履歴を追記する（既存の行は変更・削除しない）。
// * 掲載回の終了・再開・非公開はNKS内部の状態。外部媒体（Indeed等）には何も送らない。
// * 募集終了は配下の未終了の掲載回を同じトランザクションで内部終了にする。再開しても掲載回は再公開しない（個別に確認して再開する）。
// * 既存の求人原稿は自動で募集案件に所属させない（移行画面で利用者が1件ずつ所属の履歴を追記する）。既存の応募者も自動でひも付けない。
// * 応募者数・採用数は、配下の掲載回の応募者と、募集案件だけにひも付いた応募者の合計（1人は1つの現在のひも付けだけを持つため重複しない）。
const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");
const flow = require("./selectionFlow");
const postingsService = require("./jobPostingService");

let vlib; let plib; let mlib;
const libs = async () => [await (vlib ||= import("../shared/jobVacancies.mjs")), await (plib ||= import("../shared/jobPostings.mjs")), await (mlib ||= import("../shared/jobMarketing.mjs"))];

const UNAVAILABLE_MESSAGE = "募集案件のテーブルが未作成のため、募集案件は使用できません";

async function ensureReady(store) {
  const [v] = await libs();
  if (!(await store.ready())) throw v.vacancyError(503, UNAVAILABLE_MESSAGE, { code: "vacancies_unavailable" });
  return libs();
}

const READ_KEYS = ["categories", "postings", "revisions", "visibility", "planEvents", "records", "candidates", "links", "selectionEvents",
  "vacancies", "vacancyEvents", "vacancyLinks", "successions", "locations"];
const TX_READERS = {
  categories: tx => tx.listCategories(), postings: tx => tx.listPostings(), revisions: tx => tx.listRevisions(), visibility: tx => tx.listVisibility(),
  planEvents: tx => tx.listPlanEvents(), records: tx => tx.listRecords(), candidates: tx => tx.listCandidatesBasic(), links: tx => tx.listLinks(),
  selectionEvents: tx => tx.listSelectionEvents(), vacancies: tx => tx.listVacancies(), vacancyEvents: tx => tx.listVacancyEvents(),
  vacancyLinks: tx => tx.listVacancyLinks(), successions: tx => tx.listSuccessions(), locations: tx => tx.listLocations(),
  revisionMeta: tx => tx.listRevisions(),
};
async function readData(store, keys = READ_KEYS, opts = {}) {
  if (typeof store.read === "function") return store.read(keys, opts);
  return store.transaction(async tx => {
    const out = {};
    for (const k of keys) out[k] = await TX_READERS[k](tx);
    return out;
  });
}

const seqOf = (rows, key, id) => rows.filter(r => String(r[key]) === String(id)).reduce((max, r) => Math.max(max, Number(r.seq)), 0);

// 応募者の現在のひも付け → 募集案件（掲載回のひも付けは、その掲載回の現在の所属）
function applicantsByVacancy(data, v) {
  const postingVac = v.currentVacancyOf(data.vacancyLinks);
  const linkOf = postingsService.currentLinks(data.links);
  const logs = new Map();
  for (const e of data.selectionEvents) {
    const k = String(e.candidate_id);
    if (!logs.has(k)) logs.set(k, []);
    logs.get(k).push(e);
  }
  for (const list of logs.values()) list.sort((a, b) => Number(a.seq) - Number(b.seq));
  const by = new Map();
  for (const c of data.candidates) {
    const link = linkOf.get(String(c.id));
    if (!link) continue;
    const vacancyId = link.posting_id != null ? postingVac.get(String(link.posting_id))?.vacancy_id ?? null : link.vacancy_id ?? null;
    if (vacancyId == null) continue;
    const state = postingsService.selectionState(c, logs.get(String(c.id)) || []);
    if (!by.has(vacancyId)) by.set(vacancyId, []);
    by.get(vacancyId).push({ candidate: c, state, link, via: link.posting_id != null ? "posting" : "vacancy" });
  }
  return by;
}

// 掲載回の要約（求人一覧と同じ計算）に、所属の募集案件を加える
function postingRows(data, v, p, m) {
  const { rows } = postingsService.summaries(data, p, m);
  const vac = v.currentVacancyOf(data.vacancyLinks);
  return rows.map(r => {
    const cur = vac.get(r.id);
    const meta = csvMeta(data.records, m, r.id);
    return { ...r, vacancy_id: cur?.vacancy_id ?? null, vacancy_link_seq: cur?.seq ?? 0, csv_location: meta?.location || null };
  });
}
function csvMeta(records, m, postingId) {
  const recs = m.recordStates(records).filter(r => r.state === "active" && String(r.posting_id) === String(postingId) && r.source_meta);
  return recs.sort((a, b) => String(b.period_end).localeCompare(String(a.period_end)))[0]?.source_meta || null;
}

function vacancyRow({ client_key: _key, ...vrow }, postings, applicants, v) {
  const mine = postings.filter(r => r.vacancy_id === String(vrow.id));
  const people = applicants.get(String(vrow.id)) || [];
  return {
    ...vrow, status_label: v.VACANCY_STATUS[vrow.status], recruit_class_label: v.RECRUIT_CLASSES[vrow.recruit_class], creator_label: v.creatorLabel(vrow.creator_name),
    posting_count: mine.length, open_postings: mine.filter(r => r.visibility !== "ended").length, public_postings: mine.filter(r => r.visibility === "public").length,
    draft: mine.length === 0, media: [...new Set(mine.map(r => r.media_key || r.media))],
    applicants: people.length, hires: people.filter(x => x.state.hired).length, record_count: mine.reduce((s, r) => s + r.record_count, 0),
  };
}

let mslib;
async function overview(store) {
  const [v, p, m] = await libs();
  const ms = await (mslib ||= import("../shared/jobManuscript.mjs"));
  if (!(await store.ready())) return { ready: false, as_of: v.todayTokyo(), vacancies: [], postings: [], locations: [], categories: [] };
  // revisionMeta：分析の原稿版・縦線に使う全ての版（本文なし）。revisions は一覧用の最新の版
  const data = await readData(store, [...READ_KEYS, "revisionMeta"]);
  const postings = postingRows(data, v, p, m);
  const applicants = applicantsByVacancy(data, v);
  const vacancies = data.vacancies.map(x => vacancyRow(x, postings, applicants, v)).sort((a, b) => (a.status === b.status ? 0 : a.status === "open" ? -1 : 1) || Number(b.id) - Number(a.id));
  return {
    ready: true, as_of: v.todayTokyo(), vacancies, postings,
    unassigned: postings.filter(r => r.vacancy_id == null).length,
    // 勤務地の候補：登録済みの勤務地＋既存の募集案件・求人原稿（最新の版）の勤務地（入力された表記のまま）
    // 原稿の勤務地は複数行（郵便番号・住所・アクセス）のことがあるため、郵便番号を除いた1行目だけを候補にする
    locations: [...new Set([...data.locations.map(l => l.name), ...data.vacancies.map(x => x.location), ...data.revisions.map(r => ms.locationName(r.location))].map(x => (x || "").trim()).filter(Boolean))],
    categories: data.categories.map(c => ({ id: String(c.id), name: c.name, is_active: c.is_active })),
    media: p.mediaOptions(postings),
    successions: data.successions,
    // 分析（募集案件別）で使う履歴（原稿の全文は含まない）
    revisions: data.revisionMeta.map(r => ({ id: r.id, posting_id: r.posting_id, revision_no: Number(r.revision_no), title: r.title, change_summary: r.change_summary, created_at: r.created_at })),
    visibility: data.visibility,
    vacancy_links: data.vacancyLinks,
  };
}

async function detail(store, id) {
  const [v, p, m] = await ensureReady(store);
  const data = await readData(store, READ_KEYS, { fullRevisions: false });
  const row = data.vacancies.find(x => String(x.id) === String(id));
  if (!row) throw v.vacancyError(404, "募集案件が見つかりません");
  const postings = postingRows(data, v, p, m);
  const applicants = applicantsByVacancy(data, v);
  const vacancy = vacancyRow(row, postings, applicants, v);
  const mine = postings.filter(r => r.vacancy_id === String(row.id)).sort((a, b) => (a.media_key || "").localeCompare(b.media_key || "") || Number(a.id) - Number(b.id));
  const ids = new Set(mine.map(r => r.id));
  // 過去に所属していた掲載回（所属を変更・解除した履歴）
  const formerIds = [...new Set(data.vacancyLinks.filter(l => String(l.vacancy_id) === String(row.id)).map(l => String(l.posting_id)))].filter(pid => !ids.has(pid));
  const people = applicants.get(String(row.id)) || [];
  return {
    ready: true, as_of: v.todayTokyo(), vacancy,
    category: data.categories.find(c => String(c.id) === String(row.category_id)) || null,
    postings: mine,
    former_postings: postings.filter(r => formerIds.includes(r.id)).map(r => ({ id: r.id, code: r.code, title: r.title, media: r.media, job_id: r.job_id, vacancy_id: r.vacancy_id })),
    successions: data.successions.filter(s => String(s.vacancy_id) === String(row.id) || ids.has(String(s.old_posting_id)) || ids.has(String(s.new_posting_id))),
    events: data.vacancyEvents.filter(e => String(e.vacancy_id) === String(row.id)).sort((a, b) => Number(b.seq) - Number(a.seq)),
    link_history: data.vacancyLinks.filter(l => ids.has(String(l.posting_id)) || formerIds.includes(String(l.posting_id))).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || Number(b.id) - Number(a.id)),
    applicants: { total: people.length, hires: people.filter(x => x.state.hired).length, via_vacancy: people.filter(x => x.via === "vacancy").length },
    locations: data.locations.map(l => l.name),
  };
}

// 応募者数・採用数の対象者（氏名・応募日・応募経路・登録先・現在の選考状態）
async function candidates(store, id, kind) {
  const [v] = await ensureReady(store);
  if (!["applied", "hired"].includes(kind)) throw v.vacancyError(400, "対象が正しくありません");
  const data = await readData(store, ["postings", "candidates", "links", "selectionEvents", "vacancies", "vacancyLinks", "revisions"]);
  if (!data.vacancies.some(x => String(x.id) === String(id))) throw v.vacancyError(404, "募集案件が見つかりません");
  const titles = new Map(data.postings.map(x => [String(x.id), x.title || x.job_id || `求人#${x.id}`]));
  for (const r of data.revisions) titles.set(String(r.posting_id), r.title);
  const people = applicantsByVacancy(data, v).get(String(id)) || [];
  return {
    vacancy_id: String(id), kind,
    candidates: people.filter(x => kind === "applied" || x.state.hired).map(({ candidate: c, state, link, via }) => ({
      id: String(c.id), name: (c.is_coop && c.company_name) || c.name_kanji || "（氏名未登録）", applied_date: flow.ymd(c.applied_at), source_type: c.source_type || null, agent_name: c.agent_name || null,
      selection_label: state.label, hired: state.hired, archived: c.is_deleted === true,
      target: via === "posting" ? { posting_id: String(link.posting_id), title: titles.get(String(link.posting_id)) || null } : null,
    })).sort((a, b) => String(b.applied_date || "").localeCompare(String(a.applied_date || "")) || Number(b.id) - Number(a.id)),
  };
}

// ---------- 募集案件の登録・編集・募集終了・再開 ----------

async function addLocation(tx, v, name, actor) {
  if (!name) return;
  const names = (await tx.listLocations()).map(l => l.name);
  if (v.isNewLocation(name, names)) await tx.insertLocation(name, actor);
}

// 社内管理番号：部署名の先頭の1文字＋（同じ接頭文字の最大＋1）。書き込みの直列化ロック（tx.lock）内で決め、DBの一意制約が最終防御。
// 募集案件は削除しない（トリガーで禁止）ため、募集終了・アーカイブした番号も再利用されない
// requireKey：画面からの登録（API）では送信キーを必須にする（応答が届かずに再送した場合の二重登録を防ぐ）
async function createVacancy(store, body, actor, { requireKey = false } = {}) {
  const [v, , m] = await ensureReady(store);
  const clientKey = postingsService.clientKeyOf(body);
  if (requireKey && !clientKey) throw v.vacancyError(400, "送信キーがありません。画面を読み込み直してから登録してください（保存していません）", { code: "client_key_required" });
  return store.transaction(async tx => {
    await tx.lock();
    const value = v.validateVacancy(body, { today: v.todayTokyo() });
    const vacancies = await tx.listVacancies();
    // 同じ送信キーの2回目（連続クリック・応答が届かなかった再送）は新しく作らない（職種の追加もしない）
    const saved = clientKey ? vacancies.find(x => x.client_key === clientKey) : null;
    if (saved) throw v.vacancyError(409, `この募集案件は既に登録済みです（${saved.code}。二重送信を防止しました）`, { code: "already_saved", vacancy_id: String(saved.id) });
    // 旧・職種別分析の集計先（旧職種マスタの職種）：入力した職種から決める。旧職種マスタに無い職種は、職種名のまま追加する（推測で別の職種にしない）
    const categories = await tx.listCategories();
    let categoryCreated = null;
    if (value.category_id) {
      if (!categories.some(c => String(c.id) === value.category_id)) throw v.vacancyError(400, "求人分析の職種が見つかりません");
    } else {
      // 照合は入力どおりの職種名（前後の空白だけ除く。連続する空白をまとめる前の値）で行い、完全に同じ名前を優先する
      const r = v.resolveCategory({ job_type: typeof body?.job_type === "string" ? body.job_type.trim() : value.job_type }, categories);
      if (r.ambiguous) throw v.vacancyError(409, `旧・職種別分析の職種に、「${value.job_type}」と同じ名前とみなす職種が複数あります（${r.ambiguous.join("・")}）。求人分析の「職種の管理」で名前を整理してから登録してください（保存していません）`, { code: "category_ambiguous", field_errors: { job_type: "同じ名前の職種が旧・職種別分析に複数あります（職種の管理で整理してください）" } });
      if (r.id) value.category_id = r.id;
      else {
        const name = m.validateCategoryName(r.create);
        if (categories.some(c => m.sameCategoryName(c.name, name))) throw v.vacancyError(409, "同じ名前の職種が既にあります。画面を読み込み直してください", { code: "stale" });
        const sort = categories.reduce((max, c) => Math.max(max, Number(c.sort_order) || 0), 0) + 10;
        const created = await tx.insertCategory({ name, sort_order: sort });
        await tx.insertCategoryEvent({ category_id: created.id, kind: "created", before: null, after: name, actor });
        value.category_id = String(created.id);
        categoryCreated = name;
      }
    }
    // 連番は「接頭文字＋登録日の年（下2桁）」ごと。過去の登録日なら、その年の系列の次の番号
    const prefix = v.codePrefixOf(value.department);
    const year = v.codeYearOf(value.registered_on);
    const seq = v.nextCodeSeq(vacancies, x => x.code_prefix === prefix && Number(x.code_year) === year);
    const row = await tx.insertVacancy({ ...value, code_prefix: prefix, code_year: year, code_seq: seq, code: v.vacancyCode(prefix, year, seq), client_key: clientKey, actor });
    await tx.insertVacancyEvent({ vacancy_id: row.id, seq: 1, kind: "created", before: null, after: { code: row.code, ...Object.fromEntries(v.VACANCY_FIELDS.map(k => [k, value[k] ?? null])) }, actor });
    await addLocation(tx, v, value.location, actor);
    return { id: String(row.id), version: row.version, code: row.code, category_id: value.category_id, category_created: categoryCreated };
  });
}

// 掲載回の社内管理番号：最初に募集案件に所属したときに、その募集案件の番号＋英字（その募集案件で採番した最大＋1）を付ける。
// 既に番号がある掲載回（所属の訂正・解除後を含む）は変更しない。求人原稿・実績の行は変更しない（番号の表に追記するだけ）
// clientKey：掲載回を登録した画面の送信キー（掲載回の追加だけ。同じキーの再送を、媒体・参照番号に関係なく止めるために記録する）
async function ensurePostingCode(tx, v, postingId, vacancyId, actor, clientKey = null) {
  if (vacancyId == null) return null;
  const codes = await tx.listPostingCodes();
  const has = codes.find(c => String(c.posting_id) === String(postingId));
  if (has) return has.code;
  const vacancy = await tx.getVacancy(vacancyId);
  if (!vacancy) throw v.vacancyError(404, "募集案件が見つかりません");
  const seq = v.nextCodeSeq(codes, c => String(c.vacancy_id) === String(vacancy.id));
  const code = v.postingCode(vacancy.code, seq);
  await tx.insertPostingCode({ posting_id: postingId, vacancy_id: vacancy.id, seq, code, client_key: clientKey, actor });
  return code;
}

async function lockedVacancy(tx, v, id, expectedVersion) {
  const row = await tx.getVacancy(id, { lock: true });
  if (!row) throw v.vacancyError(404, "募集案件が見つかりません");
  if (!Number.isInteger(expectedVersion) || expectedVersion !== Number(row.version))
    throw v.vacancyError(409, "他の画面で募集案件が変更されています。画面を読み込み直してください（今回の操作は保存していません）", { code: "stale" });
  return row;
}
const nextEventSeq = async (tx, id) => seqOf(await tx.listVacancyEvents(), "vacancy_id", id) + 1;

// ひも付けは履歴の最新行だけが有効。協力業者の応募を一般求人に移したり、黙って解除したりしない。
async function protectCoopLinks(tx, v, { vacancyId, postingId }) {
  const current = postingsService.currentLinks(await tx.listLinks());
  const parents = vacancyId ? v.currentVacancyOf(await tx.listVacancyLinks()) : null;
  const ids = new Set();
  for (const link of current.values()) {
    const related = postingId
      ? String(link.posting_id) === String(postingId)
      : String(link.vacancy_id ?? parents.get(String(link.posting_id))?.vacancy_id) === String(vacancyId);
    if (related) ids.add(String(link.candidate_id));
  }
  if (ids.size && (await tx.listCandidatesBasic()).some(c => (c.origin_coop ?? c.is_coop) && ids.has(String(c.id)))) {
    throw v.vacancyError(409, "協力業者の応募が紐づいています。先に応募者の求人を変更または解除してください", { code: "coop_linked" });
  }
}

async function updateVacancy(store, id, body, actor) {
  const [v] = await ensureReady(store);
  const value = v.validateVacancy(body, { today: v.todayTokyo() });
  return store.transaction(async tx => {
    await tx.lock();
    const row = await lockedVacancy(tx, v, id, Number(body?.expected_version));
    // 求人分析の職種（旧・職種別分析の集計先）は作成時に決めたまま変えない（職種名を編集しても、既存・新規の掲載回の集計先は同じ）
    value.category_id = String(row.category_id);
    if (row.recruit_class === "coop" && value.recruit_class !== "coop") {
      await protectCoopLinks(tx, v, { vacancyId: row.id });
    }
    const diff = v.vacancyDiff(row, value);
    if (!diff) throw v.vacancyError(400, "変更がありません");
    const updated = await tx.updateVacancy(row.id, Number(row.version), { ...value, status: row.status });
    if (!updated) throw v.vacancyError(409, "他の画面で募集案件が変更されています。画面を読み込み直してください", { code: "stale" });
    await tx.insertVacancyEvent({ vacancy_id: row.id, seq: await nextEventSeq(tx, row.id), kind: "updated", before: diff.before, after: diff.after,
      reason: typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null, actor });
    await addLocation(tx, v, value.location, actor);
    return { id: String(row.id), version: updated.version };
  });
}

// 掲載回の現在の状態（NKS内部）と次の連番
async function postingState(tx, p, postingId) {
  return p.visibilityState((await tx.listVisibility()).filter(x => String(x.posting_id) === String(postingId)));
}
// 掲載回をNKS内部で終了する。終了日が直前の切替日より前の場合は、日付を変えずに止める（履歴の日付の食い違いを作らない）
async function endPosting(tx, p, postingId, date, reason, actor) {
  const st = await postingState(tx, p, postingId);
  if (st.current === "ended") return false;
  if (st.since && date < st.since) {
    const posting = (await tx.listPostings()).find(x => String(x.id) === String(postingId));
    throw Object.assign(new Error(`終了日（${date}）が、「${posting?.title || "求人#" + postingId}」の直前の切替日（${st.since}）より前です。終了日を確認してください`), { status: 400, code: "invalid" });
  }
  await tx.insertVisibility({ posting_id: postingId, seq: st.seq + 1, previous_visibility: st.current, visibility: "ended", effective_date: date, reason, actor });
  return true;
}
const currentPostingsOf = async (tx, v, vacancyId) => {
  const cur = v.currentVacancyOf(await tx.listVacancyLinks());
  return [...cur].filter(([, x]) => x.vacancy_id === String(vacancyId)).map(([pid]) => pid);
};
function validDate(v, value, today, label) {
  const date = value == null || value === "" ? today : value;
  if (!v.isDate(date)) throw v.vacancyError(400, `${label}は西暦4桁の正しい日付で入力してください`);
  if (date > today) throw v.vacancyError(400, `${label}は本日以前の日付を入力してください`);
  return date;
}

// 募集終了：「○○のすべての募集を終了しますか？」の確認後、配下の未終了の掲載回を同じトランザクションで内部終了にする
async function closeVacancy(store, id, body, actor) {
  const [v, p] = await ensureReady(store);
  if (body?.confirm !== true) throw v.vacancyError(400, "すべての募集を終了してよいか確認してください", { code: "confirm_required" });
  const today = v.todayTokyo();
  const date = validDate(v, body?.effective_date, today, "終了日");
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  return store.transaction(async tx => {
    await tx.lock();
    const row = await lockedVacancy(tx, v, id, Number(body?.expected_version));
    if (row.status === "closed") throw v.vacancyError(409, "この募集案件は既に募集終了です。画面を読み込み直してください", { code: "stale" });
    const ended = [];
    for (const pid of await currentPostingsOf(tx, v, row.id)) {
      if (await endPosting(tx, p, pid, date, `募集案件「${row.title}」の募集終了に伴う内部終了${reason ? "（" + reason + "）" : ""}`.slice(0, 500), actor)) ended.push(pid);
    }
    const updated = await tx.updateVacancy(row.id, Number(row.version), { ...row, status: "closed" });
    if (!updated) throw v.vacancyError(409, "他の画面で募集案件が変更されています。画面を読み込み直してください", { code: "stale" });
    await tx.insertVacancyEvent({ vacancy_id: row.id, seq: await nextEventSeq(tx, row.id), kind: "closed", before: { status: "open" }, after: { status: "closed" },
      detail: { effective_date: date, ended_posting_ids: ended }, reason, actor });
    return { id: String(row.id), version: updated.version, ended_posting_ids: ended };
  });
}

// 再開：募集案件だけを募集中に戻す。過去の掲載回は再公開しない（個別に選んで確認して再開する）
async function reopenVacancy(store, id, body, actor) {
  const [v] = await ensureReady(store);
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  return store.transaction(async tx => {
    await tx.lock();
    const row = await lockedVacancy(tx, v, id, Number(body?.expected_version));
    if (row.status === "open") throw v.vacancyError(409, "この募集案件は既に募集中です。画面を読み込み直してください", { code: "stale" });
    const updated = await tx.updateVacancy(row.id, Number(row.version), { ...row, status: "open" });
    if (!updated) throw v.vacancyError(409, "他の画面で募集案件が変更されています。画面を読み込み直してください", { code: "stale" });
    await tx.insertVacancyEvent({ vacancy_id: row.id, seq: await nextEventSeq(tx, row.id), kind: "reopened", before: { status: "closed" }, after: { status: "open" }, reason, actor });
    return { id: String(row.id), version: updated.version };
  });
}

// ---------- 掲載回の追加（掲載内容の登録） ----------

const randomKey = () => crypto.randomBytes(9).toString("base64url");

// 新しい掲載回（求人ID・URL単位）を募集案件に追加する。既に掲載回がある場合は、旧掲載の扱い（A：終了して新しく掲載／B：同時に掲載）を必須にする。
// A は確認後に旧掲載をNKS内部で終了する。どちらも旧掲載と新しい掲載の関係・日付・理由を履歴に残す（外部媒体には何も送らない）
async function addPosting(store, vacancyId, body, actor) {
  const [v, p] = await ensureReady(store);
  const head = p.validateNewPosting({ ...body, category_id: "0", visibility: null });
  const raw = { ...(body || {}) };
  const today = v.todayTokyo();
  const start = validDate(v, body?.effective_date, today, "掲載開始日");
  return store.transaction(async tx => {
    await tx.lock();
    const vacancy = await tx.getVacancy(vacancyId, { lock: true });
    if (!vacancy) throw v.vacancyError(404, "募集案件が見つかりません");
    if (vacancy.status !== "open") throw v.vacancyError(409, "この募集案件は募集終了です。掲載回を追加する場合は、先に募集案件を再開してください", { code: "vacancy_closed" });
    // 求人タイトルが未入力なら募集案件の管理用タイトルを使う（未入力の項目があっても保存できる）
    const postings = await tx.listPostings();
    head.media = p.canonicalMedia(head.media, postings.map(x => x.media));
    // 求人ID・参照番号が無い掲載回は、画面ごとの送信キー（client_key）で採番する（連続クリック・再送で同じ掲載回を二重に作らない）。
    // 再送の判定は、旧掲載の扱いの確認より先に行う（1回目の保存で旧掲載が終了・追加済みでも、再送は「登録済み」として返す）
    const clientKey = postingsService.clientKeyOf(body);
    // 同じ送信キーで登録済みの掲載回（媒体・参照番号を変えた再送も含む）は、新しく作らない
    const sent = clientKey ? (await tx.listPostingCodes()).find(c => c.client_key === clientKey) : null;
    if (sent) throw v.vacancyError(409, `この掲載内容は既に登録済みです（${sent.code}。二重送信を防止しました）`, { code: "already_saved", posting_id: String(sent.posting_id) });
    const external_key = p.externalKeyFor(head.job_id, clientKey || randomKey());
    const dup = postings.find(x => p.mediaMatchKey(x.media) === p.mediaMatchKey(head.media) && x.external_key === external_key);
    if (dup && clientKey && !head.job_id) throw v.vacancyError(409, `この掲載内容は既に登録済みです（求人#${dup.id}。二重送信を防止しました）`, { code: "already_saved", posting_id: String(dup.id) });
    const rev = p.validateRevision({ ...raw, title: typeof raw.title === "string" && raw.title.trim() ? raw.title : vacancy.title, change_summary: null, change_reason: null });
    const visibility = await tx.listVisibility();
    const open = [];
    for (const pid of await currentPostingsOf(tx, v, vacancy.id)) {
      if (p.visibilityState(visibility.filter(x => String(x.posting_id) === pid)).current !== "ended") open.push(pid);
    }
    const relation = v.validateRelation(body?.relation, open);
    if (dup) throw v.vacancyError(409, `この媒体・求人IDの掲載回は既に登録されています（求人#${dup.id}「${dup.title || dup.job_id}」）。求人IDが同じ掲載は同じ掲載回です。原稿を変更する場合は、その掲載回に新しい版を追加してください`, { code: "duplicate", posting_id: String(dup.id) });
    // 求人ID（URL）・求人URLが同じ掲載回（同じ求人）を二重に登録しない
    const revisions = await tx.listRevisions();
    const sameJob = postingsService.mediaJobDuplicate(p, postings, revisions, head.media, rev.media_job_id);
    if (sameJob) throw postingsService.duplicateMediaJobError(p, sameJob, rev.media_job_id);
    const sameUrl = postingsService.urlDuplicate(postings, revisions, rev.url);
    if (sameUrl) throw postingsService.duplicateUrlError(p, sameUrl, revisions);
    const posting = await tx.insertPosting({ category_id: vacancy.category_id, media: head.media, external_key, job_id: head.job_id, title: rev.title, actor });
    await tx.insertRevision({ ...rev, posting_id: posting.id, revision_no: 1, actor });
    await tx.insertVisibility({ posting_id: posting.id, seq: 1, previous_visibility: null, visibility: "public", effective_date: start, reason: null, actor });
    await tx.insertVacancyLink({ posting_id: posting.id, seq: 1, vacancy_id: vacancy.id, reason: "掲載回の追加", actor });
    const code = await ensurePostingCode(tx, v, posting.id, vacancy.id, actor, clientKey);
    const ended = [];
    for (const old of relation.old_posting_ids) {
      if (relation.mode === "replace" && await endPosting(tx, p, old, start, `新しい掲載（求人#${posting.id}）への切替による内部終了${relation.reason ? "（" + relation.reason + "）" : ""}`.slice(0, 500), actor)) ended.push(old);
      await tx.insertSuccession({ vacancy_id: vacancy.id, old_posting_id: old, new_posting_id: posting.id, mode: relation.mode, decided_on: start, reason: relation.reason, actor });
    }
    return { id: String(posting.id), vacancy_id: String(vacancy.id), code, ended_posting_ids: ended, mode: relation.mode };
  });
}

// ---------- 求人ID・参照番号の後からの登録 ----------
// 求人IDなしで登録した掲載回に、後で確認した求人ID・参照番号（Indeed のCSVの参照番号など）を1回だけ対応付ける（CSV取込の照合に使う）。
// 求人原稿の行は変更せず、対応の記録を追記する。登録済みの求人IDの変更・削除はしない（求人IDが変わった掲載は新しい掲載回）
async function addPostingJobId(store, postingId, body, actor) {
  const [v, p] = await ensureReady(store);
  const jobId = typeof body?.job_id === "string" ? body.job_id.trim() : "";
  if (!jobId) throw v.vacancyError(400, "求人ID・参照番号を入力してください");
  if (jobId.length > 200) throw v.vacancyError(400, "求人ID・参照番号は200文字以内で入力してください");
  if (body?.confirm !== true) throw v.vacancyError(400, "登録内容を確認してください（登録後は変更できません）", { code: "confirm_required" });
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  return store.transaction(async tx => {
    await tx.lock();
    const postings = await tx.listPostings();
    const posting = postings.find(x => String(x.id) === String(postingId));
    if (!posting) throw v.vacancyError(404, "掲載回が見つかりません");
    if (posting.job_id) throw v.vacancyError(409, `この掲載回には求人ID・参照番号（${posting.job_id}）が登録済みです。変更はできません（求人IDが変わった掲載は新しい掲載回として登録してください）`, { code: "job_id_exists" });
    const external_key = p.externalKeyFor(jobId, "unused");
    const dup = postings.find(x => String(x.id) !== String(posting.id) && p.mediaMatchKey(x.media) === p.mediaMatchKey(posting.media) && x.external_key === external_key);
    if (dup) throw v.vacancyError(409, `求人ID・参照番号「${jobId}」は、既に求人#${dup.id}「${dup.title || ""}」に登録されています。同じ求人の場合は、そちらの掲載回を使ってください`, { code: "duplicate", posting_id: String(dup.id) });
    await tx.insertPostingJobId({ posting_id: posting.id, media: posting.media, job_id: jobId, external_key, reason, actor });
    return { id: String(posting.id), job_id: jobId };
  });
}

// ---------- 既存の掲載回の所属（移行・訂正） ----------
// 所属の履歴を追記するだけ（求人原稿・版・掲載状態・実績・取込履歴は変更しない）。
// 旧職種（求人原稿の職種）と募集案件の職種が違う場合は、確認（confirm_category）を必須にする。旧・職種別分析は従来の職種のまま集計される
async function assignPosting(store, postingId, body, actor) {
  const [v] = await ensureReady(store);
  const target = body?.vacancy_id == null || body.vacancy_id === "" ? null : String(body.vacancy_id);
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  return store.transaction(async tx => {
    await tx.lock();
    const posting = (await tx.listPostings()).find(x => String(x.id) === String(postingId));
    if (!posting) throw v.vacancyError(404, "掲載回（求人）が見つかりません");
    const links = await tx.listVacancyLinks();
    const cur = v.currentVacancyOf(links).get(String(posting.id));
    const seq = cur?.seq ?? 0;
    if (Number(body?.expected_seq) !== seq) throw v.vacancyError(409, "この掲載回の所属が他の画面で変更されています。画面を読み込み直してください", { code: "stale" });
    if ((cur?.vacancy_id ?? null) === target) throw v.vacancyError(400, "所属に変更がありません");
    if (target == null && !reason) throw v.vacancyError(400, "所属を解除する理由を入力してください");
    if (cur && !reason) throw v.vacancyError(400, "所属を変更する理由を入力してください（訂正の履歴に残ります）");
    const vacancy = target == null ? null : await tx.getVacancy(target);
    if (target != null) {
      if (!vacancy) throw v.vacancyError(404, "募集案件が見つかりません");
      if (String(vacancy.category_id) !== String(posting.category_id) && body?.confirm_category !== true) {
        const cats = await tx.listCategories();
        const name = id => cats.find(c => String(c.id) === String(id))?.name || "不明";
        throw v.vacancyError(409, `この掲載回の旧職種は「${name(posting.category_id)}」、募集案件の職種は「${name(vacancy.category_id)}」です。所属させても、旧・職種別分析では従来の「${name(posting.category_id)}」のまま集計されます（実績の職種は変更しません）。確認してから所属させてください`, { code: "category_mismatch" });
      }
    }
    if (cur?.vacancy_id && vacancy?.recruit_class !== "coop") {
      await protectCoopLinks(tx, v, { postingId: posting.id });
    }
    await tx.insertVacancyLink({ posting_id: posting.id, seq: seq + 1, vacancy_id: target, reason: reason || "既存の求人原稿の移行", actor });
    // 番号の無い掲載回（既存の未所属の求人）は、所属させた募集案件で採番する。番号がある掲載回は訂正しても変えない
    const code = await ensurePostingCode(tx, v, posting.id, target, actor);
    return { posting_id: String(posting.id), vacancy_id: target, seq: seq + 1, code };
  });
}

// 旧掲載と新しい掲載の関係の記録（既存データの移行用。どちらも同じ募集案件に属していること。旧掲載の状態は変更しない）
async function addSuccession(store, vacancyId, body, actor) {
  const [v] = await ensureReady(store);
  if (!Object.hasOwn(v.SUCCESSION_MODES, body?.mode)) throw v.vacancyError(400, "旧掲載の扱い（終了して切替／同時掲載）を選択してください");
  const today = v.todayTokyo();
  const date = validDate(v, body?.decided_on, today, "切替日・追加日");
  const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
  if (!reason) throw v.vacancyError(400, "関係を記録する根拠（理由）を入力してください");
  const oldId = String(body?.old_posting_id ?? ""); const newId = String(body?.new_posting_id ?? "");
  if (!oldId || oldId === newId) throw v.vacancyError(400, "旧掲載と新しい掲載を選択してください");
  return store.transaction(async tx => {
    await tx.lock();
    const vacancy = await tx.getVacancy(vacancyId);
    if (!vacancy) throw v.vacancyError(404, "募集案件が見つかりません");
    const mine = await currentPostingsOf(tx, v, vacancy.id);
    if (!mine.includes(oldId) || !mine.includes(newId)) throw v.vacancyError(409, "旧掲載・新しい掲載のどちらかが、この募集案件の掲載回ではありません", { code: "stale" });
    if ((await tx.listSuccessions()).some(s => (String(s.old_posting_id) === oldId && String(s.new_posting_id) === newId) || (String(s.old_posting_id) === newId && String(s.new_posting_id) === oldId)))
      throw v.vacancyError(409, "この2つの掲載回の関係は既に記録されています", { code: "duplicate" });
    await tx.insertSuccession({ vacancy_id: vacancy.id, old_posting_id: oldId, new_posting_id: newId, mode: body.mode, decided_on: date, reason, actor });
    return { ok: true };
  });
}

// ---------- 公開ページからの取得（利用規約・robots.txt・認証を回避しない） ----------
// 許可した媒体（JOB_FETCH_ALLOWED_HOSTS）のURLだけ、ログインなしの1回のGETで取得し、robots.txt で許可されている場合だけ本文を読む。
// 取得した内容は仮入力（保存は利用者の確認後）。私的なネットワーク（社内・localhost等）へのアクセスはしない（検証用の明示指定を除く）
const MAX_BYTES = 2 * 1024 * 1024;
const AGENT = "nks-recruit-manager";
function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224 || (a === 100 && b >= 64 && b <= 127);
  }
  const x = ip.toLowerCase();
  return x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80") || x.startsWith("::ffff:");
}
// 確認済みのIPアドレスに接続先を固定した1回のGET（名前解決をやり直さない＝検査後に接続先を内部のアドレスへ変えられない）。
// リダイレクトは追わない。上限サイズを超えたら途中までの内容は使わず失敗にする
function pinnedRequest(url, address, { timeoutMs = 8000 } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const done = value => { if (!settled) { settled = true; resolve(value); } };
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, path: u.pathname + u.search, method: "GET", servername: u.hostname, timeout: timeoutMs,
      headers: { "User-Agent": `${AGENT}/1.0`, Accept: "text/html,text/plain;q=0.9" },
      lookup: (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address: address.address, family: address.family }]) : cb(null, address.address, address.family)),
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); done({ status: res.statusCode, redirect: true, text: "" }); return; }
      const chunks = []; let size = 0;
      res.on("data", c => { size += c.length; if (size > MAX_BYTES) { done({ status: res.statusCode, tooLarge: true, text: "" }); req.destroy(); } else chunks.push(c); });
      res.on("end", () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", () => done({ status: 0, error: true, text: "" }));
    });
    req.on("timeout", () => { done({ status: 0, error: true, text: "" }); req.destroy(); });
    req.on("error", () => done({ status: 0, error: true, text: "" }));
    req.end();
  });
}
const failure = (code, message) => ({ ok: false, code, message, fields: {}, found: [] });
async function fetchContent(body, { allowedHosts = [], allowPrivate = false, lookup = dns.lookup, request = pinnedRequest } = {}) {
  const [v] = await libs();
  const policy = v.fetchPolicy(body?.url, allowedHosts);
  if (!policy.ok) return failure(policy.code, policy.message);
  const u = new URL(policy.url);
  const addrs = await lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length || (!allowPrivate && addrs.some(a => privateAddress(a.address))))
    return failure("not_allowed", "このURLの接続先は取得できません。求人の文章を貼り付けて抽出してください");
  const address = { address: addrs[0].address, family: addrs[0].family || (net.isIPv6(addrs[0].address) ? 6 : 4) };
  try {
    const robots = await request(`${u.protocol}//${u.host}/robots.txt`, address);
    const robotsText = robots.tooLarge || robots.error || robots.redirect ? null : robots.status >= 200 && robots.status < 300 ? robots.text : robots.status >= 400 && robots.status < 500 ? "" : null;
    if (robotsText == null) return failure("robots_unavailable", "robots.txt を確認できなかったため取得しませんでした。求人の文章を貼り付けて抽出してください");
    if (!v.robotsAllows(robotsText, u.pathname + u.search, AGENT))
      return failure("robots_disallow", "このページは robots.txt で自動取得が許可されていないため取得しませんでした。求人の文章を貼り付けて抽出してください");
    const page = await request(policy.url, address);
    if (page.redirect) return failure("redirect", "ページが別のURLへ移動しているため取得しませんでした（ログインが必要なページの可能性があります）。求人の文章を貼り付けて抽出してください");
    if (page.tooLarge) return failure("too_large", "ページが大きすぎるため取得しませんでした。求人の文章を貼り付けて抽出してください");
    if (page.status === 401 || page.status === 403) return failure("auth_required", "このページはログインまたはアクセス許可が必要なため取得しません。求人の文章を貼り付けて抽出してください");
    if (page.error || page.status < 200 || page.status >= 300) return failure("http_error", `ページを取得できませんでした${page.status ? `（${page.status}）` : ""}`);
    // ログイン画面（パスワードの入力欄があるページ）は取得しない
    if (/<input[^>]+type\s*=\s*["']?password/i.test(page.text)) return failure("auth_required", "ログインが必要なページのため取得しません。求人の文章を貼り付けて抽出してください");
    const fromLd = v.extractJobPosting(page.text);
    if (fromLd.found.length) return { ok: true, source: "json-ld", ...fromLd };
    const fromText = v.parseJobText(v.htmlToText(page.text.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")));
    return { ok: true, source: "text", ...fromText };
  } catch {
    return { ok: false, code: "fetch_failed", message: "ページを取得できませんでした。求人の文章を貼り付けて抽出してください", fields: {}, found: [] };
  }
}

module.exports = {
  overview, detail, candidates, createVacancy, updateVacancy, closeVacancy, reopenVacancy, addPosting, assignPosting, addSuccession, fetchContent, addPostingJobId,
  applicantsByVacancy, readData, ensurePostingCode, privateAddress, pinnedRequest, UNAVAILABLE_MESSAGE,
};
