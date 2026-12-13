# 采购公告资格条件条款流 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** :3005 公告发布向导预览步 AI 提取资格条件条款（逐字遵从原文、可编辑、确认后才能发布、随发布落库）→ :3004 拟参与时供应商逐条勾选确认（AI 检验标红不符合项、后端硬闸+逐条落留痕）。

**Architecture:** 两张新表（公告条款集 + 供应商勾选留痕）；A 端提取走 `@PmiPending` 202 模式（草稿不落库、确认稿随 `POST /api/announcements` 落库后不可变）；B 端复用既有 `SupplierQualificationMatchService` 的提示词/解析（抽共享核心，供应商本人视角去掉内部评价），`confirm-intent` 扩展 clauseAcks 硬校验。spec：`docs/superpowers/specs/2026-12-11-qualification-clause-flow-design.md`（八项裁定见 §2，实施时**必须遵守**）。

**Tech Stack:** NestJS 11 + Prisma（apps/api）、Next.js 16 + React 19（apps/web :3005、apps/supplier-portal-next :3004）、jest（api 单测）、node:test（门户）。

## Global Constraints

- 工作区有其他会话的未提交改动：**禁止 `git add -A` / `git add .`**，只 add 本任务明确改动的文件；每个任务独立提交，提交信息前缀 `feat(qualification-clause):`（docs 用 `docs(qualification-clause):`），结尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- LLM 调用只经 `LlmService`（`apps/api/src/local-ai/llm.service.ts`），不得直连 `process.env.DEEPSEEK_*`。
- 改 `schema.prisma` 后必须 `cd apps/api && npx prisma validate`，再 `npx prisma generate`（校验失败时 generate 会静默失败）。
- 本地库有迁移漂移史：新迁移用 `--create-only` 生成 SQL → 人工核对 → `npx prisma migrate dev` 应用；若报 reset 要求，改走 `npx prisma db execute --file <sql> --schema prisma/schema.prisma` + `npx prisma migrate resolve --applied <name>`。
- 前端错误提示一律 `e instanceof ApiError ? e.message : '固定中文兜底'`（或 `userFacingMessage`）；禁把原始异常 message 直接进 toast。
- 新文案全中文、无端口号/研发黑话/机制泄露（改完跑 `bash scripts/copy-lint.sh`）；:3005 面板样式走 cgzxui（改视觉前看 `apps/web` 的 cgzxui skill 或现有 `.neu-*` 用法）；:3004 弹窗沿用 `SpDialog`（已是弹窗规范 A 版）。
- 「把数据重新读一遍」的按钮叫「刷新」，「重试一个动作」的才叫「重试」并需登记（`refresh-button-wording.test.ts`）；本计划新按钮「重新提取」「重新检验」均为动作重试，不含「重试」二字，无需登记，但**不得**改名为「重试」。
- 门户读源码的测试去注释一律引用本门户 `helpers/strip-comments.ts`，不自写。
- API 测试跑法：`pnpm --filter api test -- <pattern>`；门户测试：`cd apps/web && node --test src/lib/*.test.ts`（或 `npx tsx --test`，照该门户现有 test 脚本）。
- 收尾必跑 `pnpm verify`（TZ=UTC 全闸）。

---

### Task 1: Prisma 模型与迁移

**Files:**
- Modify: `apps/api/prisma/schema.prisma`（`model Announcement` 尾部加反向关系；文件尾部新增两模型）
- Create: `apps/api/prisma/migrations/20261211150000_qualification_clause_flow/migration.sql`

**Interfaces:**
- Produces: Prisma client 方法 `prisma.announcementQualificationClause.{findUnique,create,...}`（表 `AnnouncementQualificationClause`，`announcementId` 唯一，`clauses/provenance` Json）与 `prisma.supplierIntentClauseAck.create`（表 `SupplierIntentClauseAck`，索引 `[supplierId, announcementId]`）。后续任务直接使用。

- [ ] **Step 1: schema 加模型**

在 `model Announcement` 的 `bidDocument BidDocument?` 行后加一行反向关系：

```prisma
  qualificationClause AnnouncementQualificationClause?
```

在 schema 中 `model AnnouncementAttachment` 之前（即 Announcement 模型块之后）插入：

```prisma
// ── 采购公告资格条件条款集（2026-12-11 资格条款流 spec）：仅首发采购公告（BID_NOTICE）携带。
//    发布落库后不可变（管理端公告编辑不改条款；改条款=撤回重发）。clause id 由服务端按序分配 q1..qn。──
model AnnouncementQualificationClause {
  id             String    @id @default(cuid())
  announcementId String    @unique
  announcement   Announcement @relation(fields: [announcementId], references: [id], onDelete: Cascade)
  clauses        Json      // [{id:"q1", content, origin:"ai"|"manual", isEdited, aiOriginalContent?, sourceExcerpt?, sourcePage?}]（按序）
  provenance     Json?     // {model, promptVersion, extractedAt, verified:[{id,ok}]}——AI 侧留痕
  confirmedById  String?   // 确认稿提交人（发布经办）
  confirmedAt    DateTime?
  createdAt      DateTime  @default(now())
}

// ── 供应商拟参与条款勾选留痕（2026-12-11 资格条款流）：逐条快照+勾选时间，供资格审查/审计追溯。
//    不挂 SupplierBidIntent 硬外键——24h 取消会删意向行，留痕必须保留；取消后重新确认=新落一行。──
model SupplierIntentClauseAck {
  id             String   @id @default(cuid())
  supplierId     String
  announcementId String
  acks           Json     // [{clauseId, content快照, aiStatus?(客户端上报), checkedAt}]
  confirmedAt    DateTime @default(now())
  confirmedIp    String?
  createdAt      DateTime @default(now())

  @@index([supplierId, announcementId])
}
```

- [ ] **Step 2: 校验并生成迁移**

```bash
cd apps/api && npx prisma validate && npx prisma migrate dev --create-only --name qualification_clause_flow 2>&1 | tail -5
```

打开生成的 `migration.sql` 核对：两张 `CREATE TABLE`、`AnnouncementQualificationClause_announcementId_key` 唯一索引、`SupplierIntentClauseAck_supplierId_announcementId_idx` 普通索引、Announcement 外键 `ON DELETE CASCADE`。若有出入以 schema 为准手改 SQL。

- [ ] **Step 3: 应用迁移并重新生成 client**

```bash
cd apps/api && npx prisma migrate dev 2>&1 | tail -3 && npx prisma generate 2>&1 | tail -2
```

若 migrate dev 因本地漂移要求 reset：改跑 `npx prisma db execute --file prisma/migrations/20261211150000_qualification_clause_flow/migration.sql --schema prisma/schema.prisma && npx prisma migrate resolve --applied 20261211150000_qualification_clause_flow`，再 `npx prisma generate`。

- [ ] **Step 4: 冒烟**

```bash
cd apps/api && npx tsc --noEmit -p tsconfig.json 2>&1 | tail -3
```

Expected: 无错误（新模型仅增量，不破坏现有类型）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/prisma/schema.prisma apps/api/prisma/migrations/20261211150000_qualification_clause_flow/
git commit -m "feat(qualification-clause): 新增公告资格条款集与供应商勾选留痕两表

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: TenderTextService 增 PMI 主键入口

**Files:**
- Modify: `apps/api/src/local-ai/tender-text.service.ts`
- Test: `apps/api/src/local-ai/tender-text.service.spec.ts`（若已存在则扩展，不存在则新建）

**Interfaces:**
- Consumes: 现有 `resolveTenderAttachment(projectId /* BidProject id */, sourceAttachmentId?)`、`getTenderText(projectId, sourceAttachmentId?)`。
- Produces: `getTenderTextByPmiItem(pmiId: string, sourceAttachmentId?: string): Promise<{ text: string | null; fileName: string | null; attachmentId: string | null }>`——Task 4 的提取服务消费。**背景**：公告向导预览步在 04 发布前，`BidProject` 可能尚未懒建，既有 BP 主键入口解析不到 03 附件；新入口按 PMI 主键直解析（显式指针优先，兜底当前轮 03 最新附件）。

- [ ] **Step 1: 写失败测试**

新建/扩展 `apps/api/src/local-ai/tender-text.service.spec.ts`（mock PrismaService/OcrService 构造服务，照 `apps/api` 其他 spec 的手写 fake 风格）：

```ts
import { TenderTextService } from './tender-text.service';

describe('TenderTextService getTenderTextByPmiItem（PMI 主键入口，2026-12-11 资格条款流）', () => {
  function mkService(prisma: any, ocr: any = {}) {
    return new TenderTextService(prisma, ocr);
  }

  it('显式指针：附件 stage 属本项目 03 → 读本地文件并提取文本', async () => {
    const prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ currentRound: 2 }) },
      projectManagementStage: { findFirst: jest.fn().mockResolvedValue({ id: 'st1' }) },
      attachment: {
        findUnique: jest.fn().mockResolvedValue({ id: 'a1', fileName: 'tender.docx', objectKey: 'project-management/tender.docx', extractedText: '正文', projectManagementStageId: 'st1' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    // 本地文件存在（extractedText 已有 → 直读缓存不触盘）
    const svc = mkService(prisma);
    const r = await svc.getTenderTextByPmiItem('pmi1', 'a1');
    expect(r).toEqual({ text: '正文', fileName: 'tender.docx', attachmentId: 'a1' });
  });

  it('显式指针不属于本项目 03 → 400 SOURCE_INVALID', async () => {
    const prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ currentRound: 1 }) },
      projectManagementStage: { findFirst: jest.fn().mockResolvedValue(null) },
      attachment: { findUnique: jest.fn().mockResolvedValue({ id: 'aX', fileName: 'x', objectKey: 'project-management/x', extractedText: null, projectManagementStageId: 'st-other' }) },
    };
    const svc = mkService(prisma);
    await expect(svc.getTenderTextByPmiItem('pmi1', 'aX')).rejects.toMatchObject({ status: 400, response: { code: 'SOURCE_INVALID' } });
  });

  it('未传指针：取当前轮 03 最新附件；无附件 → text null', async () => {
    const prisma = {
      projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ currentRound: 1 }) },
      projectManagementStage: { findFirst: jest.fn().mockResolvedValue(null) }, // 无 03 阶段行
      attachment: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const svc = mkService(prisma);
    const r = await svc.getTenderTextByPmiItem('pmi1');
    expect(r).toEqual({ text: null, fileName: null, attachmentId: null });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- tender-text.service` — Expected: FAIL（方法不存在）。

- [ ] **Step 3: 实现**

在 `tender-text.service.ts` 的 `getTenderText` 方法之后新增（校验逻辑与 `resolveTenderAttachment` 的显式源分支同款；文件读取复用其 try/readFile 形态；文本提取复用 `processFile`+缓存——为避免整段复制，把「读盘→文本」提为私有 `textOfAttachment(att)` 供两入口共用，`resolveTenderAttachment` 行为不变）：

```ts
  /** PMI 主键入口（2026-12-11 资格条款流）：04 发布前 BidProject 可能尚未懒建，
   *  公告向导预览步的资格条件提取按 PMI 直取 03 附件——显式指针优先（校验归属本项目 03），
   *  未传兜底当前轮 03 最新附件。返回 text=null 表示无可用文件。 */
  async getTenderTextByPmiItem(
    pmiId: string,
    sourceAttachmentId?: string,
  ): Promise<{ text: string | null; fileName: string | null; attachmentId: string | null }> {
    const pmi = await this.prisma.projectManagementItem.findUnique({
      where: { id: pmiId },
      select: { currentRound: true },
    });
    if (!pmi) return { text: null, fileName: null, attachmentId: null };

    const stage = await this.prisma.projectManagementStage.findFirst({
      where: { projectManagementItemId: pmiId, stageKey: 'TENDER_DOCUMENT', round: pmi.currentRound ?? 1 },
      select: { id: true },
    });

    const att = sourceAttachmentId
      ? await this.prisma.attachment.findUnique({
          where: { id: sourceAttachmentId },
          select: { id: true, fileName: true, objectKey: true, extractedText: true, projectManagementStageId: true },
        })
      : stage
        ? await this.prisma.attachment.findFirst({
            where: { projectManagementStageId: stage.id },
            orderBy: { createdAt: 'desc' },
            select: { id: true, fileName: true, objectKey: true, extractedText: true, projectManagementStageId: true },
          })
        : null;
    if (!att) return { text: null, fileName: null, attachmentId: null };

    if (sourceAttachmentId) {
      const attStage = att.projectManagementStageId
        ? await this.prisma.projectManagementStage.findUnique({
            where: { id: att.projectManagementStageId },
            select: { projectManagementItemId: true, stageKey: true },
          })
        : null;
      if (!attStage || attStage.projectManagementItemId !== pmiId || attStage.stageKey !== 'TENDER_DOCUMENT') {
        throw new BadRequestException({ error: '提取源文件不属于本项目「采购文件」步骤', code: 'SOURCE_INVALID' });
      }
    }

    if (att.extractedText) return { text: att.extractedText, fileName: att.fileName, attachmentId: att.id };
    try {
      const stored = att.objectKey.replace(/^project-management\//, '');
      const buffer = await readFile(resolve(getUploadDir(), stored));
      let processed: Awaited<ReturnType<typeof processFile>>;
      try {
        processed = await processFile(this.ocr, buffer, att.fileName);
      } catch (err) {
        if (err instanceof ServiceUnavailableException) {
          throw new ServiceUnavailableException({
            code: 'OCR_UNAVAILABLE',
            error: '文字识别服务暂时不可用，请稍后重试或联系系统维护人员',
          });
        }
        throw err;
      }
      if (processed.text.trim().length > 0) {
        this.prisma.attachment.update({
          where: { id: att.id },
          data: { extractedText: processed.text, extractedTextAt: new Date() },
        }).catch(() => { /* 缓存写入失败静默 */ });
      }
      return { text: processed.text, fileName: att.fileName, attachmentId: att.id };
    } catch (err) {
      if (err instanceof ServiceUnavailableException || err instanceof BadRequestException) throw err;
      return { text: null, fileName: att.fileName, attachmentId: att.id };
    }
  }
```

