import { Injectable, Logger } from '@nestjs/common';
import { LlmCallOptions, LlmService } from '../local-ai/llm.service';
import { extractFieldsPrompt, EXTRACTION_PROMPT_VERSION, FieldSpec } from './prompts/extraction.prompt';

/** 统一字段提取（2026-12-29 spec §3.1）：一次模型调用按字段规格取齐一组字段，每个值带出处标注。
 *
 *  - 模型输出先过形状校验；有问题就带着问题清单请模型修正一次（自修复）。只重判首轮有问题的字段——
 *    首轮已通过的字段原样保留，重试把它们漏掉或改坏都不影响；
 *  - 两轮仍有问题的字段、模型调用失败：置未取到（value=null、provenance='none'），不抛错——
 *    提取跑在上传后的后台任务与限时等待的接口里，失败只该留下日志；
 *  - 「模型自报未取到」与「两轮校验不过置未取到」在返回值上都是 none，靠日志区分：汇总行分来源计数，
 *    校验不过另记一行告警带问题清单。 */

/** 单个字段的提取结果。value 恒为字符串（number 类型也字符串化）或 null。provenance 说明值的来路：
 *  verbatim=原文逐字拾取；normalized=值在原文可见、只换算了格式；inferred=原文缺失或有错、依上下文构建；
 *  none=未取到。quote/note 没给或留空时不带该键。 */
export type ExtractedFieldValue = {
  value: string | null;
  provenance: 'verbatim' | 'normalized' | 'inferred' | 'none';
  quote?: string | null;
  note?: string | null;
};

export interface ExtractFieldsOptions {
  /** 文档说明（如「立项申请表」），进 user 段开头，帮模型认字段 */
  context?: string;
  /** 单次模型调用的超时，默认 60 秒 */
  timeoutMs?: number;
  /** 输出预算；不传走 LlmService 的默认值 */
  maxTokens?: number;
}

type Provenance = ExtractedFieldValue['provenance'];
type FieldProblems = Record<string, string[]>;

const PROVENANCES: readonly Provenance[] = ['verbatim', 'normalized', 'inferred', 'none'];
/** date 值含一个可解析的年月日就认（YYYY年M月D日、YYYY年M月D日H:MM、YYYY-MM-DD，分隔符 - / . 与年月 都行）；
 *  不校验月、日的取值范围 */
const DATE_LIKE = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/;
/** number 值的合法字符串形态：纯数字，可带正负号与小数点。不能只拿 Number.isFinite(Number(s)) 判——
 *  Number('') 是 0、Number('0x10') 是 16，空串与十六进制会被当成数字放过去 */
const PURE_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
/** 提取要的是稳定的结果，温度压到接近 0 */
const TEMPERATURE = 0.1;
const DEFAULT_TIMEOUT_MS = 60_000;
/** 模型调用自身的重试预算（坏 JSON、截断、限流由 LlmService 重试）；形状问题的自修复另算，只一次 */
const LLM_RETRIES = 1;
const PREVIEW_CHARS = 40;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 留空的几种形态等价：缺键、null、空串、纯空白都算没给；给了就去首尾空白 */
function textOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s : null;
}

/** 问题清单里引用模型给的值：压掉换行（日志一行一条）、截到 40 字 */
function preview(v: string): string {
  const s = v.replace(/\s+/g, ' ');
  return s.length > PREVIEW_CHARS ? `${s.slice(0, PREVIEW_CHARS)}…` : s;
}

function shapeOf(v: unknown): string {
  if (v === null || v === undefined) return '空值';
  if (Array.isArray(v)) return '数组';
  if (typeof v === 'object') return '对象';
  if (typeof v === 'string') return `字符串「${preview(v)}」`;
  return `${typeof v}（${preview(String(v))}）`;
}

