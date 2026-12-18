import { Injectable, Logger } from '@nestjs/common';
import { ExpertLevel } from '@prisma/client';
import { LlmService } from '../local-ai/llm.service';

/**
 * N6：RSVP 过期/确认时限文案与实际 TTL 同源——TTL 由 expert-admin.service 写入邀请
 * （EXPERT_RSVP_TTL_HOURS，默认 0.25 小时=15 分钟，2026-10-13 用户拍板由 2 小时收紧），
 * 文案须读同一变量，不得写死时长。
 * 定义在本文件（而非 expert.controller）并导出供 controller 错误文案复用：
 * controller ← admin.service ← 本文件，若反向放 controller 会成环，
 * 在 app.module 真实加载顺序（SupplierModule 先于 ExpertModule）下致
 * ExpertController design:paramtypes undefined → 启动崩溃（实测验证）。
 */
export const rsvpTtlHours = (): number => {
  const h = parseFloat(process.env.EXPERT_RSVP_TTL_HOURS ?? '0.25');
  return Number.isFinite(h) && h > 0 ? h : 0.25;
};

/** TTL 人类可读标签（与 rsvpTtlHours 同源）：≥1 小时显「N小时」（保留一位小数），不足 1 小时显「M分钟」。
 *  默认 0.25 → 「15分钟」；EXPERT_RSVP_TTL_HOURS=6 → 「6小时」。所有面向用户的时长文案统一走此函数。 */
export const rsvpTtlLabel = (): string => {
  const h = rsvpTtlHours();
  if (h >= 1) {
    const trimmed = Number.isInteger(h) ? String(h) : String(Number(h.toFixed(1)));
    return `${trimmed}小时`;
  }
  return `${Math.round(h * 60)}分钟`;
};

/*
   专家智能抽取 — LLM 分析引擎（统一走 LlmService 网关）
   AI 负责"理解项目 + 评估专家匹配度 + 推荐专家组构成"，
   "谁中选"由调用方的确定层决定（模式驱动：专业匹配/随机/综合择优）。
   无 key / 失败时抛错，调用方（previewExtraction）降级到规则评分。
 */

/** 送入 LLM 的合规候选专家（含多维度履职数据） */
export interface ExtractionCandidate {
  id: string;
  displayName: string;
  specialty: string;
  title?: string;
  employer?: string;
  /** 行政区域代码（GB/T 2260，A-129 档案维度） */
  regionCode?: string;
  /** 专家库档案等级 A-E（A-129，区别于履职评价等级） */
  expertLevel?: string;
  pastProjects: number;
  /** 最新履职评价等级 A/B/C/D/E */
  evaluationLevel?: string;
  /** 出勤纪律等级 A/B/C/D/E */
  attendanceGrade?: ExpertLevel;
  /** 评审质量等级 A/B/C/D/E */
  qualityGrade?: ExpertLevel;
  /** 廉洁纪律等级 A/B/C/D/E */
  disciplineGrade?: ExpertLevel;
  /** 评分偏离度（正=偏高，负=偏低） */
  scoreDeviation?: number;
  /** 近12月参与项目数 */
  recentProjects12m?: number;
  /** 当前负荷状态 */
  currentLoadStatus?: string;
}

export interface LlmSpecialtyQuota {
  /** 主专业（= specialties 首位镜像；单选时代的字符串字段，展示/兼容用，流程读 specialties） */
  specialty: string;
  /** 多选专业（2026-10-13）：相近专业并桶，行内候选池=并集；空数组=不限专业 */
  specialties: string[];
  count: number;
  reason: string;
  /** 公司限定：仅从工作单位匹配该公司的专家中抽取（需求方代表「公司→部门→专业」） */
  employer?: string;
  /** 主公司（= companyIds 首位镜像，兼容单选时代字段） */
  companyId?: string;
  /** 多选公司（2026-10-13）：配额从所选公司并集的专家库抽取；空=按池不限定 */
  companyIds: string[];
  department?: string;
  /** 行政区域代码（GB/T 2260）：配额候选限定区域（A-129 可选过滤，未填不过滤） */
  regionCode?: string;
  /** 库内等级 A-E：单值或逗号集（'A' / 'A,B'），候选拆成 in 查询（A-129 可选过滤，未填不过滤） */
  expertLevel?: string;
}

export interface LlmExpertScore {
  id: string;
  matchScore: number;
  fitSpecialty: string;
  reason: string;
}

export interface ExpertExtractionLlmResult {
  analysis: string;
  requiredSpecialties: LlmSpecialtyQuota[];
  scoredExperts: LlmExpertScore[];
}

/** 抽签后送模型解释的人行（2026-12-18 解耦设计）——刻意不含姓名/单位（评委名单保密纪律，P1-9 口径） */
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

/** 抽取模式 */
export type ExtractMode = 'specialty_match' | 'random' | 'merit_best';

