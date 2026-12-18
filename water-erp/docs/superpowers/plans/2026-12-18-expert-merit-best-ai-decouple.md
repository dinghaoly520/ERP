# 专家抽取「AI 解释与抽签解耦」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 择优/随机/匹配三种抽取模式下，中选名单先落定，AI 只在抽签后为实际中选+候补的人生成分析与选用理由——小而快（45s×1）、逐条容错、降级文案如实。

**Architecture:** `ExpertExtractionAiService.analyzeAndScore`（抽签前大 prompt、全有全无）被 `explainSelection`（抽签后小 prompt、永不抛错）取代；`ExpertExtractionService.previewExtraction` 重排时序：规则评分→语义微调→抽签→AI 解释→合并。响应契约不变（新增可选 `aiReasons`），前端零改动。

**Tech Stack:** NestJS 11 + Prisma（apps/api）、既有 `LlmService.chat`（local-ai 网关）、jest。

**Spec:** `docs/superpowers/specs/2026-12-18-expert-merit-best-ai-decouple-design.md`

## Global Constraints

- 送模型的输入**不含姓名/单位**（评委名单保密纪律，P1-9 既有口径，spec §2 反目标）。
- LLM 预算恒 `{ timeoutMs: 45_000, retries: 1 }`（最坏 ~95s < :3005 代理慢档 120s；spec §2 反目标「预算回涨」，用断言钉死）。
- 选用理由提示词口径维持 2026-10-27 裁定：理由=「项目评审要点↔专业方向关联判断」，禁复述字段值（专业/职称/履职/偏离/负荷/参评次数）。
- 用户可见文案中文、无英文（「AI」按产品名白名单放行）；无 emoji。
- 抽签算法（分层补位/加权随机/fairShuffle）、语义微调（embedding）、候补逻辑**一字不动**。
- 提交一律带明确文件路径（并行会话约定，禁 `git add -A`）；每任务一提交，注明所属域 `feat(expert):`。
- 单测命令：`pnpm --filter api test -- expert-extraction`（在 `water-erp/` 下执行）。

---

### Task 1: `explainSelection` 新方法（AI 服务，TDD）

**Files:**
- Modify: `apps/api/src/expert/expert-extraction-ai.service.ts`
- Test: `apps/api/src/expert/expert-extraction-ai.service.spec.ts`

**Interfaces:**
- Produces（Task 2 消费）:
  ```ts
  export interface ExplainPersonRow {
    id: string; specialty: string; title?: string;
    evaluationLevel?: string; scoreDeviation?: number;
    currentLoadStatus?: string; pastProjects: number;
    role: '正选' | '候补'; quotaLabel: string;
  }
  export interface ExplainSelectionResult {
    analysis?: string;
    reasons: Array<{ id: string; reason: string }>;
    degraded: boolean; degradeReason?: string;
  }
  // 永不抛错（一切失败 → degraded:true）
  explainSelection(
    project: { name: string; procurementMethod: string; scope: string; budget?: number | string },
    composition: string,   // 已抽定构成一行，如「造价咨询×2、地质×1（正选 3 人、候补 1 人）」
    people: ExplainPersonRow[],
    mode: ExtractMode,
  ): Promise<ExplainSelectionResult>
  ```
- 保留：`LlmSpecialtyQuota`、`ExtractMode`、`rsvpTtlHours/rsvpTtlLabel`、`generateNotification`、`summarizeCommittee`、metrics。**本任务不删 `analyzeAndScore`**（Task 2/3 处理，保中间态绿）。

- [ ] **Step 1: 写失败测试**（`expert-extraction-ai.service.spec.ts`，在既有 `describe('P1-9 — LLM 输入脱敏出境')` 之前插入新 describe；顶部 `beforeEach` 已有 `llm = { chat: jest.fn(), getModel }` 与 `service` 装配，直接复用）

