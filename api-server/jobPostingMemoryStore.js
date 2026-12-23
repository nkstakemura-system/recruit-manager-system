"use strict";
// 求人一覧（第5弾）のメモリ保存先。テストとローカルプレビュー専用（DBには接続しない）。
// PostgreSQL版と同じく、版・公開状態・ひも付けは追記のみ（変更・削除の手段を持たない）。
// 求人原稿・掲載状態・実績は求人分析のメモリ保存先と共有し、同じトランザクション（直列実行・失敗時は全体を元に戻す）で扱う。
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const now = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "short" }).format(new Date());

// candidates: 応募者配列（呼び出し元と共有）、selectionStore: 選考履歴のメモリ保存先（log(id) を持つ）
// revisionExt: 原稿の詳細項目（migration 006 の列）の保存先が有るか（false で 006 適用前を再現する）
const EXT_KEYS = ["media_job_id", "job_description", "fixed_overtime", "break_time", "requirements", "benefits"];
function createMemoryJobPostingStore({ marketingStore, candidates = [], selectionStore = null, ready = true, failOn = null, revisionExt = true } = {}) {
  let db = { revisions: [], visibility: [], links: [], deadlines: [] };
  let seq = {};
  const nextId = table => String(seq[table] = (seq[table] || 0) + 1);

  const own = {
    async listRevisions() { return clone(db.revisions); },
    async insertRevision(row) {
      if (!revisionExt && EXT_KEYS.some(c => row[c] != null && row[c] !== "")) {
        throw Object.assign(new Error("原稿の詳細項目（求人ID（URL）・仕事内容・固定残業代・休憩時間・応募条件・待遇）の保存先が未作成です（migration 006 未適用）。詳細項目を空にして保存してください"),
          { status: 409, code: "revision_ext_unavailable" });
      }
      if (!revisionExt) row = Object.fromEntries(Object.entries(row).filter(([k]) => !EXT_KEYS.includes(k)));
      if (db.revisions.some(r => r.posting_id === String(row.posting_id) && r.revision_no === row.revision_no)) throw Object.assign(new Error("duplicate revision"), { code: "23505" });
      // created_at の指定はプレビューの架空データ（過去の原稿変更の再現）専用。API の保存では指定しない
      db.revisions.push({ ...clone(row), id: nextId("revisions"), posting_id: String(row.posting_id), created_at: row.created_at || now() });
    },
    async listDeadlines() { return clone(db.deadlines); },
    async insertDeadline(row) { db.deadlines.push({ ...clone(row), id: nextId("deadlines") }); },
    async listVisibility() { return clone(db.visibility); },
    async insertVisibility(row) {
      if (db.visibility.some(v => v.posting_id === String(row.posting_id) && v.seq === row.seq)) throw Object.assign(new Error("duplicate seq"), { code: "23505" });
      db.visibility.push({ ...clone(row), id: nextId("visibility"), posting_id: String(row.posting_id), created_at: now() });
    },
    async listLinks() {
      // 応募者の完全消去で連鎖削除される（PostgreSQL版の ON DELETE CASCADE と同じ）
      const ids = new Set(candidates.map(c => String(c.id)));
      return clone(db.links.filter(l => ids.has(l.candidate_id)));
    },
    async insertLink(row) {
      if (failOn === "insertLink") throw new Error("simulated failure");
      if (db.links.some(l => l.candidate_id === String(row.candidate_id) && l.seq === row.seq)) throw Object.assign(new Error("duplicate seq"), { code: "23505" });
      if (row.posting_id != null && row.vacancy_id != null) throw new Error("posting_id and vacancy_id"); // PostgreSQL版の CHECK と同じ
      db.links.push({ ...clone(row), id: nextId("links"), candidate_id: String(row.candidate_id), posting_id: row.posting_id == null ? null : String(row.posting_id),
        vacancy_id: row.vacancy_id == null ? null : String(row.vacancy_id), created_at: now() });
    },
    async getCandidate(id) {
      const c = candidates.find(x => String(x.id) === String(id));
      return c ? { id: String(c.id), is_coop: c.route_state?.moves[0].from_coop ?? (c.is_coop === true), source_type: c.source_type ?? null } : null;
    },
    async listCandidatesBasic() {
      return candidates.map(c => ({
        id: String(c.id), name_kanji: c.name_kanji ?? null, company_name: c.company_name ?? null, applied_at: c.applied_at == null ? null : String(c.applied_at).slice(0, 10),
        status: c.status == null ? null : String(c.status), decline_reason: c.decline_reason ?? null,
        origin_coop: c.route_state?.moves[0].from_coop, is_coop: c.is_coop === true, is_deleted: c.is_deleted === true, source_type: c.source_type ?? null, agent_name: c.agent_name ?? null,
      }));
    },
    async listSelectionEvents() {
      if (!selectionStore) return [];
      return candidates.flatMap(c => selectionStore.log(c.id).map(e => ({ ...e, candidate_id: String(c.id) })));
    },
  };

  return {
    ready: async () => ready && (await marketingStore.ready()),
    revisionExtReady: async () => revisionExt && ready && (await marketingStore.ready()),
    transaction(work) {
      return marketingStore.transaction(async mtx => {
        const snapshot = clone(db);
        const savedSeq = { ...seq };
        try {
          return await work({ ...mtx, ...own });
        } catch (err) {
          db = snapshot;
          seq = savedSeq;
          throw err;
        }
      });
    },
    dump: () => clone(db),
  };
}

module.exports = { createMemoryJobPostingStore };
