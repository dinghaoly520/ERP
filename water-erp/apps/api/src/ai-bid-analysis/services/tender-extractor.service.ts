// apps/api/src/ai-bid-analysis/services/tender-extractor.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { LlmService, LlmUsage } from '../../local-ai/llm.service';
import {
  TENDER_REQUIREMENTS_CHUNK_PROMPT,
  TENDER_REQUIREMENTS_PROMPT,
} from '../prompts/tender-requirements.prompt';
import { TenderPage, TenderRequirements } from '../types';
import { deterministicSeed } from '../utils';
import { stabilizeRequirements, stableReqId } from '../utils/requirement-id';
import {
  CHUNK_CONCURRENCY,
  TenderChunk,
  chunkLabel,
  planTenderChunks,
} from '../utils/tender-chunks';
import { assertInputWithinBudget, estimateInputTokens } from '../utils/token-budget';

/** 模型对一块的原始输出：字段齐全与否、嵌套形状都不保证 */
export type RawRequirements = Record<string, unknown>;

/** 合并结果：类型里没有的顶层键（如 keyDates）原样保留 */
export type MergedRequirements = TenderRequirements & { [extra: string]: unknown };

/** 归一后不足这个字数的条目不参与「半句并入」（太短的片段几乎被任何长句包含） */
export const CONTAIN_MIN_CHARS = 6;

export interface ChunkedExtractionResult {
  requirements: MergedRequirements;
  /** 全文页数 */
  pages: number;
  /** 实际送出的块数（含超长单页的切片） */
  chunks: number;
  duplicatesRemoved: number;
  exactDuplicates: number;
  containedMerged: number;
}

const SYSTEM_PROMPT = '你是一个专业的招标文件分析专家，负责从招标文件中提取关键信息。';

/** 三个条款清单：清单名 → 派生稳定 id 用的类别名、去重与并入时取「或」的标志 */
const REQUIREMENT_LISTS = {
  qualificationRequirements: { category: 'qualification', flag: 'isRequired' },
  technicalRequirements: { category: 'technical', flag: 'isStarred' },
  commercialRequirements: { category: 'commercial', flag: 'isRequired' },
} as const;
type ListName = keyof typeof REQUIREMENT_LISTS;

/** 没有任何块给出的字段取空值（留 null 会把这里的默认值顶掉） */
const EMPTY_SCORING_RULES = {
  technicalMax: 0,
  commercialMax: 0,
  priceMax: 0,
  technicalWeights: {} as Record<string, number>,
  commercialWeights: {} as Record<string, number>,
  priceMethod: '',
  notes: '',
};

/** 与 stableReqId 同一种归一：去 ★、空白、标点，转小写 */
function normalizeContent(value: unknown): string {
  return String(value ?? '')
    .replace(/[★\s\p{P}]/gu, '')
    .toLowerCase();
}

/** 有实际内容：非 null/undefined；字符串去空白后非空；数组非空；对象至少有一片叶子有内容 */
function hasMeaningfulValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.values(value as object).some(hasMeaningfulValue);
  return true;
}

/**
 * 逐叶取第一个有内容的值：各块给的值里有对象就按键逐个再取（所有块都没给的键不写），
 * 否则取第一个有内容的值；全空返回 null。
 */
