# 项目管理 AI 辅助质量强化实施计划（AI 权威化 + 改写事实保全）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `docs/superpowers/specs/2026-12-29-pmi-ai-quality-design.md` 把 PMI 的 13 处正则提取全量翻转为 AI（构建授权 + provenance 留痕 + 自修复重试），四处改写面加事实保全与漂移检测，润色 diff 加警示条。

**Architecture:** 新建统一提取服务 `AiFieldExtractService`（chatJson + 形状校验 + 一次自修复重试，输出 `value+provenance+quote/note`）与两个提示词文件；13 处正则调用点逐一替换；`field-extractor.ts` 纯提取函数删除并加读源码绊线防复活。改写面共用 `FACT_PRESERVATION_RULE`，润色端点返回程序计算的 `drift`，前端 diff 相位渲染警示条。

**Tech Stack:** NestJS 11 + Prisma（apps/api）、jest（`pnpm --filter api test -- <pattern>`）、Next.js 16 + React 19（apps/web，node:test/tsx）。

## Global Constraints

- spec：`docs/superpowers/specs/2026-12-29-pmi-ai-quality-design.md`（本计划的唯一需求来源；冲突以 spec 为准）
- **不允许纯正则提取**：PMI 提取链路最终态零正则（`capOverviewLength` 长度闸除外）
- 用户可见文案全中文、不出现英文（格式名/产品名除外）；异常文案过 `userFacingReason` 口径
- 写库走既有 `ExtractedFieldWriter` 条件写入口径，不新增直写路径
- 提示词文件放 `apps/api/src/project-management/prompts/`，仿 `qualification-clauses.prompt.ts` 的版本哈希先例
- 并行会话仓库：**提交必须带文件路径**（`git commit -- <paths>`），提交后核 `git log -1 --stat`；不动他人已暂存文件
- 每任务完成即提交，单测绿才提交；改动 `ai-bid-analysis` 无涉，无需重启 worker
- 后端测试跑法：`cd apps/api && npx jest src/project-management/<spec>.spec.ts`（或 `pnpm --filter api test -- <pattern>`）

---

### Task 1: 提示词文件（extraction + common）

**Files:**
- Create: `apps/api/src/project-management/prompts/common.prompt.ts`
- Create: `apps/api/src/project-management/prompts/extraction.prompt.ts`
- Test: `apps/api/src/project-management/prompts/extraction.prompt.spec.ts`

**Interfaces:**
- Produces: `FACT_PRESERVATION_RULE: string`（Task 10 用）；`CONSTRUCTION_RULE: string`；`FieldSpec = { name: string; type: 'string' | 'date' | 'number' | 'text'; label: string; hint?: string; required?: boolean }`；`extractFieldsPrompt(fieldSpecs: FieldSpec[], opts?: { context?: string }): { system: string; user: (text: string) => string }`；`EXTRACTION_PROMPT_VERSION: string`

- [ ] **Step 1: 写失败测试**（extraction.prompt.spec.ts）

```ts
import { CONSTRUCTION_RULE, extractFieldsPrompt, FACT_PRESERVATION_RULE, EXTRACTION_PROMPT_VERSION } from './extraction.prompt';
import { QUALIFICATION_CLAUSE_PROMPT_VERSION } from './qualification-clauses.prompt';

describe('PMI 提取提示词（2026-12-29 AI 权威化 spec）', () => {
  const specs = [
    { name: 'bidOpeningTime', type: 'date' as const, label: '开标时间', hint: '字段名可能是开标时间/递交和谈判时间/投标截止时间等' },
    { name: 'projectOverview', type: 'text' as const, label: '项目概况', hint: '限采买标的与范围，排除条款性套话' },
  ];
  it('构建授权规则在列：原文缺失/有错时允许依上下文构建，禁止照抄明显错误值', () => {
    expect(CONSTRUCTION_RULE).toContain('依据上下文推理构建最可能值');
    expect(CONSTRUCTION_RULE).toContain('禁止照抄明显错误的原文值');
    expect(CONSTRUCTION_RULE).toContain('无从判断时该字段输出 null');
  });
  it('输出契约含 value/provenance 三值/quote/note', () => {
    const p = extractFieldsPrompt(specs);
    const joined = p.system + p.user('X');
    expect(joined).toContain('"provenance"');
    expect(joined).toContain('verbatim');
    expect(joined).toContain('normalized');
    expect(joined).toContain('inferred');
    expect(joined).toContain('"quote"');
    expect(joined).toContain('"note"');
  });
  it('字段规格进提示词（名称/类型/要点），上下文进 user 段', () => {
    const p = extractFieldsPrompt(specs, { context: '本文件为定标审批表' });
    expect(p.system).toContain('开标时间');
    expect(p.system).toContain('bidOpeningTime');
    expect(p.user('正文…')).toContain('定标审批表');
    expect(p.user('正文…')).toContain('正文…');
  });
  it('事实保全规则段独立导出（改写面共用）', () => {
    expect(FACT_PRESERVATION_RULE).toContain('保留原文全部数字');
    expect(FACT_PRESERVATION_RULE).toContain('不得新增原文没有的事实');
  });
  it('版本哈希先例同款（8 位 hex，内容变则变）', () => {
    expect(EXTRACTION_PROMPT_VERSION).toMatch(/^pmi-extract-[0-9a-f]{8}$/);
    expect(QUALIFICATION_CLAUSE_PROMPT_VERSION).toBeTruthy(); // 先例仍在（防误删）
  });
});
```

