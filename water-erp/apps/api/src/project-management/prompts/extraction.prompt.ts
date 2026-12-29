import { createHash } from 'node:crypto';

/** 事实保全规则段的定义在 common.prompt.ts（改写面共用）；这里只转出，调用方与用例可从本文件一并引用，勿在此重复定义。 */
export { FACT_PRESERVATION_RULE } from './common.prompt';

/** 提取面统一构建授权（2026-12-29 用户裁定：不允许纯正则、AI 结果为准、原文缺失/有错时授权构建）。 */
export const CONSTRUCTION_RULE = [
  '提取原则：',
  '1. 优先从原文逐字拾取（provenance=verbatim，同时给出 quote：连续原文片段，一般 15-50 字；成段字段给含该值出处的片段即可，逐字摘录不得改写）。',
  '2. 值在原文中完整可见、仅格式需换算/补全时（如「2026.7.25 下午两点」→「2026年7月25日14:00」），输出规范值（provenance=normalized，note 一句话说明归一方式）。',
  '3. 原文无法直接拾取、或原文有明显错误（OCR 乱码、错别字、格式残缺、日期缺年份等）时，依据上下文推理构建最可能值（provenance=inferred，note 一句话说明构建依据）；禁止照抄明显错误的原文值。',
  '4. 确实无从判断时该字段输出 null（不编造无依据值）；字段类型为 number 时 value 输出数字。类型说明：string=名称/短语；text=成段摘要；date 可为 YYYY年M月D日、YYYY年M月D日H:MM 或 YYYY-MM-DD。',
].join('\n');

export type FieldSpec = {
  name: string;
  type: 'string' | 'date' | 'number' | 'text';
  label: string;
  hint?: string;
};

/** 组提取提示词：system=契约+字段规格，user=上下文+原文（函数形态，原文后置防超长拼接错误）。 */
export function extractFieldsPrompt(fieldSpecs: FieldSpec[], opts?: { context?: string }): { system: string; user: (text: string) => string } {
  const fields = fieldSpecs
    .map((f) => `- ${f.name}（${f.label}，类型 ${f.type}${f.hint ? `；要点：${f.hint}` : ''}）`)
    .join('\n');
  const system = [
    '你是采购业务文书信息提取助手。严格按 json 结构输出，不添加任何解释。',
    CONSTRUCTION_RULE,
    `待提取字段：\n${fields}`,
    '输出 json：{"fields":{"<字段名>":{"value":"…或 null","provenance":"verbatim|normalized|inferred","quote":"…","note":"…"}}}',
    'quote 仅 verbatim 必填；note 仅 normalized/inferred 必填；全部字段都要出现在 fields 里（取不到 value 为 null）。value 为 null 时 provenance 固定填 "none"，quote/note 留空（表示该字段未取到，不是提取失败重试的标记）。',
  ].join('\n\n');
  const user = (text: string) => `${opts?.context ? `文档上下文：${opts.context}\n\n` : ''}文档全文：\n${text}`;
  return { system, user };
}

export const EXTRACTION_PROMPT_VERSION = `pmi-extract-${createHash('sha256').update(extractFieldsPrompt([{ name: 'v', type: 'string', label: 'v' }]).system).digest('hex').slice(0, 8)}`;
