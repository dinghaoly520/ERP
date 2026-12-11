import { Injectable } from '@nestjs/common';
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
    try {
      assertInputWithinBudget(estimateInputTokens(text));
      raw = await this.callLlm(text);
    } catch (err) {
      if (!(err instanceof ContextOverflowError)) throw err;
      // 超出单次输入预算 → 分块提取：逐块调用，按归一化内容去重合并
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
