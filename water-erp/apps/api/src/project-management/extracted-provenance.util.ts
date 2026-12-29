/** 提取出处留痕（2026-12-29 spec §3.1）：统一提取服务给每个字段标的来路（逐字摘录/归一/构建）与依据
 *  （quote、note）随提取值落库，事后可追查「这个值是哪一版提示词、照哪段原文、怎么来的」。
 *
 *  落 SystemConfig 键值表、一个项目一行（键 `pmi:ai-provenance:<项目 id>`），载荷：
 *    { extractedFields: { [阶段键]: { [字段名]: { provenance, quote?, note?, promptVersion, at } } } }
 *  项目管理项没有可挂的 Json 列（只有终止留痕的 terminationSnapshot），本批不加迁移（spec §7）；
 *  同模块的合同校验结论（`pmi:contract-verify:<项目>:r<轮次>`）是同款落法——行不随项目级联，与它一致。 */
import { Logger } from '@nestjs/common';
import type { ExtractedFieldValue } from './ai-field-extract.service';
import { EXTRACTION_PROMPT_VERSION } from './prompts/extraction.prompt';
import type { PrismaService } from '../prisma/prisma.service';

const logger = new Logger('ExtractedProvenance');

/** 出处条目（响应体 fieldProvenance 的每一项）：provenance 必带，quote、note 留空的不带键 */
export type FieldProvenance = Pick<ExtractedFieldValue, 'provenance' | 'quote' | 'note'>;

/** 落库的条目：比响应体那三项多带提示词版本与留痕时刻 */
export type ExtractedProvenanceRecord = FieldProvenance & { promptVersion: string; at: string };

/** quote、note 的上限。统一提取服务不设长度上限，落库与响应体之前只截不判（先例：资格条款的 sourceExcerpt 截 500） */
export const PROVENANCE_QUOTE_MAX_CHARS = 500;
export const PROVENANCE_NOTE_MAX_CHARS = 300;

export function fieldProvenanceOf(entry: ExtractedFieldValue): FieldProvenance {
  const out: FieldProvenance = { provenance: entry.provenance };
  if (entry.quote) out.quote = entry.quote.slice(0, PROVENANCE_QUOTE_MAX_CHARS);
  if (entry.note) out.note = entry.note.slice(0, PROVENANCE_NOTE_MAX_CHARS);
  return out;
}

export function extractedProvenanceKey(projectId: string): string {
  return `pmi:ai-provenance:${projectId}`;
}

type StoredFields = Record<string, Record<string, ExtractedProvenanceRecord>>;
type StoredPayload = { extractedFields?: StoredFields };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 把一批条目并进项目的出处留痕：只动本阶段这几个字段，别的阶段、本阶段别的字段、载荷里别的键原样保留。
 *  读-改-写，不用 Json 路径函数（金仓的 jsonb_set 缺中间键时静默无操作）。一批条目共用一个留痕时刻。 */
export async function recordExtractedProvenance(
  db: Pick<PrismaService, 'systemConfig'>,
  projectId: string,
  stageKey: string,
  entries: Record<string, ExtractedFieldValue>,
  now: Date = new Date(),
): Promise<void> {
  const key = extractedProvenanceKey(projectId);
  let stored: StoredPayload = {};
  const row = await db.systemConfig.findUnique({ where: { key } });
  if (row) {
    try {
      const parsed: unknown = JSON.parse(row.value);
      // 不是对象（数组、字符串、数字）与解析不了的一样按空载荷：没有可以合并的键
      if (isRecord(parsed)) stored = parsed as StoredPayload;
    } catch {
      logger.warn(`出处留痕载荷损坏，按空载荷重写：${key}`);
    }
  }
  const at = now.toISOString();
  const records: Record<string, ExtractedProvenanceRecord> = {};
  for (const [name, entry] of Object.entries(entries)) {
    records[name] = { ...fieldProvenanceOf(entry), promptVersion: EXTRACTION_PROMPT_VERSION, at };
  }
  const next: StoredPayload = {
    ...stored,
    extractedFields: { ...stored.extractedFields, [stageKey]: { ...stored.extractedFields?.[stageKey], ...records } },
  };
  const value = JSON.stringify(next);
  // 首败重试一次：并发 upsert 撞唯一键（P2002）是瞬时态，重跑即走 update 分支
  for (let attempt = 0; ; attempt++) {
    try {
      await db.systemConfig.upsert({ where: { key }, create: { key, value }, update: { value } });
      return;
    } catch (e) {
      if (attempt === 0) continue;
      throw e;
    }
  }
}
