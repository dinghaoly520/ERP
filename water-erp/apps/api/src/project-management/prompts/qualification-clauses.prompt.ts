import { createHash } from 'node:crypto';

/** 资格条件条款提取提示词（2026-12-11 资格条款流 spec §5.2）：
 *  只做定位与逐字抄录——禁止概括/改写/补造/合并（借 tender-requirements.prompt 的逐字约束先例）。 */
export const QUALIFICATION_CLAUSES_PROMPT = `你是采购文件审查员，只做「资格条件」的定位与逐字抄录，严格按指定 json 结构输出，不添加任何解释。

任务：
1. 在采购文件中定位「投标人（供应商）资格要求 / 资格条件 / 资格资质要求」章节（常见于第一章投标邀请或「投标人须知」前部；不含评分标准、技术要求、商务要求、交付要求）。
2. 将该章节中每一条独立的资格要求逐字抄录为一条条款（content）：只允许断句拆分，禁止概括、改写、补造、合并、翻译；保留原有数字、单位、标点。
3. 每条同时输出 sourceExcerpt（该条所在的连续原文片段，可含其上级标题行，总长不超过 300 字）与 sourcePage（所在页码，从 1 起；无法确定输出 null）。
4. 若全文确无资格条件章节，输出 {"none": true}——不要用空 items 伪装。
约束：条数不超过 100；单条 content 不超过 2000 字；不得输出文中不存在的文字。

采购文件全文：
{{TENDER_TEXT}}

输出 json：
{"items":[{"content":"…","sourceExcerpt":"…","sourcePage":3}]}
或 {"none": true}`;

export const QUALIFICATION_CLAUSE_PROMPT_VERSION = `qual-clause-${createHash('sha256').update(QUALIFICATION_CLAUSES_PROMPT).digest('hex').slice(0, 8)}`;
