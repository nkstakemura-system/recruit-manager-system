-- 応募者は増やさず、移行履歴と現在使っていない側の進捗を同じ行で保持する。
-- 適用前は既存機能のみ使用可。既存行の書き換え・推測による移行は行わない。
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.candidates ADD COLUMN route_state jsonb
  CONSTRAINT candidates_route_state_check CHECK (route_state IS NULL OR (
    jsonb_typeof(route_state->'moves') = 'array'
    AND jsonb_array_length(route_state->'moves') > 0
    AND jsonb_typeof(route_state->'paused') = 'object'
    AND (route_state->'moves'->-1->>'from_coop')::boolean <> is_coop
  ) IS TRUE);
COMMIT;