- [ ] **Step 4: 跑测试确认通过 + 存量回归**

Run: `pnpm --filter api test -- tender-text` — Expected: PASS（新用例 + 若有存量用例全绿）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/local-ai/tender-text.service.ts apps/api/src/local-ai/tender-text.service.spec.ts
git commit -m "feat(qualification-clause): TenderTextService 增 PMI 主键取文入口（发布前 BidProject 未建场景）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: qualification-match-core 抽取（既有比对服务行为不变）

**Files:**
- Create: `apps/api/src/ai/qualification-match-core.ts`
- Modify: `apps/api/src/ai/supplier-qualification-match.service.ts`（analyze 内提示词构建/解析改调 core，其余不动）
- Test: `apps/api/src/ai/qualification-match-core.spec.ts`

**Interfaces:**
- Produces（Task 6 消费）:

```ts
export interface QualificationMatchSupplierFace {
  name: string;
  businessScope: string;
  registeredCapital: string | null;
  enterpriseType: string | null;
  industry: string | null;
  region: string | null;
  qualifications: Array<{ name: string; type: string | null; validFrom: Date | null; validTo: Date | null; status: string }>;
  performances: Array<{ projectName: string; recordType: string | null; contractAmount: string | null; signDate: Date | null; clientName: string | null }>;
}
export interface QualificationMatchLlmItem {
  status: '符合' | '不符合' | '待核实';
  type: 'qualification' | 'scope' | 'performance' | 'capital' | 'none';
  refs: string[];
  note: string;
}
export function buildQualificationMatchPrompts(projectLabel: string, requirements: string[], supplier: QualificationMatchSupplierFace): { system: string; user: string };
export function parseQualificationMatchItems(ai: { items?: Array<{ index?: number; status?: string; evidenceType?: string; refs?: unknown; note?: string }> } | null | undefined, requirements: string[]): QualificationMatchLlmItem[];
// parse 在数量不齐/序号越界时 throw Error（调用方自行决定回退或降级）
```

- [ ] **Step 1: 写失败测试**

`qualification-match-core.spec.ts`：

```ts
import { buildQualificationMatchPrompts, parseQualificationMatchItems, type QualificationMatchSupplierFace } from './qualification-match-core';

const face: QualificationMatchSupplierFace = {
  name: '某公司', businessScope: '水务工程施工', registeredCapital: '5000万元',
  enterpriseType: '有限责任公司', industry: '土木工程建筑业', region: '四川',
  qualifications: [{ name: '安全生产许可证', type: '许可证', validFrom: null, validTo: new Date('2030-01-01'), status: '有效' }],
  performances: [{ projectName: '某水库除险加固', recordType: 'performance', contractAmount: '1000', signDate: new Date('2025-01-01'), clientName: '某水利局' }],
};

describe('qualification-match-core', () => {
  it('提示词含逐条清单与资质/业绩编号，且不含 evaluate/评价 字样', () => {
    const { system, user } = buildQualificationMatchPrompts('某项目（邀请招标）', ['具有水利水电工程施工总承包二级及以上资质', '近三年具备同类业绩'], face);
    expect(system).toContain('采购资格审查');
    expect(user).toContain('1. 具有水利水电工程施工总承包二级及以上资质');
    expect(user).toContain('Q1 安全生产许可证');
    expect(user).toContain('P1 某水库除险加固');
    expect(user).not.toContain('评价');
  });

  it('数量齐、序号在界 → 按序回填', () => {
    const items = parseQualificationMatchItems(
      { items: [{ index: 1, status: '符合', evidenceType: 'qualification', refs: ['安全生产许可证'], note: '持有对应资质' }, { index: 2, status: '待核实', evidenceType: 'none', refs: [], note: '' }] },
      ['条件一', '条件二'],
    );
    expect(items.map((i) => i.status)).toEqual(['符合', '待核实']);
    expect(items[0].refs).toEqual(['安全生产许可证']);
  });

  it('非法枚举回退安全值；数量不齐 throw', () => {
    const items = parseQualificationMatchItems({ items: [{ index: 1, status: '也许吧', evidenceType: 'x', refs: 'nope', note: null }] }, ['条件一']);
    expect(items[0].status).toBe('待核实');
    expect(items[0].type).toBe('none');
    expect(items[0].refs).toEqual([]);
    expect(() => parseQualificationMatchItems({ items: [{ index: 1, status: '符合' }] }, ['条件一', '条件二'])).toThrow();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- qualification-match-core` — Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 core**

把 `supplier-qualification-match.service.ts` 的 `analyze` 中「userPrompt 拼装段（L168-186 原文）+ LLM 响应解析段（L192-209 原文）」**原样搬入** `qualification-match-core.ts` 的两个导出函数（提示词文本逐字保留——`${projectLabel}` 即原 `${bp.name}（${bp.procurementMethod}）`；`now` 作为参数注入 `buildQualificationMatchPrompts` 第四可选参 `now: Date = new Date()` 供过期标记）。解析段保持原语义：数量不齐或序号越界 `throw new Error(...)`，非法枚举回退 `'待核实'`/`'none'`，refs 过滤非字符串并截 2 个，note 截 60 字。

- [ ] **Step 4: 重构既有服务**

`supplier-qualification-match.service.ts` 的 `analyze`：删去被搬走的拼装/解析内联代码，改为：

```ts
const { system, user } = buildQualificationMatchPrompts(`${bp.name}（${bp.procurementMethod}）`, requirements, supplier);
const ai = await this.llm.chatJson<...>(system, user, 0);
const parsedItems = parseQualificationMatchItems(ai, requirements); // 外层 try/catch 保留：失败走关键词回退
```

supplier select **原样保留**（含 evaluations 列——select 多列无害，提示词不消费即不外送）；`splitRequirements`/`evidenceText`/`buildVerdict`/`buildRisks` 留在原服务。

- [ ] **Step 5: 跑新测试 + 既有服务回归**

Run: `pnpm --filter api test -- qualification-match` — Expected: PASS（core 新用例 + 既有 `supplier-qualification-match` 相关 spec 全绿；若有提示词逐字断言的存量用例失败，以「提示词逐字不变」为准修正 core）。

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/ai/qualification-match-core.ts apps/api/src/ai/qualification-match-core.spec.ts apps/api/src/ai/supplier-qualification-match.service.ts
git commit -m "refactor(qualification-clause): 抽取资格比对提示词/解析共享核心（既有端点行为不变）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: A 端提取服务与端点（@PmiPending）

**Files:**
- Create: `apps/api/src/project-management/prompts/qualification-clauses.prompt.ts`
- Create: `apps/api/src/project-management/qualification-clause-extract.service.ts`
- Modify: `apps/api/src/project-management/project-management.controller.ts`（新端点 + import）
- Modify: `apps/api/src/project-management/pmi-ownership.guard.ts`（READ_ONLY_POST_SUFFIXES 加后缀）
- Modify: `apps/api/src/project-management/project-management.module.ts`（providers 注册；若 TenderTextService/LlmService 由全局 LocalAiModule 提供，只注册新服务即可）
- Test: `apps/api/src/project-management/qualification-clause-extract.service.spec.ts`
- Modify: `apps/api/src/logging/action-labels.ts`（补新端点中文名，照既有条目格式）

**Interfaces:**
- Consumes: Task 2 `getTenderTextByPmiItem`；`LlmService.chatJson(system, user, 0)`；`LlmService.getModel()`；`local-ai/llm-output-validator` 不强制（本服务自行解析+校验）。
- Produces（Task 7 前端消费，HTTP 形态；服务方法签名）:

```ts
export interface QualificationClauseExtractResult {
  status: 'ok' | 'no_source' | 'not_found';
  sourceAttachmentId?: string;
  sourceFileName?: string;
  clauses?: Array<{ content: string; sourceExcerpt?: string; sourcePage?: number | null; verified: boolean }>;
  provenance?: { model: string | null; promptVersion: string; extractedAt: string };
}
// 端点：POST /api/project-management/:id/qualification-clauses/extract  body { sourceAttachmentId?: string }
// 提取失败（LLM/解析异常）正常抛 5xx/4xx——PmiPending 任务失败路径，前端显示原因+重试。
```

- [ ] **Step 1: 写提示词文件**

`prompts/qualification-clauses.prompt.ts`（版本号 = kind-sha256 前 8 位，照 `ai-bid-analysis/prompts/tender-requirements.prompt.ts:114-123` 先例）：

```ts
import { createHash } from 'node:crypto';

/** 资格条件条款提取提示词（2026-12-11 资格条款流 spec §5.2）：
 *  只做定位与逐字抄录——禁止概括/改写/补造/合并（借 tender-requirements.prompt 的逐字约束先例）。 */
export const QUALIFICATION_CLAUSES_PROMPT = `你是采购文件审查员，只做「资格条件」的定位与逐字抄录，严格按指定 json 结构输出，不添加任何解释。

任务：
1. 在采购文件中定位「投标人（供应商）资格要求 / 资格条件 / 资格资质要求」章节（常见于第一章投标邀请或「投标人须知」前部；不含评分标准、技术要求、商务要求、交付要求）。
2. 将该章节中每一条独立的资格要求逐字抄录为一条条款（content）：只允许断句拆分，禁止概括、改写、补造、合并、翻译；保留原有数字、单位、标点。
3. 每条同时输出 sourceExcerpt（该条所在的连续原文片段，可含其上级标题行，总长不超过 300 字）与 sourcePage（所在页码，从 1 起；无法确定输出 null）。
4. 若全文确无资格条件章节，输出 {"none": true}——不要用空 items 伪装。
约束：条数不超过 100；单条 content 不超过 2000 字；不得输出文中不存在的文字。

采购文件全文：
{{TENDER_TEXT}}

输出 json：
{"items":[{"content":"…","sourceExcerpt":"…","sourcePage":3}]}
或 {"none": true}`;

export const QUALIFICATION_CLAUSE_PROMPT_VERSION = `qual-clause-${createHash('sha256').update(QUALIFICATION_CLAUSES_PROMPT).digest('hex').slice(0, 8)}`;
```

- [ ] **Step 2: 写失败测试**

`qualification-clause-extract.service.spec.ts`（手写 fake TenderTextService/LlmService）：

