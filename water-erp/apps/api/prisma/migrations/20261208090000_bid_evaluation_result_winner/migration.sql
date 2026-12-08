-- 评标结果定标事实列（2026-12-08 多家中标，spec 2026-12-08-multi-winner-design）：
-- winner=中标人集合（可多行）；recommended 维持「委员会推荐」原语义。
-- 存量回填：rank1 推荐行置 winner=true（单中标人场景行为不变）。
ALTER TABLE "BidEvaluationResult" ADD COLUMN "winner" BOOLEAN NOT NULL DEFAULT false;

UPDATE "BidEvaluationResult" SET "winner" = true WHERE "rank" = 1 AND "recommended" = true AND "disqualified" = false;
