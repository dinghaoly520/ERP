-- 预算金额文字形态（2026-12-02 用户裁定）：预算支持填文字（如「详见采购文件」）——
-- 文字落本列、数值列清零；展示/公告预填优先本列，统计汇总等数值消费面读数值列
ALTER TABLE "ProjectManagementItem" ADD COLUMN "budgetAmountText" TEXT;