```ts
  describe('explainSelection — 抽签后解释（2026-12-18 解耦设计）', () => {
    const people = [
      { id: 'u1', specialty: '水利工程', title: '高级工程师', evaluationLevel: 'A', scoreDeviation: 1.2, currentLoadStatus: '空闲', pastProjects: 5, role: '正选' as const, quotaLabel: '水利工程' },
      { id: 'u2', specialty: '地质勘察', title: '工程师', evaluationLevel: 'B', scoreDeviation: -2, currentLoadStatus: '正常', pastProjects: 2, role: '候补' as const, quotaLabel: '地质勘察' },
    ];
    const project = { name: '钻机采购', procurementMethod: '询比采购', scope: '全液压岩心钻机' };
    const composition = '水利工程×1、地质勘察×1（正选 1 人、候补 1 人）';

    it('围栏 JSON → 解析成功、e 编号映射回真实 id、llmCalls=1', async () => {
      llm.chat.mockResolvedValue('```json\n' + JSON.stringify({
        analysis: '组队覆盖钻机选型与地质适配',
        reasons: [{ id: 'e0', reason: '覆盖钻机选型评审要点' }, { id: 'e1', reason: '覆盖地质适配评审要点' }],
      }) + '\n```');
      const res = await service.explainSelection(project, composition, people, 'merit_best');
      expect(res.degraded).toBe(false);
      expect(res.reasons.map(r => r.id)).toEqual(['u1', 'u2']);
      expect(res.analysis).toContain('钻机');
      expect(service.getMetrics().llmCalls).toBe(1);
      expect(service.getMetrics().llmErrors).toBe(0);
    });

    it('预算钉死：timeoutMs 45s / retries 1（防回涨超代理 120s 档）', async () => {
      llm.chat.mockResolvedValue('{"analysis":"a","reasons":[]}');
      await service.explainSelection(project, composition, people, 'merit_best');
      const opts = llm.chat.mock.calls[0][5];
      expect(opts).toEqual({ timeoutMs: 45_000, retries: 1 });
    });

    it('chat 失败 → 不抛错、degraded:true 带原因、llmErrors=1', async () => {
      llm.chat.mockRejectedValue(new Error('响应超时'));
      const res = await service.explainSelection(project, composition, people, 'merit_best');
      expect(res.degraded).toBe(true);
      expect(res.reasons).toEqual([]);
      expect(res.degradeReason).toContain('响应超时');
      expect(service.getMetrics().llmErrors).toBe(1);
    });

    it('无 DEEPSEEK_API_KEY → degraded、不调模型', async () => {
      const saved = process.env.DEEPSEEK_API_KEY;
      delete process.env.DEEPSEEK_API_KEY;
      try {
        const res = await service.explainSelection(project, composition, people, 'merit_best');
        expect(res.degraded).toBe(true);
        expect(llm.chat).not.toHaveBeenCalled();
      } finally { if (saved) process.env.DEEPSEEK_API_KEY = saved; }
    });

    it('纯文本无 JSON → degraded（三层解析兜底）', async () => {
      llm.chat.mockResolvedValue('抱歉，我无法完成该任务。');
      const res = await service.explainSelection(project, composition, people, 'merit_best');
      expect(res.degraded).toBe(true);
    });

    it('部分理由：模型只回 e0 → 有一条用一条、degraded=false', async () => {
      llm.chat.mockResolvedValue(JSON.stringify({ analysis: 'ok', reasons: [{ id: 'e0', reason: 'r' }] }));
      const res = await service.explainSelection(project, composition, people, 'merit_best');
      expect(res.degraded).toBe(false);
      expect(res.reasons).toEqual([{ id: 'u1', reason: 'r' }]);
    });

    it('编造编号（e9 映射不到）被丢弃', async () => {
      llm.chat.mockResolvedValue(JSON.stringify({ analysis: 'ok', reasons: [{ id: 'e9', reason: 'x' }, { id: 'e0', reason: 'r' }] }));
      const res = await service.explainSelection(project, composition, people, 'merit_best');
      expect(res.reasons.map(r => r.id)).toEqual(['u1']);
    });

    it('脱敏：prompt 不含姓名/单位（接口无 displayName/employer 字段，行格式带专业/职称）', async () => {
      llm.chat.mockResolvedValue('{"analysis":"a","reasons":[]}');
      await service.explainSelection(project, composition, people, 'merit_best');
      const userPrompt = llm.chat.mock.calls[0][1] as string;
      expect(userPrompt).toContain('专业:水利工程');
      expect(userPrompt).toContain('职称:高级工程师');
      expect(userPrompt).toContain('角色:正选');
      expect(userPrompt).toContain(composition);
    });
  });
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter api test -- expert-extraction-ai`
Expected: FAIL（`service.explainSelection is not a function`）

- [ ] **Step 3: 实现**（`expert-extraction-ai.service.ts`，插在 `analyzeAndScore` 之后；接口定义放 `LlmExpertScore` 附近）

```ts
/** 抽签后送模型解释的人行（2026-12-18 解耦设计）——刻意不含姓名/单位（评委名单保密纪律） */
export interface ExplainPersonRow {
  id: string;
  specialty: string;
  title?: string;
  evaluationLevel?: string;
  scoreDeviation?: number;
  currentLoadStatus?: string;
  pastProjects: number;
  role: '正选' | '候补';
  quotaLabel: string;
}

