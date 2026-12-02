-- 募集案件（親）・掲載回の所属・掲載回の関係・勤務地候補（第6弾）。手動適用専用。アプリ起動時には実行しない。※本番未適用（ファイル準備のみ）
--
-- 管理構造（4階層）
--   1. 募集案件（親）            job_vacancies（新規）
--   2. 掲載媒体                  既存の求人原稿（job_marketing_postings）の media
--   3. 掲載回（求人ID・URL単位）  既存の求人原稿（job_marketing_postings）。求人IDが変われば別の掲載回
--   4. 原稿版・掲載条件の履歴     既存の版（job_marketing_posting_revisions）・掲載状態（job_marketing_plan_events）
--
-- 方針
-- * 既存のテーブルは作り直さない。既存の行（求人原稿・版・公開状態・掲載状態・実績・取込・応募者・選考）は変更・補正・削除しない。
-- * 新規テーブルは7つ（job_vacancies には社内管理番号の列・job_posting_codes は掲載回の社内管理番号）:
--     job_locations                 勤務地の候補（入力した表記のまま追加。別の表記に置き換えない。追記専用）
--     job_vacancies                 募集案件（親）。編集・募集終了／再開だけ UPDATE（削除は禁止）。変更は必ず履歴に残す
--     job_vacancy_events            募集案件の変更履歴（作成・編集・募集終了・再開。追記専用）
--     job_vacancy_posting_links     掲載回がどの募集案件に属するかの履歴（追記専用。最新の行が現在の所属。vacancy_id NULL は所属の解除）
--     job_posting_successions       旧掲載と新しい掲載の関係（終了して切替／同時掲載。追記専用）
--     job_posting_job_ids           求人IDなしで登録した掲載回に、後から登録した求人ID・参照番号（CSV取込の照合用。掲載回ごとに1回。追記専用）
--     job_posting_codes             掲載回の社内管理番号（省26001-A など。掲載回ごとに1回。追記専用。Indeed の jk・CSVの参照番号とは別）
-- * 新規の関数は3つ: job_posting_code_letters（番号の英字）・job_vacancy_code_immutable（募集案件の番号の変更禁止）・job_posting_code_check（掲載回の番号の確認）
-- * 社内管理番号の採番のために既存の求人原稿・実績の行は変更しない（既存の求人は移行画面で所属させたときに番号を追記する）
-- * 既存テーブルの変更は3点のみ（既存の行の値は変更しない）:
--     1) 掲載回のNKS内部の状態（job_marketing_posting_visibility）に「終了・アーカイブ」（ended）を追加する（値の種類の制約の差し替え）。
--        外部媒体の掲載・停止とは無関係（外部には何も送らない）。
--     2) 応募者と求人のひも付け履歴（candidate_job_posting_links）に、募集案件だけのひも付け（vacancy_id）の列を追加する。
--        掲載回のひも付け（posting_id）と募集案件だけのひも付け（vacancy_id）は同時に持たない（どちらか、または両方 NULL＝不明）。
--     3) 原稿の版（job_marketing_posting_revisions）に詳細項目の列（URLの求人ID・仕事内容・固定残業代・休憩時間・応募条件・待遇）を追加する。
--        既存の版は NULL のまま。原稿全文は従来どおり body に保存する。
-- * 既存の求人原稿は自動で募集案件に所属させない（移行画面で利用者が1件ずつ確認して所属の履歴を追記する）。
-- * 同名テーブル・列が既にある場合、前提のテーブル・制約が想定と違う場合は、何もせずエラーで停止する。
-- * ロック待ちは3秒で打ち切る。失敗時は全体が取り消され、何も作成・変更されない。
--   制約の差し替え・列の追加で job_marketing_posting_visibility・candidate_job_posting_links・job_marketing_posting_revisions に ACCESS EXCLUSIVE ロックを短時間取る。
--
-- 手順書: tools/sql/RUNBOOK_job_vacancies_migration.md
-- 適用前の確認（読み取りのみ）: tools/sql/job_vacancies_precheck_readonly.sql
-- 適用後の確認（読み取りのみ）: tools/sql/job_vacancies_postcheck_readonly.sql
-- 適用順: このSQLを適用 → 確認 → 新しいAPI/画面をデプロイ。
-- （新しいAPIはテーブル未作成でも従来どおり動作し、募集案件の画面のみ「未作成」と表示する）
BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  def text;
BEGIN
  IF to_regclass('public.job_locations') IS NOT NULL
    OR to_regclass('public.job_vacancies') IS NOT NULL
    OR to_regclass('public.job_vacancy_events') IS NOT NULL
    OR to_regclass('public.job_vacancy_posting_links') IS NOT NULL
    OR to_regclass('public.job_posting_successions') IS NOT NULL
    OR to_regclass('public.job_posting_job_ids') IS NOT NULL
    OR to_regclass('public.job_posting_codes') IS NOT NULL THEN
    RAISE EXCEPTION '募集案件のテーブルが既に存在します。構造を確認してください（自動では変更しません）';
  END IF;
  IF to_regprocedure('public.job_posting_code_letters(integer)') IS NOT NULL
    OR to_regprocedure('public.job_vacancy_code_immutable()') IS NOT NULL
    OR to_regprocedure('public.job_posting_code_check()') IS NOT NULL THEN
    RAISE EXCEPTION '社内管理番号の関数が既に存在します。構造を確認してください（自動では変更しません）';
  END IF;
  IF to_regclass('public.job_marketing_postings') IS NULL OR to_regclass('public.job_marketing_categories') IS NULL THEN
    RAISE EXCEPTION '求人分析のテーブルがありません（migration 004 を先に適用してください）';
  END IF;
  IF to_regclass('public.job_marketing_posting_visibility') IS NULL OR to_regclass('public.candidate_job_posting_links') IS NULL THEN
    RAISE EXCEPTION '求人一覧のテーブルがありません（migration 005 を先に適用してください）';
  END IF;
  IF to_regprocedure('public.job_marketing_append_only()') IS NULL THEN
    RAISE EXCEPTION 'public.job_marketing_append_only() がありません（migration 004 を先に適用してください）';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.candidate_job_posting_links'::regclass AND attname = 'vacancy_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'candidate_job_posting_links.vacancy_id が既に存在します（自動では変更しません）';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.job_marketing_posting_revisions'::regclass
      AND attname IN ('media_job_id', 'job_description', 'fixed_overtime', 'break_time', 'requirements', 'benefits') AND NOT attisdropped) THEN
    RAISE EXCEPTION 'job_marketing_posting_revisions に原稿の詳細項目の列が既に存在します（自動では変更しません）';
  END IF;

  -- 差し替える制約が migration 005 のとおりであること（定義全体の完全一致。違えば停止する）
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
  WHERE c.conrelid = 'public.job_marketing_posting_visibility'::regclass AND c.conname = 'job_marketing_posting_visibility_visibility_check' AND c.contype = 'c';
  IF def IS DISTINCT FROM 'CHECK ((visibility = ANY (ARRAY[''public''::text, ''private''::text])))' THEN
    RAISE EXCEPTION 'job_marketing_posting_visibility_visibility_check が想定と違います（%）。自動では変更しません', COALESCE(def, '制約なし');
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO def FROM pg_constraint c
  WHERE c.conrelid = 'public.job_marketing_posting_visibility'::regclass AND c.conname = 'job_marketing_posting_visibility_previous_visibility_check' AND c.contype = 'c';
  IF def IS DISTINCT FROM 'CHECK (((previous_visibility IS NULL) OR (previous_visibility = ANY (ARRAY[''public''::text, ''private''::text]))))' THEN
    RAISE EXCEPTION 'job_marketing_posting_visibility_previous_visibility_check が想定と違います（%）。自動では変更しません', COALESCE(def, '制約なし');
  END IF;
