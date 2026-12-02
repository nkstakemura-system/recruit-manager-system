"use strict";
// 求人マーケティング分析（第4弾）の読み書き手順。保存先（PostgreSQL / テスト・プレビュー用メモリ）は store で差し替える。
// 実績は追記のみ：修正は新しい行が旧行を置き換え（supersedes_id）、取消は void 行を追記する。元の行は変更しない。
// 掲載状態（無料・有料・不明・募集停止）も変更日つきの追記専用の履歴。職種全体の現在の状態が「募集停止」かどうかと、職種の募集状態（is_active）をそろえる。
// 書き込みは1トランザクション内で直列化（store.lock）してから、重複・期間の重なりを判定する。
// 応募者・採用経費・部長会・モバイルのテーブルと集計には触れない。
let shared;
let vacancyShared;
const lib = () => (shared ||= import("../shared/jobMarketing.mjs"));
// CSV取込のエラーコード（第6弾）。判定コード → 利用者向けのコード（CSV-E001〜E012）
const vlib = () => (vacancyShared ||= import("../shared/jobVacancies.mjs"));

const UNAVAILABLE_MESSAGE = "求人分析のテーブルが未作成のため、求人分析は使用できません";

async function ensureReady(store) {
  const m = await lib();
  if (!(await store.ready())) throw m.marketingError(503, UNAVAILABLE_MESSAGE, { code: "marketing_unavailable" });
  return m;
}

async function overview(store) {
  const m = await lib();
  if (!(await store.ready())) return { ready: false, as_of: m.todayTokyo(), categories: [], records: [], imports: [], references: [], category_events: [], postings: [], plan_events: [] };
  return store.transaction(async tx => ({
    ready: true,
    as_of: m.todayTokyo(),
    categories: await tx.listCategories(),
    category_events: await tx.listCategoryEvents(),
    postings: await tx.listPostings(),
    plan_events: m.planEventStates(await tx.listPlanEvents()),
    records: m.recordStates(await tx.listRecords()),
    imports: await tx.listImports(),
    references: (await tx.listReferences()).filter(r => !r.is_deleted),
  }));
}

// ---------- 職種 ----------

async function createCategory(store, body, actor) {
  const m = await ensureReady(store);
  const name = m.validateCategoryName(body?.name);
  return store.transaction(async tx => {
    await tx.lock();
    const list = await tx.listCategories();
    if (list.some(c => m.sameCategoryName(c.name, name))) throw m.marketingError(409, "同じ名前の職種が既にあります");
    const sort = list.reduce((max, c) => Math.max(max, Number(c.sort_order) || 0), 0) + 10;
    const created = await tx.insertCategory({ name, sort_order: sort });
    await tx.insertCategoryEvent({ category_id: created.id, kind: "created", before: null, after: name, actor });
    return created;
  });
}

// 名称変更・募集停止・再開。実績はIDで関連付けているため、名称を変えても過去実績は保たれる
async function updateCategory(store, id, body, actor) {
  const m = await ensureReady(store);
  return store.transaction(async tx => {
    await tx.lock();
    const list = await tx.listCategories();
    const current = list.find(c => String(c.id) === String(id));
    if (!current) throw m.marketingError(404, "職種が見つかりません");
    const changes = {};
    if (body && Object.hasOwn(body, "name")) {
      const name = m.validateCategoryName(body.name);
      if (name !== current.name) {
        if (list.some(c => String(c.id) !== String(id) && m.sameCategoryName(c.name, name))) throw m.marketingError(409, "同じ名前の職種が既にあります");
        changes.name = name;
        await tx.insertCategoryEvent({ category_id: current.id, kind: "renamed", before: current.name, after: name, actor });
      }
    }
    if (body && Object.hasOwn(body, "is_active")) {
      if (typeof body.is_active !== "boolean") throw m.marketingError(400, "募集状態が正しくありません");
      if (body.is_active !== current.is_active) {
        changes.is_active = body.is_active;
        await tx.insertCategoryEvent({ category_id: current.id, kind: body.is_active ? "resumed" : "paused", before: null, after: null, actor });
        // 掲載状態の履歴にも本日付で記録する（再開後の掲載方法は分からないため「不明」）
        const today = m.todayTokyo();
        const status = (await currentStatus(tx, m, current.id, today))?.status;
        if (!body.is_active && status !== "stopped")
          await tx.insertPlanEvent({ kind: "change", category_id: current.id, posting_id: null, status: "stopped", effective_date: today, note: "職種の管理から募集停止", actor });
        if (body.is_active && status === "stopped")
          await tx.insertPlanEvent({ kind: "change", category_id: current.id, posting_id: null, status: "unknown", effective_date: today, note: "職種の管理から募集再開（掲載方法は未設定）", actor });
      }
    }
    if (!Object.keys(changes).length) return current;
    return tx.updateCategory(current.id, changes);
  });
}

// ---------- 掲載状態 ----------

async function currentStatus(tx, m, categoryId, date) {
  return m.planResolver(m.planEventStates(await tx.listPlanEvents()))(categoryId, null, date);
}

