-- 操作日志加 meta（2026-11-26 后端日志完善）：请求号、处理器、路由模式、中文动作、来源。
-- 本表是按月 RANGE 分区的法定留存表：只许手写 ADD COLUMN，禁止用 migrate diff 重生成；父表加列自动下发到各月分区。
ALTER TABLE "OperationLog" ADD COLUMN IF NOT EXISTS "meta" JSONB;