END $$;

-- 勤務地の候補（追記専用）。入力された表記をそのまま保存する（「ときがわ」と「ときがわ町」は別の候補）。前後の空白だけ除いた値で重複を防ぐ
CREATE TABLE public.job_locations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL CHECK (btrim(name) <> '' AND name = btrim(name) AND char_length(name) <= 100),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX job_locations_name_unique ON public.job_locations (name);

-- 募集案件（親）。編集・募集終了／再開だけ UPDATE する（version で同時編集を検出）。削除は禁止
CREATE TABLE public.job_vacancies (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL CHECK (btrim(title) <> '' AND char_length(title) <= 200),
  department TEXT CHECK (department IS NULL OR char_length(department) <= 100),
  job_type TEXT NOT NULL CHECK (btrim(job_type) <> '' AND char_length(job_type) <= 100),
  recruit_class TEXT NOT NULL CHECK (recruit_class IN ('manager', 'general', 'part', 'dispatch')),
  location TEXT CHECK (location IS NULL OR char_length(location) <= 100),
  -- 登録日は2000〜2099年（社内管理番号の年は西暦年の下2桁のため、下2桁が同じ別の世紀の年を登録させない＝年ごとの系列が一意に決まる）
  registered_on DATE NOT NULL CHECK (registered_on BETWEEN DATE '2000-01-01' AND DATE '2099-12-31'),
  creator_name TEXT CHECK (creator_name IS NULL OR char_length(creator_name) <= 50),
  -- 旧・職種別分析で集計する職種（新しい掲載回の求人原稿はこの職種で作成する。既存の求人原稿の職種は変更しない）
  category_id BIGINT NOT NULL REFERENCES public.job_marketing_categories(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- 社内管理番号（表示・検索用の固定の識別子。id とは別）。部署名の先頭の1文字＋登録年の下2桁＋連番（最低3桁）例：省26001。
  -- 作成時にAPIサーバーが採番する（書き込みの直列化ロック内で、同じ接頭文字・同じ年（下2桁）の最大＋1。年ごとに001から）。
  -- 年は登録日（registered_on）の西暦年（会計年度ではない）。作成時に登録日の年と一致することをトリガーで確認する。
  -- 登録日・部署名を後で変更しても番号は変えない（トリガーで変更を禁止）。
  -- 同じ接頭文字の部署（営業部・営繕部など）は、同じ年の連番を共有するため、番号は重複しない
  code_prefix TEXT NOT NULL CHECK (char_length(code_prefix) = 1 AND code_prefix !~ '\s'),
  code_year INTEGER NOT NULL CHECK (code_year BETWEEN 0 AND 99),
  code_seq INTEGER NOT NULL CHECK (code_seq >= 1),
  code TEXT NOT NULL,
  -- 登録画面ごとの送信キー（連続クリック・再送で同じ募集案件を二重に作らない）
  client_key TEXT CHECK (client_key IS NULL OR client_key ~ '^[A-Za-z0-9_-]{12,40}$'),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_vacancies_code_format CHECK (code = code_prefix || lpad(code_year::text, 2, '0') || lpad(code_seq::text, GREATEST(3, char_length(code_seq::text)), '0')),
  CONSTRAINT job_vacancies_code_seq_unique UNIQUE (code_prefix, code_year, code_seq),
  CONSTRAINT job_vacancies_code_unique UNIQUE (code)
);
CREATE UNIQUE INDEX job_vacancies_client_key_unique ON public.job_vacancies (client_key) WHERE client_key IS NOT NULL;

-- 募集案件の変更履歴（追記専用）。seq は募集案件ごとの連番（同時操作の最終防御）
CREATE TABLE public.job_vacancy_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vacancy_id BIGINT NOT NULL REFERENCES public.job_vacancies(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('created', 'updated', 'closed', 'reopened')),
  before_value JSONB,
  after_value JSONB,
  -- 募集終了で内部終了にした掲載回など、操作の対象
  detail JSONB,
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 500),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_vacancy_events_seq_unique UNIQUE (vacancy_id, seq)
);