function pickFirstMeaningful(values: unknown[]): unknown {
  const objects = values.filter(
    (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v),
  );
  if (!objects.length) return values.find(hasMeaningfulValue) ?? null;
  const out: Record<string, unknown> = {};
  for (const key of new Set(objects.flatMap((o) => Object.keys(o)))) {
    const pick = pickFirstMeaningful(
      objects.map((o) => o[key]).filter((v) => v !== undefined),
    );
    if (pick !== null && pick !== undefined) out[key] = pick;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 合并各块的提取结果：
 * 1. 每块归一——三个条款数组不是数组就当空数组，条目缺正文或正文不是非空字符串的跳过，
 *    id 一律按正文重新派生（跨块的同一条款归一后 id 相同）；
 * 2. 按 id 去重——留先出现者，标志取「或」（相邻块有重叠，同一条款会被提取两次）；
 * 3. 半句并入（只在同一类别内）——正文被另一条逐字包含的条目不单独保留，留长的那条，
 *    标志沿包含链向上传（页边界把一句话切成两半时，两半各自成了一条）；
 * 4. 其余顶层字段取第一个有实际内容的值（对象逐叶取，空壳对象不会顶掉后面的真实值）。
 */
export function mergeChunkResults(chunks: Array<RawRequirements | null | undefined>): {
  requirements: MergedRequirements;
  duplicatesRemoved: number;
  exactDuplicates: number;
  containedMerged: number;
} {
  const objects = chunks.filter((c): c is RawRequirements => !!c && typeof c === 'object');
  const lists = Object.entries(REQUIREMENT_LISTS) as Array<
    [ListName, (typeof REQUIREMENT_LISTS)[ListName]]
  >;
  const collected: Record<ListName, Array<Record<string, unknown>>> = {
    qualificationRequirements: [],
    technicalRequirements: [],
    commercialRequirements: [],
  };
  let exactDuplicates = 0;
  let containedMerged = 0;

  // 1. 每块归一
  for (const raw of objects) {
    for (const [list, { category }] of lists) {
      const items = raw[list];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const content = (item as Record<string, unknown>).content;
        if (typeof content !== 'string' || !content.trim()) continue;
        collected[list].push({ ...item, id: stableReqId(category, content) } as Record<string, unknown>);
      }
    }
  }

  const mergedLists = {} as Record<ListName, Array<Record<string, unknown>>>;
  for (const [list, { flag }] of lists) {
    // 2. 按 id 去重，留先出现者（Map 保持首次出现的顺序）
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of collected[list]) {
      const first = byId.get(item.id as string);
      if (first) {
        exactDuplicates++;
        if (item[flag] === true) first[flag] = true;
      } else {
        byId.set(item.id as string, item);
      }
    }
    const items = [...byId.values()];
    const mergedAway = new Set<Record<string, unknown>>();
    if (items.length > 1) {
      // 3. 半句并入：按归一后的长度从短到长处理，短的那条只可能被更长的包含
      const norm = items.map((it) => normalizeContent(it.content));
      const order = items.map((_, i) => i).sort((x, y) => norm[x].length - norm[y].length);
      const hostOf = new Map<number, number>();
      order.forEach((i, pos) => {
        if (norm[i].length < CONTAIN_MIN_CHARS) return;
        const host = order.slice(pos + 1).find((j) => norm[j].includes(norm[i]));
        if (host !== undefined) hostOf.set(i, host);
      });
      // 标志沿包含链向上传：短的先处理，轮到它时已经带上了更短者的标志
      order.forEach((i) => {
        const host = hostOf.get(i);
        if (host !== undefined && items[i][flag] === true) items[host][flag] = true;
      });
      containedMerged += hostOf.size;
      for (const i of hostOf.keys()) mergedAway.add(items[i]);
    }
    mergedLists[list] = items.filter((it) => !mergedAway.has(it));
  }

  // 4. 其余顶层字段取第一个有内容的值
  const merged: Record<string, unknown> = {
    projectName: '',
    projectType: '',
    priceEvaluationMethod: '',
    scoringRules: { ...EMPTY_SCORING_RULES },
    ...mergedLists,
  };
  const listNames: ReadonlySet<string> = new Set<string>(Object.keys(REQUIREMENT_LISTS));
  const otherKeys = new Set(objects.flatMap((o) => Object.keys(o)).filter((k) => !listNames.has(k)));
  for (const key of otherKeys) {
    const pick = pickFirstMeaningful(objects.map((o) => o[key]));
    if (pick === null || pick === undefined) continue;
    if (key === 'scoringRules') {
      if (typeof pick === 'object' && !Array.isArray(pick)) {
        merged.scoringRules = { ...EMPTY_SCORING_RULES, ...(pick as Record<string, unknown>) };
      }
      continue;
    }
    merged[key] = pick;
  }

  return {
    requirements: merged as MergedRequirements,
    duplicatesRemoved: exactDuplicates + containedMerged,
    exactDuplicates,
    containedMerged,
  };
}

