-- 募集案件 migration（006）適用後の確認（読み取りのみ）。必ず READ ONLY のトランザクションで実行し、最後は ROLLBACK する。
-- psql -X -v ON_ERROR_STOP=1 "<接続先>" -c "BEGIN TRANSACTION READ ONLY" -c "SHOW transaction_read_only" -f tools/sql/job_vacancies_postcheck_readonly.sql -c "ROLLBACK"

-- 1. 新しいテーブル・列があること（すべて NOT NULL / true）
SELECT to_regclass('public.job_locations') AS job_locations, to_regclass('public.job_vacancies') AS job_vacancies,
  to_regclass('public.job_vacancy_events') AS job_vacancy_events, to_regclass('public.job_vacancy_posting_links') AS job_vacancy_posting_links,
  to_regclass('public.job_posting_successions') AS job_posting_successions, to_regclass('public.job_posting_job_ids') AS job_posting_job_ids,
  to_regclass('public.job_posting_codes') AS job_posting_codes,
  (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.job_vacancies'::regclass AND attname = ANY (ARRAY['code_prefix', 'code_year', 'code_seq', 'code', 'client_key']) AND NOT attisdropped) = 5 AS vacancy_code_columns_exist,
  to_regprocedure('public.job_posting_code_letters(integer)') IS NOT NULL AND to_regprocedure('public.job_vacancy_code_immutable()') IS NOT NULL
    AND to_regprocedure('public.job_posting_code_check()') IS NOT NULL AS code_functions_exist,
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.candidate_job_posting_links'::regclass AND attname = 'vacancy_id' AND NOT attisdropped) AS links_vacancy_id_exists,
  (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.job_marketing_posting_revisions'::regclass AND attname = ANY (ARRAY['media_job_id', 'job_description', 'fixed_overtime', 'break_time', 'requirements', 'benefits']) AND NOT attisdropped) = 6 AS revision_detail_columns_exist;

-- 2. 新しいテーブルは空（適用直後。移行は利用者が画面で1件ずつ行う）
SELECT (SELECT count(*) FROM public.job_locations) AS locations, (SELECT count(*) FROM public.job_vacancies) AS vacancies,
  (SELECT count(*) FROM public.job_vacancy_events) AS vacancy_events, (SELECT count(*) FROM public.job_vacancy_posting_links) AS posting_links,
  (SELECT count(*) FROM public.job_posting_successions) AS successions, (SELECT count(*) FROM public.job_posting_job_ids) AS posting_job_ids,
  (SELECT count(*) FROM public.job_posting_codes) AS posting_codes,
  (SELECT count(*) FROM public.candidate_job_posting_links WHERE vacancy_id IS NOT NULL) AS vacancy_only_links,
  (SELECT count(*) FROM public.job_marketing_posting_revisions WHERE media_job_id IS NOT NULL OR job_description IS NOT NULL OR fixed_overtime IS NOT NULL
    OR break_time IS NOT NULL OR requirements IS NOT NULL OR benefits IS NOT NULL) AS revisions_with_detail;

-- 3. 制約（公開状態に ended が追加され、ひも付けは掲載回と募集案件の同時指定を禁止。社内管理番号の形式・一意）
SELECT conrelid::regclass AS tbl, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
WHERE (conrelid = 'public.job_marketing_posting_visibility'::regclass AND conname IN ('job_marketing_posting_visibility_visibility_check', 'job_marketing_posting_visibility_previous_visibility_check'))
   OR (conrelid = 'public.candidate_job_posting_links'::regclass AND conname = 'candidate_job_posting_links_target_check')
   OR (conrelid = 'public.job_vacancies'::regclass AND conname IN ('job_vacancies_code_format', 'job_vacancies_code_seq_unique', 'job_vacancies_code_unique'))
   OR (conrelid = 'public.job_posting_codes'::regclass AND conname IN ('job_posting_codes_posting_unique', 'job_posting_codes_seq_unique', 'job_posting_codes_code_unique'))
ORDER BY 1, 2;

-- 4. トリガー（16件。追記専用12件＋掲載回の番号の追記専用2件・番号の確認1件・募集案件の番号の変更禁止1件。job_vacancies は削除・TRUNCATE・番号の変更を禁止）
SELECT tgrelid::regclass AS tbl, tgname FROM pg_trigger
WHERE NOT tgisinternal AND tgrelid IN ('public.job_locations'::regclass, 'public.job_vacancies'::regclass, 'public.job_vacancy_events'::regclass,
  'public.job_vacancy_posting_links'::regclass, 'public.job_posting_successions'::regclass, 'public.job_posting_job_ids'::regclass, 'public.job_posting_codes'::regclass)
ORDER BY 1, 2;

-- 4-2. 社内管理番号の年の保護（登録日の範囲・年の制約・作成時の年の確認・変更の禁止）
--   registered_on は 2000〜2099年、code_year は 0〜99、トリガー job_vacancies_code_fixed は BEFORE INSERT OR UPDATE、関数は登録日の年を確認していること（has_year_check = true）
SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
WHERE conrelid = 'public.job_vacancies'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '(registered_on|code_year)' ORDER BY 1;
SELECT pg_get_triggerdef(t.oid) AS trigger_def, t.tgenabled AS enabled FROM pg_trigger t
WHERE t.tgrelid = 'public.job_vacancies'::regclass AND t.tgname = 'job_vacancies_code_fixed';
SELECT position('NEW.code_year IS DISTINCT FROM (EXTRACT(YEAR FROM NEW.registered_on)::integer % 100)' IN p.prosrc) > 0
    AND position('社内管理番号の年が登録日の年と一致しません' IN p.prosrc) > 0
    AND position('NEW.code_year IS DISTINCT FROM OLD.code_year' IN p.prosrc) > 0 AS has_year_check
  FROM pg_proc p WHERE p.oid = to_regprocedure('public.job_vacancy_code_immutable()');
-- 関数の定義全体（migration 006 の job_vacancy_code_immutable と同じであること）
SELECT pg_get_functiondef(to_regprocedure('public.job_vacancy_code_immutable()')) AS function_def;

-- 5. 既存の件数（適用前の確認の 4. と同じであること）
SELECT (SELECT count(*) FROM public.job_marketing_categories) AS categories, (SELECT count(*) FROM public.job_marketing_postings) AS postings,
  (SELECT count(*) FROM public.job_marketing_posting_revisions) AS revisions, (SELECT count(*) FROM public.job_marketing_posting_visibility) AS visibility,
  (SELECT count(*) FROM public.job_marketing_plan_events) AS plan_events, (SELECT count(*) FROM public.job_marketing_imports) AS imports,
  (SELECT count(*) FROM public.job_marketing_records) AS records, (SELECT count(*) FROM public.candidate_job_posting_links) AS links,
  (SELECT count(*) FROM public.candidates) AS candidates;

-- 6. 公開ロールから参照できないこと（RLS 有効・anon / authenticated に権限なし）
SELECT c.relname, c.relrowsecurity,
  has_table_privilege('anon', c.oid, 'SELECT') AS anon_select, has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_select
FROM pg_class c WHERE c.relname IN ('job_locations', 'job_vacancies', 'job_vacancy_events', 'job_vacancy_posting_links', 'job_posting_successions', 'job_posting_job_ids', 'job_posting_codes')
  AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') ORDER BY 1;