```ts
import { BadRequestException } from '@nestjs/common';
import { QualificationClauseExtractService } from './qualification-clause-extract.service';
import { QUALIFICATION_CLAUSE_PROMPT_VERSION } from './prompts/qualification-clauses.prompt';

function mkSvc(textResult: any, llmReply: any) {
  const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue(textResult) };
  const llm: any = { chatJson: jest.fn().mockResolvedValue(llmReply), getModel: jest.fn().mockReturnValue('test-model') };
  return { svc: new QualificationClauseExtractService(tenderText, llm), tenderText, llm };
}

const TEXT = '第一章 投标邀请\n一、投标人资格要求\n1、具有独立法人资格。\n2、具有水利水电工程施工总承包二级及以上资质，并在有效期内。\n二、评分办法…';

describe('QualificationClauseExtractService', () => {
  it('无 03 文件 → status no_source', async () => {
    const { svc } = mkSvc({ text: null, fileName: null, attachmentId: null }, null);
    expect(await svc.extract('pmi1')).toEqual({ status: 'no_source' });
  });

  it('AI 返回 none → status not_found（禁止空 items 伪装）', async () => {
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { none: true });
    expect(await svc.extract('pmi1', 'a1')).toEqual({ status: 'not_found' });
  });

  it('空 items 同样按 not_found 处理', async () => {
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { items: [] });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.status).toBe('not_found');
  });

  it('正常提取：逐字条目 verified=true（归一子串核对），provenance 带模型与提示词版本', async () => {
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, {
      items: [
        { content: '具有独立法人资格。', sourceExcerpt: '一、投标人资格要求 1、具有独立法人资格。', sourcePage: 1 },
        { content: '具有水利水电工程施工总承包二级及以上资质，并在有效期内。', sourceExcerpt: '2、具有水利水电工程施工总承包二级及以上资质…', sourcePage: 1 },
        { content: '这条是模型编造的，不在原文。', sourceExcerpt: 'x', sourcePage: 9 },
      ],
    });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.status).toBe('ok');
    expect(r.sourceAttachmentId).toBe('a1');
    expect(r.clauses).toHaveLength(3);
    expect(r.clauses![0].verified).toBe(true);
    expect(r.clauses![2].verified).toBe(false); // 原文核对不过 → 标黄警示（不丢弃不拦）
    expect(r.provenance).toMatchObject({ model: 'test-model', promptVersion: QUALIFICATION_CLAUSE_PROMPT_VERSION });
  });

  it('归一化容忍空白与全半角标点差异', async () => {
    const text2 = '1、具有水利水电工程施工总承包二级及以上资质，并在有效期内。  ';
    const { svc } = mkSvc({ text: text2, fileName: 't.docx', attachmentId: 'a1' }, {
      items: [{ content: '具有水利水电工程施工总承包二级及以上资质，并在有效期内。', sourceExcerpt: '…', sourcePage: 1 }],
    });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.clauses![0].verified).toBe(true);
  });

  it('条数超 100 截断；空 content 过滤', async () => {
    const items = Array.from({ length: 105 }, (_, i) => ({ content: `条件${i}原文。`, sourceExcerpt: 'x', sourcePage: 1 }));
    items[3].content = '   ';
    const { svc } = mkSvc({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }, { items });
    const r = await svc.extract('pmi1', 'a1');
    expect(r.clauses!.length).toBeLessThanOrEqual(100);
    expect(r.clauses!.every((c) => c.content.trim().length > 0)).toBe(true);
  });

  it('超 token 窗 → 分块路径：逐块调用并按归一化内容去重合并', async () => {
    const big = 'x'.repeat(80_000); // 80k 字 ×0.68 ≈ 54k token，单发超预算（阈值约 1,027,456? 否——用 60 万字触发）
    const huge = '第一章 投标邀请\n' + Array.from({ length: 900_000 }, () => '资').join('') + '\n1、具有独立法人资格。';
    const chatJson = jest.fn().mockResolvedValue({ items: [{ content: '具有独立法人资格。', sourceExcerpt: '…', sourcePage: 1 }] });
    const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue({ text: huge, fileName: 't.pdf', attachmentId: 'a1' }) };
    const llm: any = { chatJson, getModel: () => 'm' };
    const svc = new QualificationClauseExtractService(tenderText, llm);
    const r = await svc.extract('pmi1', 'a1');
    expect(r.status).toBe('ok');
    expect(chatJson.mock.calls.length).toBeGreaterThan(1);
    expect(r.clauses).toHaveLength(1); // 各块重复提取同一条 → 去重
  });

  it('LLM 抛错 → 异常上抛（PmiPending 失败路径）', async () => {
    const tenderText: any = { getTenderTextByPmiItem: jest.fn().mockResolvedValue({ text: TEXT, fileName: 't.docx', attachmentId: 'a1' }) };
    const llm: any = { chatJson: jest.fn().mockRejectedValue(new Error('boom')), getModel: () => 'm' };
    await expect(new QualificationClauseExtractService(tenderText, llm).extract('pmi1', 'a1')).rejects.toThrow('boom');
  });

  it('显式指针传给 TenderTextService；文件在但文本为空 → not_found', async () => {
    const { svc, tenderText } = mkSvc({ text: '', fileName: 't.docx', attachmentId: 'a1' }, null);
    await expect(svc.extract('pmi1', 'a1')).resolves.toMatchObject({ status: 'not_found' });
    expect(tenderText.getTenderTextByPmiItem).toHaveBeenCalledWith('pmi1', 'a1');
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm --filter api test -- qualification-clause-extract` — Expected: FAIL（服务不存在）。

- [ ] **Step 4: 实现服务**

```ts
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { TenderTextService } from '../local-ai/tender-text.service';
import { LlmService } from '../local-ai/llm.service';
import { assertInputWithinBudget, estimateInputTokens } from '../ai-bid-analysis/utils/token-budget';
import { QUALIFICATION_CLAUSES_PROMPT, QUALIFICATION_CLAUSE_PROMPT_VERSION } from './prompts/qualification-clauses.prompt';

export interface QualificationClauseExtractResult {
  status: 'ok' | 'no_source' | 'not_found';
  sourceAttachmentId?: string;
  sourceFileName?: string;
  clauses?: Array<{ content: string; sourceExcerpt?: string; sourcePage?: number | null; verified: boolean }>;
  provenance?: { model: string | null; promptVersion: string; extractedAt: string };
}

const MAX_CLAUSES = 100;
/** 分块几何（超 token 窗回退）：块长 48k 字、重叠 500 字（对齐 tender-chunks 的块长先例） */
const CHUNK_CHARS = 48_000;
const CHUNK_OVERLAP = 500;

/** 原文核对归一化：压空白 + 全角标点归一 + 小写（容忍排版差异的子串匹配） */
export function normalizeForSourceMatch(s: string): string {
  return s.replace(/\s+/g, '')
    .replace(/，/g, ',').replace(/。/g, '.').replace(/；/g, ';').replace(/：/g, ':')
    .replace(/（/g, '(').replace(/）/g, ')').replace(/【/g, '[').replace(/】/g, ']')
    .toLowerCase();
}

type LlmClause = { content?: unknown; sourceExcerpt?: unknown; sourcePage?: unknown };

@Injectable()
export class QualificationClauseExtractService {
  constructor(
    private readonly tenderText: TenderTextService,
    private readonly llm: LlmService,
  ) {}

  async extract(pmiId: string, sourceAttachmentId?: string): Promise<QualificationClauseExtractResult> {
    const src = await this.tenderText.getTenderTextByPmiItem(pmiId, sourceAttachmentId);
    if (!src?.text || !src.text.trim()) {
      return src?.attachmentId ? { status: 'not_found' } : { status: 'no_source' };
    }
    const text = src.text;
    let raw: LlmClause[];
    if (estimateInputTokens(text) <= 1_048_576 - 16_384 - 4_096) {
      assertInputWithinBudget(estimateInputTokens(text));
      raw = await this.callLlm(text);
    } else {
      raw = [];
      const seen = new Set<string>();
      for (let off = 0; off < text.length; off += CHUNK_CHARS - CHUNK_OVERLAP) {
        const chunk = text.slice(off, off + CHUNK_CHARS);
        assertInputWithinBudget(estimateInputTokens(chunk));
        for (const it of await this.callLlm(chunk)) {
          const key = normalizeForSourceMatch(String(it.content ?? ''));
          if (key && !seen.has(key)) { seen.add(key); raw.push(it); }
        }
        if (off + CHUNK_CHARS >= text.length) break;
      }
    }

    const norm = normalizeForSourceMatch(text);
    const items = raw
      .map((it) => ({
        content: String(it.content ?? '').trim(),
        sourceExcerpt: it.sourceExcerpt != null ? String(it.sourceExcerpt).slice(0, 500) : undefined,
        sourcePage: Number.isFinite(Number(it.sourcePage)) && Number(it.sourcePage) >= 1 ? Number(it.sourcePage) : null,
      }))
      .filter((it) => it.content.length > 0)
      .slice(0, MAX_CLAUSES);
    if (items.length === 0) return { status: 'not_found' };

    return {
      status: 'ok',
      sourceAttachmentId: src.attachmentId ?? undefined,
      sourceFileName: src.fileName ?? undefined,
      clauses: items.map((it) => ({ ...it, verified: norm.includes(normalizeForSourceMatch(it.content)) })),
      provenance: {
        model: this.llm.getModel(),
        promptVersion: QUALIFICATION_CLAUSE_PROMPT_VERSION,
        extractedAt: new Date().toISOString(),
      },
    };
  }

  private async callLlm(text: string): Promise<LlmClause[]> {
    const ai = await this.llm.chatJson<{ items?: LlmClause[]; none?: boolean }>(
      '你是采购文件审查员，只做「资格条件」的定位与逐字抄录，严格按指定 json 结构输出，不添加任何解释。',
      QUALIFICATION_CLAUSES_PROMPT.replace('{{TENDER_TEXT}}', text),
      0,
    );
    if (!ai || typeof ai !== 'object') return [];
    if ((ai as { none?: boolean }).none === true) return [];
    return Array.isArray(ai.items) ? ai.items : [];
  }
}
```

（注意：`estimateInputTokens(text) <= 窗-输出-余量` 与 `assertInputWithinBudget` 双保险按上面写法即单次判断即可——直接 `try { assertInputWithinBudget(...) } catch { 走分块 }` 更简，实施时二选一，以测试「分块路径」用例通过为准。）

- [ ] **Step 5: 端点 + 守卫白名单 + 模块注册 + action-labels**

`project-management.controller.ts`（import `Throttle` from `@nestjs/throttler`、新 service、DTO）：

```ts
class ExtractQualificationClausesDto {
  @IsString() @IsOptional()
  sourceAttachmentId?: string;
}
```
（放独立文件 `dto/extract-qualification-clauses.dto.ts` 更合仓库习惯——照相邻 DTO 文件位置。）

```ts
  /** AI 提取资格条件条款（2026-12-11 资格条款流）：公告向导预览步右侧面板消费；
   *  只读分析（不落库），@PmiPending 慢接口契约。 */
  @PmiPending('extract-qualification-clauses')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post(':id/qualification-clauses/extract')
  @ApiOperation({ summary: 'AI 提取资格条件条款（公告向导预览步）' })
  extractQualificationClauses(@Param('id') id: string, @Body() body: ExtractQualificationClausesDto) {
    return this.qualificationClauseExtractService.extract(id, body?.sourceAttachmentId);
  }
```

`pmi-ownership.guard.ts` 的 `READ_ONLY_POST_SUFFIXES` 数组追加 `'/qualification-clauses/extract'`，并在其上方注释行补一句：` qualification-clauses/extract 同性质：读 03 附件 + AI 提取，无任何写库（2026-12-11 资格条款流）`。

`project-management.module.ts` providers 加 `QualificationClauseExtractService`（TenderTextService/LlmService 来自全局 LocalAiModule，无需重复注册——若 tsc 报缺 provider 再按模块内其他 AI 服务的接法对齐）。

`logging/action-labels.ts`：照既有条目格式补 `POST /api/project-management/:id/qualification-clauses/extract` → 动作名「AI 提取资格条件条款」（先读该文件确认键格式再改）。

- [ ] **Step 6: 跑测试 + tsc**

Run: `pnpm --filter api test -- qualification-clause-extract && npx tsc --noEmit -p apps/api/tsconfig.json`（在仓库根）— Expected: PASS。

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/project-management/prompts/qualification-clauses.prompt.ts apps/api/src/project-management/qualification-clause-extract.service.ts apps/api/src/project-management/qualification-clause-extract.service.spec.ts apps/api/src/project-management/project-management.controller.ts apps/api/src/project-management/pmi-ownership.guard.ts apps/api/src/project-management/project-management.module.ts apps/api/src/logging/action-labels.ts apps/api/src/project-management/dto/extract-qualification-clauses.dto.ts
git commit -m "feat(qualification-clause): PMI 资格条件 AI 提取端点（@PmiPending 慢接口+原文核对+分块回退）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: 公告创建落库（条款集不可变）

**Files:**
- Create: `apps/api/src/announcement/qualification-clauses.util.ts`
- Test: `apps/api/src/announcement/qualification-clauses.util.spec.ts`
- Modify: `apps/api/src/announcement/dto/create-announcement.dto.ts`（两个可选字段 + 嵌套 DTO）
- Modify: `apps/api/src/announcement/announcement.service.ts`（create 钩子）

**Interfaces:**
- Consumes: Task 1 prisma 模型。
- Produces（Task 7 前端载荷契约 / Task 6 无依赖）:

```ts
// qualification-clauses.util.ts
export interface QualificationClauseInput { content: string; origin: 'ai' | 'manual'; isEdited?: boolean; aiOriginalContent?: string; sourceExcerpt?: string; sourcePage?: number }
export interface NormalizedQualificationClauseSet {
  clauses: Array<{ id: string; content: string; origin: 'ai' | 'manual'; isEdited: boolean; aiOriginalContent?: string; sourceExcerpt?: string; sourcePage?: number }>;
  provenance?: Record<string, unknown>;
  confirmedById: string | null;
  confirmedAt: Date;
}
export function normalizeQualificationClausesForCreate(
  type: string,
  list: QualificationClauseInput[] | undefined,
  provenance: Record<string, unknown> | undefined,
  authorId: string | null | undefined,
): NormalizedQualificationClauseSet | null;
// list 空/缺 → null；非 BID_NOTICE 携带 → 400 QUALIFICATION_CLAUSES_NOT_APPLICABLE；
// >100 条 → 400 QUALIFICATION_CLAUSES_TOO_MANY；空条 → 400 QUALIFICATION_CLAUSE_EMPTY；
// 单条 >2000 字 → 400 QUALIFICATION_CLAUSE_TOO_LONG（错误 message 均为中文，带序号）。
```

