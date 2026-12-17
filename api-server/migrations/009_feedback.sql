-- Apply explicitly before enabling FEEDBACK_ENABLED. No access from browser roles.
BEGIN;
CREATE TABLE public.recruit_feedback (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  author text NOT NULL,
  request_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  content jsonb NOT NULL,
  image bytea,
  digest_id uuid,
  digest_started_at timestamptz,
  sent_at timestamptz,
  receipt text,
  UNIQUE(author, request_id),
  CHECK (octet_length(image) <= 660000)
);
ALTER TABLE public.recruit_feedback ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.recruit_feedback FROM PUBLIC;
DO $privacy$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON public.recruit_feedback FROM anon;
    REVOKE ALL ON SEQUENCE public.recruit_feedback_id_seq FROM anon;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON public.recruit_feedback FROM authenticated;
    REVOKE ALL ON SEQUENCE public.recruit_feedback_id_seq FROM authenticated;
  END IF;
END;
$privacy$;
CREATE INDEX recruit_feedback_pending ON public.recruit_feedback(received_at,id) WHERE sent_at IS NULL;
COMMIT;
