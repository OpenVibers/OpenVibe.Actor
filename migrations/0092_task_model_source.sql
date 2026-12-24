-- phase: expand
-- The model a turn chose keeps the chip's payer source and display name (agents.run@1 model), not only its id.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS model_source text COLLATE "C";
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS model_name text;