@Injectable()
export class ExpertExtractionAiService {
  private readonly logger = new Logger(ExpertExtractionAiService.name);
  /** 通知文案缓存（按项目维度去重，省 token）：key → {content, at} */
  private readonly notifyCache = new Map<string, { content: string; at: number }>();
  private static readonly NOTIFY_CACHE_TTL = 30 * 60 * 1000;
  /** 轻量可观测指标（内存态，供 ai-adoption 端点输出） */
  private metrics = {
    llmCalls: 0,
    llmErrors: 0,
    fallbackCount: 0,
    lastLatencyMs: null as number | null,
    lastModel: null as string | null,
  };

  constructor(private readonly llm: LlmService) {}

  /** 可观测快照（含当前模型名） */
  getMetrics() {
    return { ...this.metrics, model: this.llm.getModel() };
  }

  /** 规则降级计数（由 previewExtraction 在降级时调用） */
  recordFallback() {
    this.metrics.fallbackCount += 1;
  }

  /** 给任意 Promise 套超时：到点即 reject，避免 LLM 挂起拖垮整条降级路径 */

  async analyzeAndScore(
    project: { name: string; procurementMethod: string; procurementType?: string; scope: string; budget?: number | string },
    candidates: ExtractionCandidate[],
    totalNeeded: number,
    extractMode: ExtractMode = 'specialty_match',
    manualSpecs?: string,
  ): Promise<ExpertExtractionLlmResult> {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error('AI 服务未配置（缺少 DEEPSEEK_API_KEY 环境变量）');
    if (candidates.length === 0) throw new Error('无合规候选专家，请检查专家库状态');

    // 预筛选：AI 推理模型对大量候选会耗尽 token，限制到 top 30
    const MAX_AI_CANDIDATES = 15;
    const ranked = [...candidates].sort((a, b) => {
      const levelRank = (l?: string) => (l === 'A' ? 4 : l === 'B' ? 3 : l === 'C' ? 2 : l === 'D' ? 1 : 0);
      return levelRank(b.evaluationLevel) - levelRank(a.evaluationLevel);
    });
    const aiCandidates = ranked.slice(0, MAX_AI_CANDIDATES);

    const indexToId = new Map<string, string>();
    // 候选行精简到核心6项（减少 token、降低 LLM 耗时、避免超时触发代理 500）
    // 脱敏出境——姓名/单位不送外部 LLM（条例第46条评委名单保密纪律），打分所需字段保留
    const lines = aiCandidates.map((c, i) => {
      const key = `e${i}`;
      indexToId.set(key, c.id);
      const grade = c.evaluationLevel || '-';
      const dev = c.scoreDeviation != null ? `${c.scoreDeviation > 0 ? '+' : ''}${c.scoreDeviation}` : '-';
      return [key, `专业:${c.specialty}`, `职称:${c.title || '-'}`, `履职:${grade} 偏离:${dev} 负荷:${c.currentLoadStatus || '-'} 经验:${c.pastProjects}次`].join(' | ');
    });

    const system = this.buildSystemPrompt(extractMode, totalNeeded);
    // 随机模式分数无区分度(恒70)，提高温度让结构分析更自然；择优/匹配需稳定打分，保持低温
    const temperature = extractMode === 'random' ? 0.5 : 0.2;

    const userPrompt =
      `项目名称：${project.name}\n` +
      `采购方式：${project.procurementMethod}${project.procurementType ? '（' + project.procurementType + '）' : ''}\n` +
      `项目概况/范围：${project.scope}\n` +
      (project.budget ? `预算：${project.budget}\n` : '') +
      (manualSpecs ? `已指定专业配额：${manualSpecs}。requiredSpecialties 请直接用这些专业，analysis 围绕它们分析。\n` : '') +
      `\n候选(编号|专业|职称|履职 偏离 负荷 经验)：\n${lines.join('\n')}`;

    let parsed: any;
    try {
      // v4-flash 不支持 response_format:json_object → 走 LlmService.chat() 纯文本 + 手动提取 JSON
      // 不套外层 timeout（LlmService 内部有信号量排队，外层 timeout 会在排队期间提前 reject）
      // 改用 options.timeoutMs 控制单次 HTTP 请求超时
      const start = Date.now();
      this.metrics.llmCalls += 1;
      // 240s/次：长 prompt（全候选列表+多维评分）生成耗时长于普通调用（实测 DeepSeek 可达但 30s 不够）；
      // 内网 CPU 小模型更慢一个量级（10K token prefill ≈ 3 分钟），故 90s→240s（设计 §6.3，2026-10-30）；
      // 低频操作可等待，超时仍有规则引擎兜底。前端直连 :4001 绕过代理超时。
      const raw = await this.llm.chat(system, userPrompt, temperature, undefined, undefined, { timeoutMs: 240_000, retries: 1 });
      this.metrics.lastLatencyMs = Date.now() - start;
      this.metrics.lastModel = this.llm.getModel();
      // 防御性 JSON 提取：优先匹配完整 JSON 块，失败则尝试去掉代码围栏重试
      const json = raw.match(/\{[\s\S]*\}/);
      if (!json) throw new Error('LLM 响应中未找到 JSON');
      parsed = JSON.parse(json[0]);
    } catch (error) {
      this.metrics.llmErrors += 1;
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.warn(`DeepSeek expert-extraction error: ${msg}`);
      throw new Error(`AI 抽取失败：${msg}`);
    }
    if (!parsed) throw new Error('AI 返回数据解析失败（非 JSON 格式）');

      const scoredExperts: LlmExpertScore[] = Array.isArray(parsed.scoredExperts)
        ? parsed.scoredExperts
            .map((s: any) => ({
              id: indexToId.get(String(s.id)) ?? '',
              matchScore: Math.max(0, Math.min(100, Math.round(Number(s.matchScore) || 0))),
              fitSpecialty: String(s.fitSpecialty || '').slice(0, 50),
              reason: String(s.reason || '').slice(0, 200),
            }))
            .filter((s: LlmExpertScore) => s.id)
        : [];

      const requiredSpecialties: LlmSpecialtyQuota[] = Array.isArray(parsed.requiredSpecialties)
        ? parsed.requiredSpecialties
            .map((q: any) => {
              // LLM 行可能带 specialties 相近专业组（有则逐项截长、去重），否则回落单专业
              const primary = String(q.specialty || '').slice(0, 50);
              const list = [...new Set(
                (Array.isArray(q.specialties) ? [primary, ...q.specialties.map((s: any) => String(s || ''))] : [primary])
                  .map(s => s.slice(0, 50).trim())
                  .filter(Boolean),
              )];
              return {
                specialty: list[0] ?? '',
                specialties: list,
                count: Math.max(0, Math.round(Number(q.count) || 0)),
                reason: String(q.reason || '').slice(0, 200),
                companyIds: [] as string[],
              };
            })
            .filter((q: LlmSpecialtyQuota) => q.specialty && q.count > 0)
        : [];

    if (scoredExperts.length === 0 && requiredSpecialties.length === 0) throw new Error('AI 未返回有效评分数据');

    return {
      analysis: String(parsed.analysis || '').slice(0, 800),
      requiredSpecialties,
      scoredExperts,
    };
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

  /** 按抽取模式构建不同的 system prompt */
  private buildSystemPrompt(mode: ExtractMode, totalNeeded: number): string {
    const isRandom = mode === 'random';
    const base = [
      '你是评标委员会组建助手。本次需抽 ' + totalNeeded + ' 人。',
      'requiredSpecialties：推荐专业构成（各专业人数合计≈' + totalNeeded + '），含 specialty/count/reason(≤15字)。',
      // 2026-10-27 选用理由改版（二轮）：理由=「项目评审要点 ↔ 专家专业方向」的关联判断；
      // 专业/职称/履职/偏离/负荷/经验等字段值已在结果表展示——reason 中复述即无效，明令禁止
      'scoredExperts：为每位候选写一句 reason——落到本项目具体评审要点（设备/工艺/技术内容，取自项目概况范围）与该候选专业方向的关联判断，说明其评审能力恰好覆盖本项目需要审什么（≤50字）；禁止罗列或复述表格字段值（专业名原样、职称、履职等级、偏离、负荷、参评次数）；matchScore 恒填 0、fitSpecialty 填其专业。',
      '只输出 JSON：{"analysis":"≤60字","requiredSpecialties":[...],"scoredExperts":[{"id":"e0","matchScore":0,"fitSpecialty":"...","reason":"..."}]}',
    ];

    const modeHint = isRandom
      ? '随机模式：只分析专业结构，不评人优劣；analysis 说明项目需覆盖哪些专业及人数配比，引述"随机抽取保障公平"。'
      : mode === 'merit_best'
        ? '择优模式：分析项目专业需求+候选专家的等级分布与职称结构，说明择优方向；系统将按履职等级/偏离度/经验/负荷综合评分择优录取。'
        : '匹配模式：按专业对口度分析。';

    return [...base, modeHint, '不得编造清单外专家。禁止输出 JSON 以外的任何文字。'].join('\n');
  }

  /** AI 生成通知模板（正选/候补分别生成，简短精炼） */
  /** 组队逻辑总结（2026-11-04）：重进/恢复场景的抽取结果分析——按已分配评审组构成概括组队逻辑。
   *  组长指派在后续「专家组确认」步骤进行，此处不提及组长（2026-11-04 用户裁定）。 */
  async summarizeCommittee(input: {
    project: { name: string; procurementMethod?: string | null; scope?: string | null };
    members: { name: string; role: string; specialty: string; title?: string | null; kind: '专家' | '需求方代表' }[];
  }): Promise<string | undefined> {
    if (!this.llm.getModel() || input.members.length === 0) return undefined;
    const system = [
      '你是采购评标委员会组建助手。根据项目信息与已组建评标委员会名单，写一段 80-150 字的组队逻辑总结。',
      '要求：概括组队构成（正选/候补/需求方代表人数与专业分布）与整体配置特点；不得提及组长或牵头安排（组长在后续步骤另行指派）；只基于给定名单信息，不得虚构资历、评价或未列明的专业；不列电话等隐私信息；直接输出总结正文，不要标题、引号或前后缀。',
    ].join('\n');
    try {
      const text = await this.llm.chat(system, JSON.stringify(input), 0.3, undefined, undefined, { timeoutMs: 60_000, retries: 1 });
      const out = (text || '').trim();
      return out.length > 0 ? out.slice(0, 400) : undefined;
    } catch {
      return undefined;
    }
  }

  async generateNotification(params: {
    projectName: string;
    expertName: string;
    isLead: boolean;
    totalExperts: number;
    extractMode: string;
    openTime: string;
    isAlternate?: boolean;
    projectScope?: string;
  }): Promise<string | null> {
    const isAlt = params.isAlternate ?? false;
    const cacheKey = [params.projectName, isAlt ? 'alt' : 'main', params.totalExperts, params.openTime || ''].join('|');
    const cached = this.notifyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ExpertExtractionAiService.NOTIFY_CACHE_TTL) {
      return cached.content;
    }

    const today = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
    // 正选 vs 候补：完全不同的定位与措辞
    const roleLine = isAlt
      ? '您被选为本项目候补评标专家。若正选专家因故无法参加，将按序递补您参加评标。请确认是否愿意待命。'
      : `您被选为本项目正选评标专家。请务必于收到通知后${rsvpTtlLabel()}内确认是否参加，逾期将自动视为放弃。`;
    const prompt = `撰写评标专家邀请短信通知（纯文本，150-200字，信息完整）。

必须包含的信息：
- 抬头：[[专家姓名]]专家您好！（[[专家姓名]]为占位符，原样输出，不替换）
- 项目名称：${params.projectName}
- 开标时间：${params.openTime || '另行通知'}
- 评标地点：{LOCATION}（{LOCATION} 是占位符，原样输出，禁止翻译、改写或替换为英文）
- 角色与要求：${roleLine}
- 确认方式：正文末尾紧跟" 确认链接（${rsvpTtlLabel()}内有效）：{RSVP_LINK}"（不换行，直接接在正文后面；{RSVP_LINK} 是占位符，原样输出）
- 落款格式（另起两行，居左，不加前导空格）：
  换行后空一行，写：四川省水利发展集团有限公司
  再换行写：${today}
- [[专家姓名]]专家您好！后面必须换行（不要跟正文连在同一行）

格式要求：
- 纯文本，禁止 Markdown、引号、星号
- 不提及其他专家姓名
- 感谢或客套语融入正文末句，不要单独成行
- 语气正式诚恳，信息完整但不啰嗦
- 直接输出通知全文`;

    try {
      this.metrics.llmCalls += 1;
      const start = Date.now();
      const raw = await this.llm.chat(
        '你是一位专业的政府企业采购评审管理专家，擅长撰写正式、诚恳的通知文书。',
        prompt,
        0.5,
        undefined, undefined,
        { timeoutMs: 20_000, retries: 0 },
      );
      this.metrics.lastLatencyMs = Date.now() - start;
      this.metrics.lastModel = this.llm.getModel();
      let content = typeof raw === 'string' ? raw.trim() : '';
      if (!content) return null;
      // 替换地点占位符（避免 LLM 翻译「设计」为 design 等英文）
      content = content.replace(/\{LOCATION\}/g, '四川省水利发展集团有限公司设计公司3楼采购中心开评标室');
      // 占位符校验：模型若漏掉 [[专家姓名]]，自动补默认抬头，保证后续按人替换不失效
      if (!content.includes('[[专家姓名]]')) {
        this.logger.warn('AI 通知缺失 [[专家姓名]] 占位符，已自动补默认抬头');
        content = `[[专家姓名]]专家您好！\n${content}`;
      }
      this.notifyCache.set(cacheKey, { content, at: Date.now() });
      // 缓存上限保护（LRU 近似：淘汰最早一条）
      if (this.notifyCache.size > 200) {
        const oldest = [...this.notifyCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]?.[0];
        if (oldest) this.notifyCache.delete(oldest);
      }
      return content;
    } catch (err) {
      this.metrics.llmErrors += 1;
      this.logger.warn(`DeepSeek notification generation error: ${String(err)}`);
      return null;
    }
  }
}
