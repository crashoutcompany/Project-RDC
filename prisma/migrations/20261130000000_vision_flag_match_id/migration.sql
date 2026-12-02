-- Flags find their match by id instead of by set and match position, which
-- shifted when an edit added or removed matches. The table is new and holds
-- no released data; a flag without a match id can't be placed, so it goes.
-- Idempotent: databases created with `db push` already have the final shape.

-- AlterTable
ALTER TABLE "vision_import_flags" ADD COLUMN IF NOT EXISTS "match_id" INTEGER;
DELETE FROM "vision_import_flags" WHERE "match_id" IS NULL;
ALTER TABLE "vision_import_flags" ALTER COLUMN "match_id" SET NOT NULL;
ALTER TABLE "vision_import_flags" DROP COLUMN IF EXISTS "set_index";
ALTER TABLE "vision_import_flags" DROP COLUMN IF EXISTS "match_index";

-- CreateIndex
CREATE INDEX IF NOT EXISTS "vision_import_flags_match_id_idx" ON "vision_import_flags"("match_id");
