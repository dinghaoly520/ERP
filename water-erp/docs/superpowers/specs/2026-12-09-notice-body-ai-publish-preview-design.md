# 公告正文 AI（生成/优化/格式调整）+ 发布预览确认（2026-12-09 用户裁定）

## 背景与裁定

新建/编辑公告的正文是富文本（RichTextEditor，工具栏仅 formatBlock/加粗/对齐/列表），用户很难手工排出公文结构；读端四门户虽有规则归一库（announcement-prose.ts）但只在展示时启发式补救，底稿仍是乱的。用户三项裁定：

1. 正文区加「AI 生成/优化」与「自动调整格式」两按钮；**充分调用 AI 能力，不用传统规则方案**——「自动调整格式」也走 LLM（规则引擎退居 AI 输出的确定性收尾与读端存量兜底）
2. 「AI 优化」=重建整篇（保留全部事实，重组结构与行文）
3. 「发布」按钮改为**预览 → 确认发布**：预览窗口复刻门户详情页（与采购/中标公告发布向导 Step3 同款体验）

## A. 后端：`POST /api/ai/announcement-body-generate`

- Ai 模块，`@Roles('admin','bid_host','leader','staff')`，无落库（草稿态纯文本变换）；`/ai/` 前缀在 web proxy 慢档白名单内，零 proxy 改动
- 入参：`mode: 'generate' | 'optimize' | 'format'`、`title`、`typeLabel`、`currentValue`（正文 HTML）、`siblings`（结构化字段 label→value）
- 三模式提示词：
  - **generate**（正文为空）：按公告类型骨架写整篇（采购类→法定要素；平台通知→影响范围/功能变化/时间安排/操作指引；政策法规→依据/适用范围/管理要求），公文层次序数 一、→（一）→1.→（1），结尾按类型惯用语（特此公告等）
  - **optimize**（重建）：保留全部事实（时间/金额/单位名不得改写、不得编造），重组结构、层次、行文
  - **format**（保字重排）：**逐字保留正文文字，不得增删改写、不得润色**；只做段落划分、层次编号套用、节标题提取、落款块分行、HTML 结构化；入参传当前正文 HTML 原样（保留用户 strong/em）
- 输出约定：白名单 HTML（p/strong/em/u/s/sub/sup/h2-h4/ul/ol/li/a/img/table 族/blockquote/hr/span/div——与服务端 html-sanitize 白名单一致）；节标题直接带 `class="ann-prose-h"`、居中标题段 `class="ann-prose-title"`（各门户 CSS 与编辑器 notice-doc-content WYSIWYG 均已支持）；首段不写公告标题（标题是独立字段），服务端剥模型回显的标题段
- 服务端防线：LLM 输出**先过 html-sanitize 同一白名单消毒**再返回；`chatJson {content}` + 3 次重试（600ms 递增）+ `sanitizeAiText` + `toFriendlyLlmError`；maxTokens 8192、timeout 90s、temperature 0.4（format 模式 0.1——保字任务要低随机性）

## B. 前端：正文区两按钮（新建/编辑两页同款）

- 「AI 生成/优化」：`neu-btn-xs is-info gap-1` + Sparkles 11px，三态文案 `AI 生成`（空）→ `AI 优化`（非空）→ `AI 生成中…`（忙）；mode 自动：空=generate、非空=optimize
- 「自动调整格式」：`neu-btn-xs`（默认灰，与 AI 钮视觉区分）+ Wand2 图标；`mode:'format'`；忙碌态「调整中…」
- 两按钮均带上下文（title/typeLabel/currentValue/siblings=TYPE_META 全字段 label→value）；结果回填前过 `normalizeAnnouncementContentHtml(html, title)` 确定性收尾（AI 偶漏类名时补标，幂等）；busy 单飞互斥；失败 toast 走 `userFacingMessage(e, 'AI 生成失败，请稍后重试')` / 格式钮 `'格式调整失败，请稍后重试'`；空结果 toast 明示

## C. 发布预览确认（两页）

- **抽取共享预览组件**：把向导 Step3 的 `PortalAnnouncementPreview` 及其 `PORTAL_TYPE_TAG`/`PORTAL_META_FIELDS`/`PORTAL_PREVIEW_CONTENT_CSS`/`portalFormatMetaValue` 抽到 `apps/web/src/components/notice/portal-announce-preview.tsx`；向导改引用（行为零变化）；补 POLICY/PLATFORM/PREQUAL_NOTICE 三类型口径（类型标签 + 关键信息字段表，照 :3002 详情页）
- **两页发布流**：「发布」（编辑页含「设定时发布」形态）→ 先跑既有校验 → 打开预览弹窗（共享 Modal 宽版；内嵌门户效果预览；定时模式在预览中明示定时时间）→ footer「返回修改」（soft）+「确认发布」（主按钮）→ 确认执行既有 publish() 落库链（保存/定时/联动/通知零改动）

## 明确不做

- 不动 RichTextEditor 工具栏；不动读端归一链与保存链；不做保存时自动归一；不做正文 docx 导出
- 短文本结构化字段的 AI 按钮不做（已由 2026-12-09 字段按钮覆盖 area 字段）

## 测试

- ai.service.spec 新 describe：三模式提示词断言（format 含逐字保留硬约束、generate 含类型骨架）、LLM 输出消毒（script/onclick 被剥、白名单标签保留）、标题回显剥离、空内容×3、错误归一
- announcement-prose.test.ts 补幂等用例（normalize(normalize(x)) === normalize(x)：带类段落/编号段常见形态）
- 读源码闸：两页正文两按钮接线（AI 钮 mode 自动、格式钮 mode:'format' 调接口非本地规则）；两页发布按钮经预览弹窗确认
