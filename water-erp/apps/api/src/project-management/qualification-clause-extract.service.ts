import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { TenderTextService } from '../local-ai/tender-text.service';
import { LlmService } from '../local-ai/llm.service';
import { assertInputWithinBudget, ContextOverflowError, estimateInputTokens } from '../ai-bid-analysis/utils/token-budget';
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
type LlmExtractReply = { none: true; items: [] } | { none: false; items: LlmClause[] };

@Injectable()
export class QualificationClauseExtractService {
  constructor(
    private readonly tenderText: TenderTextService,
    private readonly llm: LlmService,
  ) {}

  async extract(pmiId: string, sourceAttachmentId?: string): Promise<QualificationClauseExtractResult> {
    const src = await this.tenderText.getTenderTextByPmiItem(pmiId, sourceAttachmentId);
    if (!src?.attachmentId) return { status: 'no_source' };
    if (!src.text || !src.text.trim()) {
      // 有附件但未取到正文：不伪装成「未识别到资格条件」，走失败路径供前端提示原因并重试
      throw new UnprocessableEntityException({
        code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED',
        error: '未能读取采购文件正文内容，请重试',
      });
    }
    const text = src.text;
    let raw: LlmClause[];
    let explicitNone = false;
    try {
      assertInputWithinBudget(estimateInputTokens(text));
      const reply = await this.callLlm(text);
      explicitNone = reply.none;
      raw = reply.items;
    } catch (err) {
      if (!(err instanceof ContextOverflowError)) throw err;
      // 超出单次输入预算 → 分块提取：逐块调用，按归一化内容去重合并；
      // 仅全部块都显式声明 { none: true } 才算 not_found，其余零条结果走失败路径
      raw = [];
      const seen = new Set<string>();
      let allNone = true;
      for (let off = 0; off < text.length; off += CHUNK_CHARS - CHUNK_OVERLAP) {
        const chunk = text.slice(off, off + CHUNK_CHARS);
        assertInputWithinBudget(estimateInputTokens(chunk));
        const reply = await this.callLlm(chunk);
        if (!reply.none) allNone = false;
        for (const it of reply.items) {
          if (!it || typeof it !== 'object') continue;
          const key = normalizeForSourceMatch(String(it.content ?? ''));
          if (key && !seen.has(key)) { seen.add(key); raw.push(it); }
        }
        if (off + CHUNK_CHARS >= text.length) break;
      }
      explicitNone = allNone;
    }

    if (explicitNone && raw.length === 0) return { status: 'not_found' };

    const norm = normalizeForSourceMatch(text);
    const items = raw
      .filter((it): it is LlmClause => Boolean(it) && typeof it === 'object')
      .map((it) => ({
        content: String(it.content ?? '').trim(),
        sourceExcerpt: it.sourceExcerpt != null ? String(it.sourceExcerpt).slice(0, 500) : undefined,
        sourcePage: Number.isFinite(Number(it.sourcePage)) && Number(it.sourcePage) >= 1 ? Number(it.sourcePage) : null,
      }))
      .filter((it) => it.content.length > 0)
      .slice(0, MAX_CLAUSES);
    if (items.length === 0) {
      // 仅 LLM 显式返回 { none: true } 才归 not_found；空 items／非结构化输出走失败路径供前端重试
      throw new UnprocessableEntityException({
        code: 'QUALIFICATION_CLAUSE_EXTRACT_FAILED',
        error: '未能从采购文件提取出资格条件，请重试',
      });
    }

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

  private async callLlm(text: string): Promise<LlmExtractReply> {
    const ai = await this.llm.chatJson<{ items?: LlmClause[]; none?: boolean }>(
      '你是采购文件审查员，只做「资格条件」的定位与逐字抄录，严格按指定 json 结构输出，不添加任何解释。',
      // 占位符用函数形式替换：采购文件正文里的 $&、$$、$`、$' 不会被当成替换模式（对齐 tender-extractor 先例）
      QUALIFICATION_CLAUSES_PROMPT.replace('{{TENDER_TEXT}}', () => text),
      0,
    );
    if (!ai || typeof ai !== 'object') return { none: false, items: [] };
    if ((ai as { none?: boolean }).none === true) return { none: true, items: [] };
    return { none: false, items: Array.isArray(ai.items) ? ai.items : [] };
  }
}
