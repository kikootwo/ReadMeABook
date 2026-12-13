-- Drop indexes that duplicate a unique constraint (or the leading column of one):
-- Postgres already maintains an index for every @unique / @@unique, so these only cost write time and disk.
-- Add indexes for lookups that ran as sequential scans: Bull job id (every queue lifecycle event),
-- login token hash (token login), and a job's events in time order.
-- The startup schema sync (prisma db push) applies it; this file documents the change.
DROP INDEX "users_plex_id_idx";
DROP INDEX "audible_cache_asin_idx";
DROP INDEX "plex_library_plex_guid_idx";
DROP INDEX "blocked_releases_request_id_idx";
DROP INDEX "configuration_key_idx";
DROP INDEX "job_events_job_id_idx";
DROP INDEX "api_tokens_token_hash_idx";
DROP INDEX "goodreads_shelves_user_id_idx";
DROP INDEX "book_mappings_provider_external_book_id_idx";
DROP INDEX "hardcover_shelves_user_id_idx";
DROP INDEX "work_asins_asin_idx";
DROP INDEX "watched_series_user_id_idx";
DROP INDEX "watched_authors_user_id_idx";
DROP INDEX "ignored_audiobooks_user_id_idx";
DROP INDEX "user_home_sections_user_id_idx";
DROP INDEX "audible_cache_categories_asin_idx";
CREATE INDEX "users_login_token_hash_idx" ON "users"("login_token_hash");
CREATE INDEX "jobs_bull_job_id_idx" ON "jobs"("bull_job_id");
CREATE INDEX "job_events_job_id_created_at_idx" ON "job_events"("job_id", "created_at");