// 職種全体の本日時点の掲載状態に合わせて、募集中／停止中をそろえる（有効な履歴が無くなった場合は募集中に戻す）
async function syncCategoryActive(tx, m, category, actor) {
  const status = (await currentStatus(tx, m, category.id, m.todayTokyo()))?.status;
  const shouldBeActive = status !== "stopped";
  if (category.is_active === shouldBeActive) return;
  await tx.updateCategory(category.id, { is_active: shouldBeActive });
  await tx.insertCategoryEvent({ category_id: category.id, kind: shouldBeActive ? "resumed" : "paused", before: null, after: null, actor });
}

// 掲載状態の変更（無料→有料など）。変更前の実績・履歴はそのまま残る
async function savePlanEvent(store, body, actor) {
  const m = await ensureReady(store);
  const value = m.validatePlanEvent(body);
  // 予定日の登録はしない（到来時に職種の募集状態と食い違うため）
  if (value.effective_date > m.todayTokyo()) throw m.marketingError(400, `${value.status === "paid" ? "有料掲載開始日" : "変更日"}は本日以前の日付を入力してください`);
  return store.transaction(async tx => {
    await tx.lock();
    const category = (await tx.listCategories()).find(c => String(c.id) === value.category_id);
    if (!category) throw m.marketingError(404, "職種が見つかりません");
    if (value.posting_id && !(await tx.listPostings()).some(p => String(p.id) === value.posting_id && String(p.category_id) === value.category_id))
      throw m.marketingError(400, "この職種の求人原稿ではありません");
    const id = await tx.insertPlanEvent({ kind: "change", ...value, actor });
    if (!value.posting_id) await syncCategoryActive(tx, m, category, actor);
    return { id: String(id) };
  });
}

async function voidPlanEvent(store, id, body, actor) {
  const m = await ensureReady(store);
  const reason = String(body?.reason || "").trim();
  if (!reason) throw m.marketingError(400, "取消の理由を入力してください");
  return store.transaction(async tx => {
    await tx.lock();
    const target = m.planEventStates(await tx.listPlanEvents()).find(e => String(e.id) === String(id) && e.state === "active");
    if (!target) throw m.marketingError(409, "この変更は既に取消されているか、見つかりません。画面を読み込み直してください", { code: "stale" });
    await tx.insertPlanEvent({ kind: "void", category_id: target.category_id, supersedes_id: target.id, reason: reason.slice(0, m.LIMITS.reason), actor });
    const category = (await tx.listCategories()).find(c => String(c.id) === String(target.category_id));
    if (!target.posting_id && category) await syncCategoryActive(tx, m, category, actor);
    return { ok: true };
  });
}

// ---------- 実績 ----------

// 登録前の判定。conflicts（重なる有効な記録）は、置き換え（replace_ids）か、理由付きの重複登録（allow_overlap）で解消する。
// 期間が完全に同じ記録は二重計上を防ぐため重複登録できない（置き換えのみ）。
function resolvePlan(m, active, categories, entries, postings = []) {
  const planned = [];
  const problems = [];
  const claimed = new Set(); // 同じ登録内で、先の記録が置き換える旧記録（1つの旧記録は1回だけ置き換える）
  entries.forEach((entry, index) => {
    const { record } = entry;
    const category = categories.find(c => String(c.id) === String(record.category_id));
    if (!category) { problems.push({ index, code: "category", message: "職種が見つかりません" }); return; }
    if (record.posting_id && !String(record.posting_id).startsWith("pending:")
      && !postings.some(p => String(p.id) === String(record.posting_id) && String(p.category_id) === String(record.category_id))) {
      problems.push({ index, code: "posting", message: "この職種の求人原稿ではありません" });
      return;
    }
    const replaceIds = (entry.replace_ids || []).map(String);
    for (const rid of replaceIds) {
      const target = active.find(r => String(r.id) === rid);
      // 職種の登録先を誤った記録の修正もできるよう、置き換え先の職種は問わない
      if (!target) { problems.push({ index, code: "stale", message: "置き換え対象の記録が既に修正・取消されています。画面を読み込み直してください" }); return; }
    }
    const twice = replaceIds.filter(id => claimed.has(id));
    if (twice.length) { problems.push({ index, code: "replace_twice", message: `記録（${twice.map(id => "#" + id).join("、")}）は、この取込の別の求人で置き換えます。同じ記録は1回だけ置き換えられます` }); return; }
    // 先の記録が置き換える旧記録は、後の記録との重なりの判定から除く
    const others = [...active.filter(r => !claimed.has(String(r.id))), ...planned.map(p => ({ ...p.record, id: `new-${p.index}` }))];
    const conflicts = m.findConflicts(others, record, replaceIds);
    const same = conflicts.filter(c => c.type === "same_period");
    if (same.length) {
      problems.push({ index, code: "same_period", message: `${m.periodLabel(record.period_start, record.period_end)}は同じ期間の記録が既にあります。二重計上を防ぐため、既存の記録を置き換えてください`, conflicts });
      return;
    }
    if (conflicts.length && !entry.allow_overlap) {
      problems.push({ index, code: "overlap", message: `${m.periodLabel(record.period_start, record.period_end)}は期間が重なる記録があります（合算はしません）`, conflicts });
      return;
    }
    if (conflicts.length && !String(entry.overlap_reason || "").trim()) {
      problems.push({ index, code: "overlap_reason", message: "期間が重なったまま登録する理由を入力してください", conflicts });
      return;
    }
    for (const id of replaceIds) claimed.add(id);
    planned.push({ index, record, replaceIds, conflicts, overlapReason: conflicts.length ? String(entry.overlap_reason).trim().slice(0, m.LIMITS.reason) : null });
  });
  return { planned, problems };
}

