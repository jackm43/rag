-- Which settings revision answered, and the token counts that explain latency and cost:
-- reasoning tokens (not part of completion_tokens for every provider) and cached prompt tokens.
ALTER TABLE rag_ai_interactions ADD COLUMN settings_revision TEXT;
ALTER TABLE rag_ai_interactions ADD COLUMN reasoning_tokens INTEGER;
ALTER TABLE rag_ai_interactions ADD COLUMN cached_tokens INTEGER;
