/* 配备视频监控的开标地点（spec 2026-12-29-site-monitor-design §11，2026-12-29 用户裁定）。
   铁律：模糊匹配只用于「提示采用」，监控闸只认归一化后精确相等——
   相似说法永远不能直接换来监控权限（闸侧消费 isMonitoredOpeningAddress，提示侧消费 suggest…）。 */

export interface MonitoredOpeningAddress {
  /** 规范全称——写入配置/公告的就是这个字面量 */
  address: string;
  /** 展示徽标文案（红色标注用） */
  badge: string;
}

export const MONITORED_OPENING_ADDRESSES: readonly MonitoredOpeningAddress[] = [
  { address: '四川省成都市水发科创中心B栋3楼采购中心', badge: '视频监控' },
];

const CN_DIGITS: Record<string, string> = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };

/** 归一化：去空白、全角→半角、小写、座→栋、层→楼、汉字楼层数字→阿拉伯、数字后缀 F→楼。
    不含去省/市缀——去缀在匹配器内对称进行（闸与提示共用 looseForm），勿单独用本函数做等值比较。 */
export function normalizeOpeningAddress(value: string | null | undefined): string {
  if (!value) return '';
  let s = value.trim();
  s = s.replace(/[\s　]+/g, '');
  s = s.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  s = s.toLowerCase();
  s = s.replace(/[一二三四五六七八九](?=楼|层)/g, (ch) => CN_DIGITS[ch] ?? ch);
  s = s.replace(/座/g, '栋');
  s = s.replace(/层/g, '楼');
  s = s.replace(/(\d)f\b/g, '$1楼');
  return s;
}

/** 闸侧唯一判定：归一化（含对称去省/市缀，spec §11.1「去「省/市」缀比较」）后与任一内置地址精确相等。
    仍是纯相等——不含包含/相似度判定（那些只在 suggest 侧），相似说法换不来监控权限。 */
export function isMonitoredOpeningAddress(value: string | null | undefined): boolean {
  const n = normalizeOpeningAddress(value);
  if (!n) return false;
  return MONITORED_OPENING_ADDRESSES.some((m) => looseForm(normalizeOpeningAddress(m.address)) === looseForm(n));
}

/** 去行政区划缀后的宽松形态：只剥**前导**行政区划前缀（四川省/四川/成都市/成都，可叠加），不碰内部字——
    全局删 市|省 会把「…水发市科创中心…」这类夹字误剥成规范地址（评审加固 2026-12-29）。
    提示侧与闸侧共用——闸侧只拿它做对称去缀后的精确相等，不含包含/相似度；改这个正则等于同时改闸的宽严。 */
function looseForm(normalized: string): string {
  return normalized.replace(/^(四川省|四川|成都市|成都)+/, '');
}

function bigramDice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let overlap = 0;
  let total = 0;
  for (const [k, v] of ga) { total += v; if (gb.has(k)) overlap += Math.min(v, gb.get(k)!); }
  for (const v of gb.values()) total += v;
  return total === 0 ? 0 : (2 * overlap) / total;
}

/** 提示侧：相似（非精确）→ 返回建议采用的规范地址原文；否则 null */
export function suggestMonitoredOpeningAddress(value: string | null | undefined): string | null {
  const n = normalizeOpeningAddress(value);
  if (!n || isMonitoredOpeningAddress(value)) return null;
  const ln = looseForm(n);
  if (ln.length < 4) return null; // 太短不含楼栋/楼层信息，提示只会是噪音
  for (const m of MONITORED_OPENING_ADDRESSES) {
    const lm = looseForm(normalizeOpeningAddress(m.address));
    if (ln.includes(lm) || lm.includes(ln) || bigramDice(ln, lm) >= 0.6) return m.address;
  }
  return null;
}
