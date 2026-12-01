-- 国资监管快照内容指纹（2026-12-01 稳健性加固：每日定时/归档自动发布「无变化不重复发版」判据；存量行不回填——首轮自动发布后即有指纹）
ALTER TABLE "sasac_published_snapshots" ADD COLUMN "contentHash" TEXT;