export interface ExplainSelectionResult {
  analysis?: string;
  reasons: Array<{ id: string; reason: string }>;
  /** true=本次 AI 未产出（模型/网络/解析任一环节失败），调用方按规则降级语义展示 */
  degraded: boolean;
  degradeReason?: string;
}

  /**
   * 抽签后解释（2026-12-18 AI 解释与抽签解耦）：中选名单已由规则引擎落定，本方法只生成
   * ①组队分析（≤60字）②每位中选/候补的选用理由（≤50字，2026-10-27 关联判断口径）。
   * 永不抛错——一切失败返回 degraded:true，由调用方决定展示语义；逐条容错：回几条用几条。
   * 预算 45s×1 重试（最坏 ~95s < :3005 代理慢档 120s，预算倒挂修复，勿回涨）。
   */
  async explainSelection(
    project: { name: string; procurementMethod: string; scope: string; budget?: number | string },
    composition: string,
    people: ExplainPersonRow[],
    mode: ExtractMode,
  ): Promise<ExplainSelectionResult> {
    if (!process.env.DEEPSEEK_API_KEY) {
      return { reasons: [], degraded: true, degradeReason: 'AI 服务未配置（缺少 DEEPSEEK_API_KEY 环境变量）' };
    }
    if (people.length === 0) {
      return { reasons: [], degraded: true, degradeReason: '无中选人员' };
    }

    const indexToId = new Map<string, string>();
    const lines = people.map((p, i) => {
      const key = `e${i}`;
      indexToId.set(key, p.id);
      const grade = p.evaluationLevel || '-';
      const dev = p.scoreDeviation != null ? `${p.scoreDeviation > 0 ? '+' : ''}${p.scoreDeviation}` : '-';
      return [key, `专业:${p.specialty}`, `职称:${p.title || '-'}`,
        `履职:${grade} 偏离:${dev} 负荷:${p.currentLoadStatus || '-'} 经验:${p.pastProjects}次`,
        `角色:${p.role} ${p.quotaLabel}`].join(' | ');
    });

    const modeHint = mode === 'random'
      ? '随机模式：analysis 说明项目需覆盖的专业及随机抽取对公平的保障。'
      : mode === 'merit_best'
        ? '择优模式：analysis 概括组队的等级与职称结构，说明择优方向。'
        : '匹配模式：analysis 说明专业对口逻辑。';
    const system = [
      '你是评标委员会组建助手。以下名单已按配额与评分规则抽定，你只负责解释，不负责选拔。',
      `analysis：≤60字。${modeHint}`,
      'reasons：为每位成员写一句选用理由——落到本项目具体评审要点（设备/工艺/技术内容，取自项目概况范围）与该成员专业方向的关联判断，说明其评审能力恰好覆盖本项目需要审什么（≤50字）；禁止罗列或复述表格字段值（专业名原样、职称、履职等级、偏离、负荷、参评次数）。',
      '只输出 JSON：{"analysis":"…","reasons":[{"id":"e0","reason":"…"}]}',
      '不得编造名单外成员。禁止输出 JSON 以外的任何文字。',
    ].join('\n');
    const userPrompt =
      `项目名称：${project.name}\n` +
      `采购方式：${project.procurementMethod}\n` +
      `项目概况/范围：${project.scope}\n` +
      (project.budget ? `预算：${project.budget}\n` : '') +
      `已抽定构成：${composition}\n` +
      `\n成员(编号|专业|职称|履职 偏离 负荷 经验|角色 配额)：\n${lines.join('\n')}`;

    try {
      const start = Date.now();
      this.metrics.llmCalls += 1;
      const raw = await this.llm.chat(system, userPrompt, mode === 'random' ? 0.5 : 0.2, undefined, undefined, { timeoutMs: 45_000, retries: 1 });
      this.metrics.lastLatencyMs = Date.now() - start;
      this.metrics.lastModel = this.llm.getModel();

      // 三层解析：正则抓 JSON → 剥代码围栏再试 → 仍失败按未产出处理（不抛）
      const parse = (text: string): any | undefined => {
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return undefined;
        try { return JSON.parse(m[0]); } catch { return undefined; }
      };
      let parsed = parse(raw);
      if (!parsed) parsed = parse(raw.replace(/```[a-zA-Z]*|```/g, '').trim());
      if (!parsed) return { reasons: [], degraded: true, degradeReason: 'LLM 响应中未找到有效 JSON' };

      const reasons = (Array.isArray(parsed.reasons) ? parsed.reasons : [])
        .map((s: any) => ({ id: indexToId.get(String(s?.id)) ?? '', reason: String(s?.reason || '').slice(0, 200) }))
        .filter((r: { id: string; reason: string }) => r.id && r.reason);
      const analysis = String(parsed.analysis || '').trim().slice(0, 800) || undefined;
      if (!analysis && reasons.length === 0) {
        return { reasons: [], degraded: true, degradeReason: 'AI 未返回有效内容' };
      }
      return { analysis, reasons, degraded: false };
    } catch (error) {
      this.metrics.llmErrors += 1;
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`DeepSeek explainSelection error: ${msg}`);
      return { reasons: [], degraded: true, degradeReason: msg };
    }
  }
