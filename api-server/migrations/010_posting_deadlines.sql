-- 掲載期限だけを追記保存。既存の公開状態・求人・応募者を変更しない。
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE public.job_posting_deadlines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  posting_id bigint NOT NULL REFERENCES public.job_marketing_postings(id),
  visibility_seq integer NOT NULL CHECK (visibility_seq > 0),
  deadline date CHECK (deadline BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  actor text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX job_posting_deadlines_lookup ON public.job_posting_deadlines(posting_id, visibility_seq, id DESC);
ALTER TABLE public.job_posting_deadlines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.job_posting_deadlines FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.job_posting_deadlines_id_seq FROM PUBLIC, anon, authenticated;
COMMIT;