- [ ] **Step 2: 跑测试确认失败**：`cd apps/api && npx jest src/project-management/prompts/extraction.prompt.spec.ts` → FAIL（模块不存在）
- [ ] **Step 3: 实现**

`common.prompt.ts`：

```ts
/** 改写面共用规则（2026-12-29 spec §3.3）：改写是「把文字改好」，不该动事实——与提取面的构建授权互补。 */
export const FACT_PRESERVATION_RULE =
  '硬性约束：保留原文全部数字、日期、金额、百分比、编号、单位与专有名词，除非修改要求明确指向该项；' +
  '不得新增原文没有的事实（数字、名称、条款、承诺）；输出长度与原文相当（超出原文 50% 须有明确理由）；只改表达，不改事实。';
```

`extraction.prompt.ts`：

```ts
import { createHash } from 'node:crypto';

/** 提取面统一构建授权（2026-12-29 用户裁定：不允许纯正则、AI 结果为准、原文缺失/有错时授权构建）。 */
export const CONSTRUCTION_RULE = [
  '提取原则：',
  '1. 优先从原文逐字拾取（provenance=verbatim，同时给出 quote：包含该值的原文连续片段 15-50 字，逐字摘录不得改写）。',
  '2. 原文有格式差异需换算/补全的（如「2026.7.25 下午两点」→「2026年7月25日14:00」），输出规范值（provenance=normalized，note 一句话说明归一方式）。',
  '3. 原文无法直接拾取、或原文有明显错误（OCR 乱码、错别字、格式残缺、日期缺年份等）时，依据上下文推理构建最可能值（provenance=inferred，note 一句话说明构建依据）；禁止照抄明显错误的原文值。',
  '4. 确实无从判断时该字段输出 null（不编造无依据值）；字段类型为 number 时 value 输出数字，date 时输出「YYYY年M月D日H:MM」或「YYYY-MM-DD」。',
].join('\n');

export type FieldSpec = {
  name: string;
  type: 'string' | 'date' | 'number' | 'text';
  label: string;
  hint?: string;
};

/** 组提取提示词：system=契约+字段规格，user=上下文+原文（函数形态，原文后置防超长拼接错误）。 */
export function extractFieldsPrompt(fieldSpecs: FieldSpec[], opts?: { context?: string }): { system: string; user: (text: string) => string } {
  const fields = fieldSpecs
    .map((f) => `- ${f.name}（${f.label}，类型 ${f.type}${f.hint ? `；要点：${f.hint}` : ''}）`)
    .join('\n');
  const system = [
    '你是采购业务文书信息提取助手。严格按 json 结构输出，不添加任何解释。',
    CONSTRUCTION_RULE,
    `待提取字段：\n${fields}`,
    '输出 json：{"fields":{"<字段名>":{"value":"…或 null","provenance":"verbatim|normalized|inferred","quote":"…","note":"…"}}}',
    'quote 仅 verbatim 必填；note 仅 normalized/inferred 必填；全部字段都要出现在 fields 里（取不到 value 为 null）。',
  ].join('\n\n');
  const user = (text: string) => `${opts?.context ? `文档上下文：${opts.context}\n\n` : ''}文档全文：\n${text}`;
  return { system, user };
}

export const EXTRACTION_PROMPT_VERSION = `pmi-extract-${createHash('sha256').update(extractFieldsPrompt([{ name: 'v', type: 'string', label: 'v' }]).system).digest('hex').slice(0, 8)}`;
```

