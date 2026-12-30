import { PMI_STAGE_LABEL } from '@water-erp/shared';

/** generateProjectSummary 的入参。顶层标量与 project.* 两路取值并存（顶层优先），调用方按手头数据的形状给 */
export interface ProjectSummaryContext {
  title?: string; method?: string; category?: string;
  budget?: string; stageCount?: number; completedStages?: number;
  project?: any; fileAnalysisResults?: any; isCompleted?: boolean;
  /** 数字自检重试时捎带的「须保留数字」清单，渲染在 user 段末尾；不传不渲染 */
  factCheckNote?: string;
  [key: string]: any;
}

/** generateProjectSummary 的返回：简报正文、是不是兜底、这次给模型看的事实行 */
export interface ProjectSummaryResult {
  /** 简报正文；模型失败时是程序拼的兜底句 */
  summary: string;
  /** 模型调用失败或回空——summary 不是模型写的，调用方不做数字自检，也不拿它顶掉已有的真简报 */
  degraded: boolean;
  /** 这次 user 段实际渲染的事实行（数字自检的 token 源，与提示词同一次装配） */
  factStrings: string[];
}

export interface ProjectSummaryInput {
  systemPrompt: string;
  userPrompt: string;
  /** 这次 user 段实际渲染的事实行 */
  factStrings: string[];
  /** 模型成功返回但内容为空时的兜底句 */
  fallbackOnEmpty: string;
  /** 模型调用抛错时的兜底句 */
  fallbackOnError: string;
}

type PromptRow = { label: string; text: string; fact?: boolean };

/** 金额行：缺失与 0 一律「暂缺」。文字预算项目的 budgetAmount 落库为 0（数字 0 与 Decimal 0 两种形态，
 *  两个调用点一个预转 Number、一个原样传）——给模型看「0 元」是一个假的零预算，数字自检也会多出一个 0。 */
function renderAmount(value: unknown): string {
  const n = Number(value);
  return value != null && value !== '' && Number.isFinite(n) && n !== 0
    ? `${n.toLocaleString('zh-CN')} 元`
    : '暂缺';
}

/** 项目简报提示词的装配（2026-12-29 spec §3.3；Task 10 修复轮一 I-1）：纯函数，不依赖 Nest。
 *
 *  user 段的「项目信息」「归档信息」是两张行表——同一张表既渲染提示词，又给出数字自检的 token 源
 *  （标了 fact 的行）。模型看得到什么，自检就比什么；两边不会各写一份视角走样（此前调用方自己从
 *  context 取数，在办项目的预算提示词里根本没有、却进了 token 源，每次生成必重试）。
 *
 *  哪些行进 token 源（新加的行默认不进）：
 *  - 进：申请事由、供应商要求（按提示词同款截到 300 字——截断之后的数字模型看不到）、归档信息五行
 *    （只在已归档简报里渲染，在办简报没有这一段）。
 *  - 不进：项目名称（提示词不要求复述标题，标题里的年份、序号进源即常态重试）、申请人、申请部门、
 *    采购方式、采购类别、当前状态（标识与标签行）、已上传文件的分析结果（简报是全部文件分析的压缩
 *    产物，文件级数字本就不承诺逐个进简报）。 */
