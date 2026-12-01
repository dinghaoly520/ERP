import { Injectable, Logger } from '@nestjs/common';
import { LlmService, LlmUsage } from '../../local-ai/llm.service';
import { REQUIREMENT_MATCHING_PROMPT } from '../prompts/requirement-matching.prompt';
import { deterministicSeed } from '../utils';
import { verifyExcerpt, DEFAULT_VERIFY_THRESHOLD } from '../utils/excerpt-verify';
import type { TenderRequirements } from '../types';
import type { RequirementResponse } from '@water-erp/shared';
import { assertInputWithinBudget, estimateInputTokens } from '../utils/token-budget';

interface PageInput { file: string; page: number; text: string }
interface FileIdMap { technical: string | null; business: string | null }

/**
 * 占位符一次性填入：填进去的内容不再被扫描，其中的 $$、$& 等也不当成替换符——
 * 标书正文是不可信内容，不能让它改写提示词的别的部分。
 */
export function fillPrompt(template: string, slots: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (placeholder, key: string) => (key in slots ? slots[key] : placeholder));
}

@Injectable()
export class RequirementMatcherService {
  private readonly logger = new Logger(RequirementMatcherService.name);
  constructor(private llmService: LlmService) {}

  async match(
    req: TenderRequirements,
    pages: PageInput[],
    fileIds: FileIdMap,
    taskId?: string,
    onUsage?: (usage: LlmUsage) => void,
  ): Promise<RequirementResponse[]> {
    const flat = this.flattenRequirements(req); // [{ seq, requirementId(stable), category, tenderContent, isStarred }]
    if (flat.length === 0 || pages.length === 0) return [];
    const threshold = Number(process.env.AI_EXCERPT_VERIFY_THRESHOLD ?? DEFAULT_VERIFY_THRESHOLD);

    // prompt 只给 seq+content+isStarred（不暴露 hash id；LLM 回填小整数 seq 比 hash 可靠）
    // 2026-08-18 分块：33 条条款的单次输出 JSON 曾超 LLM 输出上限被截断（finish_reason=length），
    // 导致 requirementResponses 整表为 0。每批最多 AI_REQ_MATCH_BATCH（默认 11）条，批次间合并。
    const batchSize = Math.max(1, Number(process.env.AI_REQ_MATCH_BATCH ?? '11') || 11);
    const allResponses: Array<{ seq: number; status: any; excerpt: string; file: string | null; page: number | null; confidence: number }> = [];
    for (let i = 0; i < flat.length; i += batchSize) {
      // 标书全文在前、本批条款在后：标书这一段各批都相同，是提示词的前缀，第 2 批起能吃到模型服务的前缀缓存
      // （调序前后判定准确率不变；提示词的排列见 requirement-matching.prompt.ts）
      const prompt = fillPrompt(REQUIREMENT_MATCHING_PROMPT, {
        REQUIREMENTS: JSON.stringify(flat.slice(i, i + batchSize).map((f) => ({ seq: f.seq, content: f.tenderContent, isStarred: f.isStarred }))),
        PAGES: JSON.stringify(pages),
      });
      try {
        // 每批发之前过 token 闸：每一批都带着标书全文，上千页的标书必被模型拒收——
        // 不白发这个请求（也不计用量），记日志后跳过本批，其余批次与后续评分、报告不受影响
        assertInputWithinBudget(estimateInputTokens(prompt));
        const result = await this.llmService.chatJson<{ responses: Array<{ seq: number; status: any; excerpt: string; file: string | null; page: number | null; confidence: number }> }>(
          '你是招投标响应核查专家。',
          prompt, 0, undefined,
          taskId ? deterministicSeed(taskId + ':req-match:' + i) : undefined,
          { onUsage },
        );
        allResponses.push(...(result.responses ?? []));
      } catch (e) {
        // 单批失败不拖垮整体：其余批次结果保留（部分响应好过整表为 0）
        this.logger.warn(`matcher: batch @seq ${i + 1} 失败，跳过: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const bySeq = new Map(flat.map((f) => [f.seq, f]));
    const seenIds = new Set<string>(); // Fix 5: requirementId 去重
    return allResponses
      .map((r): RequirementResponse | null => {
        // Fix 4: 强制 seq 为整数；LLM 偶发返回字符串 seq（如 "3"），Map key 是 number 会导致静默丢失
        const seqNum = Number(r.seq);
        if (!Number.isInteger(seqNum)) {
          this.logger.warn(`matcher: dropped response, non-integer seq=${JSON.stringify(r.seq)}`);
          return null;
        }
        const meta = bySeq.get(seqNum);
        if (!meta) return null; // LLM 回填未知 seq → 丢弃
        const fileId = r.file ? (r.file === 'technical' ? fileIds.technical : r.file === 'business' ? fileIds.business : null) : null;
        // A1：校验 LLM 自报 excerpt 是否真出现在标书页（防页码/摘录幻觉）
        const verify = verifyExcerpt(
          r.excerpt ?? '',
          r.file ?? null,
          typeof r.page === 'number' ? r.page : null,
          pages,
          { threshold },
        );
        const location = fileId && typeof r.page === 'number' ? { fileId, page: r.page } : null;
        // 专家端展示兜底：LLM 未给摘录时回退条款原文前 80 字——避免前端裸显 requirementId 哈希
        const rawExcerpt = (r.excerpt ?? '').trim();
        const excerptFallback = rawExcerpt
          || (meta.tenderContent?.trim()
            ? meta.tenderContent.trim().slice(0, 80) + (meta.tenderContent.trim().length > 80 ? '…' : '')
            : '');
        return {
          requirementId: meta.requirementId,
          category: meta.category,
          tenderContent: meta.tenderContent,
          isStarred: meta.isStarred,
          status: r.status,
          excerpt: excerptFallback,
          location: verify.correctedPage && fileId ? { fileId, page: verify.correctedPage } : location,
          confidence: verify.verified ? (r.confidence ?? 0) : (r.confidence ?? 0) * 0.5,
          verified: verify.verified,
          pageCorrected: !!verify.correctedPage,
        };
      })
      // Fix 5: 按 requirementId 去重（LLM 返回两条同 seq 会产生重复 requirementId 行）
      .filter((x): x is RequirementResponse => {
        if (!x || seenIds.has(x.requirementId)) return false;
        seenIds.add(x.requirementId);
        return true;
      });
  }

  private flattenRequirements(req: TenderRequirements): Array<{ seq: number; requirementId: string; category: any; tenderContent: string; isStarred: boolean }> {
    let seq = 0;
    const take = () => ++seq;
    return [
      ...(req.qualificationRequirements ?? []).map((r) => ({ seq: take(), requirementId: r.id, category: 'qualification' as const, tenderContent: r.content, isStarred: false })),
      ...(req.technicalRequirements ?? []).map((r) => ({ seq: take(), requirementId: r.id, category: 'technical' as const, tenderContent: r.content, isStarred: !!r.isStarred })),
      ...(req.commercialRequirements ?? []).map((r) => ({ seq: take(), requirementId: r.id, category: 'commercial' as const, tenderContent: r.content, isStarred: false })),
    ];
  }
}
