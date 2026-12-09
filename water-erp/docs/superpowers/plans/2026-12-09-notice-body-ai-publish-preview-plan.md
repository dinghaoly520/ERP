# 实施计划：公告正文 AI + 发布预览确认（2026-12-09）

Spec：`docs/superpowers/specs/2026-12-09-notice-body-ai-publish-preview-design.md`（本计划的唯一需求源，任务文本不重复其内容）。

## Global Constraints

- **分支与提交**：在 main 上直接实施（本仓库会话惯例）；只 add 自己明确改动的文件路径，禁 `git add -A`/`git add .`；工作区有其他会话的临时文件（apps/api/src/tmp*.spec.ts、tmp-e2e.* 等）**一律不碰**；提交信息中文、注明用户裁定、结尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- **接口路径不得挪动**：`/ai/announcement-body-generate` 必须在 `/api/ai/` 前缀下（web 门户 proxy 慢档白名单按前缀放行，LLM 最长 90s）
- **LLM 输出必须服务端消毒**：复用 `apps/api/src/common/html-sanitize.util.ts` 的白名单（导出 sanitize 公开函数供复用；若未导出则导出之，勿复制白名单）；消毒后再剥「以公告标题开头的整段回显」
- **cgzxui 视觉**：按钮 `neu-btn-xs is-info gap-1`+Sparkles（AI 钮）/ `neu-btn-xs`+Wand2（格式钮，默认灰）；弹窗走共享 `components/workbench/modal.tsx`（Modal A 版：瓷面壳+图标井头部+hairline+底部按钮组 `neu-btn-group` 等高）；禁内联样式/box-shadow
- **文案**：全部中文；失败提示一律 `userFacingMessage(e, '…失败，请稍后重试')`，禁止裸 `e.message`
- **注释**：中文密集注释，注明裁定日期与缘由，与周边风格一致
- **测试命令**：api 侧 `cd apps/api && npx jest <spec>`；web 侧 `pnpm --filter web test`；类型检查 `npx tsc --noEmit`（分别在 apps/api、apps/web 下）；提交前必须全绿
- **两页同构**：新建页 `apps/web/src/app/(main)/notice/new/page.tsx` 与编辑页 `apps/web/src/app/(main)/notice/[id]/page.tsx` 改动须成对；已有 `notice-ai-field-button.test.ts` 读源码闸会被牵动——按新接线更新断言

## Task 1：后端——正文 AI 三模式端点

文件：`apps/api/src/ai/dto/announcement-body-generate.dto.ts`（新）、`apps/api/src/ai/ai.service.ts`、`apps/api/src/ai/ai.controller.ts`、`apps/api/src/ai/ai.service.spec.ts`、必要时 `apps/api/src/common/html-sanitize.util.ts`（仅当需导出 sanitize 函数）。

要求（细节以 spec §A 为准）：
- DTO：mode（IsIn 三值）/title/typeLabel/currentValue/siblings，class-validator 装饰器，中文注释
- service 新方法 `generateAnnouncementBodyContent`：三模式提示词（format 逐字保留硬约束 + temperature 0.1；generate 类型骨架；optimize 保事实重建）；`chatJson {content}` 3 次重试 + sanitizeAiText + toFriendlyLlmError（镜像同文件 `generateAnnouncementFieldContent` 骨架）；LLM 输出过 html-sanitize 消毒；消毒后剥标题回显段；maxTokens 8192 / timeout 90_000
- controller：`@Post('announcement-field-generate')` 之后新增 `@Post('announcement-body-generate')`，同角色集
- spec：新 describe ≥6 用例——三模式提示词关键断言、消毒（注入 `<script>`/`onclick` 的输出被剥、`<p class="ann-prose-h">` 保留）、标题回显剥离、空×3 报错、超时错误归一；断言温度（format 0.1）
- 验证：`cd apps/api && npx tsc --noEmit` 绿 + `npx jest ai.service.spec` 全绿；提交（单提交，含 spec 文件变更）

## Task 2：抽取共享门户预览组件

文件：`apps/web/src/components/notice/portal-announce-preview.tsx`（新）、`apps/web/src/components/projects/announcement-publish-wizard.tsx`（改为引用，行为零变化）。

