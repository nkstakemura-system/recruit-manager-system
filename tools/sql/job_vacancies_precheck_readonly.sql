-- 募集案件 migration（006）適用前の確認（読み取りのみ）。必ず READ ONLY のトランザクションで実行し、最後は ROLLBACK する。
-- psql -X -v ON_ERROR_STOP=1 "<接続先>" -c "BEGIN TRANSACTION READ ONLY" -c "SHOW transaction_read_only" -f tools/sql/job_vacancies_precheck_readonly.sql -c "ROLLBACK"
-- 個人情報（氏名・連絡先など）は出力しない。件数・定義・ID のみ。

-- 0. 接続先とロール（API の DATABASE_URL と同じロールであること）
SELECT current_database() AS db, current_user, current_setting('transaction_read_only') AS read_only, now() AT TIME ZONE 'Asia/Tokyo' AS now_jst;

-- 1. 新しいテーブル・列が無いこと（すべて NULL / false であること）
SELECT to_regclass('public.job_locations') AS job_locations, to_regclass('public.job_vacancies') AS job_vacancies,
  to_regclass('public.job_vacancy_events') AS job_vacancy_events, to_regclass('public.job_vacancy_posting_links') AS job_vacancy_posting_links,
  to_regclass('public.job_posting_successions') AS job_posting_successions, to_regclass('public.job_posting_job_ids') AS job_posting_job_ids,
  to_regclass('public.job_posting_codes') AS job_posting_codes,
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.candidate_job_posting_links'::regclass AND attname = 'vacancy_id' AND NOT attisdropped) AS links_vacancy_id_exists,
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.job_marketing_posting_revisions'::regclass AND attname = ANY (ARRAY['media_job_id', 'job_description', 'fixed_overtime', 'break_time', 'requirements', 'benefits']) AND NOT attisdropped) AS revision_detail_columns_exist,
  -- 社内管理番号の関数（無いこと）
  to_regprocedure('public.job_posting_code_letters(integer)') AS fn_code_letters, to_regprocedure('public.job_vacancy_code_immutable()') AS fn_code_immutable,
  to_regprocedure('public.job_posting_code_check()') AS fn_code_check;

-- 2. 前提（migration 004・005 適用済み。関数がある）
SELECT to_regclass('public.job_marketing_postings') IS NOT NULL AS postings, to_regclass('public.job_marketing_posting_visibility') IS NOT NULL AS visibility,
  to_regclass('public.candidate_job_posting_links') IS NOT NULL AS links, to_regprocedure('public.job_marketing_append_only()') IS NOT NULL AS append_only_function;

-- 3. 差し替える制約の定義（下の2行と完全一致すること。違えば migration は何もせず停止する）
--    CHECK ((visibility = ANY (ARRAY['public'::text, 'private'::text])))
--    CHECK (((previous_visibility IS NULL) OR (previous_visibility = ANY (ARRAY['public'::text, 'private'::text]))))
SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
WHERE conrelid = 'public.job_marketing_posting_visibility'::regclass AND conname IN ('job_marketing_posting_visibility_visibility_check', 'job_marketing_posting_visibility_previous_visibility_check')
ORDER BY conname;

-- 4. 件数（記録しておき、適用後の確認の 5. と比べる。適用で変わらないこと）
SELECT (SELECT count(*) FROM public.job_marketing_categories) AS categories, (SELECT count(*) FROM public.job_marketing_postings) AS postings,
  (SELECT count(*) FROM public.job_marketing_posting_revisions) AS revisions, (SELECT count(*) FROM public.job_marketing_posting_visibility) AS visibility,
  (SELECT count(*) FROM public.job_marketing_plan_events) AS plan_events, (SELECT count(*) FROM public.job_marketing_imports) AS imports,
  (SELECT count(*) FROM public.job_marketing_records) AS records, (SELECT count(*) FROM public.candidate_job_posting_links) AS links,
  (SELECT count(*) FROM public.candidates) AS candidates;

-- 5. 公開状態の値（public / private だけであること）
SELECT visibility, count(*) FROM public.job_marketing_posting_visibility GROUP BY 1 ORDER BY 1;

-- 6. ロック（対象テーブルにロックを持つ他のセッションが無いこと。適用の直前にもう一度実行する）
SELECT l.pid, l.mode, l.granted, c.relname FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
WHERE c.relname IN ('job_marketing_posting_visibility', 'candidate_job_posting_links', 'job_marketing_postings', 'job_marketing_categories') AND l.pid <> pg_backend_pid();