- [ ] **Step 4: 跑测试确认通过**（同 Step 2 命令 → PASS）
- [ ] **Step 5: 提交** `git add -- apps/api/src/project-management/prompts/ && git commit -m "feat(pmi-ai): 提取提示词契约与事实保全规则段（构建授权）" -- apps/api/src/project-management/prompts/`

---

### Task 2: 事实漂移工具 ai-fact-drift.util.ts

**Files:**
- Create: `apps/api/src/project-management/ai-fact-drift.util.ts`
- Test: `apps/api/src/project-management/ai-fact-drift.util.spec.ts`

**Interfaces:**
- Produces: `factTokens(text: string): string[]`（数字 token + 字母数字编号，日期归一）；`factDrift(original: string, revised: string): { lost: string[]; added: string[] }`；`lengthRatio(revised: string, original: string): number`

- [ ] **Step 1: 写失败测试**

```ts
import { factDrift, factTokens, lengthRatio } from './ai-fact-drift.util';

describe('事实 token 与漂移（2026-12-29 spec §3.3）', () => {
  it('数字与编号成 token；日期两种写法归一为同 token', () => {
    const t = factTokens('2026-07-25 开标，合同编号 E202604062，金额 30.5 万元');
    expect(t).toContain('20260725');
    expect(t).toContain('e202604062');
    expect(t).toContain('30.5');
  });
  it('中文日期与连字符日期同 token（改写常见形态）', () => {
    expect(factTokens('2026年7月25日14:00')).toEqual(expect.arrayContaining(['20260725', '14:00']));
    expect(factTokens('2026-07-25 14:00')).toEqual(expect.arrayContaining(['20260725', '14:00']));
  });
  it('漂移 = 集合差：丢/增分别列出', () => {
    const d = factDrift('工期 30 天，质保期 24 个月', '工期 3 天，质保期 24 个月');
    expect(d.lost).toContain('30');
    expect(d.added).toContain('3');
  });
  it('无漂移时两数组为空', () => {
    const d = factDrift('工期 30 天', '工期三十天保持 30 天不变');
    expect(d.lost).not.toContain('30');
  });
  it('长度比', () => {
    expect(lengthRatio('abcd', 'ab')).toBe(2);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**（模块不存在）
- [ ] **Step 3: 实现**

```ts
/** 事实 token 抽取与漂移计算（2026-12-29 spec §3.3）：程序管形状——数字/日期/编号变了要让人看见，
 *  真假判断归 AI/provenance。日期归一：两种写法折成 YYYYMMDD，防「改写换日期格式」误报漂移。 */
export function factTokens(text: string): string[] {
  if (!text) return [];
  const out = new Set<string>();
  // 日期归一（2026-07-25 / 2026.7.25 / 2026年7月25日 → 20260725）
  const dateRe = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/g;
  let m: RegExpExecArray | null;
  while ((m = dateRe.exec(text))) {
    out.add(`${m[1]}${m[2].padStart(2, '0')}${m[3].padStart(2, '0')}`);
  }
  const stripped = text.replace(dateRe, ' ');
  // 数字 token（含小数）
  for (const n of stripped.match(/\d+(?:\.\d+)?/g) ?? []) out.add(n);
  // 字母开头的编号（合同号/信用代码等），小写归一
  for (const c of stripped.match(/[A-Za-z][A-Za-z0-9-]{3,}/g) ?? []) out.add(c.toLowerCase());
  return [...out];
}

export function factDrift(original: string, revised: string): { lost: string[]; added: string[] } {
  const a = new Set(factTokens(original));
  const b = new Set(factTokens(revised));
  return {
    lost: [...a].filter((t) => !b.has(t)),
    added: [...b].filter((t) => !a.has(t)),
  };
}

