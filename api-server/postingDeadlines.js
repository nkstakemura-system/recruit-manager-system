"use strict";
// Calendar dates only; independent of external media visibility. Overrides apply to one public period.
const readers = { postings: "listPostings", revisions: "listRevisions", visibility: "listVisibility", planEvents: "listPlanEvents", deadlines: "listDeadlines" };
const keys = Object.keys(readers);
const lib = () => import("../shared/jobPostings.mjs");
const marketing = () => import("../shared/jobMarketing.mjs");

function nextMonth(date) {
  const d = new Date(date + "T00:00:00Z");
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(d);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  d.setUTCDate(Math.min(day, last.getUTCDate()));
  return d.toISOString().slice(0, 10);
}
const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
const newest = (rows, column) => rows.reduce((a, b) => !a || BigInt(b[column]) > BigInt(a[column]) ? b : a, null);
async function rowsOf(data, today) {
  const p = await lib(), m = await marketing();
  const planAt = m.planResolver(m.planEventStates(data.planEvents));
  return data.postings.flatMap(posting => {
    const id = String(posting.id);
    const vis = p.visibilityState(data.visibility.filter(v => String(v.posting_id) === id));
    if (vis.current !== "public" || !p.isDate(vis.since)) return [];
    const plan = planAt(posting.category_id, posting.id, today)?.status || null;
    const override = newest(data.deadlines.filter(d => String(d.posting_id) === id && Number(d.visibility_seq) === vis.seq), "id");
    const automatic = p.mediaKey(posting.media) === "Indeed" && plan === "free" ? nextMonth(vis.since) : null;
    const deadline = override?.deadline ?? automatic;
    const remaining = deadline ? daysBetween(today, deadline) : null;
    const revision = newest(data.revisions.filter(r => String(r.posting_id) === id), "revision_no");
    return [{ id, title: revision?.title || posting.title || posting.job_id || "求人#" + id,
      media: p.mediaKey(posting.media), plan, start: vis.since, visibility_seq: vis.seq,
      deadline, automatic, manual: override?.deadline != null, version: override ? String(override.id) : null,
      remaining, alert: remaining != null && remaining <= 3 }];
  }).sort((a, b) => (a.remaining ?? Infinity) - (b.remaining ?? Infinity) || a.id.localeCompare(b.id));
}
async function readTx(tx) {
  const result = {};
  for (const k of keys) result[k] = await tx[readers[k]]();
  return result;
}
async function list(store, today) {
  const p = await lib();
  if (!(await store.ready())) throw p.postingError(503, "求人一覧が利用できません");
  const data = typeof store.read === "function" ? await store.read(keys) : await store.transaction(readTx);
  return { as_of: today || p.todayTokyo(), deadlines: await rowsOf(data, today || p.todayTokyo()) };
}
async function save(store, id, body, actor, today) {
  const p = await lib();
  if (!(await store.ready())) throw p.postingError(503, "求人一覧が利用できません");
  if (!body || !Object.hasOwn(body, "deadline") || !Object.hasOwn(body, "expected_version") ||
      (body.deadline !== null && !p.isDate(body.deadline)) ||
      (body.expected_version !== null && !/^\d+$/.test(String(body.expected_version))) ||
      !Number.isInteger(body.expected_seq) || body.expected_seq < 1)
    throw p.postingError(400, "期限は西暦4桁の正しい日付で入力してください");
  return store.transaction(async tx => {
    await tx.lock();
    const date = today || p.todayTokyo();
    const row = (await rowsOf(await readTx(tx), date)).find(r => r.id === String(id));
    if (!row || row.visibility_seq !== body.expected_seq || row.version !== body.expected_version)
      throw p.postingError(409, "公開状態または期限が変更されました。再読み込みしてください", { code: "stale" });
    if (body.deadline !== null && body.deadline < row.start)
      throw p.postingError(400, "掲載期限は公開開始日以降を指定してください");
    if ((row.manual ? row.deadline : null) === body.deadline) return { ok: true };
    await tx.insertDeadline({ posting_id: row.id, visibility_seq: row.visibility_seq, deadline: body.deadline, actor });
    return { ok: true };
  });
}
module.exports = { nextMonth, daysBetween, rowsOf, list, save };
