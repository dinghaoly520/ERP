-- 审计第 5 处裁定 3（2026-11-30 用户）：同一文件记录只允许被一条公告挂载——挂载闸「先查后建」的数据库兜底
CREATE UNIQUE INDEX "AnnouncementAttachment_fileAssetId_key" ON "AnnouncementAttachment"("fileAssetId");
