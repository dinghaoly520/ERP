# 采购台账「历史数据导入」设计方案（2026-11-30）

> 状态：**已实施**（后端 eeec94670 + 前端，见 §10）。三项用户裁定（2026-11-30）：
> ① 导入完成**直接归档**（复用 completeProject，台账行立即生成）；② 未归集文件
> **排除并明示**（确认阶段标注「N 个文件不会写入项目」）；③ 中途放弃**自动删除**
> 半成品项目（含上传失败后的放弃路径）。
> 需求原文：台账标题栏右侧对 leader 增「历史数据导入」按钮；每次导入一个项目；
> 选文件夹读取全部层级文件；按采购方式自动归集文件到对应步骤；AI 读取关键文件
> 生成字段草稿；工作窗口可拖拽调整归属、增删（来源限定最初文件夹）；终步逐步骤
> 确认文件与字段（逐项可编辑、文件可查阅）；最终效果与项目管理一致。

## 1. 定位与写入目标

- 入口：`/procurements` 采购台账页 PageHero 右侧，仅 `role==='leader'` 可见（页面本身已限 leader/admin，按钮再做一层显式门）。
- 写入目标 = **ProjectManagementItem（PMI）+ ProjectManagementStage + Attachment + ProcurementRound**：
  台账页数据源是 ProcurementRound 表，**只有归档（completeProject）才建轮次行**——
  因此导入必须走完归档，否则台账看不到。终态：全部阶段 COMPLETED + PMI ARCHIVED
  + 轮次行（resultStatus=AWARDED，sourceType=PROJECT_MANAGEMENT），与手工走完全流程归档的项目完全同构。

## 2. 向导五步（单次会话一个项目）

| 步骤 | 内容 | 关键交互 |
|------|------|---------|
| 1 选文件夹 | `<input webkitdirectory>` 净新增 | 递归读全部层级；过滤隐藏/系统垃圾（`stage-classify.isJunkPath`）；白名单外扩展名（镜像后端 10 扩展：png/jpg/jpeg/doc/docx/xls/xlsx/pdf/zip/rar）计入「不支持的格式」不进清单；展示保留数/总大小/跳过数 |
| 2 方式与识别 | 六方式 neu-opt 瓷片格（必须用户确定）；自动挑 ≤4 个候选识别文件（按 关键词优先级+大小 排序，可勾选更换）；`extract-import-fields` 一次 LLM 提取字段草稿；基本信息表单预填（申请人/部门/事项名/预算/类别/组织形式/立项日期/事由/供方要求，四项必填校验） | AI 识别出的方式与用户所选不同时显示「识别到的方式」提示可一键改选；识别失败只提示不阻断（人工填写） |
| 3 归集工作窗口 | 左「待归集」池 + 右步骤卡列表（按该方式的 `PROCUREMENT_METHOD_STAGES`） | HTML5 拖拽（净新增，无既有 dnd 先例）：文件行 draggable、池/步骤卡为落点；池内可勾选多条后按步骤头「归入选中」；每行可「移回」；「重新自动归集」重跑关键词规则；文件「查阅」= FilePreviewPane + 本地 blob（docx 高保真渲染/pdf iframe/图片），**无需先上传** |
| 4 逐步骤确认 | 左侧步骤导航（确认状态勾）+ 右侧当前步骤面板：文件清单（查阅/移回，移回即取消本步确认）+ 本步骤相关字段组（见 §6 字段映射，全部可编辑） | 每步「确认本阶段」；全部确认后才允许「开始导入」；未归集文件数在此明示「N 个文件不会写入项目」 |
| 5 执行 | 串行编排（§5）+ 逐文件进度行 | 成功面板显示项目编号；失败可「重试失败文件」或「放弃导入」（删掉已建 PMI） |

## 3. 关键设计决策（含理由）

- **D1 不做服务端暂存区**：文件在工作窗口期只留在浏览器内存（对象引用），提交时才逐个走
  既有 `POST /project-management/:id/stages/:stageKey/attachments`（multipart）落 `project-management/`
  双轨。对比「先传暂存区再转正」：零孤儿文件、不需要 24h 清理定时器、不需要新上传类目、
  不存在暂存键→`project-management/` 键轨转换问题；代价是放弃向导时已传附件需要清理——
  而本方案放弃发生在上传之前，天然无此问题。预览用本地 blob（FilePreviewPane 已支持
  `urlOverride`），「文件可直接查阅」在确认阶段即成立。
- **D2 归档复用 completeProject 而非直写阶段行**：updateStage 的完成闸链（盖章版指针、评分
  标准、邀请回执数、专家数、归档材料、投标侧终局闸）对历史数据必然命中，绕开它直写阶段行
  等于另写一份归档语义。completeProject 本身就有「归档即全流程终结：未完成阶段一律收口为
  COMPLETED」的既有行为 + `allowIncomplete` 通道 + 事务内建 Project+ProcurementRound（台账
  行唯一诞生点）——导入终步直接调它，**零新增归档逻辑，台账口径天然同源**。
