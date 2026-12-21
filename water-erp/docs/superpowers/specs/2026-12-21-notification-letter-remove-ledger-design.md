# 删除中标通知书中的台账

- 日期：2026-12-21；状态：用户直接指令（删除范围无分岔）。
- 范围：`notification-letter-dialog.tsx`＋删除两个死件文件＋lib 孤儿函数＋测试更新。后端零改动（`/tender-write/export-notification-ledger` 端点留置）。

## 删除清单

1. **弹窗内**：`PreviewMode` 类型与 `previewMode` state（预览恒为通知书）；页脚「通知书/台账」切换组；右侧预览的台账分支与内联 `LedgerPreview` 组件；发布链尾部两处 `exportNotificationLedger` 调用及注释；import。
2. **死件文件删除**：`notification-hub-dialog.tsx`（工具栏下线后不可达，且其主体即台账管理中枢）、`ledger-preview-dialog.tsx`（仅 hub 引用）。
3. **lib**：`exportNotificationLedger` 函数（删后零消费方）。
4. **测试**：`announcement-legal-wording` 的台账表头断言与 `ledgerDialog` 读取移除（通知书用词钉子保留）；`notification-letter-delivery-modes` 增「台账删除」断言（源码不含「台账」/`exportNotificationLedger`/`LedgerPreview`，两死件文件不存在）。

## 不改

通知书正文预览、发布/递送全链路、后端。
