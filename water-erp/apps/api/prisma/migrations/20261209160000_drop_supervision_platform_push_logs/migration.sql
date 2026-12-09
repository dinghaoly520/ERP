-- 删除监督推送/上级平台推送两特性（2026-12-09 卡片下线）：日志表与配置行
DROP TABLE IF EXISTS "SupervisionPushLog";
DROP TABLE IF EXISTS "PlatformPushLog";
DELETE FROM "SystemConfig" WHERE key = 'supervision_push_config';
