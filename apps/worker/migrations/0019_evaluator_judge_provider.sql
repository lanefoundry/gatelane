-- Per-evaluator judge: the LLM connection (its provider name, same project)
-- an online evaluator calls. NULL keeps the instance judge (GATELANE_JUDGE_PROVIDER).
ALTER TABLE evaluators ADD COLUMN judge_provider TEXT;