/** 按字段类型查值的格式；只对非空的值调用 */
function typeProblemOf(spec: FieldSpec, value: string): string | null {
  if (spec.type === 'date') {
    return DATE_LIKE.test(value)
      ? null
      : `date 类型的 value「${preview(value)}」里没有可解析的日期（应为 YYYY年M月D日、YYYY年M月D日H:MM 或 YYYY-MM-DD）`;
  }
  if (spec.type === 'number') {
    return PURE_NUMBER.test(value) && Number.isFinite(Number(value))
      ? null
      : `number 类型的 value「${preview(value)}」不是数字（输出纯数字，不带千分位分隔符、单位或文字）`;
  }
  return null;
}

function withOptionalText(base: { value: string | null; provenance: Provenance }, raw: Record<string, unknown>): ExtractedFieldValue {
  const out: ExtractedFieldValue = { ...base };
  const quote = textOf(raw.quote);
  const note = textOf(raw.note);
  if (quote) out.quote = quote;
  if (note) out.note = note;
  return out;
}

/** 校验单个字段的模型输出。problems 是写给模型看的问题清单（不带字段名）；没有问题时 value 有值 */
function validateEntry(spec: FieldSpec, raw: unknown): { problems: string[]; value?: ExtractedFieldValue } {
  if (!isRecord(raw)) {
    return { problems: [`须为对象 {"value":…,"provenance":…}，收到的是${shapeOf(raw)}`] };
  }
  const problems: string[] = [];
  const provenance = typeof raw.provenance === 'string' ? raw.provenance.trim() : '';
  const provenanceKnown = (PROVENANCES as readonly string[]).includes(provenance);
  if (!provenanceKnown) {
    problems.push(
      provenance
        ? `provenance「${preview(provenance)}」不在白名单（verbatim|normalized|inferred|none）`
        : '缺少 provenance（verbatim|normalized|inferred|none 之一）',
    );
  }

  // value：留空即未取到；字符串与有限数字收成字符串；别的类型不要
  const rawValue = raw.value;
  let value: string | null | undefined;
  if (rawValue === null || rawValue === undefined || (typeof rawValue === 'string' && rawValue.trim() === '')) {
    value = null;
  } else if (typeof rawValue === 'string' || (typeof rawValue === 'number' && Number.isFinite(rawValue))) {
    value = String(rawValue).trim();
  } else {
    value = undefined;
    problems.push(`value 须为字符串或数字，收到的是${shapeOf(rawValue)}`);
  }

  if (value === null) {
    if (provenanceKnown && provenance !== 'none') {
      problems.push(`value 为 null 时 provenance 须填 "none"（收到 "${provenance}"）`);
    }
  } else if (value !== undefined) {
    if (provenance === 'none') {
      problems.push('value 非空时 provenance 不能是 "none"（应为 verbatim、normalized 或 inferred）');
    } else if (provenance === 'verbatim' && textOf(raw.quote) === null) {
      problems.push('provenance 为 verbatim 时必须同时给出非空 quote（含该值的原文片段）');
    } else if ((provenance === 'normalized' || provenance === 'inferred') && textOf(raw.note) === null) {
      problems.push(`provenance 为 ${provenance} 时必须给出 note（一句话说明${provenance === 'normalized' ? '归一方式' : '构建依据'}）`);
    }
    const typeProblem = typeProblemOf(spec, value);
    if (typeProblem) problems.push(typeProblem);
  }

  if (value === undefined || problems.length > 0) return { problems };
  return { problems: [], value: withOptionalText({ value, provenance: provenance as Provenance }, raw) };
}

/** 校验一次模型返回：每个字段要么进 values，要么在 problems 里留一份问题清单。没出现的字段按问题算——
 *  契约要求全部字段都出现，整体写错键名（拍平、写成中文名）时也才进得了自修复，不至于静默全空 */
