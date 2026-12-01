-- 国资监管快照：水利厅口径的三张表载荷列（SASAC 口径沿用 projects/suppliers/orgTree 三列）
ALTER TABLE "sasac_published_snapshots" ADD COLUMN "payload" JSONB;