- [ ] **Step 1: 写失败测试**

`qualification-clauses.util.spec.ts` 覆盖：null 入参（undefined/[] → null）；非 BID_NOTICE 400 `QUALIFICATION_CLAUSES_NOT_APPLICABLE`；101 条 400 `QUALIFICATION_CLAUSES_TOO_MANY`；第 2 条空白 400 `QUALIFICATION_CLAUSE_EMPTY`（message 含「第 2 条」）；2001 字 400 `QUALIFICATION_CLAUSE_TOO_LONG`；正常路径：trim、`q1..qn` 按序分配、origin 归一（非法值按 `ai`）、isEdited 布尔化、可选字段缺省省略、confirmedById/confirmedAt 落值。每条用例写全断言（照 util 单测惯例，`await expect(...).rejects.toMatchObject({ status: 400, response: { code } })`——BadRequestException 形状以仓库其他 util spec 为准，实施时先看一个先例再定断言形态）。

- [ ] **Step 2: 跑测试确认失败** — `pnpm --filter api test -- announcement/qualification-clauses` FAIL。

- [ ] **Step 3: 实现 util**（按上面接口注释的语义实现，错误用 `BadRequestException({ error: 中文, code })`）。

- [ ] **Step 4: DTO 扩展**

`create-announcement.dto.ts` 追加（嵌套校验需 `@Type`，照仓库其他嵌套 DTO 用法）：

```ts
export class QualificationClauseInputDto {
  @IsString() @IsNotEmpty() content: string;
  @IsIn(['ai', 'manual']) origin: string;
  @IsBoolean() @IsOptional() isEdited?: boolean;
  @IsString() @IsOptional() aiOriginalContent?: string;
  @IsString() @IsOptional() sourceExcerpt?: string;
  @IsInt() @IsOptional() sourcePage?: number;
}
```

`CreateAnnouncementDto` 追加：

```ts
  /** 资格条件条款确认稿（2026-12-11 资格条款流）：仅 BID_NOTICE；发布落库后不可变 */
  @IsArray() @ValidateNested({ each: true }) @Type(() => QualificationClauseInputDto) @IsOptional()
  qualificationClauses?: QualificationClauseInputDto[];

  @IsObject() @IsOptional()
  qualificationClauseProvenance?: Record<string, any>;
```

- [ ] **Step 5: service 挂钩**

`announcement.service.ts` `create()`：方法开头（所有副作用闸之前）加：

```ts
    // 资格条款确认稿（2026-12-11 资格条款流）：先校验后落库——类型不符/超限在建行前拒绝
    const clauseSet = normalizeQualificationClausesForCreate(
      dto.type, dto.qualificationClauses as QualificationClauseInput[] | undefined,
      dto.qualificationClauseProvenance, authorId,
    );
```

在 `result` 取得之后（locked-tx 与直建两路径汇合处之后、公示期回填段之前）加：

```ts
    if (clauseSet) {
      await this.prisma.announcementQualificationClause.create({
        data: {
          announcementId: result.id,
          clauses: clauseSet.clauses as any,
          provenance: (clauseSet.provenance ?? undefined) as any,
          confirmedById: clauseSet.confirmedById,
          confirmedAt: clauseSet.confirmedAt,
        },
      });
    }
```

（`authorId` 变量名以 create 方法内现有签名为准——先读方法头确认；控制器把 `req.user.sub` 传入的形参名可能叫 authorId/operator，对齐即可。）

- [ ] **Step 6: 跑测试 + 存量回归** — `pnpm --filter api test -- announcement` PASS（含既有 announcement 域全量 spec）。

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/announcement/qualification-clauses.util.ts apps/api/src/announcement/qualification-clauses.util.spec.ts apps/api/src/announcement/dto/create-announcement.dto.ts apps/api/src/announcement/announcement.service.ts
git commit -m "feat(qualification-clause): 公告创建携带资格条款确认稿（白名单校验+落库不可变）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: B 端服务与端点（GET/check/confirm-intent 硬闸）

**Files:**
- Create: `apps/api/src/supplier-portal/qualification-clause.service.ts`
- Create: `apps/api/src/supplier-portal/dto/confirm-intent.dto.ts`
- Modify: `apps/api/src/supplier-portal/supplier-portal.service.ts`（`resolveOwnAnnouncement`/`assertProjectVisibleToSupplier` 改 public；`confirmBidIntent` 加 clauseAcks 参数与硬闸/留痕；构造注入新服务）
- Modify: `apps/api/src/supplier-portal/supplier-portal.controller.ts`（GET/check 两端点 + confirm-intent 收 body）
- Modify: `apps/api/src/supplier-portal/supplier-portal.module.ts`（providers 加新服务）
- Test: `apps/api/src/supplier-portal/qualification-clause.service.spec.ts`（含读源码绊线：供应商视角取数面不含 evaluations）

**Interfaces:**
- Consumes: Task 1 模型；Task 3 `buildQualificationMatchPrompts`/`parseQualificationMatchItems`；既有 `SupplierPortalService.resolveOwnAnnouncement`（改 public）、`assertProjectVisibleToSupplier`（改 public）。
- Produces（Task 8 前端消费，HTTP 形态）:

```ts
// GET /api/supplier-portal/bid-projects/:id/qualification-clauses
{ announcementId: string | null; clauses: Array<{ id: string; content: string; orderIndex: number }> }
// POST /api/supplier-portal/bid-projects/:id/qualification-clauses/check  → 200 恒
{ degraded: false; results: Array<{ clauseId: string; status: '符合' | '不符合' | '待核实'; note: string }> }
| { degraded: true; reason: string }
// POST /api/supplier-portal/bid-projects/:id/confirm-intent  body 追加
{ clauseAcks?: Array<{ clauseId: string; checked: boolean; aiStatus?: string }> }
// 有条款集且首次确认时缺/不全/未勾/越界 → 400 CLAUSE_ACK_REQUIRED / CLAUSE_ACK_INCOMPLETE / CLAUSE_ACK_MISMATCH
```

- [ ] **Step 1: 写失败测试**

`qualification-clause.service.spec.ts`（手写 fake prisma/llm/portal，照 `supplier-portal` 既有 spec 的构造风格）：

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SupplierQualificationClauseService } from './qualification-clause.service';

function mkSvc(prisma: any, llm: any, portal: any = {}) {
  return new SupplierQualificationClauseService(prisma, llm, portal);
}

const CLAUSE_SET = { announcementId: 'ann1', clauses: [{ id: 'q1', content: '具有独立法人资格。', orderIndex: 0 }, { id: 'q2', content: '具有二级资质。', orderIndex: 1 }] };

describe('SupplierQualificationClauseService', () => {
  it('resolveClausesForSupplier：项目不存在 404；无公告/无条款行 → null', async () => {
    const prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: 'bp1', companyId: null, projectCode: 'P1', projectManagementItemId: 'pmi1', isExtractionOnly: false }) },
    };
    const svc = mkSvc(prisma, {});
    await expect(svc.resolveClausesForSupplier('s1', 'bpX')).rejects.toMatchObject({ status: 404 });
    const portal: any = { assertProjectVisibleToSupplier: jest.fn(), resolveOwnAnnouncement: jest.fn().mockResolvedValue({ id: 'ann1' }) };
    prisma.announcementQualificationClause = { findUnique: jest.fn().mockResolvedValue(null) };
    await expect(mkSvc(prisma, {}, portal).resolveClausesForSupplier('s1', 'bp1')).resolves.toBeNull();
  });

  it('resolveClauses：clauses Json 按序摊平（q1..qn → orderIndex）', async () => {
    const prisma = {
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp1', projectCode: 'P1', projectManagementItemId: 'pmi1' }) },
      announcementQualificationClause: { findUnique: jest.fn().mockResolvedValue({ announcementId: 'ann1', clauses: [{ id: 'q1', content: '甲' }, { id: 'q2', content: '乙' }] }) },
    };
    const portal: any = { resolveOwnAnnouncement: jest.fn().mockResolvedValue({ id: 'ann1' }) };
    await expect(mkSvc(prisma, {}, portal).resolveClauses('bp1')).resolves.toEqual({
      announcementId: 'ann1',
      clauses: [{ id: 'q1', content: '甲', orderIndex: 0 }, { id: 'q2', content: '乙', orderIndex: 1 }],
    });
  });

  it('checkClauses：正常路径逐条回填 status/note；LLM 异常 → degraded', async () => {
    const prisma = {
      supplier: { findUnique: jest.fn().mockResolvedValue({ name: '甲公司', businessScope: '施工', registeredCapital: null, enterpriseType: null, industry: null, region: null, qualifications: [], performances: [] }) },
      bidProject: { findUnique: jest.fn().mockResolvedValue({ id: 'bp1', companyId: null, projectCode: 'P', projectManagementItemId: null, isExtractionOnly: false, name: '项目甲', procurementMethod: '公开招标' }) },
      announcementQualificationClause: { findUnique: jest.fn().mockResolvedValue({ announcementId: 'ann1', clauses: [{ id: 'q1', content: '条件一' }] }) },
    };
    const portal: any = { assertProjectVisibleToSupplier: jest.fn(), resolveOwnAnnouncement: jest.fn().mockResolvedValue({ id: 'ann1' }) };
    const llm: any = { chatJson: jest.fn().mockResolvedValue({ items: [{ index: 1, status: '不符合', evidenceType: 'none', refs: [], note: '库内无对应资质' }] }) };
    const ok = await mkSvc(prisma, llm, portal).checkClauses('s1', 'bp1');
    expect(ok).toEqual({ degraded: false, results: [{ clauseId: 'q1', status: '不符合', note: '库内无对应资质' }] });

    const llmBad: any = { chatJson: jest.fn().mockRejectedValue(new Error('down')) };
    const bad = await mkSvc(prisma, llmBad, portal).checkClauses('s1', 'bp1');
    expect(bad.degraded).toBe(true);
    expect((bad as any).reason).toContain('核对');
  });

  it('读源码绊线：供应商视角取数面不含 evaluations（内部评价不透给供应商本人）', () => {
    const src = readFileSync(join(__dirname, 'qualification-clause.service.ts'), 'utf8');
    expect(src).not.toContain('evaluations');
    expect(src).toContain('buildQualificationMatchPrompts');
  });
});
```

再为 confirm-intent 硬闸写用例（放同文件或独立 `qualification-clause-acks.spec.ts`，直接测新服务的 ack 校验纯函数——把校验实现为 service 上的静态/导出函数 `validateClauseAcks(clauseSet, clauseAcks)` 便于单测）：

```ts
describe('validateClauseAcks（confirm-intent 硬闸）', () => {
  it('缺 → CLAUSE_ACK_REQUIRED；漏一条 → CLAUSE_ACK_INCOMPLETE；含未勾 → CLAUSE_ACK_INCOMPLETE；越界 id → CLAUSE_ACK_MISMATCH；全勾 → 返回快照', () => {
    const set = { announcementId: 'ann1', clauses: [{ id: 'q1', content: '甲' }, { id: 'q2', content: '乙' }] };
    expect(() => validateClauseAcks(set, undefined)).toThrowExpect400('CLAUSE_ACK_REQUIRED');
    expect(() => validateClauseAcks(set, [{ clauseId: 'q1', checked: true }])).toThrowExpect400('CLAUSE_ACK_INCOMPLETE');
    expect(() => validateClauseAcks(set, [{ clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: false }])).toThrowExpect400('CLAUSE_ACK_INCOMPLETE');
    expect(() => validateClauseAcks(set, [{ clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: true }, { clauseId: 'q9', checked: true }])).toThrowExpect400('CLAUSE_ACK_MISMATCH');
    const snap = validateClauseAcks(set, [{ clauseId: 'q1', checked: true, aiStatus: '不符合' }, { clauseId: 'q2', checked: true }]);
    expect(snap).toHaveLength(2);
    expect(snap[0]).toMatchObject({ clauseId: 'q1', content: '甲', aiStatus: '不符合' });
    expect(snap[0].checkedAt).toBeTruthy();
  });
});
```

（`toThrowExpect400` 写成本地 helper：`try { fn(); fail() } catch (e) { expect(e.status).toBe(400); expect(e.response.code).toBe(code) }`——以仓库 BadRequestException 断言先例为准。）

- [ ] **Step 2: 跑测试确认失败** — `pnpm --filter api test -- qualification-clause` FAIL。

- [ ] **Step 3: 实现服务**

```ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { LlmService } from '../local-ai/llm.service';
import { SupplierPortalService } from './supplier-portal.service';
import { buildQualificationMatchPrompts, parseQualificationMatchItems, type QualificationMatchSupplierFace } from '../ai/qualification-match-core';

