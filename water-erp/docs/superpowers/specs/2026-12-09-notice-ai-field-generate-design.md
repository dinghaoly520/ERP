# 新建/编辑公告结构化字段「AI 生成/优化」按钮（2026-12-09）

## 需求（用户裁定）

新建公告（及编辑公告，同套字段）的**结构化信息**里，长文本字段（`area: true`——适用范围、功能变化、操作指引、澄清/修改内容、申请人资格条件、需提交的申请材料等）增加「AI 生成/优化」按钮：

- **当前值为空 → 结合上下文生成**（标题、公告类型、正文、已填写的其他字段）
- **当前值非空 → 在其基础上优化润色**（保留原有事实与意图，只改善表达）

范围裁定：全部 `area` 长文本字段（非点名三处）；新建页 `/notice/new` 与编辑页 `/notice/[id]` 两页都加。短文本字段（文号/生效日期/联系方式等事实性字段）不加——AI 易编造，同 tender-field-generate 拦供应商名/项目名的理由。

## 方案（镜像 `/api/ai/tender-field-generate` 先例）

**端点**：`POST /api/ai/announcement-field-generate`——挂 Ai 模块（跨域「AI 文本生成」的家），`/api/ai/` 前缀**已在 web 门户 proxy 慢档白名单**（`UPSTREAM_SLOW_PATH_PREFIXES`，120s），零 proxy 改动。`@Roles('admin','bid_host','leader','staff')`（与 generate-summary 同角色集）；**无落库**（纯文本变换，草稿态可工作——不依赖公告已保存），结果由前端回填表单，保存仍走既有公告保存链，故无需发布人编辑闸。

**DTO**（`ai/dto/announcement-field-generate.dto.ts`，与 tender 先例同形）：`fieldKey / fieldLabel / currentValue / context{title, typeLabel, content, siblings}`。context 为提示词语料（非信任边界），服务端使用时截断。

**服务**（`ai.service.generateAnnouncementFieldContent`）：公告语境提示词（四川省水利发展集团招采门户信息编制助手）；按 `currentValue` 空与非空切生成/优化分支；内容须与上下文一致、不得编造正文与已填字段没有的时间/金额/单位名；篇幅 ≤200 字、枚举类可逐条一行；只输出正文（无字段名前缀/「AI生成」标记，服务端剥前导字段名回显）。骨架沿用 tender：`chatJson {content}` + 3 次重试（600ms 递增退避）+ `sanitizeAiText` 乱码修复 + `toFriendlyLlmError` 错误归一；正文 HTML 上下文先剥标签取纯文本节选（≤4000 字）。

**前端**：

- `lib/api/announcement.ts` 加 `aiGenerateAnnouncementField()`（`api.post('/ai/announcement-field-generate', …)`）
- 两页：`area` 字段的字段名行变 flex，右侧挂 `neu-btn-xs is-info gap-1` + `Sparkles` 11px 按钮（供应商选择页「AI 按项目文件生成」同款视觉）；文案三态：`AI 生成`（空）→ `AI 优化`（有值）→ `AI 生成中…`（忙）；busy 期间全字段按钮禁用（单飞）；失败 toast 走 `userFacingMessage(e, 'AI 生成失败，请稍后重试')`；成功回填 `metadata[f.key]`（空结果 toast 明示）
- label 关联保持：新建页输入框仍被 label 包裹；编辑页结构本就是分离 label 行

## 测试

- `ai.service.spec.ts` 新 describe：生成/优化双分支提示词、上下文 HTML 剥离、前导字段名剥离、空内容×3 报「空内容」、LLM 异常走 toFriendlyLlmError 语义
- 读源码闸 `apps/web/src/lib/notice-ai-field-button.test.ts`：两页 area 字段挂按钮（三态文案）、短字段不挂、lib 路径为 `/ai/announcement-field-generate`（proxy 慢档前缀覆盖的防线）

## 明确不做

- 短文本/日期字段的 AI 按钮；公告正文（富文本）的 AI 改写；既有 AI 摘要链路不动；不落库不审计（纯生成无副作用）
