"use strict";
// 求人一覧（第5弾）のPostgreSQL保存先（migrations/005_job_postings.sql のテーブル）。
// 求人内容の版・公開／非公開の履歴・応募者とのひも付け履歴は INSERT のみ（DB側のトリガーでも UPDATE・DELETE を禁止）。
// 求人原稿・掲載状態・実績は求人分析の保存先（jobMarketingPgStore）と同じ接続・同じトランザクションで読む。
// 応募者は読み取りのみ（ひも付けの変更時に行をロックするだけで、candidates の値は変更しない）。
const TABLES = ["job_marketing_posting_revisions", "job_marketing_posting_visibility", "candidate_job_posting_links"];
const tokyo = column => `to_char(${column} AT TIME ZONE 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') AS ${column}`;
const num = value => value == null ? null : Number(value);
// migration 006 で追加した詳細項目の列。列が無い（006 未適用の）DBでも読めるよう to_jsonb で読む（無ければ NULL）
const EXT_COLUMNS = ["media_job_id", "job_description", "fixed_overtime", "break_time", "requirements", "benefits"];
const extSelect = (alias, only = EXT_COLUMNS) => EXT_COLUMNS.map(c => only.includes(c) ? `(to_jsonb(${alias}) ->> '${c}') AS ${c}` : `NULL::text AS ${c}`).join(", ");
const REVISION_COLUMNS = `id::text AS id, posting_id::text AS posting_id, revision_no, title, body, url, location, employment_type, salary, work_hours,
            holidays, other_conditions, contact_person, ${extSelect("r")}, change_summary, change_reason, actor, ${tokyo("created_at")}`;

// 一覧・詳細の読み取り（read）で使う SELECT。パラメータを持たない固定の文だけ（1回の往復でまとめて送るため）。
// 結果の形は tx の list* と同じ（日別データ daily は一覧・詳細で使わないため読まない）
const READ_SQL = {
  categories: `SELECT id::text AS id, name, is_active, sort_order, ${tokyo("created_at")}, ${tokyo("updated_at")}
    FROM public.job_marketing_categories ORDER BY sort_order, id`,
  postings: `SELECT id::text AS id, category_id::text AS category_id, media, external_key, job_id, title, actor, ${tokyo("created_at")}
    FROM public.job_marketing_postings ORDER BY id`,
  revisions: `SELECT ${REVISION_COLUMNS} FROM public.job_marketing_posting_revisions r ORDER BY posting_id, revision_no`,
  // 一覧用：求人ごとの最新の版だけ（全文は読まない）
  latestRevisions: `SELECT DISTINCT ON (posting_id) id::text AS id, posting_id::text AS posting_id, revision_no, title, NULL::text AS body, url, location,
      employment_type, NULL::text AS salary, NULL::text AS work_hours, NULL::text AS holidays, NULL::text AS other_conditions, NULL::text AS contact_person,
      ${extSelect("r", ["media_job_id"])}, NULL::text AS change_summary, NULL::text AS change_reason, actor, ${tokyo("created_at")}
    FROM public.job_marketing_posting_revisions r ORDER BY posting_id, revision_no DESC`,
  deadlines: `SELECT id::text AS id, posting_id::text AS posting_id, visibility_seq, to_char(deadline, 'YYYY-MM-DD') AS deadline FROM public.job_posting_deadlines ORDER BY id`,
  visibility: `SELECT id::text AS id, posting_id::text AS posting_id, seq, visibility, previous_visibility,
      to_char(effective_date, 'YYYY-MM-DD') AS effective_date, reason, actor, ${tokyo("created_at")}
    FROM public.job_marketing_posting_visibility ORDER BY posting_id, seq`,
  planEvents: `SELECT id::text AS id, kind, category_id::text AS category_id, posting_id::text AS posting_id, supersedes_id::text AS supersedes_id,
      status, to_char(effective_date, 'YYYY-MM-DD') AS effective_date, budget, note, reason, actor, ${tokyo("created_at")}
    FROM public.job_marketing_plan_events ORDER BY id`,
  records: `SELECT id::text AS id, kind, category_id::text AS category_id, supersedes_id::text AS supersedes_id, media,
      to_char(period_start, 'YYYY-MM-DD') AS period_start, to_char(period_end, 'YYYY-MM-DD') AS period_end, plan_type,
      impressions, clicks, apply_starts, applies, cost, note, source, import_id::text AS import_id, posting_id::text AS posting_id,
      source_meta, NULL::jsonb AS daily, reason, actor, ${tokyo("created_at")}
    FROM public.job_marketing_records ORDER BY id`,
  candidates: `SELECT id::text AS id, name_kanji, to_char(applied_at, 'YYYY-MM-DD') AS applied_at, status::text AS status, decline_reason,
      is_coop, company_name, is_deleted, source_type, agent_name,
      (to_jsonb(candidates) #>> '{route_state,moves,0,from_coop}')::boolean AS origin_coop
    FROM public.candidates`,
  // vacancy_id（募集案件だけのひも付け・migration 006）は列が無いDBでも NULL として読む（to_jsonb で列の有無を問わない）
  links: `SELECT id::text AS id, candidate_id::text AS candidate_id, seq, posting_id::text AS posting_id, (to_jsonb(l) ->> 'vacancy_id') AS vacancy_id,
      reason, actor, ${tokyo("created_at")}
    FROM public.candidate_job_posting_links l ORDER BY candidate_id, seq`,
  selectionEvents: `SELECT candidate_id::text AS candidate_id, id::text AS id, seq, kind, stage_number, to_char(event_date, 'YYYY-MM-DD') AS event_date,
      note, attendee, ended_stage, source, target_event_id::text AS target_event_id, payload
    FROM public.candidate_selection_events ORDER BY candidate_id, seq`,
};
const READ_MAP = {
  planEvents: rows => rows.map(r => ({ ...r, budget: num(r.budget) })),
  records: rows => rows.map(r => ({ ...r, cost: num(r.cost) })),
  candidates: rows => rows.map(r => ({ ...r, is_coop: r.is_coop === true, is_deleted: r.is_deleted === true })),
};