export function lengthRatio(revised: string, original: string): number {
  if (!original) return 1;
  return revised.length / original.length;
}
```

- [ ] **Step 4: 跑测试确认通过**
- [ ] **Step 5: 提交** `git commit -m "feat(pmi-ai): 事实 token 与漂移计算工具" -- apps/api/src/project-management/ai-fact-drift.util.ts apps/api/src/project-management/ai-fact-drift.util.spec.ts`

---

### Task 3: 统一提取服务 AiFieldExtractService

**Files:**
- Create: `apps/api/src/project-management/ai-field-extract.service.ts`
- Modify: `apps/api/src/project-management/project-management.module.ts`（providers 加 `AiFieldExtractService`）
- Test: `apps/api/src/project-management/ai-field-extract.service.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `extractFieldsPrompt`/`FieldSpec`；`LlmService.chatJson<T>(system, user, temperature, a?, b?, opts?: { timeoutMs?: number; maxTokens?: number; retries?: number })`
- Produces: `ExtractedFieldValue = { value: string | null; provenance: 'verbatim' | 'normalized' | 'inferred' | 'none'; quote?: string | null; note?: string | null }`；`extractFieldsWithAi(text: string, fieldSpecs: FieldSpec[], opts?: { context?: string; timeoutMs?: number; maxTokens?: number }): Promise<Record<string, ExtractedFieldValue>>`（失败/校验不过的字段 value=null、provenance='none'，不抛错）

- [ ] **Step 1: 写失败测试**