-- 掲載回（求人原稿）の所属の履歴（追記専用）。最新の行が現在の所属。vacancy_id NULL は所属の解除
CREATE TABLE public.job_vacancy_posting_links (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  posting_id BIGINT NOT NULL REFERENCES public.job_marketing_postings(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  vacancy_id BIGINT REFERENCES public.job_vacancies(id),
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 500),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_vacancy_posting_links_seq_unique UNIQUE (posting_id, seq)
);
CREATE INDEX job_vacancy_posting_links_vacancy_idx ON public.job_vacancy_posting_links (vacancy_id) WHERE vacancy_id IS NOT NULL;

-- 旧掲載と新しい掲載の関係（追記専用）。replace＝旧掲載を終了して新しく掲載、parallel＝旧掲載を続けて同時に掲載
CREATE TABLE public.job_posting_successions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vacancy_id BIGINT NOT NULL REFERENCES public.job_vacancies(id),
  old_posting_id BIGINT NOT NULL REFERENCES public.job_marketing_postings(id),
  new_posting_id BIGINT NOT NULL REFERENCES public.job_marketing_postings(id),
  mode TEXT NOT NULL CHECK (mode IN ('replace', 'parallel')),
  decided_on DATE NOT NULL CHECK (decided_on BETWEEN DATE '1000-01-01' AND DATE '9999-12-31'),
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 500),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_posting_successions_distinct CHECK (old_posting_id <> new_posting_id)
);
CREATE UNIQUE INDEX job_posting_successions_pair_unique ON public.job_posting_successions (old_posting_id, new_posting_id);