export interface ResolvedQualificationClauses {
  announcementId: string;
  clauses: Array<{ id: string; content: string; orderIndex: number }>;
}
export interface ClauseAckInput { clauseId: string; checked: boolean; aiStatus?: string }

/** 供应商端资格条款（2026-12-11 资格条款流）：条款集读取 + AI 检验 + 勾选校验。
 *  数据面=供应商本人视角：基本信息+资质+业绩，不含内部评价（evaluations）。 */
@Injectable()
export class SupplierQualificationClauseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly llm: LlmService,
    private readonly portal: SupplierPortalService,
  ) {}

  /** 可见性闸 + 公告条款集解析（无 → null） */
  async resolveClausesForSupplier(supplierId: string, projectId: string): Promise<ResolvedQualificationClauses | null> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, companyId: true, projectCode: true, projectManagementItemId: true, isExtractionOnly: true },
    });
    if (!project || project.isExtractionOnly) throw new NotFoundException({ error: '项目不存在', code: 'NOT_FOUND' });
    await this.portal.assertProjectVisibleToSupplier(project, supplierId);
    return this.resolveClausesByProject(project);
  }

  /** 供 confirm-intent 内部复用（不重复可见性闸——确认端点已闸） */
  async resolveClauses(projectId: string): Promise<ResolvedQualificationClauses | null> {
    const project = await this.prisma.bidProject.findUnique({
      where: { id: projectId },
      select: { id: true, projectCode: true, projectManagementItemId: true },
    });
    if (!project) return null;
    return this.resolveClausesByProject(project);
  }

  private async resolveClausesByProject(project: { id: string; projectCode: string; projectManagementItemId: string | null }): Promise<ResolvedQualificationClauses | null> {
    const announcement = await this.portal.resolveOwnAnnouncement(project as any, { id: true });
    if (!announcement) return null;
    const row = await this.prisma.announcementQualificationClause.findUnique({ where: { announcementId: announcement.id } });
    const raw = Array.isArray(row?.clauses) ? (row!.clauses as Array<{ id?: string; content?: string }>) : [];
    const clauses = raw.filter((c) => typeof c?.id === 'string' && typeof c?.content === 'string' && c.content.trim())
      .map((c, i) => ({ id: c.id!, content: c.content!, orderIndex: i }));
    return clauses.length > 0 ? { announcementId: announcement.id, clauses } : null;
  }

  /** AI 检验（同步，几秒级）：失败/超时降级 degraded:true——红标缺失不阻断拟参与（裁定 4） */
  async checkClauses(supplierId: string, projectId: string): Promise<
    | { degraded: false; results: Array<{ clauseId: string; status: '符合' | '不符合' | '待核实'; note: string }> }
    | { degraded: true; reason: string }
  > {
    const clauseSet = await this.resolveClausesForSupplier(supplierId, projectId);
    if (!clauseSet) return { degraded: true, reason: '本公告未携带资格条件条款，无需检验' };
    const project = await this.prisma.bidProject.findUnique({ where: { id: projectId }, select: { name: true, procurementMethod: true } });
    const supplier = await this.prisma.supplier.findUnique({
      where: { id: supplierId },
      select: {
        name: true, businessScope: true, registeredCapital: true, enterpriseType: true,
        industry: true, region: true,
        qualifications: { select: { name: true, type: true, validFrom: true, validTo: true, status: true } },
        performances: { orderBy: { createdAt: 'desc' }, take: 8, select: { projectName: true, recordType: true, contractAmount: true, signDate: true, clientName: true } },
      },
    });
    if (!supplier) return { degraded: true, reason: '供应商资料读取失败，请刷新重试' };
    const requirements = clauseSet.clauses.map((c) => c.content);
    try {
      const { system, user } = buildQualificationMatchPrompts(`${project?.name ?? ''}（${project?.procurementMethod ?? ''}）`, requirements, supplier as QualificationMatchSupplierFace);
      const ai = await this.llm.chatJson(system, user, 0);
      const items = parseQualificationMatchItems(ai, requirements);
      return {
        degraded: false,
        results: clauseSet.clauses.map((c, i) => ({ clauseId: c.id, status: items[i].status, note: items[i].note ?? '' })),
      };
    } catch {
      return { degraded: true, reason: 'AI 检验暂不可用，请自行逐条核对' };
    }
  }
}

/** confirm-intent 硬闸（裁定 5）：有条款集时逐条全覆盖且全勾选；返回留痕快照。
 *  与服务同文件导出，供 confirmBidIntent 调用与单测直测。 */
export function validateClauseAcks(
  clauseSet: ResolvedQualificationClauses,
  clauseAcks: ClauseAckInput[] | undefined,
): Array<{ clauseId: string; content: string; aiStatus?: string; checkedAt: string }> {
  if (!clauseAcks || clauseAcks.length === 0) {
    throw new BadRequestException({ error: '请先逐条确认资格条件条款，再确认参与意向', code: 'CLAUSE_ACK_REQUIRED' });
  }
  const byId = new Map(clauseAcks.map((a) => [a.clauseId, a]));
  for (const c of clauseSet.clauses) {
    const ack = byId.get(c.id);
    if (!ack || ack.checked !== true) {
      throw new BadRequestException({ error: '资格条件条款须全部勾选确认后才能确认参与', code: 'CLAUSE_ACK_INCOMPLETE' });
    }
  }
  const known = new Set(clauseSet.clauses.map((c) => c.id));
  if (clauseAcks.some((a) => !known.has(a.clauseId))) {
    throw new BadRequestException({ error: '勾选记录与公告条款不一致，请刷新后重试', code: 'CLAUSE_ACK_MISMATCH' });
  }
  const now = new Date().toISOString();
  return clauseSet.clauses.map((c) => ({ clauseId: c.id, content: c.content, aiStatus: byId.get(c.id)!.aiStatus, checkedAt: now }));
}
```

（`BadRequestException` 在文件顶部 `import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common'`。）

- [ ] **Step 4: confirm-intent 扩展**

`supplier-portal.service.ts`：
1. 构造函数追加注入 `private readonly qualificationClauseService: SupplierQualificationClauseService`（module providers 已注册，无环——新服务反向依赖本服务，Nest 同模块内 service 互注需用 `forwardRef` 吗？不需要：Nest 允许同模块类互相注入只要不同时在构造期循环调用——`SupplierPortalService` 构造期不调用新服务即可。若启动报循环依赖，改 `@Inject(forwardRef(() => SupplierQualificationClauseService))`。）
2. `resolveOwnAnnouncement`/`assertProjectVisibleToSupplier` 的 `private` 改 `async`（去掉 private 关键字），各补一行注释「2026-12-11 资格条款流转 public：qualification-clause.service 复用」。
3. `confirmBidIntent` 签名改 `(supplierId: string, projectId: string, ip?: string | null, clauseAcks?: ClauseAckInput[])`；在**既有全部闸（黑名单/阶段/截标）通过之后、upsert 之前**插入：

```ts
    // 资格条款硬闸（2026-12-11 裁定 5）：有条款集时须逐条全覆盖且全勾——
    // 业务闸（阶段/截标/黑名单）优先报错，勾选闸紧贴落库前
    const clauseSet = await this.qualificationClauseService.resolveClauses(projectId);
    const intentExists = await this.prisma.supplierBidIntent.findUnique({
      where: { projectId_supplierId: { projectId, supplierId } },
      select: { id: true },
    });
    let ackSnapshot: Array<{ clauseId: string; content: string; aiStatus?: string; checkedAt: string }> | null = null;
    if (clauseSet && !intentExists) {
      ackSnapshot = validateClauseAcks(clauseSet, clauseAcks);
    }
```

（幂等口径：意向已存在的重复确认**不要求** acks——旧客户端/存量已确认供应商不受影响；带了且合法则照落快照。）upsert 之后：

```ts
    if (clauseSet && (ackSnapshot || (clauseAcks && clauseAcks.length > 0))) {
      const snap = ackSnapshot ?? validateClauseAcks(clauseSet, clauseAcks!);
      await this.prisma.supplierIntentClauseAck.create({
        data: { supplierId, announcementId: clauseSet.announcementId, acks: snap as any, confirmedIp: ip ?? null },
      });
    }
```

（注意：原 upsert 用 `findUnique` 判存在的这段可复用上面 `intentExists`，避免重复查询——实施时以最小 diff 为准。）

- [ ] **Step 5: 控制器端点**

`supplier-portal.controller.ts`：

```ts
  // 资格条件条款（2026-12-11 资格条款流）：拟参与第二阶段逐条确认的数据面
  @Get('bid-projects/:id/qualification-clauses')
  @ApiOperation({ summary: '拟参与·资格条件条款（公告确认稿）' })
  async getQualificationClauses(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user?.sub);
    const set = await this.portalQualificationService.resolveClausesForSupplier(supplierId, id);
    return { announcementId: set?.announcementId ?? null, clauses: set?.clauses ?? [] };
  }

  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('bid-projects/:id/qualification-clauses/check')
  @ApiOperation({ summary: '拟参与·资格条件条款 AI 检验（失败降级）' })
  async checkQualificationClauses(@Request() req: any, @Param('id') id: string) {
    const supplierId = await this.getSupplierId(req.user?.sub);
    return this.portalQualificationService.checkClauses(supplierId, id);
  }
```

`confirm-intent` 端点改收 body：

```ts
  @Post('bid-projects/:id/confirm-intent')
  @ApiOperation({ summary: '确认参与意向（公告有资格条款时须带逐条勾选）' })
  async confirmBidIntent(@Request() req: any, @Param('id') id: string, @Body() body: ConfirmIntentDto) {
    const supplierId = await this.getSupplierId(req.user.sub);
    return this.portalService.confirmBidIntent(supplierId, id, getClientIp(req), body?.clauseAcks);
  }
```

`dto/confirm-intent.dto.ts`：

```ts
export class ClauseAckDto {
  @IsString() @IsNotEmpty() clauseId: string;
  @IsBoolean() checked: boolean;
  @IsString() @IsOptional() aiStatus?: string;
}
export class ConfirmIntentDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => ClauseAckDto) @IsOptional()
  clauseAcks?: ClauseAckDto[];
}
```

`supplier-portal.module.ts` providers 加 `SupplierQualificationClauseService`（imports 无需加——LlmService 全局）。`logging/action-labels.ts` 补 `POST …/qualification-clauses/check`（「资格条款 AI 检验」）一条（GET 低频可不加；照文件既有粒度对齐）。

- [ ] **Step 6: 跑测试 + tsc + supplier-portal 域回归** — `pnpm --filter api test -- qualification-clause supplier-portal` PASS；`npx tsc --noEmit` 干净。

- [ ] **Step 7: Commit**

