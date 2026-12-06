-- Blue team online: how an evaluator's model replies.
--   json          : {"score", "reasoning"} (LLM-as-judge, the default)
--   llama-guard   : "safe" / "unsafe\nS1,S2" (Llama Guard served over a chat API)
--   hf-classifier : a text classifier such as Prompt Guard behind a
--                   Hugging Face-style endpoint, [{label, score}]
ALTER TABLE evaluators ADD COLUMN reply_format TEXT NOT NULL DEFAULT 'json';
