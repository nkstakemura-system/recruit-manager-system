-- 006 適用後、手動で一度だけ実行。既存の募集案件・応募者・雇用形態は更新しない。
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE public.job_vacancies IN ACCESS EXCLUSIVE MODE;

-- 006 と違う定義を誤って置き換えない。再実行もここで停止する。
DO $$
DECLARE
  current_rule text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO current_rule
    FROM pg_constraint
   WHERE conrelid = 'public.job_vacancies'::regclass AND contype = 'c'
     AND conname = 'job_vacancies_recruit_class_check' AND convalidated;
  IF current_rule IS DISTINCT FROM
    $rule$(recruit_class = ANY (ARRAY['manager'::text, 'general'::text, 'part'::text, 'dispatch'::text]))$rule$ THEN
    RAISE EXCEPTION '募集区分の制約が006の定義と一致しません。適用状況を確認してください。';
  END IF;
END $$;

ALTER TABLE public.job_vacancies
  DROP CONSTRAINT job_vacancies_recruit_class_check,
  ADD CONSTRAINT job_vacancies_recruit_class_check
    CHECK (recruit_class IN ('manager', 'general', 'part', 'dispatch', 'coop'));
COMMIT;
