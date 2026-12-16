-- 附加唱标项：草稿态暂存值 → dual-v3 提交时清零保密 → 开标解密承诺揭示后回填（非 null 对象即作主持人只读标记）
ALTER TABLE "SupplierBidSubmission" ADD COLUMN "customFields" JSONB;