```

- [ ] **Step 4: 跑测试确认通过（旧 analyzeAndScore 用例不动仍绿）**

Run: `pnpm --filter api test -- expert-extraction-ai`
Expected: PASS（新增 8 条 + 旧用例全绿）

- [ ] **Step 5: 提交**

```bash
cd /Users/qihao/ERP2/ERP && git add water-erp/apps/api/src/expert/expert-extraction-ai.service.ts water-erp/apps/api/src/expert/expert-extraction-ai.service.spec.ts && git commit -m "feat(expert): 抽取 AI 新增 explainSelection——抽签后小批量解释调用（45s 预算、逐条容错、永不抛错）"
```

---

### Task 2: `previewExtraction` 时序重排（服务，TDD）

**Files:**
- Modify: `apps/api/src/expert/expert-extraction.service.ts:263-312`（删抽签前 AI 块）、`:455` 附近（抽签后插入 AI 解释）、`fitReason`（:1088）
- Test: `apps/api/src/expert/expert-extraction.service.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `explainSelection` / `ExplainPersonRow` / `ExplainSelectionResult`。
- Produces: 响应新增可选字段 `aiReasons: { covered: number; total: number }`（前端零改动）。

- [ ] **Step 1: 改写服务测试的桩与新增用例**（`expert-extraction.service.spec.ts`）

  1a. `beforeEach` 里桩替换：

```ts
    extractionAi = {
      explainSelection: jest.fn().mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false }),
      getMetrics: jest.fn().mockReturnValue({ llmCalls: 0, llmErrors: 0, fallbackCount: 0 }),
      recordFallback: jest.fn(),
    };
```

  1b. 全文件把 `extractionAi.analyzeAndScore.mockRejectedValue(...)`（:102、:495 两处）改为：

```ts
      extractionAi.explainSelection.mockResolvedValue({ reasons: [], degraded: true, degradeReason: 'AI 服务不可用' });
```

  把 `extractionAi.analyzeAndScore.mockResolvedValue({ analysis: 'ok', requiredSpecialties: [], scoredExperts: [] })`（:123、:164、:527、:577 四处）改为：

```ts
      extractionAi.explainSelection.mockResolvedValue({ analysis: 'ok', reasons: [], degraded: false });
```

  1c. 首个降级用例（:98-106）改断言（确定性摘要）：

```ts
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best' });
      expect(res.engine).toBe('rules');
      expect(extractionAi.recordFallback).toHaveBeenCalled();
      expect(res.selected.length).toBeGreaterThan(0);
      expect(res.model).toContain('Rules Engine');
      expect(res.analysis).toContain('综合评分'); // 确定性择优摘要，不再「⚠ AI 服务暂不可用」
      expect(res.analysis).not.toContain('⚠');
```

  1d. 文件末尾追加新 describe：