```bash
git add apps/api/src/supplier-portal/qualification-clause.service.ts apps/api/src/supplier-portal/qualification-clause.service.spec.ts apps/api/src/supplier-portal/dto/confirm-intent.dto.ts apps/api/src/supplier-portal/supplier-portal.service.ts apps/api/src/supplier-portal/supplier-portal.controller.ts apps/api/src/supplier-portal/supplier-portal.module.ts apps/api/src/logging/action-labels.ts
git commit -m "feat(qualification-clause): 供应商端条款读取/AI 检验（降级）与 confirm-intent 勾选硬闸+留痕

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: :3005 向导前端（面板 + 发布闸 + 载荷）

**Files:**
- Modify: `apps/web/src/lib/api/project-management.ts`（extractQualificationClauses 封装）
- Modify: `apps/web/src/lib/api/announcement.ts`（createAnnouncement 类型扩展）
- Create: `apps/web/src/components/projects/qualification-clause-panel.tsx`
- Create: `apps/web/src/lib/qualification-clause-gate.ts`
- Modify: `apps/web/src/components/projects/announcement-publish-wizard.tsx`（状态/面板渲染/页脚禁用/载荷）
- Test: `apps/web/src/lib/qualification-clause-gate.test.ts`、`apps/web/src/lib/qualification-clause-wiring.test.ts`

**Interfaces:**
- Consumes: Task 4 端点（PmiPending 202 语义——用 `parseJsonWithPending`+`resolvePending`，照 `lib/api/project-management.ts:234` 既有写法）、Task 5 载荷字段。
- Produces: `QualificationClausePanel` 组件 + `QualificationClauseDraft` 类型 + 纯函数 `publishBlockedByClauses`/`buildQualificationClausesPayload`。

- [ ] **Step 1: 写纯函数闸的失败测试**

`qualification-clause-gate.test.ts`（node:test，先看 `apps/web` 现有 `src/lib/*.test.ts` 的运行方式——`cd apps/web && npx tsx --test src/lib/qualification-clause-gate.test.ts` 或照 package.json test 脚本）：

```ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { publishBlockedByClauses, buildQualificationClausesPayload } from './qualification-clause-gate';

const draft = (rows: any[], provenance: any = { model: 'm' }) => ({ sourceAttachmentId: 'a1', sourceFileName: 't.docx', rows, provenance });

test('非采购公告类目：永不拦截', () => {
  assert.equal(publishBlockedByClauses('change_notice', draft([{ content: 'x', origin: 'ai', isEdited: false }]), false), false);
  assert.equal(publishBlockedByClauses(null, draft([{ content: 'x', origin: 'ai', isEdited: false }]), false), false);
});

test('无草稿/空条款：不拦截（三种异常情形放行——裁定 1）', () => {
  assert.equal(publishBlockedByClauses('procurement_document', null, false), false);
  assert.equal(publishBlockedByClauses('procurement_document', draft([]), false), false);
});

test('有条款未确认：拦截；确认后放行', () => {
  const d = draft([{ content: 'x', origin: 'ai', isEdited: false }]);
  assert.equal(publishBlockedByClauses('procurement_document', d, false), true);
  assert.equal(publishBlockedByClauses('procurement_document', d, true), false);
});

test('载荷：仅采购公告且有行时生成；空 provenance 省略；可选字段缺省省略', () => {
  assert.equal(buildQualificationClausesPayload('change_notice', draft([{ content: 'x', origin: 'ai', isEdited: false }])), undefined);
  assert.equal(buildQualificationClausesPayload('procurement_document', null), undefined);
  assert.equal(buildQualificationClausesPayload('procurement_document', draft([])), undefined);
  const p = buildQualificationClausesPayload('procurement_document', draft([
    { content: '条件一', origin: 'ai', isEdited: true, aiOriginalContent: '原一', sourceExcerpt: '一、资格…', sourcePage: 2 },
    { content: '条件二', origin: 'manual', isEdited: false },
  ]));
  assert.deepEqual(p, {
    qualificationClauses: [
      { content: '条件一', origin: 'ai', isEdited: true, aiOriginalContent: '原一', sourceExcerpt: '一、资格…', sourcePage: 2 },
      { content: '条件二', origin: 'manual', isEdited: false },
    ],
    qualificationClauseProvenance: { model: 'm' },
  });
  const p2 = buildQualificationClausesPayload('procurement_document', draft([{ content: 'x', origin: 'ai', isEdited: false }], null));
  assert.equal('qualificationClauseProvenance' in (p2 as object), false);
});
```

- [ ] **Step 2: 跑测试确认失败** — FAIL（模块不存在）。

- [ ] **Step 3: 实现纯函数**

`src/lib/qualification-clause-gate.ts`：

```ts
export interface QualificationClauseRow {
  content: string;
  origin: 'ai' | 'manual';
  isEdited: boolean;
  aiOriginalContent?: string;
  sourceExcerpt?: string;
  sourcePage?: number | null;
}

export interface QualificationClauseDraft {
  sourceAttachmentId: string | null;
  sourceFileName: string | null;
  rows: QualificationClauseRow[];
  provenance: Record<string, unknown> | null;
}

/** 发布闸（裁定 1）：仅「已提取出条款」的采购公告生效——无草稿/空条款/not_found/no_source/失败均放行 */
export function publishBlockedByClauses(
  category: string | null | undefined,
  draft: QualificationClauseDraft | null,
  confirmed: boolean,
): boolean {
  if (category !== 'procurement_document') return false;
  if (!draft || draft.rows.length === 0) return false;
  return !confirmed;
}

/** 发布载荷（裁定 2）：仅首发采购公告携带确认稿 */
export function buildQualificationClausesPayload(
  category: string | null | undefined,
  draft: QualificationClauseDraft | null,
): { qualificationClauses: Array<Record<string, unknown>>; qualificationClauseProvenance?: Record<string, unknown> } | undefined {
  if (category !== 'procurement_document' || !draft || draft.rows.length === 0) return undefined;
  return {
    qualificationClauses: draft.rows.map((r) => ({
      content: r.content,
      origin: r.origin,
      isEdited: r.isEdited,
      ...(r.aiOriginalContent ? { aiOriginalContent: r.aiOriginalContent } : {}),
      ...(r.sourceExcerpt ? { sourceExcerpt: r.sourceExcerpt } : {}),
      ...(r.sourcePage != null ? { sourcePage: r.sourcePage } : {}),
    })),
    ...(draft.provenance ? { qualificationClauseProvenance: draft.provenance } : {}),
  };
}
```

- [ ] **Step 4: 跑测试确认通过**。

- [ ] **Step 5: API 封装**

`src/lib/api/project-management.ts` 追加（import `parseJsonWithPending, resolvePending` 已在文件头）：

```ts
export interface QualificationClauseExtractResult {
  status: 'ok' | 'no_source' | 'not_found';
  sourceAttachmentId?: string;
  sourceFileName?: string;
  clauses?: Array<{ content: string; sourceExcerpt?: string; sourcePage?: number | null; verified: boolean }>;
  provenance?: { model: string | null; promptVersion: string; extractedAt: string };
}

/** AI 提取资格条件条款（2026-12-11 资格条款流）：公告向导 Step3 右栏面板消费；
 *  慢接口——后端 @PmiPending 202，这里自动长轮询。 */
