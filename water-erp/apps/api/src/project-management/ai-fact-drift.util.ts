/** 事实 token 抽取与漂移计算（2026-12-29 spec §3.3）：程序管形状——数字/日期/编号变了要让人看见，
 *  真假判断归 AI/provenance。日期归一：两种写法折成 YYYYMMDD，防「改写换日期格式」误报漂移。
 *  时刻（14:00）整段算一个 token、时位补零——拆成 14 与 00 的话，14:00 改成 14:30 报出来是
 *  「丢 00、增 30」，对不上人读的时刻。秒位不并进时刻，照常是数字 token。
 *  数字归一（换写法不算漂移）：千分位逗号剥掉（1,250,000 → 1250000）、整数部分剥前导零
 *  （05 → 5）——不带年份的 8月5日 与 08月05日 因此同 token；小数部分不动，0.05 不等于 0.5。
 *  已知不报（理论边界，2026-12-29 裁定不处理）：下划线相连的编号里两字母段的改动
 *  （SWHI_TP_2026 → SWHI_ZJ_2026）、单个字母的改动（A标段 → B标段）——编号要字母开头、
 *  连字符相连、满 4 位才成 token。 */
export function factTokens(text: string): string[] {
  if (!text) return [];
  const out = new Set<string>();
  // 全角折半角（spec §5「全半角」）：识别件与人工录入里数字、字母、分隔符常是全角或全半角混排，
  // 不折的话同一条事实会因写法被拆成两个 token（３０ 与 30），改写换成半角就误报漂移
  const normalized = toHalfWidth(text);
  // 日期归一（2026-07-25 / 2026.7.25 / 2026年7月25日 → 20260725）
  const dateRe = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/g;
  let m: RegExpExecArray | null;
  while ((m = dateRe.exec(normalized))) {
    out.add(`${m[1]}${m[2].padStart(2, '0')}${m[3].padStart(2, '0')}`);
  }
  // 时刻归一（9:00 / 09:00 → 09:00）。分钟后不能再跟数字：分钟恒两位，「1:100」「2:1」是比例，不是时刻
  const timeRe = /(\d{1,2}):(\d{2})(?!\d)/g;
  while ((m = timeRe.exec(normalized))) {
    out.add(`${m[1].padStart(2, '0')}:${m[2]}`);
  }
  // 归一掉的日期与时刻从原文里摘掉再取数字，免得同一条事实又拆出 2026、07、25 三个数字 token
  const stripped = normalized.replace(dateRe, ' ').replace(timeRe, ' ');
  // 千分位归一（只给取数字用，编号照旧读 stripped——逗号进不了编号）：首位组 1–3 位、其后每组
  // 恰三位，前面不挨数字、后面不跟数字。「2026,100」「1,2500」「12,34」都不是千分位，照常分开取；
  // 全角逗号在上面已折成半角
  const ungrouped = stripped.replace(
    /(^|[^\d])(\d{1,3}(?:,\d{3})+)(?!\d)/g,
    (_match: string, before: string, grouped: string) => before + grouped.replace(/,/g, ''),
  );
  // 数字 token（含小数）。整数部分剥前导零：05 → 5、007 → 7——补零是换写法，不是改事实
  // （不带年份的 8月5日 与 08月05日 因此同 token）；小数部分原样不动，0.05 不等于 0.5
  for (const n of ungrouped.matchAll(/(\d+)(?:\.(\d+))?/g)) {
    out.add(n[1].replace(/^0+(?=\d)/, '') + (n[2] ? `.${n[2]}` : ''));
  }
  // 字母开头的编号（合同号/信用代码等），小写归一
  for (const c of stripped.match(/[A-Za-z][A-Za-z0-9-]{3,}/g) ?? []) out.add(c.toLowerCase());
  return [...out];
}

export function factDrift(original: string, revised: string): { lost: string[]; added: string[] } {
  const a = new Set(factTokens(original));
  const b = new Set(factTokens(revised));
  return {
    lost: [...a].filter((t) => !b.has(t)),
    added: [...b].filter((t) => !a.has(t)),
  };
}

export function lengthRatio(revised: string, original: string): number {
  if (!original) return 1;
  return revised.length / original.length;
}

/** 全角字母、数字与符号 → 半角（U+FF01–U+FF5E 整体减 0xFEE0；合同校验 util 里的同名私有函数是同一写法） */
function toHalfWidth(s: string): string {
  return s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}
