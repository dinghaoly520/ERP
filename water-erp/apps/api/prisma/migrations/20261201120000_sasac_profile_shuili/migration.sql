-- 国资监管双口径（2026-12-01 用户裁定「做成国资委和水利厅两个部分」）：快照按 profile 分版；水利厅设置与 27 位项目编号
ALTER TABLE "sasac_published_snapshots" ADD COLUMN "profile" TEXT NOT NULL DEFAULT 'SASAC';
DROP INDEX "sasac_published_snapshots_scopeKey_version_key";
CREATE UNIQUE INDEX "sasac_published_snapshots_profile_scopeKey_version_key" ON "sasac_published_snapshots"("profile", "scopeKey", "version");

CREATE TABLE "sasac_profile_settings" (
    "id"        TEXT NOT NULL,
    "groupName" TEXT NOT NULL,
    "groupCode" TEXT NOT NULL,
    "yesNoMode" TEXT NOT NULL DEFAULT 'YN',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "sasac_profile_settings_pkey" PRIMARY KEY ("id")
);
-- 默认行：集团=四川省水利发展集团有限公司（统一社会信用代码 91510000MA68PD9A66，取自 2026-08-31 全级次企业名单）
INSERT INTO "sasac_profile_settings" ("id", "groupName", "groupCode", "yesNoMode", "updatedAt")
VALUES ('default', '四川省水利发展集团有限公司', '91510000MA68PD9A66', 'YN', CURRENT_TIMESTAMP);

CREATE TABLE "sasac_shuili_project_codes" (
    "projectKey" TEXT NOT NULL,
    "code"       TEXT NOT NULL,
    "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sasac_shuili_project_codes_pkey" PRIMARY KEY ("projectKey")
);
CREATE UNIQUE INDEX "sasac_shuili_project_codes_code_key" ON "sasac_shuili_project_codes"("code");
