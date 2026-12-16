import { Injectable, Logger } from '@nestjs/common';
import { LlmService } from '../../local-ai/llm.service';

export interface ExtractedFields {
  budgetAmount?: number;
  announcementDate?: string;
  deadlineDate?: string;
  publicityDays?: number;
  bidBondPercent?: number;
  performanceBondPercent?: number;
  clarificationLeadDays?: number;
  expertPanelSize?: number;
  bidValidDays?: number;
  warrantyMonths?: number;
  procurementMethod?: string;
  hasRenewalJustification?: boolean;
  hasPublicAnnouncement?: boolean;
  hasTechnicalRequirements?: boolean;
  hasEvaluationCriteria?: boolean;
  documentType?: string;
  [key: string]: unknown;
}

const FIELD_EXTRACTION_PROMPT = `你是一个采购文件字段提取专家。从提供的采购招标文件文本中提取以下结构化字段，以 JSON 格式输出：

{
  "budgetAmount": 预算/估算金额数值（单位：元，如50万填500000），
  "publicityDays": 公示期天数（整数），
  "bidBondPercent": 投标保证金比例（纯数字百分数，2%填2，勿填"2%"或0.02），
  "performanceBondPercent": 履约保证金比例（口径同上），
  "clarificationLeadDays": 澄清/答疑须在截止前多少天提出的整数天数（如"截止15日前"填15），
  "expertPanelSize": 评标委员会人数（整数，如5人以上单数填5），
  "bidValidDays": 投标有效期天数（整数，如90日填90），
  "warrantyMonths": 质保期月数（整数；文档以年计则换算为月），
  "announcementDate": "公告发布时间（日期格式 YYYY-MM-DD）",
  "deadlineDate": "投标截止时间（日期格式 YYYY-MM-DD）",
  "procurementMethod": "采购方式，如公开招标、邀请招标、谈判采购、询价、单一来源",
  "hasRenewalJustification": 是否包含续约必要性说明（boolean），
  "hasPublicAnnouncement": 是否发布了公示（boolean），
  "hasTechnicalRequirements": 是否包含完整技术要求（boolean），
  "hasEvaluationCriteria": 是否包含评分标准（boolean），
  "documentType": "文件类型，如采购公告、招标文件、投标文件、合同、评标报告"
}

注意：
- 所有数值字段一律输出纯数字（不带单位、引号、百分号）
- 如果某个字段无法从文档中确定，则不包含该字段。不要编造信息
- 采购公告类文档通常不含招标文件/合同字段（质保期、评标委员会人数等），缺失是正常的，不要硬填`;

@Injectable()
export class FieldExtractorService {
  constructor(private llm: LlmService) {}

  async extract(
    documentContent: string,
    signal?: AbortSignal,
  ): Promise<ExtractedFields> {
    const chunks = this.splitDocument(documentContent);
    const merged: ExtractedFields = {};

    for (const chunk of chunks) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const fields = await this.llm.chatJson<ExtractedFields>(
          FIELD_EXTRACTION_PROMPT,
          `以下是待审文件内容（第${chunk.index}/${chunks.length}部分）：\n\n${chunk.content}`,
          0,
          signal,
        );
        this.mergeFields(merged, fields);
      } catch (e) {
        new Logger(FieldExtractorService.name).warn(
          `Field extraction failed for chunk ${chunk.index}/${chunks.length}: ${String(e).slice(0, 200)}`,
        );
      }
    }

    return merged;
  }

  private splitDocument(
    text: string,
  ): Array<{ index: number; content: string }> {
    const CHUNK_SIZE = 15000;
    if (text.length <= CHUNK_SIZE) {
      return [{ index: 1, content: text }];
    }

    const chunks: Array<{ index: number; content: string }> = [];
    let start = 0;
    let index = 1;

    while (start < text.length) {
      let end = Math.min(start + CHUNK_SIZE, text.length);
      if (end < text.length) {
        const breakPoint = text.lastIndexOf('\n\n', end);
        if (breakPoint > start + CHUNK_SIZE / 2) end = breakPoint;
      }
      chunks.push({ index, content: text.slice(start, end) });
      start = end;
      index++;
    }

    return chunks;
  }

  private mergeFields(target: ExtractedFields, source: ExtractedFields): void {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || value === null) continue;
      const existing = target[key];
      // Prefer non-undefined values; for booleans, prefer true
      if (existing === undefined) {
        target[key] = value;
      } else if (typeof value === 'boolean' && value === true) {
        target[key] = true;
      }
    }
  }

}
