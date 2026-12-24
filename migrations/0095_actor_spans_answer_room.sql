-- phase: expand
-- Plan 258: a model call whose reasoning used its whole token allowance with no answer may be made once more with a
-- raised limit (server/runtime/models.js, answer_room). The trace marks that call, so it shows what the task's steps say.
--   answer_room  what came of it: answered (the second call answered), empty (the second call still gave nothing),
--                not_asked (no second call: the budget had nothing left for it), failed (the second call failed)
--   room_tokens  the raised limit the second call was (or would have been) given
-- A code and a number, like every other span column: no text. Rows written before this change have neither.
ALTER TABLE actor_spans ADD COLUMN IF NOT EXISTS answer_room text COLLATE "C"
    CHECK (answer_room IS NULL OR answer_room IN ('answered', 'empty', 'not_asked', 'failed'));
ALTER TABLE actor_spans ADD COLUMN IF NOT EXISTS room_tokens integer CHECK (room_tokens IS NULL OR room_tokens >= 0);
