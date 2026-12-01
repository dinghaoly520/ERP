-- 国资监管：补录值持久化 + 发布触发方式（2026-12-01 用户裁定：改写的值必须保存；归档自动发布 + 每日定时）
ALTER TABLE "sasac_published_snapshots"
    ADD COLUMN "trigger"       TEXT NOT NULL DEFAULT 'MANUAL',
    ADD COLUMN "triggerDetail" TEXT;

CREATE TABLE "sasac_row_overrides" (
    "id"            TEXT NOT NULL,
    "table"         TEXT NOT NULL,
    "rowKey"        TEXT NOT NULL,
    "values"        JSONB NOT NULL,
    "updatedById"   TEXT,
    "updatedByName" TEXT,
    "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"     TIMESTAMP(3) NOT NULL,
    CONSTRAINT "sasac_row_overrides_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sasac_row_overrides_table_rowKey_key" ON "sasac_row_overrides"("table", "rowKey");
