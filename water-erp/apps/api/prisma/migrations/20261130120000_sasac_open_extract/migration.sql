-- 国资监管数据提取「发送监管平台」（2026-11-30 spec）：发布快照 + 对外提取凭证 + 访问日志
CREATE TABLE "sasac_published_snapshots" (
    "id" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "projects" JSONB NOT NULL,
    "suppliers" JSONB NOT NULL,
    "orgTree" JSONB NOT NULL,
    "incompleteCount" INTEGER NOT NULL,
    "publishedById" TEXT,
    "publishedByName" TEXT,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sasac_published_snapshots_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sasac_published_snapshots_scopeKey_version_key" ON "sasac_published_snapshots"("scopeKey", "version");
CREATE INDEX "sasac_published_snapshots_publishedAt_idx" ON "sasac_published_snapshots"("publishedAt");

CREATE TABLE "sasac_open_credentials" (
    "id" TEXT NOT NULL,
    "appKey" TEXT NOT NULL,
    "appSecretEnc" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    CONSTRAINT "sasac_open_credentials_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sasac_open_credentials_appKey_key" ON "sasac_open_credentials"("appKey");

CREATE TABLE "sasac_open_access_logs" (
    "id" TEXT NOT NULL,
    "appKey" TEXT NOT NULL,
    "ip" TEXT,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "version" INTEGER,
    "rowCount" INTEGER,
    "statusCode" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sasac_open_access_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "sasac_open_access_logs_createdAt_idx" ON "sasac_open_access_logs"("createdAt");
