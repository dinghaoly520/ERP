-- 国资监管对外接口按口径拆分（2026-12-01 用户裁定「水利厅的和国资委的应该做成不同的接口，不能混用」）：
-- 凭证与访问日志各带 profile；国资委=…/sasac/open/v1，水利厅=…/sasac/open/shuili/v1
ALTER TABLE "sasac_open_credentials" ADD COLUMN "profile" TEXT NOT NULL DEFAULT 'SASAC';
DROP INDEX "sasac_open_credentials_appKey_key";
CREATE UNIQUE INDEX "sasac_open_credentials_profile_appKey_key" ON "sasac_open_credentials"("profile", "appKey");

ALTER TABLE "sasac_open_access_logs" ADD COLUMN "profile" TEXT NOT NULL DEFAULT 'SASAC';
CREATE INDEX "sasac_open_access_logs_profile_createdAt_idx" ON "sasac_open_access_logs"("profile", "createdAt");