function excerptOf(chunk: TenderChunk): string {
  return chunk.pages.map((p) => `【第${p.page}页】\n${p.text}`).join('\n\n');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class TenderExtractorService {
  private readonly logger = new Logger(TenderExtractorService.name);

  /** 失败的块补发前等待的时间（毫秒） */
  private retryDelayMs = 5000;

  constructor(private llmService: LlmService) {}

  /** 整份文件一次送出（小文件，或分块开关关闭时） */
  async extract(
    text: string,
    taskId?: string,
    onUsage?: (usage: LlmUsage) => void,
  ): Promise<TenderRequirements> {
    this.logger.log('Extracting tender requirements...');

    // 占位符用函数形式替换：正文里的 $&、$$、$` 不会被当成替换模式
    const prompt = TENDER_REQUIREMENTS_PROMPT.replace('{{TENDER_TEXT}}', () => text);

    const result = await this.llmService.chatJson<TenderRequirements>(
      SYSTEM_PROMPT,
      prompt,
      0,
      undefined,
      taskId ? deterministicSeed(taskId + ':tender-extract') : undefined,
      { onUsage },
    );

    this.logger.log(`Extracted ${result.qualificationRequirements?.length || 0} qualification requirements`);
    this.logger.log(`Extracted ${result.technicalRequirements?.length || 0} technical requirements`);

    return stabilizeRequirements(result);
  }

  /**
   * 按页分块、并发提取、归一合并（上千页的文件整份单发会被模型拒收）。
   * 先把每一块的提示词全部拼好并逐块过 token 闸，全部通过才发第一块——任何一块超窗都在零调用时失败。
   * 失败的块等 retryDelayMs 后原位补发一轮（同下标 = 同种子）；仍有失败则抛出块序靠前的那个错误。
   */
  async extractChunked(
    pages: TenderPage[],
    clarificationsText?: string | null,
    taskId?: string,
    onUsage?: (usage: LlmUsage) => void,
  ): Promise<ChunkedExtractionResult> {
    const startedAt = Date.now();
    const chunks = planTenderChunks(pages);
    const clarifications = clarificationsText?.trim()
      ? `\n\n=== 澄清答疑 ===\n${clarificationsText.trim()}`
      : '';
    const prompts = chunks.map((chunk, i) =>
      TENDER_REQUIREMENTS_CHUNK_PROMPT.replace('{{POSITION}}', () => chunkLabel(chunk, pages.length))
        .replace('{{EXCERPT}}', () => excerptOf(chunk) + (i === chunks.length - 1 ? clarifications : '')),
    );
    for (const prompt of prompts) {
      assertInputWithinBudget(estimateInputTokens(prompt));
    }

    const results: Array<RawRequirements | null | undefined> = new Array(chunks.length).fill(undefined);
    const failed = new Array<boolean>(chunks.length).fill(false);
    const errors: unknown[] = new Array(chunks.length).fill(undefined);

    const runBatch = async (indexes: number[]): Promise<void> => {
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < indexes.length) {
          const i = indexes[cursor++];
          try {
            results[i] = await this.llmService.chatJson<RawRequirements>(
              SYSTEM_PROMPT,
              prompts[i],
              0,
              undefined,
              taskId ? deterministicSeed(`${taskId}:tender-chunk:${i}`) : undefined,
              { onUsage },
            );
          } catch (err) {
            failed[i] = true;
            errors[i] = err;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CHUNK_CONCURRENCY, indexes.length) }, worker),
      );
    };

    await runBatch(chunks.map((_, i) => i));
    const failedIndexes = (): number[] => failed.flatMap((f, i) => (f ? [i] : []));
    let failedNow = failedIndexes();
    if (failedNow.length) {
      this.logger.warn(
        `招标条款分块提取有 ${failedNow.length}/${chunks.length} 块失败（第 ${failedNow
          .map((i) => i + 1)
          .join('、')} 块），${this.retryDelayMs}ms 后补发一轮`,
      );
      if (this.retryDelayMs > 0) await sleep(this.retryDelayMs);
      for (const i of failedNow) failed[i] = false;
      await runBatch(failedNow);
      failedNow = failedIndexes();
      if (failedNow.length) {
        throw errors[failedNow[0]];
      }
    }

    const merged = mergeChunkResults(results);
    this.logger.log(
      `招标条款分块提取完成：${pages.length} 页 / ${chunks.length} 块；条款 ${
        merged.requirements.qualificationRequirements.length +
        merged.requirements.technicalRequirements.length +
        merged.requirements.commercialRequirements.length
      } 条（跨块去重 ${merged.exactDuplicates}、半句并入 ${merged.containedMerged}），用时 ${
        Date.now() - startedAt
      } ms`,
    );
    return {
      requirements: merged.requirements,
      pages: pages.length,
      chunks: chunks.length,
      duplicatesRemoved: merged.duplicatesRemoved,
      exactDuplicates: merged.exactDuplicates,
      containedMerged: merged.containedMerged,
    };
  }
}
