-- Drop tables from the retired AI budget, rate-limit and thread features. Nothing in src/ or
-- scripts/ reads or writes them. They still hold historical rows in production; export them
-- first if they matter (for example `pnpm run d1 export` or a SELECT through `pnpm run d1 query`).
--
-- Note: 0001's header refers to recordAiInteraction in packages/domain/consumer.ts and its
-- dual-INSERT fallback. That file and fallback no longer exist; src/chat.ts and src/ai.ts insert
-- into rag_ai_interactions directly, and production has the token columns.
DROP INDEX IF EXISTS idx_rag_ai_threads_parent;
DROP INDEX IF EXISTS idx_rag_ai_spend_events_user;
DROP INDEX IF EXISTS idx_rag_ai_spend_events_status;
DROP INDEX IF EXISTS idx_rag_ai_spend_events_created;
DROP INDEX IF EXISTS idx_rag_ai_requests_user_created;
DROP INDEX IF EXISTS idx_rag_ai_requests_created;
DROP TABLE IF EXISTS rag_ai_threads;
DROP TABLE IF EXISTS rag_ai_spend_events;
DROP TABLE IF EXISTS rag_ai_spend_totals;
DROP TABLE IF EXISTS rag_ai_requests;
