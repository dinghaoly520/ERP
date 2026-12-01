-- AI 辅助评标：用量记账与失败原因（2026-12-01）。四列均可空，新旧代码互相兼容。
ALTER TABLE "ai_bid_analysis_tasks" ADD COLUMN "llmUsage" JSONB, ADD COLUMN "failureReason" TEXT;
ALTER TABLE "ai_bidder_results" ADD COLUMN "llmUsage" JSONB, ADD COLUMN "failureReason" TEXT;
