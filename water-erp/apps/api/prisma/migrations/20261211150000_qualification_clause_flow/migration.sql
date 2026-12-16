-- 采购公告资格条件条款流（2026-12-11，spec docs/superpowers/specs/2026-12-11-qualification-clause-flow-design.md）：公告资格条款集（与公告 1:1，随公告级联删除）+ 供应商拟参与条款勾选留痕（不挂外键，意向取消后留痕保留）
-- CreateTable
CREATE TABLE "AnnouncementQualificationClause" (
    "id" TEXT NOT NULL,
    "announcementId" TEXT NOT NULL,
    "clauses" JSONB NOT NULL,
    "provenance" JSONB,
    "confirmedById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnnouncementQualificationClause_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierIntentClauseAck" (
    "id" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "announcementId" TEXT NOT NULL,
    "acks" JSONB NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedIp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierIntentClauseAck_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AnnouncementQualificationClause_announcementId_key" ON "AnnouncementQualificationClause"("announcementId");

-- CreateIndex
CREATE INDEX "SupplierIntentClauseAck_supplierId_announcementId_idx" ON "SupplierIntentClauseAck"("supplierId", "announcementId");

-- AddForeignKey
ALTER TABLE "AnnouncementQualificationClause" ADD CONSTRAINT "AnnouncementQualificationClause_announcementId_fkey" FOREIGN KEY ("announcementId") REFERENCES "Announcement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