function normalizeEntry(m, raw, defaults = {}) {
  const record = m.normalizeRecord({ ...raw?.record, ...defaults });
  return {
    record,
    replace_ids: Array.isArray(raw?.replace_ids) ? raw.replace_ids.filter(v => /^\d+$/.test(String(v))).map(String) : [],
    allow_overlap: raw?.allow_overlap === true,
    overlap_reason: typeof raw?.overlap_reason === "string" ? raw.overlap_reason : "",
    posting: raw?.posting ? m.postingOf(raw.posting) : null,
    // 第6弾：登録先（掲載回 posting_id、または新しい掲載回の募集案件 vacancy_id と旧掲載の扱い relation）と確認の指定
    target: raw?.target && typeof raw.target === "object" ? {
      posting_id: /^\d+$/.test(String(raw.target.posting_id ?? "")) ? String(raw.target.posting_id) : null,
      vacancy_id: /^\d+$/.test(String(raw.target.vacancy_id ?? "")) ? String(raw.target.vacancy_id) : null,
      relation: raw.target.relation && typeof raw.target.relation === "object" ? raw.target.relation : null,
      decided_on: typeof raw.target.decided_on === "string" ? raw.target.decided_on : null,
      allow_ended: raw.target.allow_ended === true, confirm_reregister: raw.target.confirm_reregister === true,
    } : null,
  };
}

async function writePlanned(tx, m, planned, actor, importId, pendingPostings = new Map()) {
  const ids = [];
  const created = new Map();
  const idByIndex = new Map(); // 同じ登録内の先行する記録（判定時は "new-<index>"）を、記録には実際のIDで残す
  for (const p of planned) {
    // 新しい求人原稿は実績の登録時に作成する
    const pid = p.record.posting_id;
    if (pid && String(pid).startsWith("pending:")) {
      if (!created.has(pid)) created.set(pid, (await tx.insertPosting({ ...pendingPostings.get(pid), actor })).id);
      p.record = { ...p.record, posting_id: created.get(pid) };
    }
    const [first, ...rest] = p.replaceIds;
    const meta = { ...(p.record.source_meta || {}) };
    if (p.overlapReason) {
      const realId = cid => String(cid).startsWith("new-") ? String(idByIndex.get(Number(String(cid).slice(4))) ?? cid) : String(cid);
      meta.overlap = { reason: p.overlapReason, with: p.conflicts.map(c => realId(c.id)) };
    }
    const id = await tx.insertRecord({
      ...p.record, kind: "metric", supersedes_id: first ?? null, import_id: importId ?? null,
      source_meta: Object.keys(meta).length ? meta : null, reason: null, actor,
    });
    idByIndex.set(p.index, id);
    // 2件目以降の置き換え対象は取消の行を追記する（どの記録で置き換えたかを残す）
    for (const rid of rest) {
      await tx.insertRecord({ kind: "void", supersedes_id: rid, category_id: p.record.category_id, reason: `記録#${id}で置き換え`, source_meta: { replaced_by: String(id) }, actor });
    }
    ids.push(String(id));
  }
  // 新しく作った求人原稿（pending の識別子 → 実際のID）。募集案件への所属の追記に使う
  return Object.assign(ids, { created });
}

function conflictError(m, problems) {
  const first = problems[0];
  return m.marketingError(409, first.message, { code: first.code, csv_code: first.csv_code, problems });
}
// 問題に利用者向けのコード（CSV-E001〜E012）を付ける
async function withCodes(problems) {
  const v = await vlib();
  return problems.map(p => ({ ...p, csv_code: p.csv_code || v.csvCodeOf(p.code) }));
}

// 手入力の登録・修正。修正は supersedes_id に元の記録を指定する（元の記録は履歴として残る）
// CSVの日別実績を修正するときは、日別データ・期間・取込元（取込記録との関連を含む）を元の記録から引き継ぎ、
// 掲載種別とメモだけを反映する（数値を直す場合は取消して再取込する）。日別データが失われて集計が変わるのを防ぐ。
const DAILY_KEEP = ["category_id", "media", "period_start", "period_end", "impressions", "clicks", "apply_starts", "applies", "cost", "source", "source_meta", "daily", "posting_id"];

