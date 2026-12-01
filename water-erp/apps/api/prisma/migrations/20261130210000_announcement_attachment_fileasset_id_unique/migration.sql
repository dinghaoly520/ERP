-- 审计第 5 处裁定 3（2026-11-30 用户）：一条文件记录只允许挂在一条公告上——挂载闸「先查后建」的数据库兜底。
-- 部署前置条件：同一个 fileAssetId 挂在多条公告上的行数必须为 0（核对语句见
--   water-erp/docs/superpowers/plans/2026-11-30-audit-batch1-05-announcement-attachment-public-projection.md「上线前只读核对」第 ③ 条）。
-- 不为 0 时这条语句失败，整次 migrate deploy 随之中止、本迁移记为未成功；处理后重试前先执行
--   npx prisma migrate resolve --rolled-back 20261130210000_announcement_attachment_fileasset_id_unique
-- 本迁移刻意不去重、不删行：保留哪一条由业务决定，先在信息发布中心把多余的挂载删掉（只解挂，不动文件）再部署。
CREATE UNIQUE INDEX "AnnouncementAttachment_fileAssetId_key" ON "AnnouncementAttachment"("fileAssetId");