-- 求人ID・参照番号を後から登録した記録（追記専用。掲載回ごとに1回だけ）。
-- 求人IDなしで登録した掲載回（external_key が nks:）に、後で確認した参照番号を対応付け、CSV取込の照合に使う。
-- 求人原稿（job_marketing_postings）の行は変更しない（読み取り時に、この記録の求人ID・照合キーを使う）
CREATE TABLE public.job_posting_job_ids (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  posting_id BIGINT NOT NULL REFERENCES public.job_marketing_postings(id),
  media TEXT NOT NULL CHECK (btrim(media) <> '' AND char_length(media) <= 50),
  job_id TEXT NOT NULL CHECK (btrim(job_id) <> '' AND char_length(job_id) <= 200),
  external_key TEXT NOT NULL CHECK (external_key ~ '^id:' AND char_length(external_key) <= 210),
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 500),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX job_posting_job_ids_posting_unique ON public.job_posting_job_ids (posting_id);
CREATE UNIQUE INDEX job_posting_job_ids_key_unique ON public.job_posting_job_ids (media, external_key);

-- 掲載回の社内管理番号の英字（1→A, 26→Z, 27→AA, 28→AB …）。制約の確認専用（値を変更しない純粋関数）
CREATE FUNCTION public.job_posting_code_letters(n integer) RETURNS text
  LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
DECLARE
  k integer := n;
  s text := '';
BEGIN
  IF k < 1 THEN RETURN NULL; END IF;
  WHILE k > 0 LOOP
    k := k - 1;
    s := chr(65 + k % 26) || s;
    k := k / 26;
  END LOOP;
  RETURN s;
END $$;