```ts
  describe('previewExtraction（AI 解释与抽签解耦，2026-12-18）', () => {
    const setupBasic = () => {
      prisma.bidProject.findUnique.mockResolvedValue({
        id: 'p1', name: '测试项目', procurementMethod: '公开招标',
        scope: '水利枢纽施工', qualification: '', qualityRequirement: '', riskNote: '', budget: null,
        suppliers: [],
      });
      prisma.user.findMany.mockResolvedValue([
        { id: 'u1', displayName: '甲', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '高级工程师', employer: '川西分公司', evaluationLevelHint: undefined }, bidExperts: [], _count: { bidExperts: 3 } },
        { id: 'u2', displayName: '乙', isActive: true, expertProfile: { specialty: '地质', availability: '可用', entryStatus: 'ACTIVE', title: '工程师', employer: '设计院' }, bidExperts: [], _count: { bidExperts: 1 } },
        { id: 'u3', displayName: '丙', isActive: true, expertProfile: { specialty: '施工', availability: '可用', entryStatus: 'ACTIVE', title: '教授级高级工程师', employer: '乙院' }, bidExperts: [], _count: { bidExperts: 2 } },
      ]);
      prisma.bidScoreRecord = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.expertEvaluation.findMany.mockResolvedValue([
        { expertUserId: 'u1', overallGrade: 'A', attendanceGrade: 'A', qualityGrade: 'A', disciplineGrade: 'A', createdAt: new Date() },
      ]);
    };

    it('AI 在抽签后调用：explainSelection 收到的 people 恰为中选+候补、带角色与配额标签', async () => {
      setupBasic();
      extractionAi.explainSelection.mockResolvedValue({ analysis: 'a', reasons: [], degraded: false });
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best', manualQuotas: [{ specialties: ['施工'], count: 2 }] } as any);
      expect(extractionAi.explainSelection).toHaveBeenCalledTimes(1);
      const people = extractionAi.explainSelection.mock.calls[0][2];
      const drawnIds = [...res.selected.map((s: any) => s.userId), ...res.alternatives.map((s: any) => s.userId)];
      expect(people.map((p: any) => p.id).sort()).toEqual([...drawnIds].sort());
      expect(people.every((p: any) => p.role === '正选' || p.role === '候补')).toBe(true);
      expect(people.every((p: any) => typeof p.quotaLabel === 'string')).toBe(true);
    });

    it('AI 理由全覆盖：engine=deepseek、理由写回中选行、aiReasons.covered=total', async () => {
      setupBasic();
      extractionAi.explainSelection.mockImplementation(async (_pj: any, _c: string, people: any[]) => ({
        analysis: '组队分析',
        reasons: people.map(p => ({ id: p.id, reason: `契合${p.specialty}` })),
        degraded: false,
      }));
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best', manualQuotas: [{ specialties: ['施工'], count: 2 }] } as any);
      expect(res.engine).toBe('deepseek');
      expect(res.selected.every((s: any) => s.reason.startsWith('契合'))).toBe(true);
      expect(res.aiReasons.covered).toBe(res.aiReasons.total);
      expect(res.aiReasons.total).toBe(res.selected.length + res.alternatives.length);
    });

    it('部分理由：缺者行内兜底「契合说明暂缺」、engine 仍 deepseek、不整体降级', async () => {
      setupBasic();
      extractionAi.explainSelection.mockResolvedValue({ analysis: '组队分析', reasons: [], degraded: false });
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, alternatives: 1, extractMode: 'merit_best', manualQuotas: [{ specialties: ['施工'], count: 2 }] } as any);
      expect(res.engine).toBe('deepseek');
      expect(res.aiReasons.covered).toBe(0);
      expect(res.selected.every((s: any) => s.reason.includes('契合说明暂缺'))).toBe(true);
    });

    it('随机模式降级：analysis 为随机公平口径（不带 ⚠ 与「请稍后重试」）', async () => {
      setupBasic();
      extractionAi.explainSelection.mockResolvedValue({ reasons: [], degraded: true, degradeReason: '超时' });
      const res = await service.previewExtraction('p1', { projectId: 'p1', totalNeeded: 2, extractMode: 'random', manualQuotas: [{ specialties: [], count: 2 }] } as any);
      expect(res.engine).toBe('rules');
      expect(res.analysis).toContain('随机');
      expect(res.analysis).not.toContain('⚠');
      expect(res.analysis).not.toContain('请稍后重试');
    });
  });
```

- [ ] **Step 2: 跑测试确认新用例失败、旧用例部分失败**

Run: `pnpm --filter api test -- expert-extraction.service`
Expected: FAIL（`explainSelection` 未被调用 / `analysis` 仍是旧 ⚠ 文案）

- [ ] **Step 3: 实现重排**（`expert-extraction.service.ts`）

  3a. 删除抽签前 AI 块（现 :263-302 的 `let analysis…` 到 catch 收尾，含 `llmReasons`/`engine` 初值/`analyzeAndScore` 调用），替换为：