```ts
import { AiFieldExtractService } from './ai-field-extract.service';

const mk = (chatJson: any) => new AiFieldExtractService({ chatJson } as any);
const SPECS = [{ name: 'initiationDate', type: 'date' as const, label: '立项时间' }, { name: 'budget', type: 'number' as const, label: '采购预算价格（元）' }];

describe('AiFieldExtractService（2026-12-29 spec §3.1）', () => {
  it('正常提取：透出 value 与 provenance', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日', provenance: 'verbatim', quote: '立项时间：2026年7月25日' }, budget: { value: 1200000, provenance: 'verbatim', quote: '预算 1200000 元' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate.value).toBe('2026年7月25日');
    expect(r.initiationDate.provenance).toBe('verbatim');
    expect(r.budget.value).toBe('1200000');
  });
  it('形状不过触发自修复重试一次：第二次调用带错误清单；仍不过的字段置 none', async () => {
    const chatJson = jest.fn()
      .mockResolvedValueOnce({ fields: { initiationDate: { value: '不是日期', provenance: 'magic', quote: '' }, budget: { value: 12, provenance: 'verbatim' } } })
      .mockResolvedValueOnce({ fields: { initiationDate: { value: null, provenance: 'verbatim', quote: '' }, budget: { value: 12, provenance: 'verbatim', quote: '预算 12 元' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(chatJson).toHaveBeenCalledTimes(2);
    expect(String(chatJson.mock.calls[1][1])).toContain('上一次输出的问题');
    expect(r.initiationDate.value).toBeNull(); // verbatim 必须 value+quote 成对，null 值配 verbatim 判错 → 仍不过 → none
    expect(r.initiationDate.provenance).toBe('none');
    expect(r.budget.value).toBe('12');
  });
  it('verbatim 缺 quote、normalized 缺 note 判错；两次都失败整体置 none 不抛', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日', provenance: 'verbatim' }, budget: { value: 1, provenance: 'normalized' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate.provenance).toBe('none');
    expect(r.budget.provenance).toBe('none');
  });
  it('LLM 抛错：不抛出，全字段 none', async () => {
    const chatJson = jest.fn().mockRejectedValue(new Error('down'));
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.initiationDate.provenance).toBe('none');
  });
  it('number 值字符串化、date 值须含可解析日期', async () => {
    const chatJson = jest.fn().mockResolvedValue({ fields: { initiationDate: { value: '2026年7月25日9:00', provenance: 'verbatim', quote: 'q' }, budget: { value: '120.5', provenance: 'verbatim', quote: 'q' } } });
    const r = await mk(chatJson).extractFieldsWithAi('正文', SPECS);
    expect(r.budget.value).toBe('120.5');
    expect(r.initiationDate.value).toBe('2026年7月25日9:00');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**（要点：`validate(fields)` 返回每字段错误串数组——value null 与 provenance='verbatim' 矛盾判错；quote/note 按 provenance 必填；date 用 `/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/` 可匹配判；number `Number.isFinite`；首轮错误非空 → 第二次 chatJson，user prompt 追加「上一次输出的问题：…请修正后重新输出完整 json」；二次仍错该字段置 `{value:null, provenance:'none'}`；catch 全 none。温度 0.1，opts 默认 `{ timeoutMs: 60_000, retries: 1 }`。调用 `this.llm.chatJson` 后对 `fields` 键逐一校验，未出现的键补 none。）
- [ ] **Step 4: 跑测试确认通过**；并把 `AiFieldExtractService` 加进 module providers（import + 数组），跑 `npx jest src/project-management/ai-field-extract.service.spec.ts` 与 `npx tsc --noEmit`（apps/api 下 `npx tsc -p tsconfig.json` 或既有 lint 通）。
- [ ] **Step 5: 提交**（三个文件带路径）

---

### Task 4: 翻转 #1/#2 立项提取（AI 替代纯正则）

**Files:**
- Modify: `apps/api/src/project-management/project-management.service.ts`（`extractInitiationFromUploadedFile` 约 1858-1883 行；INITIATION 回填块约 2237-2266 行；删除 `extractInitiationFieldsFromText`/`normalizeInitiationText`——先 grep 确认无其他调用方）
- Test: 既有 `stage-attachment-extraction.spec.ts` 相关用例调整 + `project-management.service.spec.ts` 中涉及立项提取的用例

**Interfaces:**
- Consumes: Task 3 `extractFieldsWithAi`；注入 `private readonly aiFieldExtract: AiFieldExtractService`（constructor 加参）
- Produces: 立项字段集 `INITIATION_FIELD_SPECS: FieldSpec[]`（导出供测试）：事项名称 `projectName`(string)、立项事由 `projectReason`(text)、供方要求 `supplierRequirement`(text)、预算 `budget`(number)、类别 `category`(string)、方式 `method`(string)、立项时间 `initiationDate`(date)、申请人 `requesterName`(string)、申请部门 `requesterDepartment`(string)——与现返回字段名一致

- [ ] **Step 1: 改测试先行**：既有用例里 mock 正则提取路径的，改为 mock `aiFieldExtract.extractFieldsWithAi` 返回上述字段（value 形状），断言返回/回填不变。新增用例：AI 返回 none 时 `fields` 各值为 null、上传不报错。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**
  - `extractInitiationFromUploadedFile`：`const extracted = await this.aiFieldExtract.extractFieldsWithAi(extractedText, INITIATION_FIELD_SPECS, { context: '立项申请表', timeoutMs: 120_000 });` 把 Record 折平成 `{ [k]: value }` 返回（保持 API 契约），响应体加 `fieldProvenance`（原样透出 provenance/quote/note，向导暂不消费）；日志一行 `[INITIATION][AI] 9 字段：verbatim x N, normalized x N, inferred x N, none x N`。
  - INITIATION 回填块：同上单字段 `initiationDate` 提取；保留「仅空值回填」与 `T00:00:00` 本地零点口径（value 经 `/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/` 解析为 Date 前按原逻辑补 T00:00:00）；provenance 写 `item.aiProvenance`（Json 合并：`aiProvenance.extractedFields.INITIATION.initiationDate = { provenance, quote, note, at }`，读-改-写、$Path 不用）。
  - 删除 `extractInitiationFieldsFromText` 与 `normalizeInitiationText`（grep 确认仅此两处使用）。
- [ ] **Step 4: 跑测试确认通过** + `npx tsc --noEmit`
- [ ] **Step 5: 提交**（service + 两个 spec 带路径）

---

### Task 5: 翻转 #3–#6 阶段附件（定标/评标/专家抽取）

**Files:**
- Modify: `project-management.service.ts` `extractStageAttachmentFields` 内三块正则块（约 2196-2266 行：biddingUnits/awardedSupplier×2/expertInfo）
- Test: `stage-attachment-extraction.spec.ts`

**Interfaces:**
- Consumes: `extractFieldsWithAi`
- Produces: `AWARD_FIELD_SPECS`（`biddingUnits`(string,label 招标及投标单位)、`awardedSupplier`(string,label 中标/成交供应商)）；`EXPERT_FIELD_SPECS`（`expertInfo`(text,label 评审专家及抽取信息，hint 含姓名/单位/专家类别即可，不造结构)）

- [ ] **Step 1: 改测试先行**：既有用例断言正则提取的改为 mock `extractFieldsWithAi`；新增「AI none → 不写库、上传成功」用例。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**：三块正则替换为两次调用——
  - AWARD_DECISION/BID_EVALUATION：`extractFieldsWithAi(text, AWARD_FIELD_SPECS, { context: `阶段 ${stageKey}，文件名 ${fileName}` })`，非 null 值按原 writer.update 写（原文件名路由条件并入 context，不再分支）；provenance 并入 `aiProvenance.extractedFields[stageKey]`。
  - EXPERT_SELECTION：`extractFieldsWithAi(text, EXPERT_FIELD_SPECS, { context: `抽取结果单，文件名 ${fileName}` })`；文件名不含「抽取结果」时跳过提取（保留原跳过条件）。
  - try/catch 不阻断上传（口径不变）。
- [ ] **Step 4: 跑测试确认通过** + tsc
- [ ] **Step 5: 提交**

---

### Task 6: 翻转 #7–#10 采购文件概况/开标时间（自动 + API 恒 AI）

**Files:**
- Modify: `project-management.service.ts`：TENDER_DOCUMENT 自动块（约 2285-2300 行）与 `extractTenderFields`（约 1184-1213 行）；删除私有 `extractBidOpeningTimeFromText`（约 8333 行起，先 grep 确认仅 1207/2297 两处调用）；`aiExtractProjectOverview`/`aiExtractBidOpeningTime` 改为薄封装或删除（其逻辑并入 field specs 的 hint）
- Test: `project-management.service.spec.ts` 概况/开标时间相关用例

**Interfaces:**
- Consumes: `extractFieldsWithAi`；既有 `aiNormalizeBidOpeningTime`（保留）、`aiMinimalPolish`（保留，Task 10 强化）、`capOverviewLength`（保留）
- Produces: `TENDER_FIELD_SPECS`（`projectOverview`(text, hint 限采买标的/范围、排除条款性套话，80-200 字)、`bidOpeningTime`(date, hint 字段名可能是开标时间/递交和谈判时间/投标截止时间等，保留日期与时分)）

- [ ] **Step 1: 改测试先行**：断言不再调用 `extractProjectOverviewFromText`/`extractBidOpeningTimeFromText`；AI 提取概况直出（免二次抛光口径不变）、开标时间过 normalize。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**
  - 两处统一：`const ex = await this.aiFieldExtract.extractFieldsWithAi(text, wantedSpecs, { context: `采购方式 ${procurementMethod ?? '未知'}` })`；`projectOverview` 值 `capOverviewLength` 后写；`bidOpeningTime` 值过 `aiNormalizeBidOpeningTime` 后写（同步 BidProject 联动逻辑原样保留：applied 含 bidOpeningTime 才 sync）。
  - `extractTenderFields` 删除 `explicitOverview` 分支与全部正则调用；dryRun 口径不变。
  - provenance 并入 `aiProvenance.extractedFields.TENDER_DOCUMENT`。
- [ ] **Step 4: 跑测试确认通过** + tsc
- [ ] **Step 5: 提交**

---

### Task 7: 翻转 #11/#12 合同阶段（合并单次 AI，删正则兜底）

**Files:**
- Modify: `project-management.service.ts` 合同块（约 2355-2410 行）
- Test: 既有合同提取用例（在 service.spec / stage-attachment-extraction.spec 中）

**Interfaces:**
- Consumes: `extractFieldsWithAi`
- Produces: `CONTRACT_FIELD_SPECS`（`contractNumber`(string,hint 字母开头的合同编号；审批单号/登记号不是合同编号)、`contractAmount`(number,元)、`paymentPerformance`(text,hint 3-6 条要点 30-60 字/条，涵盖支付方式比例节点/履约保证/交付验收/质保售后；无相关条款 null)、`awardedSupplier`(string,label 合同供应商)）

- [ ] **Step 1: 改测试先行**：mock `extractFieldsWithAi`；新增「AI 置 none → 日志全 (skip)，不再走正则」；文件名括号编号优先口径保留的用例。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**：原两段（AI 编号/金额/履约 + 正则供应商）并为一次 `extractFieldsWithAi(text, CONTRACT_FIELD_SPECS, { context: `合同附件，文件名 ${fileName}${isReviewOrApproval ? '，审批/评审类文件' : ''}` })`；`contractNumber` 保留文件名括号优先（`fnNo ?? ai value`）；paymentPerformance 仅非审批类取；删除 catch 里的正则回退（catch 只 warn）；日志格式沿用 `[CONTRACT][AI]` 一行加 provenance 计数。
- [ ] **Step 4: 跑测试确认通过** + tsc
- [ ] **Step 5: 提交**

---

### Task 8: 翻转 #13 公告核对供应商 checkSupplierChange

**Files:**
- Modify: `project-management.service.ts` `checkSupplierChange`（约 1423-1466 行）
- Test: `project-management.service.spec.ts`

**Interfaces:**
- Consumes: `extractFieldsWithAi`
- Produces: 返回体在 `current/extracted/changed/reason` 之上加 `provenance?: 'verbatim'|'normalized'|'inferred'|'none'`、`quote?: string | null`、`note?: string | null`（extracted 非空时携带）

- [ ] **Step 1: 改测试先行**：mock `extractFieldsWithAi` 返回 verbatim 值 → 断言 changed 判定与 provenance 透出；AI none → `extracted: null` 且 reason 文案不变。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**：`const ex = await this.aiFieldExtract.extractFieldsWithAi(text, [{ name: 'awardedSupplier', type: 'string', label: '中标/成交供应商' }], { context: '采购文件正本，核对供应商是否变更' })`；normalize/changed 逻辑原样；取不到值的 reason 文案原样。
- [ ] **Step 4: 跑测试确认通过** + tsc
- [ ] **Step 5: 提交**

---

### Task 9: field-extractor 清理 + 防复活绊线

**Files:**
- Modify: `apps/api/src/project-management/docx/field-extractor.ts`（删 8 个纯提取函数，`capOverviewLength` 保留；`extractInitiationFieldsFromText`/`extractBidOpeningTimeFromText` 已在前序任务删）
- Modify: `project-management.service.ts` 第 23 行 import 收敛为 `capOverviewLength`
- Test: Create `apps/api/src/project-management/no-pure-regex-extraction.spec.ts`

**Interfaces:** Consumes: 无（读源码绊线）

- [ ] **Step 1: 写失败测试**（此时 service 已无引用，但函数还在——绊线先红后绿按「函数已删」断言）

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// 接口侧读源码去注释单份：apps/api/test/helpers/strip-comments
import { stripComments } from '../../test/helpers/strip-comments';

const DIR = join(__dirname);
const read = (p: string) => stripComments(readFileSync(join(DIR, p), 'utf8'));

/** 2026-12-29 用户裁定：PMI 提取链路不允许纯正则。被删函数清单——出现即红（防复活）。 */
const BANNED = [
  'extractBiddingUnitsFromText', 'extractAwardedSupplierFromText', 'extractAwardedSupplierFromAwardTable',
  'extractAwardedSupplierFromContract', 'extractContractNumberFromText', 'extractContractAmountFromText',
  'extractExpertInfoFromText', 'extractProjectOverviewFromText', 'extractInitiationFieldsFromText', 'extractBidOpeningTimeFromText',
];

describe('PMI 无纯正则提取（2026-12-29 spec §3.2 绊线）', () => {
  it('模块源码不再出现被删提取函数', () => {
    const sources = ['project-management.service.ts', 'docx/field-extractor.ts'].map(read).join('\n');
    for (const name of BANNED) expect(sources.includes(name)).toBe(false);
  });
  it('长度闸保留', () => {
    expect(read('docx/field-extractor.ts').includes('capOverviewLength')).toBe(true);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**（函数未删时红）
- [ ] **Step 3: 删除 8 个函数与死 import；field-extractor.spec 若有对被删函数的用例一并删**
- [ ] **Step 4: 跑该 spec + 全量 `pnpm --filter api test -- project-management` 绿**
- [ ] **Step 5: 提交**

---

### Task 10: C 类改写面事实保全 + 润色 drift 返回 + 摘要自检

**Files:**
- Modify: `project-management.service.ts`：`aiPolishAttachmentSelection`（约 8984 行）、`aiMinimalPolish`（约 8413 行）、`refreshProjectAnalysis`/`analyzeProject` 两处 `generateProjectSummary` 调用（约 6448/6791 行）、`optimizeInitiationFields`（约 6130 行）
- Modify: `apps/api/src/ai/ai.service.ts`：`generateProjectSummary` 与 `optimizeInitiationReasonAndRequirements` 加可选参 `extraRules?: string`（提示词尾部追加；不传行为不变）
- Test: `project-management.service.spec.ts` 追加；`ai.service` 若有既有 spec 同步

**Interfaces:**
- Consumes: Task 1 `FACT_PRESERVATION_RULE`；Task 2 `factDrift`/`lengthRatio`
- Produces: `POST :id/attachment-ai-polish` 响应从 `{ polished }` 扩为 `{ polished, drift: { lost: string[]; added: string[] }, lengthRatio: number }`（前端 Task 11 消费）

- [ ] **Step 1: 改测试先行**：①润色提示词含 `FACT_PRESERVATION_RULE` 文本（spy 断言 systemPrompt）；②响应带 drift（mock aiService.chat 返回改了数字的文本 → drift.lost 含该数字）；③aiMinimalPolish systemPrompt 含规则段；④ai.service 两方法 extraRules 拼进提示词（单测直调）；⑤摘要自检：mock 第一次摘要丢数字 → 第二次重试调用发生。
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**
  - `aiPolishAttachmentSelection`：systemPrompt 追加 FACT_PRESERVATION_RULE；返回 `{ polished, drift: factDrift(dto.text, polished), lengthRatio: lengthRatio(polished, dto.text) }`（polished 空回原文时 drift 恒空）。
  - `aiMinimalPolish`：systemPrompt 串接 FACT_PRESERVATION_RULE；既有 0.6 长度闸保留。
  - `optimizeInitiationFields` 调用处传 `extraRules: FACT_PRESERVATION_RULE`；ai.service 两方法签名加 `extraRules?: string`，提示词组尾 `${extraRules ? '\n' + extraRules : ''}`。
  - 摘要自检（PMI 两处调用各包一层小函数 `summaryWithFactCheck(context)`）：生成后 `factDrift(数字上下文串, summary)`——上下文串 = `JSON.stringify(context)` 里的 token；lost 非空 → 以「摘要须保留以下原文数字：…」追加进 context 再调一次；仍丢 → 用第二次结果并 `logger.warn`。
- [ ] **Step 4: 跑测试确认通过** + tsc
- [ ] **Step 5: 提交**

---

### Task 11: 前端润色 diff 警示条（:3005）

**Files:**
- Modify: `apps/web/src/components/projects/tender-file-editor-modal.tsx`（diff 相位约 1118 行起；两处 `postJsonWithPending<{ polished: string }>` 泛型扩为含 drift/lengthRatio；aiData 状态加 `drift`/`lengthRatio` 字段）
- Test: Create `apps/web/src/lib/ai-polish-drift-warning.test.ts`

**Interfaces:**
- Consumes: Task 10 响应 `{ polished, drift: { lost, added }, lengthRatio }`

- [ ] **Step 1: 写失败测试**（读源码）：断言 diff 相位存在「数字或日期有变动」警示文案节点、`drift.lost`/`drift.added` 渲染条件（` drifted && (lost.length || added.length)` 才渲染警示条，为空不渲染）。
- [ ] **Step 2: 跑测试确认失败**（`cd apps/web && npx tsx --test src/lib/ai-polish-drift-warning.test.ts`）
- [ ] **Step 3: 实现**：diff 相位标题下加警示条——

```tsx
{((aiData.drift?.lost?.length ?? 0) + (aiData.drift?.added?.length ?? 0)) > 0 && (
  <div className="reason-card warning">
    <strong>数字或日期有变动，请核对是否为有意修改：</strong>
    {aiData.drift!.lost.map((t, i) => <span key={`l${i}`} className="mx-1 font-mono">原文 {t}</span>)}
    {aiData.drift!.added.map((t, i) => <span key={`a${i}`} className="mx-1 font-mono">改后 {t}</span>)}
  </div>
)}
```

（沿用 `.reason-card warning` 既有警示样式；两处请求泛型与 `setAiData` 落 drift/lengthRatio。）
- [ ] **Step 4: 跑测试确认通过** + `npx tsc --noEmit`（apps/web）
- [ ] **Step 5: 提交**

---

### Task 12: 全量验证

- [ ] `cd apps/api && npx tsc --noEmit && npx jest src/project-management` 全绿
- [ ] `pnpm --filter api test`（全量单测）无新增红（已知存量红除外——先跑记基线再对比）
- [ ] `cd apps/web && npx tsc --noEmit && pnpm test` 全绿
- [ ] 根目录 `bash scripts/copy-lint.sh` 与 `node scripts/check-hand-class-color.mjs --ci` 通过
- [ ] `pnpm verify`（收尾闸，含 TZ=UTC 全链）——绿后按路径提交遗留零散修正（如有）

---

## Self-Review 记录

- **Spec 覆盖**：13 处翻转=Task 4(#1/#2)/5(#3-#6)/6(#7-#10)/7(#11/#12)/8(#13)；统一机制=Task 1/3；provenance 落库在 Task 4-8 各自实现；C 类=Task 10；前端=Task 11；§6 不做项未越界（aiIdentifyField 未动）。✓
- **占位符扫描**：无 TBD/「适当处理」类表述；Task 3 Step 3 为要点式实现说明（接口与判错规则已完整给出，代码由实现者按要点落）。✓
- **类型一致性**：`extractFieldsWithAi(text, fieldSpecs, opts)` 与各任务调用一致；`ExtractedFieldValue.provenance` 含 `'none'`（失败终态）在 Task 3 定义、Task 8 返回体沿用。✓