-- 掲載回の社内管理番号（追記専用。掲載回ごとに1回だけ）。募集案件の番号＋英字 例：省26001-B。
-- 最初に募集案件に所属したとき（掲載回の追加・CSV取込・既存の求人の移行）にAPIサーバーが採番する（その募集案件の最大＋1。再利用しない）。
-- 媒体が違っても同じ募集案件の中で連番。所属を訂正・解除しても番号は変えない。求人原稿・実績の行は変更しない
CREATE TABLE public.job_posting_codes (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  posting_id BIGINT NOT NULL REFERENCES public.job_marketing_postings(id),
  -- 採番したときの募集案件（番号の親。現在の所属は job_vacancy_posting_links）
  vacancy_id BIGINT NOT NULL REFERENCES public.job_vacancies(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  code TEXT NOT NULL CHECK (char_length(code) <= 60 AND right(code, char_length(public.job_posting_code_letters(seq)) + 1) = '-' || public.job_posting_code_letters(seq)),
  -- 掲載回を登録した画面の送信キー（募集案件からの掲載回の追加だけ）。媒体・参照番号に関係なく、同じ送信キーの再送で掲載回を二重に作らない
  client_key TEXT CHECK (client_key IS NULL OR client_key ~ '^[A-Za-z0-9_-]{12,40}$'),
  actor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT job_posting_codes_posting_unique UNIQUE (posting_id),
  CONSTRAINT job_posting_codes_seq_unique UNIQUE (vacancy_id, seq),
  CONSTRAINT job_posting_codes_code_unique UNIQUE (code)
);
CREATE UNIQUE INDEX job_posting_codes_client_key_unique ON public.job_posting_codes (client_key) WHERE client_key IS NOT NULL;

-- 募集案件の社内管理番号：作成時は番号の年が登録日の西暦年（下2桁）と一致すること。
-- 作成後は番号・送信キーを変更しない（部署名・登録日を変更しても番号は固定）
CREATE FUNCTION public.job_vacancy_code_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.code_year IS DISTINCT FROM (EXTRACT(YEAR FROM NEW.registered_on)::integer % 100) THEN
      RAISE EXCEPTION '社内管理番号の年が登録日の年と一致しません' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.code_prefix IS DISTINCT FROM OLD.code_prefix OR NEW.code_year IS DISTINCT FROM OLD.code_year OR NEW.code_seq IS DISTINCT FROM OLD.code_seq
    OR NEW.code IS DISTINCT FROM OLD.code OR NEW.client_key IS DISTINCT FROM OLD.client_key THEN
    RAISE EXCEPTION '募集案件の社内管理番号は変更できません' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
-- 掲載回の番号の親の番号（先頭）が、採番した募集案件の番号と一致すること
CREATE FUNCTION public.job_posting_code_check() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  parent text;
BEGIN
  SELECT v.code INTO parent FROM public.job_vacancies v WHERE v.id = NEW.vacancy_id;
  IF parent IS NULL OR NEW.code IS DISTINCT FROM parent || '-' || public.job_posting_code_letters(NEW.seq) THEN
    RAISE EXCEPTION '掲載回の社内管理番号が募集案件の番号と一致しません' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- 1) 掲載回のNKS内部の状態に「終了・アーカイブ」（ended）を追加する。既存の行の値は変更しない
ALTER TABLE public.job_marketing_posting_visibility DROP CONSTRAINT job_marketing_posting_visibility_visibility_check;
ALTER TABLE public.job_marketing_posting_visibility ADD CONSTRAINT job_marketing_posting_visibility_visibility_check
  CHECK (visibility IN ('public', 'private', 'ended'));
ALTER TABLE public.job_marketing_posting_visibility DROP CONSTRAINT job_marketing_posting_visibility_previous_visibility_check;
ALTER TABLE public.job_marketing_posting_visibility ADD CONSTRAINT job_marketing_posting_visibility_previous_visibility_check
  CHECK (previous_visibility IS NULL OR previous_visibility IN ('public', 'private', 'ended'));

-- 2) 応募者のひも付けに「募集案件だけ」のひも付けを追加する（既存の行は vacancy_id NULL のまま）
ALTER TABLE public.candidate_job_posting_links ADD COLUMN vacancy_id BIGINT REFERENCES public.job_vacancies(id);
ALTER TABLE public.candidate_job_posting_links ADD CONSTRAINT candidate_job_posting_links_target_check
  CHECK (posting_id IS NULL OR vacancy_id IS NULL);
CREATE INDEX candidate_job_posting_links_vacancy_idx ON public.candidate_job_posting_links (vacancy_id) WHERE vacancy_id IS NOT NULL;