```ts
    // 2026-12-18 AI 解释与抽签解耦：配额恒取调用方所传（全部调用方都带）；无配额的裸 API
    // 调用走规则兜底——AI 不再承担配额推荐职责（旧路径 UI 流程里本就是死路径）。
    const requiredSpecialties: LlmSpecialtyQuota[] = quotaRows.length
      ? quotaRows
      : this.ruleComposition(candidates, totalNeeded);
    // 中选评分：择优=规则引擎，其余=中性 50（语义微调随后叠加）——与 AI 成败无关
    const scoreMap = new Map<string, { matchScore: number; fitSpecialty: string; reason: string }>();
    for (const c of candidates) {
      scoreMap.set(c.id, {
        matchScore: extractMode === 'merit_best' ? this.extendedRuleScore(c) : 50,
        fitSpecialty: c.specialty,
        reason: this.fitReason(extractMode),
      });
    }
```

  3b. 候补抽完后（`alternativeList` 填充的 `quotas.forEach` 之后、`return {` 之前）插入：

```ts
    // AI 解释（抽签后）：只送实际中选+候补——名单与 matchScore 已落定，AI 成败只影响文字
    const explainPeople: ExplainPersonRow[] = [
      ...selected.map((s: any) => ({ id: s.userId, specialty: s.specialty, title: s.title ?? undefined, evaluationLevel: s.evaluationLevel ?? undefined, scoreDeviation: undefined, currentLoadStatus: undefined, pastProjects: 0, role: '正选' as const, quotaLabel: s.specialty })),
      ...alternativeList.map((s: any) => ({ id: s.userId, specialty: s.specialty, title: s.title ?? undefined, evaluationLevel: s.evaluationLevel ?? undefined, scoreDeviation: undefined, currentLoadStatus: undefined, pastProjects: 0, role: '候补' as const, quotaLabel: s.specialty })),
    ];
    // 富化解释行：从候选池回填偏离/负荷/经验（中选行不带这些列）
    const candById = new Map(candidates.map(c => [c.id, c]));
    for (const p of explainPeople) {
      const c = candById.get(p.id);
      if (c) {
        p.scoreDeviation = c.scoreDeviation;
        p.currentLoadStatus = c.currentLoadStatus;
        p.pastProjects = c.pastProjects;
        p.title = p.title || c.title;
      }
    }
    const composition = [
      ...quotas.map(q => `${q.specialties.length ? q.specialties.join('、') : '不限专业'}×${q.count}`),
      ...employerQuotas.map(q => `${q.employer}·需求方代表×${q.count}`),
    ].join('、') + `（正选 ${selected.length} 人、候补 ${alternativeList.length} 人）`;
    let engine: 'deepseek' | 'rules' = 'deepseek';
    let analysis: string;
    const aiReasonsMap = new Map<string, string>();
    if (explainPeople.length > 0) {
      const explained = await this.extractionAi.explainSelection(
        { name: project.name, procurementMethod: project.procurementMethod, scope: scopeText, budget: project.budget ? Number(project.budget) : undefined },
        composition, explainPeople, extractMode,
      );
      for (const r of explained.reasons) aiReasonsMap.set(r.id, r.reason);
      if (explained.degraded) {
        engine = 'rules';
        this.extractionAi.recordFallback();
        new Logger(ExpertExtractionService.name).warn(`抽取 AI 未产出（${explained.degradeReason ?? '未知原因'}）——已按规则降级，理由覆盖 0/${explainPeople.length}`);
        analysis = this.buildRuleAnalysis(explainPeople, extractMode);
      } else {
        analysis = explained.analysis || this.buildRuleAnalysis(explainPeople, extractMode);
        const covered = explainPeople.filter(p => aiReasonsMap.has(p.id)).length;
        if (covered < explainPeople.length) {
          new Logger(ExpertExtractionService.name).warn(`抽取 AI 理由部分覆盖 ${covered}/${explainPeople.length}`);
        }
      }
    } else {
      engine = 'rules';
      analysis = this.buildRuleAnalysis([], extractMode);
    }
    // 理由写回：中选/候补行 + candidatePool（scoreMap 供池行展示）
    const fallbackReason = this.fitReason(extractMode);
    for (const s of [...selected, ...alternativeList]) {
      s.reason = aiReasonsMap.get(s.userId) || fallbackReason;
    }
    for (const [id, reason] of aiReasonsMap) {
      const rec = scoreMap.get(id);
      if (rec) rec.reason = reason;
    }
    const aiCovered = [...selected, ...alternativeList].filter(s => aiReasonsMap.has(s.userId)).length;
```

  3c. `return {` 对象里 `analysis,` 保持、`engine,` 保持，在 `extractMode,` 后加一行：

```ts
      aiReasons: { covered: aiCovered, total: selected.length + alternativeList.length },
```

  3d. `fitReason` 改文案（择优/匹配分支）：

