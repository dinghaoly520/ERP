# :3005 公告仅发布人可编辑 — 设计（2026-12-08）

## 背景与用户裁定

:3005 信息发布中心此前 `PUT /announcements/:id` 等编辑面端点只有公司隔离闸（`assertAnnouncementScope`）——同公司任何 staff/leader/admin/bid_host 都能编辑他人公告。用户裁定（2026-12-08）：

1. **收口范围 = 编辑面全收口**：正文编辑（PUT :id，含发布转换/定时）+ 附件增删 + 采购文件管理段（含付费确认）+ AI 摘要生成；隐藏/下架/恢复/删除维持公司内任何人（治理动作归团队——定时重复草稿处理流要求经办人能隐藏他人待发草稿，2026-11-24 裁定）。
2. **admin 不豁免**：admin 也不能编辑他人公告（对齐 PmiOwnershipGuard 先例——admin 对他人项目只读）。
3. **authorId 为空的公告（系统链路/存量）仅 admin 可编辑**：兜底维护口，防死数据。

## 设计

### 后端：发布人编辑闸（controller 层）

`announcement/announcement-authorship.util.ts` → `assertAnnouncementEditable(prisma, announcementId, user)`：

- `authorId === user.sub` → 放行
- `authorId` 为空 → 仅 `user.role === 'admin'` 放行
- 其他（含 admin 改他人）→ 403 `ANNOUNCEMENT_AUTHOR_ONLY`「仅公告发布人可以编辑该公告」
- 公告不存在 → 404 `NOT_FOUND`「公告不存在」

接入 8 个 handler（`assertAnnouncementScope` 公司闸之后追加）：

| 端点 | 说明 |
|---|---|
| `PUT /announcements/:id` | 正文编辑/发布转换/定时 |
| `POST :id/attachments` | 附件挂载 |
| `DELETE attachments/:aid` | 附件解挂（附件反查公告，镜像 assertAttachmentScope 模式） |
| `POST :id/bid-document` | 采购文件设置 |
| `PUT :id/bid-document` | 采购文件更新 |
| `POST :id/bid-document/confirm-payment` | 付费到账确认（文件管理段操作） |
| `DELETE :id/bid-document` | 采购文件删除 |
| `POST :id/generate-summary` | AI 摘要（controller 直调 service.update 写 aiSummary——不闸则旁路） |

**系统链路零影响**：闸只在 controller——scheduler 定时发布调 `service.update` 不带 actorId、终止联动/阳光推送/变更补遗走 prisma 直写或独立服务方法，均不经这些 handler。

### 前端

- `/notice/[id]` 详情页：取当前用户（sub+role），「编辑」按钮显示条件追加 `authorId == null ? isAdmin : authorId === me.sub`——非发布人操作区只剩「隐藏」。附件段/采购文件段都在 EditView 内，编辑态不可进即全部不可达。
- 列表页批量发布：目标过滤为本人的公告（authorId 空按 admin 口径），他人公告跳过并在 toast 说明；**批量隐藏不过滤**（治理维持全员）。
- 新建页会话内草稿（annId 由本人保存产生）天然是作者，无需改动。

### 测试

- 后端：util 单测（本人放行/他人 403/admin 他人 403/空作者 admin 放行/空作者非 admin 403/不存在 404/附件反查）+ 读源码接线绊线钉 8 个 handler。
- 前端：读源码用例钉编辑按钮条件与批量发布过滤。

## 边界

- 回收站恢复（restore）维持任何人——恢复后回到草稿态，编辑/发布仍归发布人。
- 预成交公示 ConfirmWinnerButton（PRE_WIN）属已退役流程，不在范围。
- 历史留痕（AnnouncementHistory UPDATE/DELETE 带 operatorId）已有，无改动。
