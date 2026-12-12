-- Progress an outside fulfiller reports on a request (PUT /api/admin/requests/:id/external-progress).
-- Nullable, no default: every existing request reads NULL (nothing reported).
-- The startup schema sync (prisma db push) applies it; this file documents the change.
ALTER TABLE "requests" ADD COLUMN "external_progress" JSONB;