- **D3 采购日期直传**：导入项目没有公告发布/邀请节点可推导，不补则台账轮次空日期置顶、
  带日期区间的统计漏掉。`CompleteProjectDto` 增可选 `procurementDate`（YYYY-MM-DD），
  **仅对带导入标记的项目生效**（见 D4），常规归档仍走节点推导。
- **D4 `importedAt` 导入标记列（迁移 20261130130000）**：新建端点 `POST :id/import-fields`
  内部走 `updateExtractedInfo(internal:true)` 绕过 CHANGE_ONLY 留痕闸——这个旁路必须圈死，
  否则任何项目都能借它改字段。规则：`createFromInitiation` 新增 `isHistoricalImport` 入参打
  标记；`import-fields` 端点对无标记项目 403 `IMPORT_PROJECT_ONLY`；D3 的日期直传同样只认标记。
- **D5 字段两段写**：创建时写 create DTO 承载的基础字段（此时业务校验/编号发号/公司快照全部
  走既有正门）；确认阶段编辑的**全量字段**在执行期第 2 步经 `import-fields` 回填（先于文件
  上传——上传期各阶段 AI 提取块「空值才写」，用户确认值已是权威）。
- **D6 草稿不接 UserDraft**：文件本体（File 对象）不可序列化，跨设备恢复草稿无意义；
  向导为纯会话态，刷新即重来（`beforeunload` 提醒）。偏离 2026-11-24「新向导照 UserDraft
  模式接」约定的原因在此明确记录。
- **D7 同名防覆盖**：`addStageAttachment` 对同阶段同名文件是「同名覆盖」（先删后传）——
  历史文件夹常见「扫描件.pdf」重名，上传前向导按「本步骤已用名」去重：重名时改用
  去掉根目录的相对路径，仍冲突再追加序号。

## 4. 后端改动清单（已实现，提交 eeec94670）

1. `ProjectManagementItem.importedAt DateTime?`（迁移 20261130130000，已 db execute + resolve）。
2. `CreateProjectFromInitiationDto.isHistoricalImport` → 建项时打 `importedAt`。
3. `POST /project-management/extract-import-fields`（FilesInterceptor ≤4 件，multipart `files`）：
   逐件 `assertAttachmentRules('announcement')`（500MB+10 扩展）→ 缓冲区取文（parse→有效性
   判定→OCR 兜底，口径同 extractFileText，截 6000 字/件）→ 单次 `llm.chatJson` 提取 →
   归一（未知键剔除/空串丢弃/金额字符串→非负数字）。**不落盘**；取文全败或 LLM 失败均返回
   空草稿走人工填写，不中断向导。
4. `POST /project-management/:id/import-fields`：`ApplyImportFieldsDto`（字段集与
   updateExtractedInfo 同构）→ importedAt 闸（403 `IMPORT_PROJECT_ONLY`）→
   `updateExtractedInfo(id, {...dto, internal:true})`。载荷原样透传：空串=清空字段（与其
   既有语义一致）。
5. `CompleteProjectDto.procurementDate`：格式前置校验；completeProject 内
   `project.importedAt && dto.procurementDate` 才覆盖节点推导。
6. `import-fields.spec.ts` 11 用例（三闸 + 归一 + 日期覆盖/不覆盖）。

## 5. 执行期编排（2026-11-30 修订：准备前移到第 4 步入口）

```
第 4 步入口 runPrepare：① 创建项目（isHistoricalImport:true）→ ② 回填字段 →
③ 附件对账上传（uploadState 台账比对：新归属/移回 → 补传/删旧位附件）
→ 逐阶段后台串行 AI 分析（POST /:id/analyze?stageKey=，项目管理同款 fileAnalyses）
第 4 步确认面板：每文件行下挂分析卡（与当前步骤是否匹配 + 核心内容摘要），
分析失败可单步骤「重新分析」；确认步移回文件置 stale → 开始导入时对账
第 5 步 runApply：确认字段终值回填（import-fields）→ 完成归档
（POST /:id/complete {confirmedCompleted:true, allowIncomplete:true, procurementDate}
→ 全阶段收口 COMPLETED + 建 Project + 建 ProcurementRound + PMI ARCHIVED）
```

失败处理：上传失败单文件不中断，结束列失败清单可重试（只补失败件）；准备失败在
第 4 步底部给「重试/放弃导入」；放弃调 `DELETE /project-management/:id` 删半成品。
附件上传后确认步不可回第 3 步（文件集已落库，改归属走确认步移回+对账）。
分析请求为分钟级长操作，穿 15 秒代理时限可能 504——后端继续执行并落缓存，
「重新分析」重试即命中缓存收敛（同 extract-import-fields 的既有语义）。

## 6. 字段 → 步骤映射（确认阶段按步骤分组展示，全部写 PMI 行）