function validateReply(reply: unknown, specs: FieldSpec[]): { values: Record<string, ExtractedFieldValue>; problems: FieldProblems } {
  const values: Record<string, ExtractedFieldValue> = {};
  const problems: FieldProblems = {};
  const fields = isRecord(reply) && isRecord(reply.fields) ? reply.fields : null;
  for (const spec of specs) {
    if (!fields) {
      problems[spec.name] = ['输出里没有 fields 对象（应按 {"fields":{"<字段名>":{"value":…,"provenance":…}}} 输出）'];
    } else if (!Object.prototype.hasOwnProperty.call(fields, spec.name)) {
      problems[spec.name] = ['没有出现在 fields 里（全部字段都要出现；确实取不到时 value 填 null、provenance 填 "none"）'];
    } else {
      const verdict = validateEntry(spec, fields[spec.name]);
      if (verdict.problems.length > 0) problems[spec.name] = verdict.problems;
      else values[spec.name] = verdict.value as ExtractedFieldValue;
    }
  }
  return { values, problems };
}

function describeProblems(spec: FieldSpec, problems: string[]): string {
  return `${spec.name}（${spec.label}）：${problems.join('；')}`;
}

/** 自修复那次在 user 段末尾追加的部分：上一次的原始输出 + 问题清单（只列有问题的字段） */
function repairSection(previous: unknown, specs: FieldSpec[], problems: FieldProblems): string {
  return [
    '上一次输出的 json：',
    stringify(previous),
    '上一次输出的问题：',
    ...specs.map((s) => `- ${describeProblems(s, problems[s.name])}`),
    '请修正后重新输出完整 json：全部字段都要出现在 fields 里；确实取不到的字段 value 填 null、provenance 填 "none"。',
  ].join('\n');
}

function stringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function notExtracted(): ExtractedFieldValue {
  return { value: null, provenance: 'none' };
}

function noneFor(specs: FieldSpec[]): Record<string, ExtractedFieldValue> {
  const out: Record<string, ExtractedFieldValue> = {};
  for (const s of specs) out[s.name] = notExtracted();
  return out;
}

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 每次调用一行的汇总：提示词版本与模型名回答「这批结果是哪一版提示词、哪个模型出的」，
 *  字段按出处计数；未取到分来源列字段名 */
function summaryLine(a: {
  model: string | null;
  elapsedMs: number;
  byProvenance: Record<'verbatim' | 'normalized' | 'inferred', string[]>;
  selfNone: string[];
  failed: string[];
  callFailed: number;
  retried: boolean;
}): string {
  const { verbatim, normalized, inferred } = a.byProvenance;
  const noneSources: string[] = [];
  if (a.selfNone.length > 0) noneSources.push(`模型自报 ${a.selfNone.length}：${a.selfNone.join('、')}`);
  if (a.failed.length > 0) noneSources.push(`校验不过 ${a.failed.length}：${a.failed.join('、')}`);
  if (a.callFailed > 0) noneSources.push(`模型调用失败 ${a.callFailed}`);
  const none = a.selfNone.length + a.failed.length + a.callFailed;
  const total = verbatim.length + normalized.length + inferred.length + none;
  return (
    `[AI 字段提取] 提示词版本 ${EXTRACTION_PROMPT_VERSION}，模型 ${a.model ?? '未配置'}：${total} 个字段，` +
    `逐字摘录 ${verbatim.length}、归一 ${normalized.length}、构建 ${inferred.length}、` +
    `未取到 ${none}${noneSources.length > 0 ? `（${noneSources.join('；')}）` : ''}；` +
    `自修复重试 ${a.retried ? 1 : 0} 次，耗时 ${a.elapsedMs} 毫秒`
  );
}

@Injectable()
export class AiFieldExtractService {
  private readonly logger = new Logger(AiFieldExtractService.name);

  constructor(private readonly llm: LlmService) {}

