/**
 * 概况出口长度闸（纯函数，无 Nest 依赖）。
 *
 * 从 project-management.service.ts 抽离（2026-08 审计 P1：拆上帝服务）。
 * 2026-12-29 用户裁定（PMI AI 权威化）：提取链路不允许纯正则——原正则/行扫描提取函数
 * 已全部删除，字段提取统一走 AI 统一提取服务；本文件只保留概况出口硬闸。
 * 防复活绊线：../no-pure-regex-extraction.spec.ts。
 */

/**
 * 概况出口硬闸（2026-10-16 稳健性加固）：概况字段简洁口径的最后一道防线——
 * AI 输出对 prompt 字数约束只是软约束。
 * ≤220 直通；超长在 210 字窗口内找最后一个句末标点（。！？；;）截断（含标点），
 * 无句末标点则硬切 200 字补省略号。null/空串原样返回。
 */
export function capOverviewLength(text: string | null, max = 200): string | null {
  if (text == null || text === '') return text;
  const HARD_LIMIT = max + 20; // 容差：窗口内截断点 + 省略号等收尾余量
  if (text.length <= HARD_LIMIT) return text;
  const window = text.slice(0, max + 10);
  const lastStop = Math.max(window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'), window.lastIndexOf('；'), window.lastIndexOf(';'));
  if (lastStop >= Math.floor(max * 0.5)) {
    return window.slice(0, lastStop + 1); // 含句末标点
  }
  return text.slice(0, max) + '……';
}
