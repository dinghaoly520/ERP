/**
 * 变更内容正式公文表述（2026-12-07 用户裁定：「label：old → new」箭头式入公告不正式）。
 * 变更弹窗与 03「采购文件」卡下的采购/招标公告变更区共用——两处生成的变更内容同句式。
 */

/** 单条：「将“X”由“旧”变更为“新”。」；空值以「空」入句不加引号 */
export function formalChangeLine(label: string, from: string, to: string): string {
  const q = (v: string) => (v.trim() ? `“${v.trim()}”` : '空');
  return `将“${label}”由${q(from)}变更为${q(to)}。`;
}

/** 多条编号「1. 」（点后带空格——公告预览 formatMultilineText 按「\d+\.\s」分行同款）；单条不加编号 */
export function formalChangeContent(lines: string[]): string {
  return lines.length === 1 ? lines[0] : lines.map((l, i) => `${i + 1}. ${l}`).join('\n');
}