| 步骤 | 字段 |
|------|------|
| 采购需求 | 采购类别、对供方的主要要求 |
| 采购立项 | 申请人、部门、立项日期、预算金额（元）、立项事由 |
| 采购/招标/谈判文件 | 评审办法、项目概况 |
| 公告公示 / 供应商邀请 | （公告仅确认文件）；受邀供应商、参与的供应商 |
| 专家选取/抽取 | 评审专家名单（每行 `姓名|公司|专业|职称|角色`，与既有名册格式一致） |
| 开标评标 | 开标时间 |
| 定标 | 中标或成交供应商、成交日期（→台账采购日期） |
| 合同 | 合同编号、合同金额（元）、实施负责人、付款与履约要点 |
| 直接采购备案表 | （仅确认文件） |

LLM 提示词输出形状与上表同键（含 procurementMethod 建议）；金额一律元；日期 YYYY-MM-DD。

## 7. 文件自动归集规则（前端纯函数，已有测试）

有序关键词规则（相对路径全文小写匹配，目录名与文件名同权；先命中先归位）：
备案表 → 公告/公示 → 中标/成交/定标/评审结果 → 合同/协议 → 专家/评委/抽取 →
开标/评标/唱标/投标/报价/澄清/答疑/评分/评审报告 → 邀请 → 招标文件/谈判文件/询比/竞价文件/采购文件/标书 →
立项/审批/请示/批复 → 需求/技术要求/任务书。
方式不具备的阶段不命中（如邀请招标无公告公示→落池）；未命中落「待归集」池由用户拖拽。
「招标公告」须先于「招标文件」命中（规则顺序保证）；8 个 node:test 用例锁定。

## 8. 边界与明确不做（v1）

- 每文件 ≤500MB（复用附件闸）；文件夹 >200 个文件给提醒不阻断；清单渲染超 200 条截断提示。
- 不建 BidProject（历史导入无投标侧流程）；不写 B1 采购方案五要素其余项（表单承载最有影响的
  字段集，LLM 提取面一致）；不自动匹配供应商/专家主数据（供应商名、专家名单按文本快照写入，
  与名册读端格式一致）。
- 权限：按钮仅 leader；端点沿用控制器类级 `@Roles('leader','admin','staff')` + PmiOwnershipGuard
  （创建人之外写 403）——不做新角色面。
- 多轮/变更：导入固定 round=1 单轮；不走变更留痕（回填通道被 D4 圈死在导入项目）。

## 9. 测试与验收

- 后端（已过）：`import-fields.spec` 11 用例；全量 368 套件 5170 用例绿；tsc 0；lint 0 errors。
- 前端：`stage-classify` 8 用例（已过）；向导完成后 web `tsc --noEmit` 0 + eslint 0 errors +
  `pnpm test` 全绿；不跑 `next build`（惯例）；不做登录态页面验证（验证禁挤号约定）。

## 10. 实施状态

- `4e70203a6`：归集工具 + 8 用例（stage-classify + 测试）。
- `eeec94670`：后端全量（迁移/DTO/两端点/归一/日期直传/11 用例）。
- 前端（本次提交）：`lib/procurement-import/stage-classify.ts` 扩展名表；`lib/api/project-management.ts`
  三处客户端函数（extract-import-fields / import-fields / complete 增 procurementDate 参）；
  `components/procurements/history-import-wizard.tsx`（五步向导，条件挂载免重置效应）；
  台账页 PageHero 按钮（leader 门控）+ 挂载。
- 验收：web tsc 0 / eslint 0 errors（向导文件零警告）/ `pnpm test` 178 过 0 挂；
  api tsc 0 / 全量 5170 用例绿 / lint 0 errors。

### 遗留注记
- **识别端点为异步任务（2026-11-30 生产实录修订）**：同步长操作（多文件取文+OCR 兜底+LLM）
  穿 :3005 代理 15 秒响应时限必 504——已改 `POST extract-import-fields` 同步校验后 202 返
  taskId + 后台执行（进程内任务表，并发上限 3、TTL 30 分钟），客户端 2s 轮询
  `GET import-extract/:taskId` 至 done/failed（照 knowledge reindex 先例）。
- **阶段附件上传的内联提取是既有慢点（未改动）**：`addStageAttachment` 的分阶段提取块为
  内联 await（采购文件 AI 概况润色、合同 LLM 提取等），大文件/扫描件理论上同样可能穿
  15 秒时限——手工面板同路径共存至今。向导侧失败可单文件重试且同名覆盖幂等，暂不改共享
  端点语义；若向导实际使用中高频命中，再评估提取块后台化。
- 生产部署：需先 `npx prisma migrate deploy`（迁移 20261130130000）再起新版 API；
  旧前端+新 API 兼容（新端点无人调用），新前端+旧 API 则导入按钮报 404——**前后端同批部署**。
- 向导不接 UserDraft（D6）；执行期关页签会留下半成品 ACTIVE 项目（beforeunload 有提醒），
  可在项目管理页删除；「放弃导入」与失败放弃路径均自动删除（裁定③）。
- 识别候选自动预选上限 4 件；重试失败文件采用确定性改名重放（同名防覆盖，D7）。
