-- 公告操作历史公司归属（2026-12-07 公司隔离）：
-- 历史行是快照、不建外键，且公告会硬删（历史行留存）——归属必须在写时落到历史行上。
-- 存量回填自 Announcement；公告已被硬删的行保持 null（仅 admin 视野可见）。
ALTER TABLE "announcement_histories" ADD COLUMN "companyId" TEXT;

-- CreateIndex
CREATE INDEX "announcement_histories_companyId_createdAt_idx" ON "announcement_histories"("companyId", "createdAt");

-- Backfill
UPDATE "announcement_histories" h
SET "companyId" = a."companyId"
FROM "Announcement" a
WHERE a."id" = h."announcementId";
