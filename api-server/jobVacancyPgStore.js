"use strict";
// 募集案件（第6弾）のPostgreSQL保存先（migrations/006_job_vacancies.sql のテーブル）。
// 募集案件の変更履歴・掲載回の所属の履歴・掲載回の関係・勤務地の候補は INSERT のみ（DB側のトリガーでも UPDATE・DELETE を禁止）。
// 募集案件（job_vacancies）だけを UPDATE する（編集・募集終了／再開。version で同時編集を検出し、変更は必ず履歴に残す）。
// 求人原稿・版・公開状態・掲載状態・実績・応募者のひも付けは、求人一覧・求人分析の保存先と同じ接続・同じトランザクションで扱う。
const { READ_SQL: POSTING_READ_SQL } = require("./jobPostingPgStore");

const TABLES = ["job_locations", "job_vacancies", "job_vacancy_events", "job_vacancy_posting_links", "job_posting_successions", "job_posting_job_ids", "job_posting_codes"];
const tokyo = column => `to_char(${column} AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') AS ${column}`;
const VACANCY_COLUMNS = `id::text AS id, title, department, job_type, recruit_class, location, to_char(registered_on, 'YYYY-MM-DD') AS registered_on,
  creator_name, category_id::text AS category_id, status, version, code_prefix, code_year, code_seq, code, client_key, actor, ${tokyo("created_at")}, ${tokyo("updated_at")}`;

// 求人原稿：後から登録した求人ID・参照番号（job_posting_job_ids）があれば、その求人ID・照合キーを使う（求人原稿の行は変更しない）
const POSTINGS_SQL = `SELECT p.id::text AS id, p.category_id::text AS category_id, p.media,
    CASE WHEN p.job_id IS NULL AND a.id IS NOT NULL THEN a.external_key ELSE p.external_key END AS external_key,
    CASE WHEN p.job_id IS NULL AND a.id IS NOT NULL THEN a.job_id ELSE p.job_id END AS job_id,
    p.title, p.actor, to_char(p.created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') AS created_at,
    CASE WHEN p.job_id IS NULL AND a.id IS NOT NULL THEN to_char(a.created_at AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') END AS job_id_added_at,
    c.code AS code
  FROM public.job_marketing_postings p LEFT JOIN public.job_posting_job_ids a ON a.posting_id = p.id
    LEFT JOIN public.job_posting_codes c ON c.posting_id = p.id ORDER BY p.id`;
const READ_SQL = {
  ...POSTING_READ_SQL,
  postings: POSTINGS_SQL,
  postingJobIds: `SELECT id::text AS id, posting_id::text AS posting_id, media, job_id, external_key, reason, actor, ${tokyo("created_at")}
    FROM public.job_posting_job_ids ORDER BY id`,
  vacancies: `SELECT ${VACANCY_COLUMNS} FROM public.job_vacancies ORDER BY id`,
  // 掲載回の社内管理番号（追記専用。採番したときの募集案件と連番）
  postingCodes: `SELECT id::text AS id, posting_id::text AS posting_id, vacancy_id::text AS vacancy_id, seq, code, client_key, actor, ${tokyo("created_at")}
    FROM public.job_posting_codes ORDER BY id`,
  vacancyEvents: `SELECT id::text AS id, vacancy_id::text AS vacancy_id, seq, kind, before_value, after_value, detail, reason, actor, ${tokyo("created_at")}
    FROM public.job_vacancy_events ORDER BY vacancy_id, seq`,
  vacancyLinks: `SELECT id::text AS id, posting_id::text AS posting_id, seq, vacancy_id::text AS vacancy_id, reason, actor, ${tokyo("created_at")}
    FROM public.job_vacancy_posting_links ORDER BY posting_id, seq`,
  successions: `SELECT id::text AS id, vacancy_id::text AS vacancy_id, old_posting_id::text AS old_posting_id, new_posting_id::text AS new_posting_id, mode,
      to_char(decided_on, 'YYYY-MM-DD') AS decided_on, reason, actor, ${tokyo("created_at")}
    FROM public.job_posting_successions ORDER BY id`,
  locations: `SELECT id::text AS id, name, ${tokyo("created_at")} FROM public.job_locations ORDER BY id`,
  // 分析用：すべての版の番号・タイトル・修正内容・登録日時（本文は読まない。一覧用の latestRevisions は最新の版だけのため使わない）
  revisionMeta: `SELECT id::text AS id, posting_id::text AS posting_id, revision_no, title, change_summary, ${tokyo("created_at")}
    FROM public.job_marketing_posting_revisions ORDER BY posting_id, revision_no`,
};
const num = value => value == null ? null : Number(value);
const READ_MAP = {
  planEvents: rows => rows.map(r => ({ ...r, budget: num(r.budget) })),
  records: rows => rows.map(r => ({ ...r, cost: num(r.cost) })),
  candidates: rows => rows.map(r => ({ ...r, is_coop: r.is_coop === true, is_deleted: r.is_deleted === true })),
};

