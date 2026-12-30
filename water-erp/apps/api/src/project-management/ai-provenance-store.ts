/** 提取出处留痕（2026-12-29 spec §3.1）：统一提取服务给每个字段标的来路（逐字摘录/归一/构建）与依据
 *  （quote、note）随提取值落库，事后可追查「这个值是哪一版提示词、哪个模型、照哪段原文、怎么来的」。
 *
 *  落 SystemConfig 键值表、一个项目一行（键 `pmi:ai-provenance:<项目 id>`），载荷：
 *    { extractedFields: { [场景键]: { [字段名]: { provenance, quote?, note?, promptVersion, at, model?, applied? } } } }
 *  `applied` 只在「提取到了、值没有写进字段」的条目上出现（false）——见 ExtractedProvenanceRecord。
 *  场景键是阶段键（INITIATION、AWARD_DECISION…）或别的场景（各提取入口自定），彼此互不干扰。
 *  项目管理项没有可挂的 Json 列（只有终止留痕的 terminationSnapshot），本批不加迁移（spec §7；2026-12-29 裁定）；
 *  同模块的合同校验结论（`pmi:contract-verify:<项目>:r<轮次>`）是同款落法——行不随项目级联，与它一致。
 *  各提取入口的落库都走这里，勿在 service 里各写一份。 */
import { Logger } from '@nestjs/common';
import type { ExtractedFieldValue } from './ai-field-extract.service';
import { EXTRACTION_PROMPT_VERSION } from './prompts/extraction.prompt';
import type { PrismaService } from '../prisma/prisma.service';

const logger = new Logger('ExtractedProvenance');

/** 出处条目（响应体 fieldProvenance 的每一项）：provenance 必带，quote、note 留空的不带键 */
export type FieldProvenance = Pick<ExtractedFieldValue, 'provenance' | 'quote' | 'note'>;

/** 落库的条目：比响应体那三项多带提示词版本与留痕时刻；模型名取得到才带 `model`。
 *  取不到的、以及加 `model` 之前落库的旧条目都没有这一个键，不回填——读的一侧要按可选对待。
 *  `applied: false`＝这一条只记提取事实，值没有写进字段——文书里的值还不是定局，或这一步不是它的合法写入时点
 *  （如开标评标步骤的评标报告里排名第一的中标候选人：是候选，不是定标事实，2026-10-16 用户收口的写入时点里
 *  没有评标报告）。没有这个键＝写进去了；条目里永远不出现 `applied: true`，类型就此收窄。同样按可选对待，
 *  旧条目不带、不回填。 */
export type ExtractedProvenanceRecord = FieldProvenance & { promptVersion: string; at: string; model?: string; applied?: false };

/** quote、note 的上限。统一提取服务不设长度上限，落库与响应体之前只截不判（先例：资格条款的 sourceExcerpt 截 500） */
export const PROVENANCE_QUOTE_MAX_CHARS = 500;
export const PROVENANCE_NOTE_MAX_CHARS = 300;

export function fieldProvenanceOf(entry: ExtractedFieldValue): FieldProvenance {
  const out: FieldProvenance = { provenance: entry.provenance };
  if (entry.quote) out.quote = entry.quote.slice(0, PROVENANCE_QUOTE_MAX_CHARS);
  if (entry.note) out.note = entry.note.slice(0, PROVENANCE_NOTE_MAX_CHARS);
  return out;
}

/** 条目里记哪个模型：统一提取服务实际用的那个（`LlmService.getModel()`）优先；取不到退到环境变量里的模型名；
 *  都没有就回 null，条目不带 `model` 键（与提取服务汇总行的「未配置」是同一个意思）。空串与纯空白都算没有。
 *  不写死缺省值——模型名是事实，猜不出来就留空。 */
export function provenanceModelName(
  model: string | null | undefined,
  env: { DEEPSEEK_MODEL?: string | null | undefined } = process.env,
): string | null {
  const name = (value: string | null | undefined) => (value ?? '').trim();
  return name(model) || name(env.DEEPSEEK_MODEL) || null;
}

export function extractedProvenanceKey(projectId: string): string {
  return `pmi:ai-provenance:${projectId}`;
}

/** 落库条目：出处三项（截断）加提示词版本与留痕时刻；模型名取得到才带；只提不写的带 `applied: false`（写进去了的不带键） */
export function provenanceRecordOf(
  entry: ExtractedFieldValue,
  meta: { model: string | null; now: Date; applied?: false },
): ExtractedProvenanceRecord {
  const record: ExtractedProvenanceRecord = { ...fieldProvenanceOf(entry), promptVersion: EXTRACTION_PROMPT_VERSION, at: meta.now.toISOString() };
  if (meta.model) record.model = meta.model;
  if (meta.applied === false) record.applied = false;
  return record;
}

/** 读—合并—写最多试几轮：正常一轮就成；读与写之间有人插进来才需要重来 */
const MAX_WRITE_ATTEMPTS = 5;