  /** 按字段规格提取一组字段。任何失败都不抛出：取不到的字段回 { value: null, provenance: 'none' } */
  async extractFieldsWithAi(
    text: string,
    fieldSpecs: FieldSpec[],
    opts: ExtractFieldsOptions = {},
  ): Promise<Record<string, ExtractedFieldValue>> {
    if (fieldSpecs.length === 0) return {};
    const startedAt = Date.now();
    // 用例里的替身只给 chatJson；取不到模型名不影响提取，汇总行记「未配置」
    const model = this.llm.getModel?.() ?? null;

    // 没有正文就无从提取，也就不去问模型（构建授权同样编不出无依据的值）
    if (!text?.trim()) {
      this.logger.log(
        `[AI 字段提取] 正文为空，未调用模型，${fieldSpecs.length} 个字段全部置未取到（提示词版本 ${EXTRACTION_PROMPT_VERSION}）`,
      );
      return noneFor(fieldSpecs);
    }

    const { system, user } = extractFieldsPrompt(fieldSpecs, { context: opts.context });
    const baseUser = user(text);
    const callOpts: LlmCallOptions = { timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, retries: LLM_RETRIES };
    if (opts.maxTokens !== undefined) callOpts.maxTokens = opts.maxTokens;

    let reply: unknown;
    try {
      reply = await this.llm.chatJson(system, baseUser, TEMPERATURE, undefined, undefined, callOpts);
    } catch (e) {
      this.warn(`[AI 字段提取] 模型调用失败，${fieldSpecs.length} 个字段全部置未取到：${reasonOf(e)}`, e);
      this.logger.log(
        summaryLine({
          model,
          elapsedMs: Date.now() - startedAt,
          byProvenance: { verbatim: [], normalized: [], inferred: [] },
          selfNone: [],
          failed: [],
          callFailed: fieldSpecs.length,
          retried: false,
        }),
      );
      return noneFor(fieldSpecs);
    }

    const accepted = validateReply(reply, fieldSpecs);
    const pending = fieldSpecs.filter((s) => accepted.problems[s.name]);
    let repairThrew = false;
    let repairError: unknown;
    if (pending.length > 0) {
      const retryUser = `${baseUser}\n\n${repairSection(reply, pending, accepted.problems)}`;
      try {
        const second = validateReply(
          await this.llm.chatJson(system, retryUser, TEMPERATURE, undefined, undefined, callOpts),
          pending,
        );
        // 只重判首轮有问题的字段：首轮已通过的字段不拿二轮的覆盖
        for (const s of pending) {
          if (second.values[s.name]) {
            accepted.values[s.name] = second.values[s.name];
            delete accepted.problems[s.name];
          } else {
            accepted.problems[s.name] = second.problems[s.name];
          }
        }
      } catch (e) {
        repairThrew = true;
        repairError = e;
      }
    }

    const byProvenance = { verbatim: [] as string[], normalized: [] as string[], inferred: [] as string[] };
    const selfNone: string[] = [];
    const failed: string[] = [];
    const result: Record<string, ExtractedFieldValue> = {};
    for (const s of fieldSpecs) {
      const problems = accepted.problems[s.name];
      const value = problems ? undefined : accepted.values[s.name];
      if (!value) {
        result[s.name] = notExtracted();
        failed.push(describeProblems(s, problems ?? []));
      } else if (value.provenance === 'none') {
        selfNone.push(s.name);
        result[s.name] = value;
      } else {
        byProvenance[value.provenance].push(s.name);
        result[s.name] = value;
      }
    }

    if (failed.length > 0) {
      const head = repairThrew
        ? `自修复重试调用失败（${reasonOf(repairError)}），首轮有问题的字段置未取到`
        : '两轮校验不过，置未取到';
      this.warn(`[AI 字段提取] ${head}：${failed.join('、')}`, repairError);
    }
    const failedNames = fieldSpecs.filter((s) => accepted.problems[s.name]).map((s) => s.name);
    this.logger.log(
      summaryLine({
        model,
        elapsedMs: Date.now() - startedAt,
        byProvenance,
        selfNone,
        failed: failedNames,
        callFailed: 0,
        retried: pending.length > 0,
      }),
    );
    return result;
  }

  /** 告警带上原始错误的堆栈（第二条参数），与上传协调服务的记法一致 */
  private warn(message: string, error?: unknown): void {
    const stack = error instanceof Error ? error.stack : undefined;
    if (stack) this.logger.warn(message, stack);
    else this.logger.warn(message);
  }
}