function createPgJobPostingStore(db, marketingStore) {
  let readyCache = false;
  let extCache = false;
  let selectionTableCache = false;

  // 原稿の詳細項目の列（migration 006）の有無。「有る」は確定後キャッシュし、「無い」はキャッシュしない
  async function revisionExtReady(conn = db) {
    if (extCache) return true;
    const result = await conn.query(`SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = to_regclass('public.job_marketing_posting_revisions')
      AND attname = ANY($1::text[]) AND NOT attisdropped`, [EXT_COLUMNS]);
    extCache = result.rows?.[0]?.n === EXT_COLUMNS.length;
    return extCache;
  }

  // 新しいテーブルと求人分析のテーブルの有無。「有る」は確定後キャッシュし、「無い」はキャッシュしない
  async function ready(conn = db) {
    if (readyCache) return true;
    if (!(await marketingStore.ready())) return false;
    const checks = TABLES.map(t => `to_regclass('public.${t}') IS NOT NULL`).join(" AND ");
    const result = await conn.query(`SELECT (${checks}) AS ready`);
    readyCache = result.rows?.[0]?.ready === true;
    return readyCache;
  }

  function tx(client) {
    return {
      ...marketingStore.tx(client),
      async listRevisions() {
        const result = await client.query(`SELECT ${REVISION_COLUMNS} FROM public.job_marketing_posting_revisions r ORDER BY posting_id, revision_no`);
        return result.rows;
      },
      // 詳細項目の列が無い（006 未適用の）DBでは、詳細項目に値がある場合だけ保存せずに止める（値を黙って捨てない）
      async insertRevision(row) {
        const ext = await revisionExtReady(client);
        if (!ext && EXT_COLUMNS.some(c => row[c] != null && row[c] !== "")) {
          throw Object.assign(new Error("原稿の詳細項目（求人ID（URL）・仕事内容・固定残業代・休憩時間・応募条件・待遇）の保存先が未作成です（migration 006 未適用）。詳細項目を空にして保存してください"),
            { status: 409, code: "revision_ext_unavailable" });
        }
        const cols = ["posting_id", "revision_no", "title", "body", "url", "location", "employment_type", "salary", "work_hours", "holidays", "other_conditions",
          "contact_person", ...(ext ? EXT_COLUMNS : []), "change_summary", "change_reason", "actor"];
        const types = { posting_id: "bigint", revision_no: "integer" };
        await client.query(
          `INSERT INTO public.job_marketing_posting_revisions (${cols.join(", ")})
          VALUES (${cols.map((c, i) => `$${i + 1}::${types[c] || "text"}`).join(", ")})`,
          cols.map(c => row[c] ?? null),
        );
      },
      async listDeadlines() { return (await client.query(READ_SQL.deadlines)).rows; },
      async insertDeadline(row) {
        await client.query("INSERT INTO public.job_posting_deadlines (posting_id, visibility_seq, deadline, actor) VALUES ($1::bigint,$2::integer,$3::date,$4::text)", [row.posting_id,row.visibility_seq,row.deadline,row.actor ?? null]);
      },
      async listVisibility() {
        const result = await client.query(
          `SELECT id::text AS id, posting_id::text AS posting_id, seq, visibility, previous_visibility,
            to_char(effective_date, 'YYYY-MM-DD') AS effective_date, reason, actor, ${tokyo("created_at")}
          FROM public.job_marketing_posting_visibility ORDER BY posting_id, seq`,
        );
        return result.rows;
      },
      async insertVisibility(row) {
        await client.query(
          `INSERT INTO public.job_marketing_posting_visibility (posting_id, seq, visibility, previous_visibility, effective_date, reason, actor)
          VALUES ($1::bigint, $2::integer, $3::text, $4::text, $5::date, $6::text, $7::text)`,
          [row.posting_id, row.seq, row.visibility, row.previous_visibility ?? null, row.effective_date, row.reason ?? null, row.actor ?? null],
        );
      },
      async listLinks() {
        const result = await client.query(READ_SQL.links);
        return result.rows;
      },
      async insertLink(row) {
        // 募集案件だけのひも付け（vacancy_id）は migration 006 の列。指定がある場合だけ列を使う（未適用のDBでは従来の列だけ）
        if (row.vacancy_id != null) {
          await client.query(
            `INSERT INTO public.candidate_job_posting_links (candidate_id, seq, posting_id, vacancy_id, reason, actor)
            VALUES ($1, $2::integer, NULL, $3::bigint, $4::text, $5::text)`,
            [row.candidate_id, row.seq, row.vacancy_id, row.reason ?? null, row.actor ?? null],
          );
          return;
        }
        // candidate_id の型は列から推論させる（candidates.id の型を推測しない）
        await client.query(
          `INSERT INTO public.candidate_job_posting_links (candidate_id, seq, posting_id, reason, actor)
          VALUES ($1, $2::integer, $3::bigint, $4::text, $5::text)`,
          [row.candidate_id, row.seq, row.posting_id ?? null, row.reason ?? null, row.actor ?? null],
        );
      },
      async getCandidate(id, { lock } = {}) {
        const result = await client.query(`SELECT id::text AS id,
          COALESCE((to_jsonb(candidates) #>> '{route_state,moves,0,from_coop}')::boolean, is_coop) AS is_coop,
          source_type FROM public.candidates WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
        const row = result.rows[0];
        return row ? { id: row.id, is_coop: row.is_coop === true, source_type: row.source_type ?? null } : null;
      },
      // 応募数・採用数の判定に使う列だけを読む（連絡先などは読まない）
      async listCandidatesBasic() {
        const result = await client.query(
          `SELECT id::text AS id, name_kanji, to_char(applied_at, 'YYYY-MM-DD') AS applied_at, status::text AS status, decline_reason,
            is_coop, company_name, is_deleted, source_type, agent_name,
      (to_jsonb(candidates) #>> '{route_state,moves,0,from_coop}')::boolean AS origin_coop
          FROM public.candidates`,
        );
        return result.rows.map(r => ({ ...r, is_coop: r.is_coop === true, is_deleted: r.is_deleted === true }));
      },
      // 選考履歴（テーブル未作成なら空。従来の進捗で判定する）
      async listSelectionEvents() {
        const has = await client.query("SELECT to_regclass('public.candidate_selection_events') IS NOT NULL AS ok");
        if (has.rows?.[0]?.ok !== true) return [];
        const result = await client.query(
          `SELECT candidate_id::text AS candidate_id, id::text AS id, seq, kind, stage_number, to_char(event_date, 'YYYY-MM-DD') AS event_date,
            note, attendee, ended_stage, source, target_event_id::text AS target_event_id, payload
          FROM public.candidate_selection_events ORDER BY candidate_id, seq`,
        );
        return result.rows;
      },
    };
  }

  // 読み取り専用のまとめ読み（一覧・詳細・応募者モーダル・応募者の求人）。
  // 必要な SELECT を1回の往復でまとめて送る（REPEATABLE READ の読み取り専用トランザクション内なので、すべて同じ時点のデータ）。
  // keys: READ_SQL のキー。revisions は opts.fullRevisions が無ければ最新の版だけ（全文なし）を読む
  async function read(keys, opts = {}) {
    const client = await db.connect();
    try {
      let wanted = [...keys];
      if (wanted.includes("selectionEvents") && !selectionTableCache) {
        // 選考履歴テーブル（migration 003）の有無。「有る」は確定後キャッシュする
        selectionTableCache = (await client.query("SELECT to_regclass('public.candidate_selection_events') IS NOT NULL AS ok")).rows?.[0]?.ok === true;
        if (!selectionTableCache) wanted = wanted.filter(k => k !== "selectionEvents");
      }
      const sql = wanted.map(k => k === "revisions" && !opts.fullRevisions ? READ_SQL.latestRevisions : READ_SQL[k]);
      const results = await client.query(["BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY", ...sql, "COMMIT"].join(";\n"));
      const list = Array.isArray(results) ? results : [results];
      const out = Object.fromEntries(keys.map(k => [k, []]));
      wanted.forEach((k, i) => { const rows = list[i + 1].rows; out[k] = READ_MAP[k] ? READ_MAP[k](rows) : rows; });
      client.release();
      return out;
    } catch (err) {
      // 途中で失敗した場合は取り消してから接続を返す。取り消しも失敗した接続は状態が不明なため、プールに戻さず破棄する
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

  return { ready, transaction, tx, read, revisionExtReady };
}

module.exports = { createPgJobPostingStore, TABLES, READ_SQL, EXT_COLUMNS };
