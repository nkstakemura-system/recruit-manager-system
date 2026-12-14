"use strict";
const flow = require("./selectionFlow");

// 受付・求人・個人情報は1件のまま。意味が変わる列だけを退避して同じ行に戻す。
// 社員の選考イベントは一切書き換えない。商談を面接、稼働予定を入社予定として扱わない。
const fields = [...flow.MIRROR_FIELDS, "name_kana", "company_name", "internal_contact",
  "subcontract_status", "qa_1", "qa_2", "interview_2_memo", "contact_history"];
const count = c => c.route_state?.moves.length ?? 0;
const originalCoop = c => c.route_state?.moves[0].from_coop ?? (c.is_coop === true);
const dates = new Set(["interview_1_date", "interview_2_date", "expected_join_date", "offer_date"]);
const stale = () => flow.selectionError(409, "進捗が変更されました。画面を読み込み直してください。", { code: "route_stale" });
const unavailable = () => flow.selectionError(503, "移行機能の準備ができていません。", { code: "route_unavailable" });

function allowed(c, today = flow.todayTokyo()) {
  if (c.is_deleted || c.is_retired || (flow.ymd(c.retirement_date) && flow.ymd(c.retirement_date) <= today)) return false;
  return c.is_coop ? ["1", "2", "9"].includes(String(c.status))
    : ["1", "2", "3", "4"].includes(String(c.status)) && !c.offer_date && !c.expected_join_date;
}

// 一覧には退避中の面接メモ・連絡履歴や操作者等を返さない。
function display(row, detail = false) {
  const { route_state: state, row_version, ...c } = row;
  const extra = {};
  if (detail && Object.hasOwn(row, "route_state")) {
    extra.route_version = row_version;
    extra.can_transfer = allowed(row);
  }
  if (!state) return { ...c, ...extra };
  const { moves, paused } = state;
  if (detail) {
    extra.route_moves = moves;
    extra.paused = { interviews: state.interviews, status: paused.status, name_kana: paused.name_kana,
      interview_1_date: paused.interview_1_date, interview_2_date: paused.interview_2_date,
      expected_join_date: paused.expected_join_date, internal_contact: paused.internal_contact };
  }
  return { ...c, ...extra, origin_coop: originalCoop(row), route_count: moves.length,
    employee_interview_1_date: (c.is_coop ? paused : c).interview_1_date ?? null };
}

// PUT は移行には使わない。移行前の別タブや二度の移行をまたいだ古い保存も拒否。
function guardPut(current, body, nextCoop) {
  const n = count(current);
  if ((body.route_count ?? 0) !== n || (n && nextCoop !== current.is_coop)) throw stale();
  if (n && current.is_coop && Object.hasOwn(body, "status") && !["1","2","9"].includes(String(body.status)))
    throw flow.selectionError(400, "協力業者の進捗を選択してください。");
}

function snapshot(c) {
  return Object.fromEntries(fields.map(k => [k, dates.has(k) ? flow.ymd(c[k]) : c[k] ?? null]));
}
function firstState(toCoop, kana) {
  const next = snapshot({});
  return { ...next, status: "1", name_kana: toCoop ? "個人事業主" : kana,
    qa_1: [], qa_2: [], contact_history: [] };
}
function prepare(c, log, body, actor, now = new Date()) {
  if (!c) throw flow.selectionError(404, "応募者が見つかりません。");
  if (!Object.hasOwn(c, "route_state")) throw unavailable();
  const from = c.is_coop === true;
  if (body?.to_coop !== !from || body.expected_count !== count(c) ||
      !c.row_version || body.expected_version !== c.row_version) throw stale();
  const today = flow.todayTokyo(now);
  if (!allowed(c, today)) throw flow.selectionError(409, "この進捗からは移行できません。");
  const moves = c.route_state?.moves ?? [];
  const date = body.date;
  if (!flow.isDate(date) || date > today || date < (flow.ymd(c.applied_at) || "") ||
      date < (moves.at(-1)?.date || "")) throw flow.selectionError(400, "移行日は受付日・前回の移行日以降、本日までで指定してください。");
  const note = typeof body.note === "string" ? body.note.trim() : "";
  const kana = typeof body.kana === "string" ? body.kana.trim() : "";
  if (note.length > 300 || kana.length > 100) throw flow.selectionError(400, "移行メモまたはフリガナが長すぎます。");
  for (const field of dates) if (flow.unreadableDate(c[field])) throw flow.selectionError(409, "元の日付を確認してください。");

  const next = c.route_state?.paused ?? firstState(!from, kana);
  const employee = from ? next : c;
  const steps = log.length ? flow.effectiveSteps(log) : flow.legacyEvents(employee);
  const all = log.length ? log.filter(e => !flow.META_KINDS.includes(e.kind)) : steps;
  if ((from && !moves.length && log.length) || flow.syncIssues(employee, steps, all, log).length ||
      steps.some(e => ["offer", "join_planned", "joined", "declined", "no_contact", "rejected"].includes(e.kind)))
    throw flow.selectionError(409, "選考履歴と進捗を確認してください。移行は行っていません。");
  if (steps.some(e => ["interview_completed", "document_received"].includes(e.kind) && e.event_date > date))
    throw flow.selectionError(400, "移行日は面接実施日・書類到着日以降にしてください。");
  const move = { date, from_coop: from, note, actor, recorded_at: now.toISOString(),
    stage: from ? ({"1":"受付","2":"担当者設定","9":"完了"})[String(c.status)]
      : steps.length ? flow.stepLabel(steps.at(-1)) : "受付" };
  const interviews = from ? [] : steps.filter(e => e.kind.startsWith("interview_"))
    .map(e => ({ label: flow.stepLabel(e), date: e.event_date }));
  return { ...next, is_coop: !from, route_state: { moves: [...moves, move], paused: snapshot(c), interviews } };
}

async function transfer(store, id, body, actor) {
  if (!(await store.ready())) throw unavailable();
  return store.transaction(async tx => {
    const row = await tx.lockRoute(id);
    if (!row) throw flow.selectionError(404, "応募者が見つかりません。");
    const patch = prepare(row, await tx.listEvents(id), body, actor);
    await tx.saveRoute(id, patch);
    return { id: row.id, is_coop: patch.is_coop, route_count: count(patch) };
  });
}

module.exports = { fields, count, originalCoop, display, guardPut, prepare, transfer };
