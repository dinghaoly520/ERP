-- 术语巡查收尾（2026-12-16）：归档范围清单 4.2 项「评审委员会名单」改「评标委员会名单」——
-- 术语基线 3.2：评审组织统一叫评标委员会（招标投标法第三十七条）。
-- 启动播种按 code 判重、update: {} 不覆盖存量行，已初始化的环境要靠这条迁移改名；种子文件（archive-scope.seed.ts）同步改了。
UPDATE "ArchiveScopeItem" SET "materialName" = '评标委员会名单' WHERE "code" = '4.2' AND "materialName" = '评审委员会名单';
