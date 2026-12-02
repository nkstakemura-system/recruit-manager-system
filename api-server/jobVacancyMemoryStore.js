"use strict";
// 募集案件（第6弾）のメモリ保存先。テストとローカルプレビュー専用（DBには接続しない）。
// PostgreSQL版と同じく、履歴・所属・関係・勤務地は追記のみ。募集案件だけ version 一致で更新する。
// 求人原稿・版・公開状態・実績・ひも付けは求人一覧・求人分析のメモリ保存先と共有し、同じトランザクション（直列実行・失敗時は全体を元に戻す）で扱う。
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const now = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "short" }).format(new Date());

function createMemoryVacancyStore({ postingStore, ready = true, failOn = null } = {}) {
  let db = { vacancies: [], events: [], links: [], successions: [], locations: [], jobIds: [], codes: [] };
  let seq = {};
  const nextId = table => String(seq[table] = (seq[table] || 0) + 1);
  const unique = (cond, what) => { if (cond) throw Object.assign(new Error("duplicate " + what), { code: "23505" }); };

  const own = {
    async listVacancies() { return clone(db.vacancies); },
    async getVacancy(id) { return clone(db.vacancies.find(v => v.id === String(id)) || null); },
    async insertVacancy(row) {
      if (failOn === "insertVacancy") throw new Error("simulated failure");
      // PostgreSQL版の一意制約・形式の制約と同じ確認
      unique(db.vacancies.some(v => v.code_prefix === row.code_prefix && v.code_year === row.code_year && v.code_seq === row.code_seq), "vacancy code seq");
      unique(db.vacancies.some(v => v.code === row.code), "vacancy code");
      unique(row.client_key != null && db.vacancies.some(v => v.client_key === row.client_key), "vacancy client key");
      // PostgreSQL版の形式の制約・作成時の年の確認（登録日の西暦年の下2桁）と同じ
      if (row.code !== row.code_prefix + String(row.code_year).padStart(2, "0") + String(row.code_seq).padStart(3, "0")
        || row.code_year !== Number(String(row.registered_on).slice(0, 4)) % 100) throw Object.assign(new Error("code format"), { code: "23514" });
      const v = { id: nextId("vacancies"), title: row.title, department: row.department ?? null, job_type: row.job_type, recruit_class: row.recruit_class,
        location: row.location ?? null, registered_on: row.registered_on, creator_name: row.creator_name ?? null, category_id: String(row.category_id),
        status: "open", version: 1, code_prefix: row.code_prefix, code_year: row.code_year, code_seq: row.code_seq, code: row.code, client_key: row.client_key ?? null,
        actor: row.actor ?? null, created_at: now(), updated_at: now() };
      db.vacancies.push(v);
      return clone(v);
    },
    async updateVacancy(id, expectedVersion, changes) {
      const v = db.vacancies.find(x => x.id === String(id));
      if (!v || v.version !== Number(expectedVersion)) return null;
      for (const k of ["title", "department", "job_type", "recruit_class", "location", "registered_on", "creator_name", "status"]) v[k] = changes[k] ?? null;
      v.category_id = String(changes.category_id);
      v.version += 1;
      v.updated_at = now();
      return clone(v);
    },
    async listVacancyEvents() { return clone(db.events); },
    async insertVacancyEvent(row) {
      unique(db.events.some(e => e.vacancy_id === String(row.vacancy_id) && e.seq === row.seq), "event seq");
      db.events.push({ id: nextId("events"), vacancy_id: String(row.vacancy_id), seq: row.seq, kind: row.kind, before_value: clone(row.before ?? null),
        after_value: clone(row.after ?? null), detail: clone(row.detail ?? null), reason: row.reason ?? null, actor: row.actor ?? null, created_at: now() });
    },
    async listVacancyLinks() { return clone(db.links); },
    async insertVacancyLink(row) {
      if (failOn === "insertVacancyLink") throw new Error("simulated failure");
      unique(db.links.some(l => l.posting_id === String(row.posting_id) && l.seq === row.seq), "link seq");
      db.links.push({ id: nextId("links"), posting_id: String(row.posting_id), seq: row.seq, vacancy_id: row.vacancy_id == null ? null : String(row.vacancy_id),
        reason: row.reason ?? null, actor: row.actor ?? null, created_at: now() });
    },
    // 後から登録した求人ID・参照番号（PostgreSQL版と同じく、求人原稿の行は変えずに読み取り時に使う）
    async listPostingJobIds() { return clone(db.jobIds); },
    async insertPostingJobId(row) {
      unique(db.jobIds.some(x => x.posting_id === String(row.posting_id)), "job id posting");
      unique(db.jobIds.some(x => x.media === row.media && x.external_key === row.external_key), "job id key");
      db.jobIds.push({ id: nextId("jobIds"), posting_id: String(row.posting_id), media: row.media, job_id: row.job_id, external_key: row.external_key,
        reason: row.reason ?? null, actor: row.actor ?? null, created_at: now() });
    },
    // 掲載回の社内管理番号（追記専用。掲載回ごとに1回）
    async listPostingCodes() { return clone(db.codes); },
    async insertPostingCode(row) {
      if (failOn === "insertPostingCode") throw new Error("simulated failure");
      unique(db.codes.some(x => x.posting_id === String(row.posting_id)), "posting code posting");
      unique(db.codes.some(x => x.vacancy_id === String(row.vacancy_id) && x.seq === row.seq), "posting code seq");
      unique(db.codes.some(x => x.code === row.code), "posting code");
      unique(row.client_key != null && db.codes.some(x => x.client_key === row.client_key), "posting code client key");
      const parent = db.vacancies.find(v => v.id === String(row.vacancy_id));
      if (!parent || !row.code.startsWith(parent.code + "-")) throw Object.assign(new Error("posting code parent"), { code: "23514" });
      db.codes.push({ id: nextId("codes"), posting_id: String(row.posting_id), vacancy_id: String(row.vacancy_id), seq: row.seq, code: row.code, client_key: row.client_key ?? null, actor: row.actor ?? null, created_at: now() });
    },
    async listSuccessions() { return clone(db.successions); },
    async insertSuccession(row) {
      unique(db.successions.some(s => s.old_posting_id === String(row.old_posting_id) && s.new_posting_id === String(row.new_posting_id)), "succession");
      db.successions.push({ id: nextId("successions"), vacancy_id: String(row.vacancy_id), old_posting_id: String(row.old_posting_id), new_posting_id: String(row.new_posting_id),
        mode: row.mode, decided_on: row.decided_on, reason: row.reason ?? null, actor: row.actor ?? null, created_at: now() });
    },
    async listLocations() { return clone(db.locations); },
    async insertLocation(name, actor) {
      if (db.locations.some(l => l.name === name)) return;
      db.locations.push({ id: nextId("locations"), name, actor: actor ?? null, created_at: now() });
    },
  };

  return {
    vacancy: true,
    ready: async () => ready && (await postingStore.ready()) && (await postingStore.revisionExtReady()),
    revisionExtReady: () => postingStore.revisionExtReady(),
    transaction(work) {
      return postingStore.transaction(async ptx => {
        const snapshot = clone(db);
        const savedSeq = { ...seq };
        try {
          const listPostings = async () => (await ptx.listPostings()).map(p => {
            const a = p.job_id == null ? db.jobIds.find(x => x.posting_id === String(p.id)) : null;
            const code = db.codes.find(x => x.posting_id === String(p.id))?.code || null;
            return a ? { ...p, job_id: a.job_id, external_key: a.external_key, job_id_added_at: a.created_at, code } : { ...p, job_id_added_at: null, code };
          });
          return await work({ ...ptx, ...own, listPostings });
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

module.exports = { createMemoryVacancyStore };