type StoredFields = Record<string, Record<string, ExtractedProvenanceRecord>>;
type StoredPayload = { extractedFields?: StoredFields };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 把一批条目并进项目的出处留痕。深合并、保已有键：载荷里别的键、别的场景、本场景别的字段原样保留；
 *  同一场景同一字段以新条目为准（条目是整体，不逐键合并——新旧两次提取的 quote、note 不该拼在一起）。
 *  不用 Json 路径函数（金仓的 jsonb_set 缺中间键时静默无操作）。一批条目共用一个留痕时刻。
 *  db 只传顶层 prisma 客户端，勿传事务客户端——事务里建行一旦撞唯一键，整笔事务就被置为失败，
 *  后面的重读、重写全都报错，重试走不通（复审探针实证）。条目传统一提取服务的原始结果，截断、提示词版本、模型名与时刻在这里加。
 *  模型名传 `provenanceModelName(…)` 的结果（取不到是 null，条目就不带）；时刻不给取当前。
 *  `extractedOnly` 是这一批里只提不写的字段名：它们的条目带 `applied: false`（调用方只提了、没有落值）；
 *  名单里有而不在这一批条目里的字段名不起作用。
 *  合并时只提不写的来件不覆盖该场景该字段已有的任何条目（2026-12-30 审查 I-1 裁定甲：已写入的出处是载荷，
 *  候选是旁证）；带写入语义的来件（无 applied 键）照常最新覆盖。
 *
 *  写法是「读—合并—条件更新」，不用 upsert：本机库上核过，Prisma 的 upsert 生成的是
 *  INSERT … ON CONFLICT DO UPDATE——两个任务并发首写时，后到者会把先到者刚写进去的条目整条覆盖，而且不报错，
 *  想靠「撞唯一键再重试」来补救根本走不到。条件更新带着读到的旧值（WHERE value = 旧值）：值变了就落空（count 0），
 *  那就重读那一行、重新合并再写。建行撞唯一键同理。 */
export async function recordExtractedProvenance(
  db: Pick<PrismaService, 'systemConfig'>,
  projectId: string,
  sceneKey: string,
  entries: Record<string, ExtractedFieldValue>,
  meta: { model: string | null; now?: Date; extractedOnly?: readonly string[] },
): Promise<void> {
  const key = extractedProvenanceKey(projectId);
  const records: Record<string, ExtractedProvenanceRecord> = {};
  const entryMeta = { model: meta.model, now: meta.now ?? new Date() };
  for (const [name, entry] of Object.entries(entries)) {
    // 只提不写字段的条目带 applied: false；写进去了的不带键——boolean 不能直接给（条目里永远不出现 true）
    const applied = meta.extractedOnly?.includes(name) ? false : undefined;
    records[name] = provenanceRecordOf(entry, { ...entryMeta, applied });
  }

  for (let attempt = 1; ; attempt++) {
    const row = await db.systemConfig.findUnique({ where: { key } });
    if (!row) {
      // 行还不存在：直接建。并发首写时后到者会撞唯一键——重走一轮，读到先到者写的那一行再合并
      try {
        await db.systemConfig.create({ data: { key, value: JSON.stringify({ extractedFields: { [sceneKey]: records } }) } });
        return;
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code !== 'P2002' || attempt >= MAX_WRITE_ATTEMPTS) throw e;
        continue;
      }
    }
    const next = JSON.stringify(mergeRecords(parseStored(row.value, key), sceneKey, records));
    const { count } = await db.systemConfig.updateMany({ where: { key, value: row.value }, data: { value: next } });
    if (count > 0) return;
    if (attempt >= MAX_WRITE_ATTEMPTS) {
      throw new Error(`出处留痕写入冲突，重试 ${MAX_WRITE_ATTEMPTS} 轮仍落空：${key}`);
    }
  }
}

/** 读出来的载荷：不是对象（数组、字符串、数字）与解析不了的一样按空载荷——没有可以合并的键；解析不了的另记一条告警 */
function parseStored(value: string, key: string): StoredPayload {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? (parsed as StoredPayload) : {};
  } catch {
    logger.warn(`出处留痕载荷损坏，按空载荷重写：${key}`);
    return {};
  }
}

/** 把这批条目并进已有载荷：三层都保留已有键，同一场景的同一字段被新条目替换——唯一的例外是只提不写的来件
 *  （applied: false，候选）：该字段已有条目时跳过，不覆盖（见 recordExtractedProvenance 的说明） */
function mergeRecords(stored: StoredPayload, sceneKey: string, records: Record<string, ExtractedProvenanceRecord>): StoredPayload {
  const existing = stored.extractedFields?.[sceneKey];
  const merged: Record<string, ExtractedProvenanceRecord> = { ...existing };
  for (const [name, record] of Object.entries(records)) {
    if (record.applied === false && existing?.[name] !== undefined) continue;
    merged[name] = record;
  }
  return {
    ...stored,
    extractedFields: { ...stored.extractedFields, [sceneKey]: merged },
  };
}