export function buildProjectSummaryPrompt(context: ProjectSummaryContext, extraRules?: string): ProjectSummaryInput {
  const p = context.project || {};
  const title = context.title || p.title || '未命名项目';
  const method = context.method || p.procurementMethod || '未知';
  const category = context.category || p.procurementCategory || '未知';
  const budget = context.budget || p.budgetAmount || '未知';
  const requesterName = p.requesterName || '未知';
  const requesterDepartment = p.requesterDepartment || '未知';
  const currentStage = p.currentStage || '未知';
  const projectReason = (p.projectReason || '无').slice(0, 300);
  const supplierRequirements = (p.supplierRequirements || '无').slice(0, 300);
  const stageCount = context.stageCount ?? (p.stages?.length || 0);
  const completedStages = context.completedStages ?? (p.stages?.filter((s: any) => s.status === 'COMPLETED').length || 0);

  // 阶段名取共享包的项目管理阶段表（九阶段 canon，2026-12-16 术语终审）——此前本地另写一份，
  // 「项目立项／采购公示／评标过程」不是阶段名，还漏了供应商邀请与直接采购备案表
  const stageNames: Record<string, string> = PMI_STAGE_LABEL;

  const systemPrompt = `
你是项目采购简报生成助手，负责基于已有的文件分析结果生成项目整体简报。

【重要】根据项目状态选择输出模式：

一、如果当前状态为"已归档完成"，输出详细的归档总结简报（300-400字），必须包含：
1. 项目采购目标、背景和立项依据
2. 采购方式及执行过程概述（采购文件、专家抽取、评标、定标等关键环节）
3. 投标人竞争情况（如有）
4. 中标结果：中标人、合同金额（与预算对比）
5. 全流程材料归档情况：各阶段上传的材料清单和完整性评价（含审批文件的审批链路是否完整、各环节审批意见是否齐备）
6. 项目整体评价：采购流程规范性（含审批流程规范性）、材料完备性、执行效率等

二、如果当前状态不是"已归档完成"，输出阶段性简报（150-200字），包含：
1. 项目采购目标和背景
2. 当前推进到哪个阶段
3. 已上传材料的情况概述（若有审批类文件的分析结果，应提及审批流转情况）
4. 项目整体推进状态

【写作格式要求 - 非常重要】
1. 使用流畅的自然语言叙述，不要使用 Markdown 格式（禁止使用 ** 加粗符号）
2. 不要使用"项目名称：xxx"、"申请人：xxx"等键值对格式
3. 采用连贯的段落式表达，信息之间用逗号或句号连接，形成完整的叙述句
4. 保持专业、简洁的公文风格
5. 归档简报应分段落叙述，层次清晰

约束：
1. 直接基于输入的文件分析结果进行综合，不要重新分析文件内容
2. 如果文件分析结果为空或内容不可用，说明"文件内容暂无法获取"
3. 用语专业、简洁，全部使用中文输出
4. 只输出简报文本，不要输出 JSON 或其他格式
5. 归档简报结束语必须体现归档完成状态，如"至此，本项目采购流程已完整归档，各项材料齐备可查"
`.trim() + (extraRules ? '\n' + extraRules : '');

  const fileAnalysisResults = context.fileAnalysisResults || [];
  const fileAnalysisText = fileAnalysisResults
    .map((f: any) => `【${stageNames[f.stageKey] || f.stageKey || f.stageName || ''}阶段 - ${f.fileName || ''}】\n${f.contentSummary || ''}`)
    .join('\n\n');

  const currentStageLabel = context.isCompleted
    ? '已归档完成'
    : (stageNames[currentStage] || currentStage);

  const infoRows: PromptRow[] = [
    { label: '项目名称', text: title },
    { label: '申请人', text: requesterName },
    { label: '申请部门', text: requesterDepartment },
    { label: '采购方式', text: method },
    { label: '采购类别', text: category },
    { label: '当前状态', text: currentStageLabel },
    { label: '申请事由', text: projectReason, fact: true },
    { label: '供应商要求', text: supplierRequirements, fact: true },
  ];
  const archiveRows: PromptRow[] = context.isCompleted ? [
    { label: '中标人', text: p.awardedSupplier || '暂缺', fact: true },
    { label: '合同金额', text: renderAmount(p.contractAmount), fact: true },
    { label: '预算金额', text: renderAmount(p.budgetAmount), fact: true },
    { label: '专家信息', text: p.expertInfo || '暂缺', fact: true },
    { label: '投标人', text: p.biddingUnits || '暂缺', fact: true },
  ] : [];
  const render = (rows: PromptRow[]) => rows.map((r) => `- ${r.label}：${r.text}`).join('\n');

  // 摘要自检重试的「须保留数字」清单：调用方检测到首轮简报丢了数字后经此捎话——它是指令不是事实，不进 token 源
  const factCheckNote = typeof context.factCheckNote === 'string' ? context.factCheckNote.trim() : '';

  // 归档信息段前后各空一行（段体自带首尾换行）；在办简报没有这一段，「供应商要求」与
  // 「已上传文件的分析结果」之间仍空一行
  const userPrompt = `
项目信息：
${render(infoRows)}
${archiveRows.length ? `\n归档信息：\n${render(archiveRows)}\n` : ''}
已上传文件的分析结果：
${fileAnalysisText || '（暂无文件分析结果）'}
${factCheckNote ? `\n${factCheckNote}\n` : ''}
请生成项目简报。
`.trim();

  return {
    systemPrompt,
    userPrompt,
    factStrings: [...infoRows, ...archiveRows].filter((r) => r.fact).map((r) => r.text),
    fallbackOnEmpty: `${requesterDepartment}发起「${title}」（${method}），预算${budget}。${context.isCompleted ? '项目已完成归档。' : `${completedStages}/${stageCount}阶段完成。`}`,
    fallbackOnError: `${requesterDepartment}发起「${title}」（${method}），预算${budget}。${context.isCompleted ? '项目已完成归档。' : `${completedStages}/${stageCount}阶段完成，当前处于${currentStageLabel}阶段。`}`,
  };
}