```ts
  /** 确定性选用理由兜底（2026-12-18 解耦改版）：只说明录取机制与缺项，不复述表格字段值；
   *  契合分析属语义判断，规则模式不编造。 */
  private fitReason(mode: 'specialty_match' | 'random' | 'merit_best'): string {
    if (mode === 'random') {
      return '随机抽定：专业配额池内等概率抽取，符合公平与回避要求。';
    }
    return '按综合评分录取，契合说明暂缺。';
  }
```

  3e. 新增私有方法 `buildRuleAnalysis`（放 `fitReason` 旁）：

```ts
  /** 降级时的确定性组队摘要（2026-12-18）：程序统计中选构成，替代「⚠ AI 服务暂不可用」——
   *  评分本来就不靠 AI，如实陈述择优机制即可；random 模式仍说随机公平口径。 */
  private buildRuleAnalysis(
    people: Array<{ evaluationLevel?: string; title?: string }>,
    mode: 'specialty_match' | 'random' | 'merit_best',
  ): string {
    if (people.length === 0) return '本专业配额可用候选人不足，未能组成完整评审组，请调整配额或补充专家库。';
    if (mode === 'random') {
      return `随机抽定 ${people.length} 人：专业配额池内等概率抽取，符合公平与回避要求。`;
    }
    const levelOrder = ['A', 'B', 'C', 'D', 'E'];
    const levelParts: string[] = [];
    for (const lv of levelOrder) {
      const n = people.filter(p => (p.evaluationLevel ?? '') === lv).length;
      if (n > 0) levelParts.push(`${lv} 级 ${n} 人`);
    }
    const ungraded = people.filter(p => !p.evaluationLevel).length;
    if (ungraded > 0) levelParts.push(`未评级 ${ungraded} 人`);
    const titleClass = (t?: string) => {
      const s = t || '';
      if (/教授|正高/.test(s)) return '正高级';
      if (/高级|高工/.test(s)) return '高级';
      if (/工程师|中级/.test(s)) return '中级';
      return null;
    };
    const titleParts: string[] = [];
    for (const cls of ['正高级', '高级', '中级'] as const) {
      const n = people.filter(p => titleClass(p.title) === cls).length;
      if (n > 0) titleParts.push(`${cls} ${n} 人`);
    }
    const verb = mode === 'merit_best' ? '择优录取' : '匹配录取';
    return `按履职等级、偏离度、经验与负荷综合评分${verb} ${people.length} 人：履职 ${levelParts.join('、')}；职称 ${titleParts.join('、') || '未登记'}。`;
  }
```

  3f. 文件头 import 补 `ExplainPersonRow`（`import { ExpertExtractionAiService, ExplainPersonRow } from './expert-extraction-ai.service';`——按现有 import 形态合并），并删除已无引用的 `LlmExpertScore` 相关 import（若有）。

- [ ] **Step 4: 跑服务测试确认全绿**

Run: `pnpm --filter api test -- expert-extraction.service`
Expected: PASS（新增 4 条 + 既有全部用例）

- [ ] **Step 5: 跑 AI 服务测试防交叉破坏**

Run: `pnpm --filter api test -- expert-extraction`
Expected: PASS（两文件全绿）

- [ ] **Step 6: 提交**

```bash
cd /Users/qihao/ERP2/ERP && git add water-erp/apps/api/src/expert/expert-extraction.service.ts water-erp/apps/api/src/expert/expert-extraction.service.spec.ts && git commit -m "feat(expert): previewExtraction 重排——中选名单先落定、AI 抽签后解释（降级文案改确定性摘要+aiReasons 口径）"
```

---

### Task 3: 删旧路 `analyzeAndScore` + e2e override 更新

**Files:**
- Modify: `apps/api/src/expert/expert-extraction-ai.service.ts`（删方法与 `ExpertExtractionLlmResult`/`LlmExpertScore` 接口——先全库 grep 确认零引用）
- Modify: `apps/api/src/expert/expert-extraction-ai.service.spec.ts`（删旧 describe：`analyzeAndScore — 纯文本 JSON 提取与降级信号`、`analyzeAndScore — id 映射`，及 P1-9 里调 `analyzeAndScore` 的用例——脱敏口径已由 Task 1 的 explainSelection 用例覆盖）
- Modify: `apps/api/test/expert-admin.e2e-spec.ts:57-63`（override 桩换名+换语义）
- Modify: `apps/api/src/expert/expert-extraction.service.ts`（若残留对旧返回类型的引用则一并清）