async function saveRecord(store, body, actor) {
  const m = await ensureReady(store);
  normalizeEntry(m, body); // 入力の形式チェック（トランザクション前）
  return store.transaction(async tx => {
    await tx.lock();
    const active = m.activeRecords(await tx.listRecords());
    const categories = await tx.listCategories();
    const target = body?.supersedes_id == null ? null : active.find(r => String(r.id) === String(body.supersedes_id));
    // JobsCampaigns の実績も同じく、数値・期間・求人原稿・取込元の情報を引き継ぎ、掲載種別とメモだけを修正する
    const keepDaily = Boolean(target && ((Array.isArray(target.daily) && target.daily.length) || target.source_meta?.report === m.JOBS_REPORT));
    const entry = normalizeEntry(m, keepDaily
      ? { ...body, record: { ...Object.fromEntries(DAILY_KEEP.map(k => [k, target[k]])), plan_type: body.record?.plan_type, note: body.record?.note } }
      : body);
    // JobsCampaigns の記録は取込（format: indeed_jobs）だけで作る。手入力から名乗ることはできない（検証・保存項目の制限を回避させない）
    if (!keepDaily && entry.record.source_meta?.report === m.JOBS_REPORT) throw m.marketingError(400, "JobsCampaigns の実績はCSV取込から登録してください");
    // CSVの実績（日別・求人別の期間合計）の修正は、掲載種別とメモだけ。元の記録以外を置き換えることはできない
    if (keepDaily && entry.replace_ids.some(id => id !== String(body.supersedes_id))) throw m.marketingError(400, "CSVの実績の修正では、他の記録を置き換えられません");
    if (body?.supersedes_id != null) entry.replace_ids = [String(body.supersedes_id), ...entry.replace_ids.filter(id => id !== String(body.supersedes_id))];
    const { planned, problems } = resolvePlan(m, active, categories, [entry], await tx.listPostings());
    const warnings = m.recordWarnings(entry.record);
    if (body?.dry_run === true) return { dry_run: true, problems, warnings, conflicts: problems[0]?.conflicts || [] };
    if (problems.length) throw conflictError(m, problems);
    const [id] = await writePlanned(tx, m, planned, actor, keepDaily ? target.import_id : null);
    return { id, warnings, kept_daily: keepDaily };
  });
}

// 実績の割当の訂正（第6弾）：誤った掲載回に登録した実績を、別の掲載回へ移す。
// 元の実績は残し（置き換え済みとして履歴に残る）、同じ数値・期間・取込元の新しい実績を移動先の掲載回で追記する。
// 移動先の職種は移動先の求人原稿の職種。媒体が違う掲載回へは移せない。CSVの参照番号と移動先の求人IDが違う場合は確認を必須にする
async function moveRecord(store, id, body, actor) {
  const m = await ensureReady(store);
  const reason = String(body?.reason || "").trim();
  if (!reason) throw m.marketingError(400, "割当を訂正する理由を入力してください");
  const postingId = String(body?.posting_id ?? "");
  if (!/^\d+$/.test(postingId)) throw m.marketingError(400, "移動先の掲載回を選択してください");
  return store.transaction(async tx => {
    await tx.lock();
    const active = m.activeRecords(await tx.listRecords());
    const target = active.find(r => String(r.id) === String(id));
    if (!target) throw m.marketingError(409, "この記録は既に修正・取消されているか、見つかりません。画面を読み込み直してください", { code: "stale", csv_code: "CSV-E012" });
    if (String(target.posting_id) === postingId) throw m.marketingError(400, "移動先が現在の掲載回と同じです");
    const postings = await tx.listPostings();
    const dest = postings.find(p => String(p.id) === postingId);
    if (!dest) throw m.marketingError(404, "移動先の掲載回が見つかりません");
    if (dest.media !== target.media) throw m.marketingError(409, `移動先の掲載回の媒体（${dest.media}）が、実績の媒体（${target.media}）と違います`, { code: "media_mismatch", csv_code: "CSV-E006" });
    const ref = target.source_meta?.reference;
    if (ref && dest.job_id && dest.job_id !== ref && body?.confirm_reference !== true)
      throw m.marketingError(409, `この実績のCSVの参照番号（${ref}）と、移動先の掲載回の求人ID（${dest.job_id}）が違います。同じ掲載であることを確認してから移してください`, { code: "posting_mismatch", csv_code: "CSV-E004" });
    const kept = Object.fromEntries([...DAILY_KEEP, "plan_type", "note"].map(k => [k, target[k] ?? null]));
    const record = { ...kept, category_id: String(dest.category_id), posting_id: String(dest.id),
      source_meta: { ...(target.source_meta || {}), moved: { from_posting_id: target.posting_id == null ? null : String(target.posting_id), from_category_id: String(target.category_id), reason: reason.slice(0, m.LIMITS.reason) } } };
    const { planned, problems } = resolvePlan(m, active, await tx.listCategories(), [{ record, replace_ids: [String(target.id)], allow_overlap: false, overlap_reason: "" }], postings);
    if (problems.length) throw conflictError(m, await withCodes(problems));
    const [newId] = await writePlanned(tx, m, planned, actor, target.import_id ?? null);
    return { id: newId, replaced: String(target.id) };
  });
}

async function voidRecord(store, id, body, actor) {
  const m = await ensureReady(store);
  const reason = String(body?.reason || "").trim();
  if (!reason) throw m.marketingError(400, "取消の理由を入力してください");
  return store.transaction(async tx => {
    await tx.lock();
    const target = m.activeRecords(await tx.listRecords()).find(r => String(r.id) === String(id));
    if (!target) throw m.marketingError(409, "この記録は既に修正・取消されているか、見つかりません。画面を読み込み直してください", { code: "stale" });
    await tx.insertRecord({ kind: "void", supersedes_id: target.id, category_id: target.category_id, reason: reason.slice(0, m.LIMITS.reason), source_meta: null, actor });
    return { ok: true };
  });
}

