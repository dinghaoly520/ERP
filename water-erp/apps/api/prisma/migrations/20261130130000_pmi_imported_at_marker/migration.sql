-- 历史数据导入标记（2026-11-30）：台账「历史数据导入」向导创建的项目打点；
-- 导入回填字段端点与归档采购日期直传仅对本标记项目放行。
ALTER TABLE "ProjectManagementItem" ADD COLUMN "importedAt" TIMESTAMP(3);
