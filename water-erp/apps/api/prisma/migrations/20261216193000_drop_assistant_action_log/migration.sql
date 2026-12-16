/*
  Warnings:
  - 设计期预留的确认链留痕表，全库零写入零读取（2026-12-16 审计核验），
    本地/生产均为空表，直接删除无数据损失。

  You are about to drop the table `AssistantActionLog`
*/
-- DropTable
DROP TABLE "AssistantActionLog";
