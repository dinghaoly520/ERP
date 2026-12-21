import { sortByCompanyName } from '@water-erp/shared';

/** 16 色工业协调色板（oklch 等明度/等彩度带）——与 :3005 company-tag.tsx 逐字一致
 *  （company-color.test.ts 钉住防跨门户漂移）。按序消费，公司数 >16 循环复用。 */
export const COMPANY_PALETTE = [
  'oklch(0.47 0.12 262)', // 0  藏蓝
  'oklch(0.60 0.15 30)',  // 1  珊瑚
  'oklch(0.58 0.11 195)', // 2  青碧
  'oklch(0.70 0.12 75)',  // 3  琥珀
  'oklch(0.58 0.11 150)', // 4  松绿
  'oklch(0.55 0.13 305)', // 5  靛紫
  'oklch(0.55 0.11 225)', // 6  钢蓝
  'oklch(0.58 0.14 335)', // 7  玫红
  'oklch(0.68 0.11 115)', // 8  橄榄
  'oklch(0.52 0.13 285)', // 9  靛
  'oklch(0.60 0.11 175)', // 10 苔青
  'oklch(0.72 0.12 85)',  // 11 沙金
  'oklch(0.44 0.11 240)', // 12 石墨蓝
  'oklch(0.70 0.13 55)',  // 13 芥末
  'oklch(0.65 0.10 165)', // 14 青瓷
  'oklch(0.50 0.12 355)', // 15 酒红
] as const;

/** 页内公司色映射（2026-12-21 首页公告区色标）：names 去重 → canon 序
 *  （sortByCompanyName：集团第一、设计第二、其余随后——与 /announcements 公司下拉同款）
 *  → 依序循环取色板。同一集合恒同色；公司数 ≤16 时页内零撞色。
 *  自包含：不依赖内部端点（/api/companies 匿名不可达），也不硬编码注册序
 *  （跨环境漂移）——不与 :3005 的注册序配色对表，只共色板。 */
export function buildCompanyColorMap(names: Array<string | null | undefined>): Map<string, string> {
  const distinct = [...new Set(names.map(n => (n ?? '').trim()).filter(Boolean))];
  const sorted = sortByCompanyName(distinct, c => c);
  return new Map(sorted.map((name, i) => [name, COMPANY_PALETTE[i % COMPANY_PALETTE.length]]));
}
