-- 国资监管发布快照行数统计列（2026-11-30 终审 #3）：版本列表/最新读取不再加载 JSON 载荷
ALTER TABLE "sasac_published_snapshots"
    ADD COLUMN "projectCount"  INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "supplierCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "orgTreeCount"  INTEGER NOT NULL DEFAULT 0;
-- 回填存量行（幂等）
UPDATE "sasac_published_snapshots"
    SET "projectCount" = jsonb_array_length("projects"),
        "supplierCount" = jsonb_array_length("suppliers"),
        "orgTreeCount" = jsonb_array_length("orgTree");