function createPgVacancyStore(db, postingStore) {
  let readyCache = false;

  // 新しいテーブル・列と、求人一覧・求人分析のテーブルの有無。「有る」は確定後キャッシュし、「無い」はキャッシュしない
  async function ready(conn = db) {
    if (readyCache) return true;
    if (!(await postingStore.ready(conn))) return false;
    const checks = TABLES.map(t => `to_regclass('public.${t}') IS NOT NULL`).join(" AND ");
    const result = await conn.query(`SELECT (${checks}) AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.candidate_job_posting_links'::regclass
      AND attname = 'vacancy_id' AND NOT attisdropped) AS ready`);
    // 原稿の詳細項目の列（同じ migration 006 で追加）も揃っていること
    readyCache = result.rows?.[0]?.ready === true && await postingStore.revisionExtReady(conn);
    return readyCache;
  }

  function tx(client) {
    const q = (sql, params) => client.query(sql, params).then(r => r.rows);
    return {
      ...postingStore.tx(client),
      listVacancies: () => q(READ_SQL.vacancies),
      async getVacancy(id, { lock } = {}) {
        if (!/^\d+$/.test(String(id))) return null;
        return (await q(`SELECT ${VACANCY_COLUMNS} FROM public.job_vacancies WHERE id = $1::bigint${lock ? " FOR UPDATE" : ""}`, [id]))[0] || null;
      },
      async insertVacancy(row) {
        return (await q(
          `INSERT INTO public.job_vacancies (title, department, job_type, recruit_class, location, registered_on, creator_name, category_id, code_prefix, code_year, code_seq, code, client_key, actor)
          VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::date, $7::text, $8::bigint, $9::text, $10::integer, $11::integer, $12::text, $13::text, $14::text) RETURNING ${VACANCY_COLUMNS}`,
          [row.title, row.department ?? null, row.job_type, row.recruit_class, row.location ?? null, row.registered_on, row.creator_name ?? null, row.category_id,
            row.code_prefix, row.code_year, row.code_seq, row.code, row.client_key ?? null, row.actor ?? null],
        ))[0];
      },
      // 編集・募集終了／再開。expected_version と一致した場合だけ更新し、version を1つ進める（一致しなければ null）
      async updateVacancy(id, expectedVersion, changes) {
        return (await q(
          `UPDATE public.job_vacancies SET title = $3::text, department = $4::text, job_type = $5::text, recruit_class = $6::text, location = $7::text,
            registered_on = $8::date, creator_name = $9::text, category_id = $10::bigint, status = $11::text, version = version + 1, updated_at = NOW()
          WHERE id = $1::bigint AND version = $2::integer RETURNING ${VACANCY_COLUMNS}`,
          [id, expectedVersion, changes.title, changes.department ?? null, changes.job_type, changes.recruit_class, changes.location ?? null,
            changes.registered_on, changes.creator_name ?? null, changes.category_id, changes.status],
        ))[0] || null;
      },
      listVacancyEvents: () => q(READ_SQL.vacancyEvents),
      async insertVacancyEvent(row) {
        await client.query(
          `INSERT INTO public.job_vacancy_events (vacancy_id, seq, kind, before_value, after_value, detail, reason, actor)
          VALUES ($1::bigint, $2::integer, $3::text, $4::jsonb, $5::jsonb, $6::jsonb, $7::text, $8::text)`,
          [row.vacancy_id, row.seq, row.kind, row.before == null ? null : JSON.stringify(row.before), row.after == null ? null : JSON.stringify(row.after),
            row.detail == null ? null : JSON.stringify(row.detail), row.reason ?? null, row.actor ?? null],
        );
      },
      listVacancyLinks: () => q(READ_SQL.vacancyLinks),
      async insertVacancyLink(row) {
        await client.query(
          `INSERT INTO public.job_vacancy_posting_links (posting_id, seq, vacancy_id, reason, actor) VALUES ($1::bigint, $2::integer, $3::bigint, $4::text, $5::text)`,
          [row.posting_id, row.seq, row.vacancy_id ?? null, row.reason ?? null, row.actor ?? null],
        );
      },
      listPostings: () => q(POSTINGS_SQL),
      listPostingJobIds: () => q(READ_SQL.postingJobIds),
      async insertPostingJobId(row) {
        await client.query(
          `INSERT INTO public.job_posting_job_ids (posting_id, media, job_id, external_key, reason, actor) VALUES ($1::bigint, $2::text, $3::text, $4::text, $5::text, $6::text)`,
          [row.posting_id, row.media, row.job_id, row.external_key, row.reason ?? null, row.actor ?? null],
        );
      },
      listPostingCodes: () => q(READ_SQL.postingCodes),
      async insertPostingCode(row) {
        await client.query(
          `INSERT INTO public.job_posting_codes (posting_id, vacancy_id, seq, code, client_key, actor) VALUES ($1::bigint, $2::bigint, $3::integer, $4::text, $5::text, $6::text)`,
          [row.posting_id, row.vacancy_id, row.seq, row.code, row.client_key ?? null, row.actor ?? null],
        );
      },
      listSuccessions: () => q(READ_SQL.successions),
      async insertSuccession(row) {
        await client.query(
          `INSERT INTO public.job_posting_successions (vacancy_id, old_posting_id, new_posting_id, mode, decided_on, reason, actor)
          VALUES ($1::bigint, $2::bigint, $3::bigint, $4::text, $5::date, $6::text, $7::text)`,
          [row.vacancy_id, row.old_posting_id, row.new_posting_id, row.mode, row.decided_on, row.reason ?? null, row.actor ?? null],
        );
      },
      listLocations: () => q(READ_SQL.locations),
      // 勤務地の候補を追加（同じ表記が既にあれば何もしない）
      async insertLocation(name, actor) {
        await client.query(`INSERT INTO public.job_locations (name, actor) VALUES ($1::text, $2::text) ON CONFLICT (name) DO NOTHING`, [name, actor ?? null]);
      },
    };
  }

  // 読み取り専用のまとめ読み（一覧・詳細・分析）。求人一覧と同じく、REPEATABLE READ の読み取り専用トランザクションで1回の往復にまとめる
  async function read(keys, opts = {}) {
    const client = await db.connect();
    try {
      let wanted = [...keys];
      if (wanted.includes("selectionEvents")) {
        const ok = (await client.query("SELECT to_regclass('public.candidate_selection_events') IS NOT NULL AS ok")).rows?.[0]?.ok === true;
        if (!ok) wanted = wanted.filter(k => k !== "selectionEvents");
      }
      const sql = wanted.map(k => k === "revisions" && !opts.fullRevisions ? READ_SQL.latestRevisions : READ_SQL[k]);
      const results = await client.query(["BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY", ...sql, "COMMIT"].join(";\n"));
      const list = Array.isArray(results) ? results : [results];
      const out = Object.fromEntries(keys.map(k => [k, []]));
      wanted.forEach((k, i) => { const rows = list[i + 1].rows; out[k] = READ_MAP[k] ? READ_MAP[k](rows) : rows; });
      client.release();
      return out;
    } catch (err) {
      let broken = false;
      try { await client.query("ROLLBACK"); } catch { broken = true; }
      client.release(broken ? err : undefined);
      throw err;
    }
  }

  async function transaction(work) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await work(tx(client));
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* 接続断時は元のエラーを優先 */ }
      throw err;
    } finally {
      client.release();
    }
  }

  // vacancy: 求人一覧のサービスが、所属の募集案件も読む保存先かどうかの印
  return { ready, transaction, tx, read, vacancy: true, revisionExtReady: conn => postingStore.revisionExtReady(conn) };
}

module.exports = { createPgVacancyStore, TABLES, READ_SQL };
