import { Injectable, Logger } from '@nestjs/common';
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
   专家智能抽取 — LLM 解释引擎（统一走 LlmService 网关，2026-12-18 AI 解释与抽签解耦）
   中选名单由调用方的确定层（规则评分+模式驱动抽签）落定后，AI 只负责解释：
   组队分析 + 每位中选/候补的选用理由（explainSelection，永不抛错，逐条容错）。
 */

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