**Interfaces:**
- Consumes: Task 1/2 产物。`LlmSpecialtyQuota` 保留（dto/服务在用）。

- [ ] **Step 1: 确认旧符号零引用后删除**

Run: `grep -rn "analyzeAndScore\|ExpertExtractionLlmResult\|LlmExpertScore" apps/api/src apps/api/test --include="*.ts" | grep -v "spec.ts"`
Expected: 仅 `expert-extraction-ai.service.ts` 自身命中 → 删方法+两接口+其 describe；spec 里残留的旧桩属性一并清。

  e2e override（`expert-admin.e2e-spec.ts` beforeAll）改为：

```ts
      .overrideProvider(ExpertExtractionAiService)
      .useValue({
        explainSelection: jest.fn().mockResolvedValue({ reasons: [], degraded: true, degradeReason: 'e2e 强制降级到规则引擎' }),
        generateNotification: jest.fn().mockResolvedValue(null),
        getMetrics: jest.fn().mockReturnValue({ llmCalls: 0, llmErrors: 0, fallbackCount: 0, lastLatencyMs: null, lastModel: null }),
        recordFallback: jest.fn(),
      })
```

  （注释同步改：「override AI 抽取引擎：强制 explainSelection 返回 degraded，使抽取预览确定性地走规则降级路径」；该文件 17 行附近的历史注释一并更正。）

- [ ] **Step 2: 全量 expert 域单测 + 编译 + lint**

Run: `pnpm --filter api test -- expert-extraction && pnpm --filter api exec tsc --noEmit -p tsconfig.json && pnpm --filter api lint`
Expected: 全 PASS / 0 error（tsc 配以 `pnpm --filter api exec tsc --noEmit`，若项目 tsconfig 路径不同则用 `pnpm --filter api exec tsc --noEmit`）

- [ ] **Step 3: e2e 编译与运行（破坏性 seed——先问用户或留给 CI）**

Run: `pnpm --filter api test:e2e -- expert-admin`
Expected: `expert-admin.e2e-spec.ts` 全绿（extract 用例 engine='rules' 断言不变）
⚠️ e2e 会破坏性重灌 seed（`db:seed` destructive）——本机运行前确认 dev 库可重灌；默认留给 CI，只跑编译确认（jest e2e 配置在 `test/jest-e2e.json`，可用 `pnpm --filter api exec tsc --noEmit -p test/tsconfig.json` 之类编译校验代替）。

- [ ] **Step 4: 提交**

```bash
cd /Users/qihao/ERP2/ERP && git add water-erp/apps/api/src/expert/expert-extraction-ai.service.ts water-erp/apps/api/src/expert/expert-extraction-ai.service.spec.ts water-erp/apps/api/src/expert/expert-extraction.service.ts water-erp/apps/api/test/expert-admin.e2e-spec.ts && git commit -m "refactor(expert): 删除 analyzeAndScore 旧路（配额推荐+评分职责退役），e2e 桩换 explainSelection"
```

---

### Task 4: 收尾验证（verify 口径）

- [ ] **Step 1: 本地 verify**

Run: `TZ=UTC pnpm verify`
Expected: 全绿（含 api 全量单测、8 门户 tsc、五闸）。若出现与本改动无关的存量红，按 CLAUDE.md「本地 verify 闸」条款排查归因，不混入本提交。
⚠️ 大概率耗时 ~10 分钟；若时间不允许，至少跑 `pnpm --filter api test`（全量单测）+ `pnpm --filter api exec tsc --noEmit`。

- [ ] **Step 2: 汇报**

向用户汇报：改动文件清单、测试结果（逐套件数字）、行为变化摘要（择优模式 AI 不再阻塞/连坐；生产验证方法：进 :3005 专家抽取跑一次择优，观察徽章与理由列；排障口径=响应 `aiReasons` 字段与服务端 WARN 日志）。

## Self-Review 结论

- Spec 覆盖：§3.1 时序（Task 2）、§3.2 调用规格与预算（Task 1，断言钉死）、§3.3 降级语义（Task 2 buildRuleAnalysis/fitReason）、§3.4 契约+可观测（Task 2 aiReasons+WARN）、§3.5 测试（Task 1/2/3 各步）——无缺口。
- 占位符：无 TBD/「适当处理」类表述。
- 类型一致性：`ExplainPersonRow`/`ExplainSelectionResult` 字段在 Task 1 定义、Task 2 消费一致；`explainSelection` 四参签名两任务一致；`aiReasons` 命名与 spec §3.4 一致。