export async function extractQualificationClauses(
  projectId: string,
  sourceAttachmentId?: string,
  opts?: { signal?: AbortSignal },
): Promise<QualificationClauseExtractResult> {
  const response = await apiFetch(`${API_BASE}/project-management/${projectId}/qualification-clauses/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(sourceAttachmentId ? { sourceAttachmentId } : {}),
    signal: opts?.signal,
  });
  const result = await parseJsonWithPending<QualificationClauseExtractResult>(response, { signal: opts?.signal });
  return resolvePending(result, { signal: opts?.signal });
}
```

`src/lib/api/announcement.ts` `createAnnouncement` 参数类型追加：

```ts
  qualificationClauses?: Array<{ content: string; origin: 'ai' | 'manual'; isEdited?: boolean; aiOriginalContent?: string; sourceExcerpt?: string; sourcePage?: number }>;
  qualificationClauseProvenance?: Record<string, unknown>;
```

- [ ] **Step 6: 面板组件**

`src/components/projects/qualification-clause-panel.tsx`（cgzxui 类名照向导内既有 `.neu-*`/卡片写法；按钮用 `neu-btn-soft`/`neu-btn-primary`，颜色不写工具类）：

```tsx
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, FileSearch, Loader2, Plus, RotateCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { extractQualificationClauses } from "@/lib/api/project-management";
import { userFacingMessage } from "@/lib/user-facing"; // 以门户实际路径为准（grep userFacingMessage 既有 import）
import type { QualificationClauseDraft, QualificationClauseRow } from "@/lib/qualification-clause-gate";

type Phase = "idle" | "extracting" | "ok" | "no_source" | "not_found" | "failed";

export function QualificationClausePanel({
  projectId,
  sourceAttachmentId,
  draft,
  setDraft,
  confirmed,
  setConfirmed,
}: {
  projectId: string;
  /** 03 步正式盖章版指针；null=未标记（面板显示说明条、不提取） */
  sourceAttachmentId: string | null;
  draft: QualificationClauseDraft | null;
  setDraft: (d: QualificationClauseDraft | null) => void;
  confirmed: boolean;
  setConfirmed: (v: boolean) => void;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [failReason, setFailReason] = useState("");
  const [reconfirmArmed, setReconfirmArmed] = useState(false);
  const runToken = useRef(0);

  const run = useCallback(async () => {
    const token = ++runToken.current;
    setReconfirmArmed(false);
    setConfirmed(false);
    if (!sourceAttachmentId) { setPhase("no_source"); setDraft(null); return; }
    setPhase("extracting");
    try {
      const r = await extractQualificationClauses(projectId, sourceAttachmentId);
      if (runToken.current !== token) return;
      if (r.status === "ok" && r.clauses && r.clauses.length > 0) {
        setDraft({
          sourceAttachmentId: r.sourceAttachmentId ?? sourceAttachmentId,
          sourceFileName: r.sourceFileName ?? null,
          rows: r.clauses.map<QualificationClauseRow>((c) => ({
            content: c.content, origin: "ai", isEdited: false,
            ...(c.sourceExcerpt ? { sourceExcerpt: c.sourceExcerpt } : {}),
            ...(c.sourcePage != null ? { sourcePage: c.sourcePage } : {}),
            verified: c.verified,
          })),
          provenance: r.provenance ?? null,
        });
        setPhase("ok");
      } else if (r.status === "ok") {
        setDraft(null); setPhase("not_found");
      } else {
        setDraft(null); setPhase(r.status);
      }
    } catch (e) {
      if (runToken.current !== token) return;
      setDraft(null);
      setFailReason(userFacingMessage(e, "资格条件提取失败，请重试"));
      setPhase("failed");
    }
  }, [projectId, sourceAttachmentId, setDraft, setConfirmed]);

  // 进入面板自动触发（裁定 6）；已有草稿不重跑（Step 间导航保留草稿）
  useEffect(() => { if (phase === "idle") void run(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [phase]);

  // 03 指针被他人重新标记 → 草稿过期提示（勾选确认作废）
  const stale = phase === "ok" && draft !== null && draft.sourceAttachmentId !== sourceAttachmentId;

  function updateRow(i: number, content: string) {
    if (!draft) return;
    const rows = draft.rows.map((r, j) => j === i
      ? { ...r, content, isEdited: true, aiOriginalContent: r.aiOriginalContent ?? r.content }
      : r);
    setDraft({ ...draft, rows });
  }
  function removeRow(i: number) {
    if (!draft) return;
    setDraft({ ...draft, rows: draft.rows.filter((_, j) => j !== i) });
  }
  function addRow() {
    if (!draft) return;
    setDraft({ ...draft, rows: [...draft.rows, { content: "", origin: "manual", isEdited: false }] });
  }

  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2 text-sm font-medium text-[color:var(--ink)]">
        <FileSearch size={15} /> 资格条件条款
      </div>

      {phase === "no_source" && (
        <p className="text-xs text-[color:var(--ink-soft)]">03 步未标记正式盖章版采购文件，本公告不携带资格条件条款。</p>
      )}
      {phase === "not_found" && (
        <p className="text-xs text-[color:var(--ink-soft)]">未在采购文件中识别到资格条件部分。</p>
      )}
      {phase === "extracting" && (
        <p className="flex items-center gap-2 text-xs text-[color:var(--ink-soft)]"><Loader2 size={13} className="animate-spin" /> 正在从采购文件提取资格条件…</p>
      )}
      {phase === "failed" && (
        <div className="space-y-2">
          <p className="text-xs" style={{ color: "var(--danger)" }}>{failReason}</p>
          <button type="button" className="neu-btn-soft !h-[30px]" onClick={() => void run()}><RotateCw size={13} /> 重新提取</button>
        </div>
      )}
      {stale && (
        <p className="text-xs" style={{ color: "var(--warning)" }}>采购文件已变化，请重新提取后核对。</p>
      )}

      {phase === "ok" && draft && (
        <div className="space-y-2">
          {draft.rows.length === 0 ? (
            <p className="text-xs text-[color:var(--ink-soft)]">未保留任何资格条件条款，本公告不携带条款。</p>
          ) : (
            <>
              <p className="text-xs text-[color:var(--ink-soft)]">以下条款提取自正式盖章版采购文件（{draft.sourceFileName ?? ""}），请逐条核对，可编辑。</p>
              {draft.rows.map((r, i) => (
                <div key={i} className="space-y-1 rounded-xl border border-[color:var(--line)] p-2">
                  <div className="flex items-start gap-2">
                    <textarea
                      className="neu-input min-h-[44px] flex-1 text-xs"
                      value={r.content}
                      onChange={(e) => updateRow(i, e.target.value)}
                      aria-label={`资格条件条款 ${i + 1}`}
                    />
                    <button type="button" className="neu-btn-soft !h-[30px]" onClick={() => removeRow(i)} aria-label={`删除条款 ${i + 1}`}><Trash2 size={13} /></button>
                  </div>
                  {r.verified === false && (
                    <p className="flex items-center gap-1 text-xs" style={{ color: "var(--warning)" }}><AlertTriangle size={12} /> 未在原文核对到此条，请人工核对</p>
                  )}
                </div>
              ))}
            </>
          )}
          <div className="flex items-center gap-2">
            <button type="button" className="neu-btn-soft !h-[30px]" onClick={addRow}><Plus size={13} /> 新增条款</button>
            <button
              type="button"
              className="neu-btn-soft !h-[30px]"
              onClick={() => {
                if (!reconfirmArmed) { setReconfirmArmed(true); setTimeout(() => setReconfirmArmed(false), 3000); return; }
                void run();
              }}
            >
              <RotateCw size={13} /> {reconfirmArmed ? "确认重新提取？将覆盖已编辑内容" : "重新提取"}
            </button>
          </div>
          {draft.rows.length > 0 && (
            <label className="flex items-start gap-2 text-xs text-[color:var(--ink)]">
              <input type="checkbox" checked={confirmed} disabled={stale} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" />
              已逐条核对资格条件条款，确认与采购文件一致
            </label>
          )}
        </div>
      )}
    </section>
  );
}
```

（样式变量名 `--ink/--ink-soft/--line/--danger/--warning` 以 `apps/web/src/app/globals.css` 实际令牌为准——实施时 grep 同文件其他卡片的写法对齐；若该门户无 `userFacingMessage` 工具，按 CLAUDE.md 报错出口约定用 `e instanceof ApiError ? e.message : 兜底`，import 取 `@water-erp/client` 的 `ApiError`。）

- [ ] **Step 7: 向导接线**

`announcement-publish-wizard.tsx`：
1. import 面板与纯函数：
```tsx
import { QualificationClausePanel } from "./qualification-clause-panel";
import { publishBlockedByClauses, buildQualificationClausesPayload, type QualificationClauseDraft } from "@/lib/qualification-clause-gate";
```
2. 状态（放 `tenderPreviewOpen` 附近）：
```tsx
  // 资格条件条款草稿（2026-12-11 资格条款流）：提取结果保存在向导 state——Step 间导航不丢；
  // 向导重开/重新提取/03 指针变化时重置
  const [clauseDraft, setClauseDraft] = useState<QualificationClauseDraft | null>(null);
  const [clauseConfirmed, setClauseConfirmed] = useState(false);
```
3. Step3 右栏「发布配置摘要」卡与「引用采购文件预览」折叠块之间插入（仅采购公告类目）：
```tsx
  {category === "procurement_document" && (
    <QualificationClausePanel
      projectId={project?.id ?? ""}
      sourceAttachmentId={officialTender?.id ?? null}
      draft={clauseDraft}
      setDraft={setClauseDraft}
      confirmed={clauseConfirmed}
      setConfirmed={setClauseConfirmed}
    />
  )}
```
4. 页脚 Step3 发布按钮 disabled 追加闸：
```tsx
  disabled={busy || publishBlockedByClauses(category, clauseDraft, clauseConfirmed)}
```
5. `handlePublish` 的 `createAnnouncement({...})` 载荷展开追加（放 `metadata: meta,` 之后）：
```tsx
        ...(buildQualificationClausesPayload(category, clauseDraft) ?? {}),
```
6. `toast` 或软闸不需要新增——按钮 disabled 即闸（文案已在面板勾选框上）。

- [ ] **Step 8: 写接线绊线测试**

`src/lib/qualification-clause-wiring.test.ts`（node:test + 本门户 `__tests__/helpers/strip-comments`——路径以 web 门户实际为准，glob `src/lib/**/helpers/strip-comments.ts` 找到后 import；断言用 `readFileSync` 读向导源码去注释后）：

```ts
test("向导接线：面板仅采购公告渲染、发布按钮过闸、载荷带条款", () => {
  const src = stripComments(readFileSync(join(webRoot, "src/components/projects/announcement-publish-wizard.tsx"), "utf8"));
  assert.ok(src.includes("<QualificationClausePanel"));
  assert.ok(src.includes('category === "procurement_document" && ('));
  assert.ok(src.includes("publishBlockedByClauses(category, clauseDraft, clauseConfirmed)"));
  assert.ok(src.includes("buildQualificationClausesPayload(category, clauseDraft)"));
});
```

- [ ] **Step 9: 跑全部测试 + tsc + 文案闸** — `cd apps/web && npx tsc --noEmit && node --test src/lib/qualification-clause-*.test.ts`（以门户 test 脚本为准）；`bash scripts/copy-lint.sh`。

- [ ] **Step 10: Commit**

```bash
git add apps/web/src/lib/api/project-management.ts apps/web/src/lib/api/announcement.ts apps/web/src/components/projects/qualification-clause-panel.tsx apps/web/src/lib/qualification-clause-gate.ts apps/web/src/lib/qualification-clause-gate.test.ts apps/web/src/lib/qualification-clause-wiring.test.ts apps/web/src/components/projects/announcement-publish-wizard.tsx
git commit -m "feat(qualification-clause): 公告向导预览步资格条款面板——AI 提取/可编辑/确认后才能发布

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: :3004 拟参与两阶段确认

**Files:**
- Modify: `apps/supplier-portal-next/src/lib/api/bid.ts`（三个方法）
- Create: `apps/supplier-portal-next/src/lib/bid-intent-clauses.ts`（纯函数）
- Modify: `apps/supplier-portal-next/src/components/bid-intent-dialog.tsx`（两阶段）
- Modify: `apps/supplier-portal-next/src/styles/pages/bids.css`（条款列表样式）
- Test: `apps/supplier-portal-next/src/lib/__tests__/bid-intent-clauses.test.ts`、`apps/supplier-portal-next/src/lib/__tests__/bid-intent-clause-flow.test.ts`

**Interfaces:**
- Consumes: Task 6 三端点。
- Produces: `bidApi.getQualificationClauses/checkQualificationClauses`、`confirmIntent(projectId, clauseAcks?)`；纯函数 `allClausesChecked`/`clauseFlagClass`/`buildClauseAcks`。

- [ ] **Step 1: 写失败测试**

`bid-intent-clauses.test.ts`：

```ts
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { allClausesChecked, buildClauseAcks, clauseFlagClass } from '../bid-intent-clauses';

test('allClausesChecked：条数大于 0 且全勾才 true', () => {
  assert.equal(allClausesChecked(2, new Set(['q1'])), false);
  assert.equal(allClausesChecked(2, new Set(['q1', 'q2'])), true);
  assert.equal(allClausesChecked(0, new Set()), false); // 无条款不该走到这（外层直发），防御 false
});

test('clauseFlagClass：仅不符合标红（裁定 7）', () => {
  assert.equal(clauseFlagClass('不符合'), 'is-failed');
  assert.equal(clauseFlagClass('待核实'), '');
  assert.equal(clauseFlagClass('符合'), '');
  assert.equal(clauseFlagClass(undefined), '');
});

test('buildClauseAcks：全勾快照带 aiStatus（有则带）', () => {
  const clauses = [{ id: 'q1' }, { id: 'q2' }];
  const acks = buildClauseAcks(clauses as any, { q1: '不符合' });
  assert.deepEqual(acks, [{ clauseId: 'q1', checked: true, aiStatus: '不符合' }, { clauseId: 'q2', checked: true }]);
});
```

- [ ] **Step 2: 跑测试确认失败** — FAIL。

- [ ] **Step 3: 实现纯函数 + API**

`src/lib/bid-intent-clauses.ts`：

```ts
export function allClausesChecked(count: number, checkedIds: ReadonlySet<string>): boolean {
  return count > 0 && checkedIds.size >= count;
}

export function clauseFlagClass(status: string | undefined): string {
  return status === '不符合' ? 'is-failed' : '';
}

export function buildClauseAcks(
  clauses: Array<{ id: string }>,
  aiStatusById: Record<string, string>,
): Array<{ clauseId: string; checked: true; aiStatus?: string }> {
  return clauses.map((c) => ({ clauseId: c.id, checked: true as const, ...(aiStatusById[c.id] ? { aiStatus: aiStatusById[c.id] } : {}) }));
}
```

`src/lib/api/bid.ts` 追加类型与方法（`confirmIntent` 改签名，旧调用不传第二参行为不变）：

```ts
export interface QualificationClauseItem { id: string; content: string; orderIndex: number }
export interface QualificationClauseCheckResult {
  degraded: boolean;
  reason?: string;
  results?: Array<{ clauseId: string; status: '符合' | '不符合' | '待核实'; note?: string }>;
}
```

```ts
  /** 资格条件条款（2026-12-11 资格条款流）：公告确认稿；clauses 空=无条款（拟参与维持单阶段） */
  getQualificationClauses: (projectId: string) =>
    api.get<{ announcementId: string | null; clauses: QualificationClauseItem[] }>(`/supplier-portal/bid-projects/${projectId}/qualification-clauses`),
  /** 条款 AI 检验：失败降级 degraded=true（无红标，仍须逐条勾选——裁定 4） */
  checkQualificationClauses: (projectId: string) =>
    api.post<QualificationClauseCheckResult>(`/supplier-portal/bid-projects/${projectId}/qualification-clauses/check`, {}),
  /** 确认参与意向：公告有资格条款时须带逐条勾选（后端硬闸 CLAUSE_ACK_*） */
  confirmIntent: (projectId: string, clauseAcks?: Array<{ clauseId: string; checked: boolean; aiStatus?: string }>) =>
    api.post<BidIntentState & { confirmed: true; confirmedAt: string }>(`/supplier-portal/bid-projects/${projectId}/confirm-intent`, clauseAcks ? { clauseAcks } : {}),
```

- [ ] **Step 4: 跑测试确认通过**。

- [ ] **Step 5: 弹窗两阶段改造**

`bid-intent-dialog.tsx` 的 `BidIntentDialog` 重构为两阶段（stage `"warn" | "clause"`；`SpDialog` 的 title/icon/footer 随 stage 切换；**原三段警示文案与 stage1 按钮逐字保留**）：

```tsx
"use client";

import { useEffect, useState } from "react";
import { FileCheck2, ShieldCheck, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { SpDialog, SpButton } from "./ui";
import { bidApi, type BidIntentState, type QualificationClauseCheckResult, type QualificationClauseItem } from "@/lib/api/bid";
import { allClausesChecked, buildClauseAcks, clauseFlagClass } from "@/lib/bid-intent-clauses";

/** 确认参与意向弹窗（列表/详情共用）：两阶段（2026-12-11 资格条款流）——
 *  阶段一原三段警示不动；点「确认参与」后公告有资格条款则进入阶段二逐条勾选
 *  （AI 检验仅「不符合」标红=警示可继续勾选，裁定 3/7），全部勾选才可完成确认。 */
export function BidIntentDialog({ open, projectId, projectName, onClose, onConfirmed }: {
  open: boolean; projectId: string; projectName?: string | null;
  onClose: () => void;
  onConfirmed: (state: BidIntentState & { confirmedAt: string }) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<"warn" | "clause">("warn");
  const [clauses, setClauses] = useState<QualificationClauseItem[]>([]);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [check, setCheck] = useState<QualificationClauseCheckResult | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (open) { setStage("warn"); setClauses([]); setCheckedIds(new Set()); setCheck(null); }
  }, [open]);

  async function runCheck() {
    setChecking(true);
    try { setCheck(await bidApi.checkQualificationClauses(projectId)); }
    catch { setCheck({ degraded: true }); }
    finally { setChecking(false); }
  }

  async function finalConfirm(acks?: Array<{ clauseId: string; checked: boolean; aiStatus?: string }>) {
    const r = await bidApi.confirmIntent(projectId, acks);
    toast.success("已确认参与意向");
    onConfirmed(r);
    onClose();
  }

  async function doConfirm() {
    setBusy(true);
    try {
      const set = await bidApi.getQualificationClauses(projectId);
      if (!set.clauses || set.clauses.length === 0) {
        await finalConfirm(); // 无条款：维持原单阶段行为（存量公告/邀请制不受影响）
      } else {
        setClauses(set.clauses);
        setStage("clause");
        void runCheck();
      }
    } catch { /* API 层已全局错误 toast */ } finally { setBusy(false); }
  }

  async function doClauseConfirm() {
    setBusy(true);
    try {
      const aiStatusById: Record<string, string> = {};
      if (check && !check.degraded) for (const r of check.results ?? []) aiStatusById[r.clauseId] = r.status;
      await finalConfirm(buildClauseAcks(clauses, aiStatusById));
    } catch { /* API 层已提示（含 CLAUSE_ACK_* 中文说明） */ } finally { setBusy(false); }
  }

  const resultById = check && !check.degraded
    ? new Map((check.results ?? []).map((r) => [r.clauseId, r]))
    : null;

  return (
    <SpDialog
      open={open}
      onClose={onClose}
      title={stage === "warn" ? "确认参与意向" : "资格条件确认"}
      subtitle={projectName ?? undefined}
      icon={stage === "warn" ? FileCheck2 : ShieldCheck}
      width={520}
      footer={
        stage === "warn" ? (
          <>
            <SpButton variant="soft" onClick={onClose}>取消</SpButton>
            <SpButton variant="primary" loading={busy} onClick={doConfirm}>确认参与</SpButton>
          </>
        ) : (
          <>
            <SpButton variant="soft" onClick={() => setStage("warn")}>返回</SpButton>
            <SpButton
              variant="primary"
              loading={busy}
              disabled={!allClausesChecked(clauses.length, checkedIds)}
              onClick={doClauseConfirm}
            >确认参与</SpButton>
          </>
        )
      }
    >
      {stage === "warn" ? (
        <>
          <p className="sp-intent-warn">若多次确认投标意向却未参与，则可能会被移入黑名单。</p>
          <p className="sp-intent-warn">请确认本单位的营业范围是否与该项目匹配，若涉嫌非正常参与或投递标书，将可能被移入黑名单。</p>
          <p className="sp-intent-note">确认后 24 小时内可取消参与意向，逾期不可取消；确认参与意向后方可投递标书。</p>
        </>
      ) : (
        <div className="sp-clause-wrap">
          <p className="sp-clause-hint">
            请根据贵单位真实情况逐条勾选确认；若存在不满足的条件，可到
            <a href="/profile" target="_blank" rel="noopener noreferrer" className="sp-clause-link">资料信息</a>
            中补充材料，否则可能存在资格审查不通过的情况。
          </p>
          {checking && <p className="sp-clause-ai">正在进行 AI 检验…</p>}
          {!checking && check?.degraded && (
            <p className="sp-clause-ai">
              AI 检验暂不可用，请自行逐条核对。
              <button type="button" className="sp-clause-recheck" onClick={() => void runCheck()}>重新检验</button>
            </p>
          )}
          <ul className="sp-clause-list">
            {clauses.map((c) => {
              const r = resultById?.get(c.id);
              return (
                <li key={c.id} className={`sp-clause-item ${clauseFlagClass(r?.status)}`}>
                  <label className="sp-clause-label">
                    <input
                      type="checkbox"
                      checked={checkedIds.has(c.id)}
                      onChange={(e) => {
                        const next = new Set(checkedIds);
                        if (e.target.checked) next.add(c.id); else next.delete(c.id);
                        setCheckedIds(next);
                      }}
                    />
                    <span className="sp-clause-text">{c.content}</span>
                  </label>
                  {r?.status === "不符合" && <p className="sp-clause-flag">AI 检验：不符合{r.note ? `——${r.note}` : ""}</p>}
                  {r?.status === "待核实" && <p className="sp-clause-pending">资料不足以判定，请自行核对或到资料信息补充材料</p>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </SpDialog>
  );
}
```

（`BidIntentCancelDialog` 原样保留；`bids/page.tsx`、`bids/[id]/page.tsx` 两处挂载零改动——组件签名未变。）

- [ ] **Step 6: 样式**

`src/styles/pages/bids.css` 追加（色值对齐该文件既有 `sp-intent-warn` 用到的红与品牌蓝变量——实施时看文件头部变量定义后取实际值）：

```css
/* 资格条件确认阶段（2026-12-11 资格条款流） */
.sp-clause-wrap { display: flex; flex-direction: column; gap: 10px; }
.sp-clause-hint { font-size: 13px; line-height: 1.6; color: var(--sp-ink, #1f2d3d); }
.sp-clause-link { color: var(--sp-brand, #1d4ed8); text-decoration: underline; margin: 0 2px; }
.sp-clause-ai { font-size: 12px; color: var(--sp-ink-soft, #64748b); display: flex; align-items: center; gap: 8px; }
.sp-clause-recheck { border: none; background: none; color: var(--sp-brand, #1d4ed8); cursor: pointer; font-size: 12px; padding: 0; text-decoration: underline; }
.sp-clause-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; max-height: 320px; overflow-y: auto; }
.sp-clause-item { border: 1px solid rgba(15, 23, 42, 0.1); border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.sp-clause-item.is-failed { border-color: rgba(220, 38, 38, 0.45); background: rgba(220, 38, 38, 0.05); }
.sp-clause-label { display: flex; gap: 8px; align-items: flex-start; cursor: pointer; }
.sp-clause-text { font-size: 13px; line-height: 1.6; }
.sp-clause-flag { font-size: 12px; color: #dc2626; margin: 0; }
.sp-clause-pending { font-size: 12px; color: var(--sp-ink-soft, #64748b); margin: 0; }
```

- [ ] **Step 7: 写流转绊线测试**

`src/lib/__tests__/bid-intent-clause-flow.test.ts`（node:test + `helpers/strip-comments`）：

```ts
test("两阶段流转接线", () => {
  const src = stripComments(readFileSync(join(portalRoot, "src/components/bid-intent-dialog.tsx"), "utf8"));
  // 阶段一三段警示原样保留
  for (const frag of ["若多次确认投标意向却未参与，则可能会被移入黑名单。", "营业范围", "确认后 24 小时内可取消参与意向"]) {
    assert.ok(src.includes(frag));
  }
  // 确认前先取条款集；有条款进二阶段；无条款直发（旧路径）
  assert.ok(src.indexOf("getQualificationClauses") < src.indexOf("finalConfirm"));
  assert.ok(src.includes('set.clauses.length === 0'));
  // 完成确认带 clauseAcks；红标仅不符合
  assert.ok(src.includes("buildClauseAcks(clauses, aiStatusById)"));
  assert.ok(src.includes('clauseFlagClass(r?.status)'));
  assert.ok(src.includes('r?.status === "不符合"'));
  // 提示句含「资料信息」与「资格审查不通过」
  assert.ok(src.includes("资料信息"));
  assert.ok(src.includes("资格审查不通过"));
});
```

- [ ] **Step 8: 跑测试 + tsc + copy-lint + 刷新按钮措辞闸** — `cd apps/supplier-portal-next && npx tsc --noEmit && node --test src/lib/__tests__/bid-intent-clause*.test.ts src/lib/__tests__/refresh-button-wording.test.ts`（跑法以门户 test 脚本为准）；`bash scripts/copy-lint.sh`。

- [ ] **Step 9: Commit**

```bash
git add apps/supplier-portal-next/src/lib/api/bid.ts apps/supplier-portal-next/src/lib/bid-intent-clauses.ts apps/supplier-portal-next/src/components/bid-intent-dialog.tsx apps/supplier-portal-next/src/styles/pages/bids.css apps/supplier-portal-next/src/lib/__tests__/bid-intent-clauses.test.ts apps/supplier-portal-next/src/lib/__tests__/bid-intent-clause-flow.test.ts
git commit -m "feat(qualification-clause): 拟参与弹窗两阶段——资格条款逐条勾选+AI 检验标红（可继续）

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: e2e、CLAUDE.md 与收尾

**Files:**
- Modify: `apps/api/test/supplier.e2e-spec.ts`（意向 describe 内新增条款用例）
- Modify: `CLAUDE.md`（两处简注：供应商门户节与公告/项目管理相关节各 1-2 行）
- Run: `pnpm verify`

**Interfaces:**
- Consumes: Task 5（create 载荷）、Task 6（三端点）。

- [ ] **Step 1: e2e 用例**

先读 `test/supplier.e2e-spec.ts` 的 `describe('投标意向确认链路（2026-11-12）'` 与其 `createOpenProject()` helper（约 L1040-1130；公告经 `POST /api/announcements` 建、BP 直连/公告关联、供应商侧 `intentCookie` 已备好）。在该 describe 内追加（announcement create 载荷带 `qualificationClauses`——helper 需加可选参数或复制一个 `createOpenProjectWithClauses()`，两公告体仅差三个字段）：

```ts
    it('资格条款链路（2026-12-11）：GET 条款→check 降级→缺勾选 400→全勾 201+留痕落库', async () => {
      const projectId = await createOpenProjectWithClauses(); // 载荷含 qualificationClauses: [{content:'具有独立法人资格。',origin:'ai'},{content:'具有二级及以上资质。',origin:'ai'}] + qualificationClauseProvenance:{model:'e2e'}
      const get = (path: string) =>
        request(app.getHttpServer()).get(`/api/supplier-portal/bid-projects/${projectId}/${path}`)
          .set('Cookie', intentCookie).set('X-Portal', 'supplier');

      // 1) 条款读取：q1/q2 按序
      const clauses = await get('qualification-clauses').expect(200);
      expect(clauses.body.clauses.map((c: any) => c.id)).toEqual(['q1', 'q2']);

      // 2) AI 检验：CI 无 LLM → degraded（HTTP 恒 200）
      const check = await request(app.getHttpServer())
        .post(`/api/supplier-portal/bid-projects/${projectId}/qualification-clauses/check`)
        .set('Cookie', intentCookie).set('X-Portal', 'supplier').send({}).expect(200);
      expect(check.body.degraded).toBe(true);

      // 3) 无勾选确认 → 400 CLAUSE_ACK_REQUIRED；部分勾选 → CLAUSE_ACK_INCOMPLETE
      const post = (body: any) =>
        request(app.getHttpServer()).post(`/api/supplier-portal/bid-projects/${projectId}/confirm-intent`)
          .set('Cookie', intentCookie).set('X-Portal', 'supplier').send(body);
      await post({}).expect(400).expect((r) => expect(r.body.code).toBe('CLAUSE_ACK_REQUIRED'));
      await post({ clauseAcks: [{ clauseId: 'q1', checked: true }] }).expect(400).expect((r) => expect(r.body.code).toBe('CLAUSE_ACK_INCOMPLETE'));

      // 4) 全勾 → 201；留痕行落库（含内容快照与勾选时间）
      const ok = await post({ clauseAcks: [{ clauseId: 'q1', checked: true }, { clauseId: 'q2', checked: true, aiStatus: '不符合' }] }).expect(201);
      expect(ok.body.confirmed).toBe(true);
      const ackRow = await prisma.supplierIntentClauseAck.findFirst({
        where: { announcementId: clauses.body.announcementId },
        orderBy: { createdAt: 'desc' },
      });
      expect(ackRow).toBeTruthy();
      const acks = ackRow!.acks as any[];
      expect(acks.map((a) => a.clauseId)).toEqual(['q1', 'q2']);
      expect(acks[1].aiStatus).toBe('不符合');
      expect(acks[0].checkedAt).toBeTruthy();

      // 5) 无条款项目：不带 clauseAcks 照常 201（既有用例已覆盖——此处补一条对照）
      const plainId = await createOpenProject();
      await request(app.getHttpServer()).post(`/api/supplier-portal/bid-projects/${plainId}/confirm-intent`)
        .set('Cookie', intentCookie).set('X-Portal', 'supplier').send({}).expect(201);
    });
```

（`prisma` 探针：若文件头没有全局探针 client，按文件内其他用例的库访问方式对齐——**用例自建的 PrismaClient 须在 afterAll `$disconnect()`**。）

- [ ] **Step 2: 跑 e2e 该套件**

```bash
cd apps/api && pnpm test:e2e -- supplier
```

Expected: 全绿（含既有意向用例——confirm-intent 旧调用不传 body 的 `.send()` 缺省形态若有存量用例不带 body，仍应 201：ConfirmIntentDto 全可选）。

- [ ] **Step 3: CLAUDE.md 简注**

供应商门户节（「拟参与」相关段落附近）与 :3005 项目管理/公告相关节各加 2-3 行：`资格条件条款流（2026-12-11，spec docs/superpowers/specs/2026-12-11-qualification-clause-flow-design.md）：:3005 向导 Step3 右栏 AI 从 03 正式盖章版提取资格条款（逐字抄录+原文核对标黄、可编辑、确认勾选后才可发布、随 POST /api/announcements 落 `AnnouncementQualificationClause` 发布后不可变；仅首发采购公告、无条款/失败不拦发布）；:3004 拟参与弹窗两阶段——有条款集时逐条勾选（AI 检验仅「不符合」标红、失败降级无红标、「重新检验」），confirm-intent 硬闸 `CLAUSE_ACK_*` + `SupplierIntentClauseAck` 逐条留痕（意向已存在的幂等重认不要求 acks）。`

- [ ] **Step 4: 全量收尾**

```bash
pnpm verify
```

Expected: 全绿（shared/client build、prisma、tsc/lint、五闸、api 全量单测、shared+8 门户 node:test、TZ=UTC）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/test/supplier.e2e-spec.ts CLAUDE.md
git commit -m "test(qualification-clause): e2e 全链（发布带条款→读取→降级→硬闸→留痕）+ CLAUDE.md 裁定注记

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Self-Review 记录

- Spec 覆盖：八项裁定 → Task 4/5/6/7/8 均有对应实现与测试；§7 边界（存量/邀请制/变更公告不受影响）由 Task 6 幂等口径 + Task 8 无条款直发 + Task 9 用例 5 覆盖；§9 部署（前后端同批）为运维注记不入代码。
- 类型一致性：`QualificationClauseExtractResult`（Task 4 服务 ↔ Task 7 前端）、`ResolvedQualificationClauses`/`ClauseAckInput`（Task 6）、`QualificationClauseDraft`（Task 7 面板↔纯函数↔向导）已对齐。
- 已知实施期裁量点（不构成占位符，实施者按既有先例对齐即可）：面板样式令牌名、`userFacingMessage` 在 web 门户的实际路径、`BadRequestException` 断言形态、`resolveOwnAnnouncement` 的 select 泛型传参、create 里 authorId 形参名。
