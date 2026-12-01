// apps/api/src/ai-bid-analysis/prompts/tender-requirements.prompt.ts
import { createHash } from 'crypto';

/** 单发提示词的开头（到第一段说明为止，含后面的空行） */
const TENDER_REQUIREMENTS_PROMPT_HEAD = `你是一个招标文件分析专家。请**穷尽**地从以下招标文件中提取**所有**资格、技术、商务条款——每一条独立要求必须单独成项，不得合并、精炼或概括。这些条款将用于专家逐条核对投标响应，遗漏任何一条都会导致核对不全。

`;

/** 输出 JSON 的字段说明：从「输出 JSON 格式：」到「招标文件内容：」之前，含末尾空行。单发与分块提示词共用 */
export const TENDER_REQUIREMENTS_SCHEMA = `输出 JSON 格式：
{
  "projectName": "项目名称",
  "projectType": "工程类型（如：勘察、设计、施工、监理等）",
  "bidDeadline": "投标截止日期（如有）",
  "maxPrice": "最高限价（数字，如有）",
  "estimatedCost": "招标文件明确载明的投资估算、项目概算或预算金额（数字，如有；未载明则为 null，不得自行估算）",
  "qualificationRequirements": [
    {
      "id": "q1",
      "category": "营业执照|资质证书|业绩要求|财务状况|信誉要求|人员要求",
      "content": "逐字抄录的招标文件原文（不得改写、概括、用自己的话重述）",
      "isRequired": true,
      "evidenceType": "证书|合同|声明书|审计报告",
      "threshold": "门槛值（如：近5年、单项500万以上等）"
    }
  ],
  "technicalRequirements": [
    {
      "id": "t1",
      "category": "技术方案|设备配置|人员配置|工期|质量保障|安全措施",
      "content": "逐字抄录的招标文件原文（不得改写、概括、用自己的话重述）",
      "isStarred": true,
      "weight": 20,
      "measurable": true,
      "acceptanceCriteria": "验收标准（如有）"
    }
  ],
  "commercialRequirements": [
    {
      "id": "c1",
      "category": "售后服务|质保期|付款条件|保险要求",
      "content": "逐字抄录的招标文件原文（不得改写、概括、用自己的话重述）",
      "isRequired": true
    }
  ],
  "priceEvaluationMethod": "最低价中标|综合评分法|经评审最低价法",
  "scoringRules": {
    "technicalMax": 50,
    "commercialMax": 30,
    "priceMax": 20,
    "technicalWeights": {
      "feasibility": 20,
      "equipment": 10,
      "personnel": 10,
      "guarantee": 10
    },
    "commercialWeights": {
      "qualification": 10,
      "performance": 10,
      "service": 10
    },
    "priceMethod": "基准价法|最低价优先|性价比法",
    "notes": "评分规则说明"
  },
  "keyDates": {
    "bidDeadline": "投标截止日期",
    "validityPeriod": "投标有效期要求（天）",
    "completionDeadline": "完工期限要求"
  }
}

`;

/** 单发提示词的结尾：正文占位符与七条注意事项 */
const TENDER_REQUIREMENTS_PROMPT_TAIL = `招标文件内容：
{{TENDER_TEXT}}

注意：
1. **穷尽提取**：逐条列出招标文件中所有实质性要求（资格/技术/商务），每条独立成项。中小型招标文件通常有 30-60 条，不要只给示例的 3-5 条精炼代表。
2. **不得合并或概括**：哪怕多条要求属于同一主题（如多项资质、多个工期节点、多档质量指标），也要拆成独立条目，保留原文细节与量化值。
3. **★实质性条款逐条提取不得遗漏**：带★号、"实质性"字样、加粗、或含"必须/应当/不得"等强制性措辞的条款，全部列入相应类别；带★号的必须 isStarred: true。
4. **保留量化门槛与验收标准**：尽可能保留数字、阈值、期限（如"近5年"、"≥95%"、"2026年4月10日前"、"单项500万以上"）于 threshold/acceptanceCriteria 字段。
5. 评分规则要准确提取，影响后续评分计算。
6. 不得自行估算招标控制价、预算价、项目概算、成本或市场价；只能提取文件明确载明的数据。
7. **content 必须逐字抄录原文**：content 字段必须是招标文件原文的逐字抄录，不得改写、概括、精炼或用自己的话重述。即使原文语句冗长也要完整抄录；只在原文超过 500 字时适当截断。这是专家用来逐条核对投标响应的基准，AI 改写会导致语义偏差。`;