-- 3) 原稿の版に詳細項目の列を追加する（既存の版は NULL のまま。原稿全文は従来どおり body に貼り付けたまま保存する）
--    media_job_id：媒体のURLに含まれる求人ID（Indeed の jk など）。CSV照合に使う求人ID・参照番号（job_marketing_postings.job_id）とは別の番号
ALTER TABLE public.job_marketing_posting_revisions
  ADD COLUMN media_job_id TEXT CHECK (media_job_id IS NULL OR char_length(media_job_id) <= 100),
  ADD COLUMN job_description TEXT CHECK (job_description IS NULL OR char_length(job_description) <= 8000),
  ADD COLUMN fixed_overtime TEXT CHECK (fixed_overtime IS NULL OR char_length(fixed_overtime) <= 1000),
  ADD COLUMN break_time TEXT CHECK (break_time IS NULL OR char_length(break_time) <= 200),
  ADD COLUMN requirements TEXT CHECK (requirements IS NULL OR char_length(requirements) <= 4000),
  ADD COLUMN benefits TEXT CHECK (benefits IS NULL OR char_length(benefits) <= 4000);

-- 追記専用（求人分析と同じ関数を使う）
CREATE TRIGGER job_locations_no_update BEFORE UPDATE OR DELETE ON public.job_locations
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_locations_no_truncate BEFORE TRUNCATE ON public.job_locations
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_vacancy_events_no_update BEFORE UPDATE OR DELETE ON public.job_vacancy_events
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_vacancy_events_no_truncate BEFORE TRUNCATE ON public.job_vacancy_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_vacancy_posting_links_no_update BEFORE UPDATE OR DELETE ON public.job_vacancy_posting_links
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_vacancy_posting_links_no_truncate BEFORE TRUNCATE ON public.job_vacancy_posting_links
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_successions_no_update BEFORE UPDATE OR DELETE ON public.job_posting_successions
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_successions_no_truncate BEFORE TRUNCATE ON public.job_posting_successions
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_job_ids_no_update BEFORE UPDATE OR DELETE ON public.job_posting_job_ids
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_job_ids_no_truncate BEFORE TRUNCATE ON public.job_posting_job_ids
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_codes_no_update BEFORE UPDATE OR DELETE ON public.job_posting_codes
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_codes_no_truncate BEFORE TRUNCATE ON public.job_posting_codes
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_posting_codes_check BEFORE INSERT ON public.job_posting_codes
  FOR EACH ROW EXECUTE FUNCTION public.job_posting_code_check();
CREATE TRIGGER job_vacancies_code_fixed BEFORE INSERT OR UPDATE ON public.job_vacancies
  FOR EACH ROW EXECUTE FUNCTION public.job_vacancy_code_immutable();
-- 募集案件は UPDATE のみ許可（物理削除しない）
CREATE TRIGGER job_vacancies_no_delete BEFORE DELETE ON public.job_vacancies
  FOR EACH ROW EXECUTE FUNCTION public.job_marketing_append_only();
CREATE TRIGGER job_vacancies_no_truncate BEFORE TRUNCATE ON public.job_vacancies
  FOR EACH STATEMENT EXECUTE FUNCTION public.job_marketing_append_only();

-- Supabase の公開ロールからは参照させない（APIサーバーのみ直接接続）
DO $$
DECLARE
  t text;
  role_name text;
BEGIN
  FOREACH t IN ARRAY ARRAY['job_locations', 'job_vacancies', 'job_vacancy_events', 'job_vacancy_posting_links', 'job_posting_successions', 'job_posting_job_ids', 'job_posting_codes'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM PUBLIC', t || '_id_seq');
    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, role_name);
        EXECUTE format('REVOKE ALL ON SEQUENCE public.%I FROM %I', t || '_id_seq', role_name);
      END IF;
    END LOOP;
  END LOOP;
END $$;

COMMIT;

-- 削除（切り戻し）について: 新しいAPIの稼働中は削除しないこと（テーブル有りの判定を保持しているため）。
-- 旧コードへ戻した後に限り、手順書の「切り戻し」に従う。終了・アーカイブ（ended）の行や募集案件だけのひも付けが登録済みの場合は、
-- 制約・列を元に戻せないため、新しいテーブルと列は残したまま旧コードで運用する（旧コードは新しいテーブル・列を読まない）。
