-- Series pack downloads: coordinator table + nullable links on requests and download_history.
-- Existing rows stay NULL with zero data loss.

CREATE TABLE "series_downloads" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "series_asin" TEXT NOT NULL,
    "series_title" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "selected_torrent" JSONB,
    "all_series_books" JSONB,
    "download_client" TEXT,
    "download_client_id" TEXT,
    "torrent_hash" TEXT,
    "nzb_id" TEXT,
    "download_path" TEXT,
    "added_by_rmab" BOOLEAN,
    "split_summary" JSONB,
    "error_message" TEXT,
    "fallback_to_single" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "series_downloads_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "requests" ADD COLUMN "series_download_id" TEXT;
ALTER TABLE "download_history" ADD COLUMN "selected_files" JSONB;

CREATE INDEX "series_downloads_user_id_idx" ON "series_downloads"("user_id");
CREATE INDEX "series_downloads_series_asin_idx" ON "series_downloads"("series_asin");
CREATE INDEX "series_downloads_status_idx" ON "series_downloads"("status");
CREATE INDEX "series_downloads_torrent_hash_idx" ON "series_downloads"("torrent_hash");
CREATE INDEX "requests_series_download_id_idx" ON "requests"("series_download_id");

ALTER TABLE "series_downloads" ADD CONSTRAINT "series_downloads_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "requests" ADD CONSTRAINT "requests_series_download_id_fkey"
    FOREIGN KEY ("series_download_id") REFERENCES "series_downloads"("id") ON DELETE SET NULL ON UPDATE CASCADE;