// CSV取り込み。ブラウザで解析・確認した内容（日別データを含む）を受け取り、サーバーで再検証して登録する。
// 同じファイル（SHA-256）の有効な記録がある場合は二重登録として拒否する。
async function importCsv(store, body, actor) {
  const m = await ensureReady(store);
  const fileHash = String(body?.file_hash || "");
  if (!/^[0-9a-f]{64}$/.test(fileHash)) throw m.marketingError(400, "ファイルの識別情報が正しくありません");
  const fileName = String(body?.file_name || "").trim().slice(0, 255) || "(名称なし)";
  // JobsCampaigns（求人ごとの期間合計）は、DBの取込形式・取得元は既存の indeed_csv のまま、source_meta.report で区別する（migration不要）
  const jobs = body?.format === "indeed_jobs";
  const format = body?.format === "indeed" || jobs ? "indeed_csv" : body?.format === "legacy" ? "legacy_csv" : null;
  if (!format) throw m.marketingError(400, "CSVの形式が正しくありません", { code: "format", csv_code: "CSV-E011" });
  const rawEntries = Array.isArray(body?.entries) ? body.entries : [];
  if (!rawEntries.length) throw m.marketingError(400, "登録する実績を1件以上選択してください");
  if (rawEntries.length > 50) throw m.marketingError(400, "一度に登録できる実績は50件までです");
  // JobsCampaigns の source_meta は保存してよい項目だけに絞る（連絡先・企業名などは保存しない）
  const entries = rawEntries.map(raw => normalizeEntry(m,
    jobs ? { ...raw, record: { ...raw?.record, daily: null, source_meta: m.sanitizeJobsMeta(raw?.record?.source_meta) } } : raw, { source: format }));
  if (format === "indeed_csv" && !jobs && entries.some(e => !e.record.daily)) throw m.marketingError(400, "Indeed CSVの実績には日別データが必要です");
  if (!jobs && entries.some(e => e.record.source_meta?.report === m.JOBS_REPORT)) throw m.marketingError(400, "JobsCampaigns の実績は JobsCampaigns 形式で取り込んでください");
  if (jobs) {
    for (const e of entries) {
      if (!e.posting?.job_id) throw m.marketingError(400, "JobsCampaigns の実績には求人の参照番号が必要です");
      // 表示用の参照番号・求人名と、重複判定に使う求人原稿（posting）を一致させる（食い違う入力は拒否し、保存値は posting に統一）
      const meta = e.record.source_meta;
      if (meta.reference && meta.reference !== e.posting.job_id) throw m.marketingError(400, "参照番号が一致しません。CSVを読み込み直してください", { code: "posting_mismatch", csv_code: "CSV-E004" });
      meta.reference = e.posting.job_id;
      meta.job_title = e.posting.title;
      // 費用は円のみ扱う（円以外の費用を円として合算しない）
      if (e.record.cost != null && meta.currency && meta.currency.toUpperCase() !== "JPY") throw m.marketingError(400, `通貨が円以外（${meta.currency}）の費用は取り込めません`);
      if (e.record.source_meta?.period_confirmed !== true) throw m.marketingError(400, "集計期間を確認してから取り込んでください（作成日・最終更新日は集計期間ではありません）", { code: "period", csv_code: "CSV-E009" });
      const start = e.record.source_meta.posting_start?.date;
      if (start && start > e.record.period_end) throw m.marketingError(400, "掲載開始日が集計期間の終了日より後になっています", { code: "period", csv_code: "CSV-E009" });
    }
  }
  const references = (Array.isArray(body?.references) ? body.references : []).slice(0, 50).map(ref => ({ category_id: String(ref?.category_id ?? ""), ...m.validateReference(ref) }));
  return store.transaction(async tx => {
    await tx.lock();
    const rows = await tx.listRecords();
    const active = m.activeRecords(rows);
    const imports = await tx.listImports();
    const previous = imports.filter(i => i.file_hash === fileHash);
    const stillActive = previous.filter(i => active.some(r => String(r.import_id) === String(i.id)));
    const categories = await tx.listCategories();
    // 求人原稿（求人ID・職種名）の割当。既存の原稿は登録済みの職種と一致する必要がある（曖昧なまま別の職種へ混ぜない）
    const postings = await tx.listPostings();
    const pendingPostings = new Map();
    const postingProblems = [];
    // 第6弾：登録先の掲載回・募集案件（保存先が募集案件に対応している場合だけ）
    const v = await vlib();
    const vacancyReady = typeof tx.listVacancyLinks === "function";
    const vacancyOf = vacancyReady ? v.currentVacancyOf(await tx.listVacancyLinks()) : new Map();
    const vacancies = vacancyReady ? await tx.listVacancies() : [];
    const visibility = typeof tx.listVisibility === "function" ? await tx.listVisibility() : [];
    const states = m.recordStates(rows);
    const pendingVacancy = new Map(); // pending の識別子 → { vacancy, relation, index }
    entries.forEach((e, index) => {
      if (!e.posting) return;
      const t = e.target || {};
      const label = e.posting.title || e.posting.job_id;
      if ((t.posting_id || t.vacancy_id) && !vacancyReady) { postingProblems.push({ index, code: "vacancy_mismatch", message: "募集案件のテーブルが未作成のため、登録先の掲載回・募集案件は指定できません" }); return; }
      const found = postings.find(p => p.media === e.record.media && p.external_key === e.posting.key);
      if (found) {
        // 参照番号が一致する掲載回と、利用者が選んだ登録先の照合（推測で別の掲載回へ移さない）
        if (t.posting_id && String(t.posting_id) !== String(found.id)) {
          postingProblems.push({ index, code: "posting_mismatch", message: `CSVの参照番号（${e.posting.job_id}）は求人#${found.id}の求人IDです。選択した掲載回（求人#${t.posting_id}）とは一致しません`, related: [`求人#${found.id}`, `求人#${t.posting_id}`] });
          return;
        }
        const cur = vacancyOf.get(String(found.id))?.vacancy_id ?? null;
        if (t.vacancy_id && cur !== String(t.vacancy_id)) {
          postingProblems.push({ index, code: "vacancy_mismatch", message: `求人「${label}」（求人#${found.id}）は${cur ? `募集案件#${cur}` : "どの募集案件にも属していない掲載回"}です。選択した募集案件（#${t.vacancy_id}）とは違います`, related: [`求人#${found.id}`, cur ? `募集案件#${cur}` : "所属なし"] });
          return;
        }
        if (String(found.category_id) !== e.record.category_id) {
          const name = categories.find(c => String(c.id) === String(found.category_id))?.name || "別の職種";
          postingProblems.push({ index, code: "posting_category", message: `求人「${label}」は「${name}」に登録済みです。取込先の職種を確認してください`, related: [`求人#${found.id}`] });
          return;
        }
        // 終了・アーカイブ済みの掲載回に、終了日より後の期間を登録しない（確認した場合だけ登録できる）。JobsCampaigns だけ（既存形式は従来どおり）
        const vis = visibility.filter(x => String(x.posting_id) === String(found.id)).sort((a, b) => Number(a.seq) - Number(b.seq)).at(-1);
        if (jobs && vis?.visibility === "ended" && vis.effective_date < e.record.period_start && t.allow_ended !== true) {
          postingProblems.push({ index, code: "posting_ended", message: `求人「${label}」（求人#${found.id}）は${vis.effective_date}にNKS内部で終了・アーカイブ済みです。集計期間（${e.record.period_start}〜）は終了後です`, related: [`求人#${found.id}`] });
          return;
        }
        // 同じ掲載回・同じ期間の実績が取消済み（有効な実績が無い）場合は、再登録の確認を必須にする
        const voided = states.filter(r => r.state === "voided" && String(r.posting_id) === String(found.id) && r.period_start === e.record.period_start && r.period_end === e.record.period_end);
        const activeSame = states.some(r => r.state === "active" && String(r.posting_id) === String(found.id) && r.period_start === e.record.period_start && r.period_end === e.record.period_end);
        if (jobs && voided.length && !activeSame && t.confirm_reregister !== true) {
          postingProblems.push({ index, code: "voided_reregister", message: `求人「${label}」の${m.periodLabel(e.record.period_start, e.record.period_end)}の実績は取消済みです（${voided.map(r => `#${r.id}：${r.void_reason || "理由なし"}`).join("、")}）。再登録する場合は確認してください`, related: voided.map(r => `実績#${r.id}`) });
          return;
        }
        e.record.posting_id = String(found.id);
        return;
      }
      if (t.posting_id) {
        const chosen = postings.find(p => String(p.id) === String(t.posting_id));
        postingProblems.push({ index, code: chosen && chosen.media !== e.record.media ? "media_mismatch" : "posting_mismatch",
          message: chosen ? `選択した掲載回（求人#${chosen.id}：${chosen.job_id ? "求人ID " + chosen.job_id : "求人ID未登録"}）は、CSVの参照番号（${e.posting.job_id}）と一致しません。求人IDが変わった掲載は、新しい掲載回として登録してください` : "選択した掲載回が見つかりません",
          related: [`求人#${t.posting_id}`] });
        return;
      }
      const pid = `pending:${e.record.media}:${e.posting.key}`;
      const prev = pendingPostings.get(pid);
      if (prev && prev.category_id !== e.record.category_id) { postingProblems.push({ index, code: "posting_category", message: "同じ求人が別々の職種に割り当てられています" }); return; }
      if (t.vacancy_id) {
        const vacancy = vacancies.find(x => String(x.id) === String(t.vacancy_id));
        if (!vacancy) { postingProblems.push({ index, code: "vacancy_mismatch", message: "選択した募集案件が見つかりません" }); return; }
        if (vacancy.status !== "open") { postingProblems.push({ index, code: "vacancy_mismatch", message: `募集案件「${vacancy.title}」は募集終了です。新しい掲載回を追加する場合は、先に募集案件を再開してください`, related: [`募集案件#${vacancy.id}`] }); return; }
        if (String(vacancy.category_id) !== e.record.category_id) { postingProblems.push({ index, code: "vacancy_mismatch", message: `募集案件「${vacancy.title}」の職種と、取込先の職種が違います`, related: [`募集案件#${vacancy.id}`] }); return; }
        const other = pendingVacancy.get(pid);
        if (other && other.vacancy.id !== vacancy.id) { postingProblems.push({ index, code: "posting_duplicate", message: `同じ求人ID（${e.posting.job_id}）が、別々の募集案件に割り当てられています`, related: [`募集案件#${other.vacancy.id}`, `募集案件#${vacancy.id}`] }); return; }
        // 1回の取込で同じ募集案件に新しい掲載回を2件以上追加しない（旧掲載の扱い A／B の確認をすり抜けないように）
        const sibling = [...pendingVacancy].find(([k, x]) => k !== pid && x.vacancy.id === vacancy.id);
        if (sibling) { postingProblems.push({ index, code: "relation_required", message: `募集案件「${vacancy.title}」には、この取込で別の新しい掲載回（${sibling[0].split(":").slice(2).join(":")}）も追加されます。1件ずつ取り込んでください`, related: [`募集案件#${vacancy.id}`] }); return; }
        if (!other) pendingVacancy.set(pid, { vacancy, relation: t.relation || null, decided_on: v.isDate(t.decided_on) && t.decided_on <= m.todayTokyo() ? t.decided_on : e.record.period_start, index });
      } else if (pendingVacancy.has(pid)) {
        postingProblems.push({ index, code: "posting_duplicate", message: `同じ求人ID（${e.posting.job_id}）が、募集案件ありと募集案件なしの両方に割り当てられています` });
        return;
      }
      pendingPostings.set(pid, { category_id: e.record.category_id, media: e.record.media, external_key: e.posting.key, job_id: e.posting.job_id, title: e.posting.title });
      e.record.posting_id = pid;
    });
    // 新しい掲載回の旧掲載の扱い（A：終了して新しく掲載／B：同時に掲載）。募集案件に未終了の掲載回がある場合は必須
    const relations = new Map();
    for (const [pid, x] of pendingVacancy) {
      const open = [...vacancyOf].filter(([, c]) => c.vacancy_id === String(x.vacancy.id)).map(([id]) => id)
        .filter(id => visibility.filter(r => String(r.posting_id) === id).sort((a, b) => Number(a.seq) - Number(b.seq)).at(-1)?.visibility !== "ended");
      try { relations.set(pid, { ...v.validateRelation(x.relation, open), vacancy: x.vacancy, decided_on: x.decided_on }); }
      catch (err) { postingProblems.push({ index: x.index, code: err.code === "stale" ? "stale" : "relation_required", message: err.message }); }
    }
    const { planned, problems } = resolvePlan(m, active, categories, entries, postings);
    problems.push(...postingProblems);
    // 置き換える旧記録のうち、求人原稿の指定がない記録（職種全体の合計の可能性）で、新しい期間の内側にあり、
    // 表示回数・クリック数が新しい記録より多いものは、集計対象の確認（scope_confirmed）を必須にする（同じ求人原稿の記録は同じ集計対象）
    if (jobs) {
      entries.forEach((e, index) => {
        // 置き換え対象は、この記録と実際に重なる記録（同じ職種・媒体・原稿または職種全体・期間が重なる）だけ。関係のない記録は置き換えない
        const overlapping = new Set(m.findConflicts(active, e.record).map(c => c.id));
        const unrelated = e.replace_ids.filter(id => active.some(r => String(r.id) === id) && !overlapping.has(id));
        if (unrelated.length) problems.push({ index, code: "replace_unrelated", message: `置き換え対象（${unrelated.map(id => "#" + id).join("、")}）は、この求人・期間と重なりません。置き換えの選択をやり直してください` });
        const period = { start: e.record.period_start, end: e.record.period_end };
        const mismatch = e.replace_ids.map(id => active.find(r => String(r.id) === id)).filter(r => r && r.posting_id == null && m.scopeMismatch(r, e.record, period));
        if (mismatch.length && e.record.source_meta?.scope_confirmed !== true)
          problems.push({ index, code: "scope_unconfirmed", message: `置き換える記録（${mismatch.map(r => "#" + r.id).join("、")}）の方が表示回数・クリック数が多く、集計対象が異なる可能性があります。確認してから置き換えてください` });
      });
    }
    // JobsCampaigns：同じ参照番号・同じ期間の有効な実績が、別の掲載回にある場合（割当を訂正した実績など）は二重計上になるため止める
    if (jobs) {
      entries.forEach((e, index) => {
        if (!e.posting) return;
        const replacing = new Set(e.replace_ids);
        const elsewhere = active.filter(r => r.media === e.record.media && r.source_meta?.reference === e.posting.job_id && r.period_start === e.record.period_start
          && r.period_end === e.record.period_end && String(r.posting_id) !== String(e.record.posting_id) && !replacing.has(String(r.id)));
        if (elsewhere.length) problems.push({ index, code: "same_period", message: `参照番号 ${e.posting.job_id} の${m.periodLabel(e.record.period_start, e.record.period_end)}の実績は、別の掲載回（${elsewhere.map(r => `求人#${r.posting_id}`).join("、")}）に登録済みです（割当の訂正済みの可能性）。二重計上になるため登録できません`,
          conflicts: elsewhere.map(r => ({ id: String(r.id), period_start: r.period_start, period_end: r.period_end })) });
      });
    }
    if (stillActive.length && jobs) {
      // JobsCampaigns：同じCSVのうち、登録済みの求人（同じ原稿または同じ参照番号・同じ期間・同じファイル）だけを止める。未登録の求人は追加できる
      const fromFile = new Set(stillActive.map(i => String(i.id)));
      entries.forEach((e, index) => {
        const done = active.find(r => fromFile.has(String(r.import_id)) && (String(r.posting_id) === String(e.record.posting_id) || (e.posting && r.source_meta?.reference === e.posting.job_id))
          && r.period_start === e.record.period_start && r.period_end === e.record.period_end);
        if (done) problems.unshift({ index, code: "duplicate_file", message: `このCSVの「${e.posting?.title || e.posting?.job_id}」は登録済みです（${stillActive[0].created_at} 取込）` });
      });
    } else if (stillActive.length) problems.unshift({ index: null, code: "duplicate_file", message: `このCSVは登録済みです（${stillActive[0].created_at} 取込）。修正する場合は、登録済みの記録を取消してから取り込んでください` });
    for (const ref of references) if (!categories.some(c => String(c.id) === ref.category_id)) problems.push({ index: null, code: "category", message: "参考求人の職種が見つかりません" });
    const warnings = entries.map(e => m.recordWarnings(e.record));
    const coded = await withCodes(problems);
    if (body?.dry_run === true) return { dry_run: true, problems: coded, warnings, previous_imports: previous.length };
    if (coded.length) throw conflictError(m, coded);
    const importId = await tx.insertImport({ file_name: fileName, file_hash: fileHash, format, record_count: planned.length, actor });
    const ids = await writePlanned(tx, m, planned, actor, importId, pendingPostings);
    // 募集案件を指定した新しい掲載回：所属の履歴・旧掲載の扱い（A は旧掲載をNKS内部で終了）・関係を追記する
    const postingCreated = [];
    for (const [pid, rel] of relations) {
      const newId = ids.created.get(pid);
      if (!newId) continue;
      await tx.insertVacancyLink({ posting_id: newId, seq: 1, vacancy_id: rel.vacancy.id, reason: "CSV取込で掲載回を追加", actor });
      // 掲載回の社内管理番号（募集案件の番号＋英字）を、掲載回の追加と同じ規則で採番する
      if (typeof tx.insertPostingCode === "function") await require("./jobVacancyService").ensurePostingCode(tx, await import("../shared/jobVacancies.mjs"), newId, rel.vacancy.id, actor);
      for (const old of rel.old_posting_ids) {
        if (rel.mode === "replace") {
          const list = (await tx.listVisibility()).filter(x => String(x.posting_id) === String(old)).sort((a, b) => Number(a.seq) - Number(b.seq));
          const last = list.at(-1);
          if (last?.visibility !== "ended") {
            // 終了日が直前の切替日より前なら、日付を変えずに止める（履歴の日付の食い違いを作らない）
            if (last?.effective_date && rel.decided_on < last.effective_date)
              throw m.marketingError(400, `旧掲載（求人#${old}）の終了日（${rel.decided_on}）が、直前の切替日（${last.effective_date}）より前です。集計期間・掲載開始日を確認してください`, { code: "period", csv_code: "CSV-E009" });
            const date = rel.decided_on;
            await tx.insertVisibility({ posting_id: old, seq: list.length + 1, previous_visibility: last?.visibility ?? null, visibility: "ended", effective_date: date,
              reason: `新しい掲載（求人#${newId}）への切替による内部終了（CSV取込）`, actor });
          }
        }
        await tx.insertSuccession({ vacancy_id: rel.vacancy.id, old_posting_id: old, new_posting_id: newId, mode: rel.mode, decided_on: rel.decided_on, reason: rel.reason, actor });
      }
      postingCreated.push(String(newId));
    }
    for (const ref of references) await tx.insertReference({ ...ref, actor });
    return { import_id: String(importId), ids: [...ids], references: references.length, postings_created: postingCreated };
  });
}

// ---------- 参考求人 ----------

async function createReference(store, body, actor) {
  const m = await ensureReady(store);
  const value = m.validateReference(body);
  return store.transaction(async tx => {
    const categories = await tx.listCategories();
    if (!categories.some(c => String(c.id) === String(body?.category_id))) throw m.marketingError(400, "職種を選択してください");
    return tx.insertReference({ ...value, category_id: String(body.category_id), actor });
  });
}

async function updateReference(store, id, body, actor) {
  const m = await ensureReady(store);
  const value = m.validateReference(body);
  return store.transaction(async tx => {
    const current = (await tx.listReferences()).find(r => String(r.id) === String(id) && !r.is_deleted);
    if (!current) throw m.marketingError(404, "参考求人が見つかりません");
    return tx.updateReference(current.id, { ...value, actor });
  });
}

async function deleteReference(store, id, actor) {
  const m = await ensureReady(store);
  return store.transaction(async tx => {
    const current = (await tx.listReferences()).find(r => String(r.id) === String(id) && !r.is_deleted);
    if (!current) throw m.marketingError(404, "参考求人が見つかりません");
    await tx.updateReference(current.id, { is_deleted: true, actor });
    return { ok: true };
  });
}

module.exports = {
  overview, createCategory, updateCategory, savePlanEvent, voidPlanEvent, saveRecord, voidRecord, moveRecord, importCsv,
  createReference, updateReference, deleteReference, UNAVAILABLE_MESSAGE,
};