/** 单发提示词（整份文件一次送出）：开头 + 字段说明 + 结尾，与拆分前逐字一致 */
export const TENDER_REQUIREMENTS_PROMPT =
  TENDER_REQUIREMENTS_PROMPT_HEAD + TENDER_REQUIREMENTS_SCHEMA + TENDER_REQUIREMENTS_PROMPT_TAIL;

/**
 * 分块提示词：文件按页分块后逐块提取（上千页的文件整份单发会被模型拒收）。
 * 「什么不算」一段从源头禁止把描述性文字凑成条款——条款稀疏的小文件整份单发时模型会硬凑。
 * {{POSITION}} 是本块的位置说明（chunkLabel 的输出），{{EXCERPT}} 是本块正文。
 * 正文是拿合成文本实测选定过的版本：改一个字版本哈希就变，单测会红。
 */
export const TENDER_REQUIREMENTS_CHUNK_PROMPT = `你是一个招标文件分析专家。下面是某项目采购文件的节选（{{POSITION}}）。

请从本节选中提取**所有**资格、技术、商务评审条款——每一条独立要求单独成项，不得合并、概括。

什么算评审条款：节选中实际写明的、可用于逐条核对投标人响应的要求，例如资格条件、带★或"实质性"字样的要求、含"须/应/不得/严禁"等强制性措辞的技术或商务要求、评分办法。
什么不算：工程概况、地质与自然条件说明、施工布置与进度的叙述、图表目录等描述性内容——这些既不要提取，也不要改写成要求。

数量要求：节选中这类条款有多少就提取多少。很少时只列这几条，没有时对应数组给空数组。严禁为了凑数量而把描述性内容列为条款。

content 必须逐字抄录原文，不得改写、概括；原文超过 500 字时适当截断。

${TENDER_REQUIREMENTS_SCHEMA}
顶层字段（项目名称、投标截止时间、最高限价、评标办法等）只在节选中明确出现时填写，否则填 null。

节选内容：
{{EXCERPT}}`;

/** 提示词版本 = 类别 + 正文 sha256 前 8 位：正文一改版本自动变，不靠手工维护标签 */
function promptVersion(kind: 'single' | 'chunked', text: string): string {
  return `${kind}-${createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
}

/** 单发提示词的版本（随分析结果留档，用 aiProvenance 记） */
export const TENDER_REQUIREMENTS_PROMPT_VERSION = promptVersion('single', TENDER_REQUIREMENTS_PROMPT);

/** 分块提示词的版本（随分析结果留档，用 aiProvenance 记） */
export const TENDER_REQUIREMENTS_CHUNK_PROMPT_VERSION = promptVersion('chunked', TENDER_REQUIREMENTS_CHUNK_PROMPT);

export const REQUIREMENT_VALIDATION_PROMPT = `你是一个招标文件审核专家。请审查以下已提取的招标条款清单，判断每条是否属于「可供专家逐条核对投标响应的评审条款」。

## 条款清单
{{ITEMS}}

## 剔除规则（仅剔除以下类型，不得扩大范围）
1. **跨章节引用**：仅表述"满足第X章要求"或"详见合同附件"，无具体内容
2. **法律兜底**：纯法律法规兜底描述，如"法律、行政法规规定的其他条件"，无具体门槛
3. **流程说明**：描述文件提交方式、密封要求、开标流程等非评审条款
4. **空/过短**：content 少于 5 个汉字

## 保护规则（以下类型绝不剔除）
- ★实质性条款（isStarred=true）：绝不剔除
- 含量化阈值（如"≥95%""近5年""至少2项""500万以上"）：绝不剔除
- 含具体期限（如"2026年4月10日前""合同签订后15日"）：绝不剔除
- 含具体资质/证书名称：绝不剔除

## 输出格式
{ "keep": ["id1","id2",...] }  // 仅列出**保留**的条目 id（其余剔除）

逐条判断，宁留勿删。`;