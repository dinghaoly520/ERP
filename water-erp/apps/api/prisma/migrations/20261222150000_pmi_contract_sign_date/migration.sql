-- 项目基本信息「合同签订时间」（2026-12-22）：合同校验确认写入或变更弹窗维护；存量可空。
-- 列值是北京零点时刻（日历日语义），展示按 +08 墙钟取 YYYY-MM-DD。
ALTER TABLE "ProjectManagementItem" ADD COLUMN "contractSignDate" TIMESTAMP(3);