要求（细节以 spec §C 第 1 条为准）：
- 把向导内 `PortalAnnouncementPreview` 组件、`PORTAL_TYPE_TAG`、`PORTAL_META_FIELDS`、`PORTAL_PREVIEW_CONTENT_CSS`、`portalFormatMetaValue` 整体迁出为共享组件并导出（类名/结构/CSS 逐字保留，勿顺手改版式）
- `PORTAL_TYPE_TAG`/`PORTAL_META_FIELDS` 补 POLICY/PLATFORM/PREQUAL_NOTICE 三类型（POLICY：文号/发布机关/生效日期/时效状态；PLATFORM：影响范围/功能变化/时间安排/操作指引/支持渠道；PREQUAL：申请人资格条件/预审方式/申请截止时间/需提交的申请材料/预审结果有效期/联系方式——键名与两页 TYPE_META 一致）；类型标签：POLICY「政策法规」#7c3aed 系、PLATFORM「平台通知」#0e7490 系、PREQUAL_NOTICE「资格预审公告」#064ea2 系（与现有标签色系协调）
- 向导改为 import 共享组件，删除本地副本；**不改任何渲染逻辑**（diff 应显示纯迁移）
- 验证：`cd apps/web && npx tsc --noEmit` 绿 + `pnpm --filter web test` 全绿（向导相关既有测试不红）；提交

## Task 3：前端——正文 AI 按钮 + 发布预览确认（两页）

文件：`apps/web/src/lib/api/announcement.ts`（加 `aiGenerateAnnouncementBody`）、`apps/web/src/components/notice/notice-publish-preview-modal.tsx`（新）、新建页、编辑页、`apps/web/src/lib/notice-ai-field-button.test.ts`（更新）、`apps/web/src/lib/notice-ai-body-button.test.ts`（新，或并入前文件）、`apps/web/src/lib/announcement-prose.test.ts`（补幂等用例）。

要求（细节以 spec §B/§C 为准）：
- lib：`aiGenerateAnnouncementBody(payload)` → `api.post('/ai/announcement-body-generate', …)`，返回 `{ content: string }`；注释注明 /ai/ 前缀勿挪
- 正文区（两页）：区块标题行右侧两按钮——AI 钮（mode 空自动 generate/非空 optimize；三态文案）+ 格式钮（mode:'format'；Wand2；忙态「调整中…」）；handler 镜像既有 `aiGenerateField`（siblings=TYPE_META 全字段、回填前 `normalizeAnnouncementContentHtml(html, title)`、busy 单飞、userFacingMessage 兜底）
- 预览弹窗组件：共享 Modal（size 大）；header 图标井+「发布预览」+description（类型+标题）；body 内嵌 Task 2 的 `PortalAnnouncementPreview`（props 从页面表单态组装：title/type/meta（含 publishConfig 派生如公示期）/contentHtml=normalizeAnnouncementContentHtml(content,title)/publishTimeLabel（定时模式=「定时 …」明示）/objectionContact）；footer：`neu-btn-group`——「返回修改」soft +「确认发布」主按钮（busy 防重）
- 两页发布流：`publish` 拆两段——校验段（原函数前半：定时未设/关联项目必填/澄清内容必填等，toast 报错）保留在按钮 onClick；落库段（原函数后半）由弹窗「确认发布」调用；按钮文案不变（「发布」/「设定时发布」）
- 读源码闸：更新/新增用例——两页正文两按钮（AI mode 自动、格式 mode:'format' 调接口）、两页发布按钮经预览弹窗（onClick 走校验+开弹窗，弹窗确认才调落库）；归一库幂等用例 ≥3 形态
- 验证：`cd apps/web && npx tsc --noEmit` 绿 + `pnpm --filter web test` 全绿；提交

## Task 4：终审

- `bash scripts/copy-lint.sh --ci`、`bash scripts/check-cgzxui-redcards.sh --ci`、`pnpm verify`（root，全闸）全绿
- 终审子代理按 spec 全量对照 diff 审查（含三任务联动面：AI 结果→归一→编辑器→预览→发布链）
