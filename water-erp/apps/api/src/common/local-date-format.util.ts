/* 通知/文案用本地时区日期格式化（2026-10-29 文案治理）：
 * 禁 toISOString() 直出用户可见文案——UTC 串带字母 T 且与北京时间差 8 小时
 * （:3005 web 侧同裁定，见 web/src/lib/local-date）。API 侧多处以闭包 pad()
 * 重复实现，新代码一律用本工具，勿再散落。 */
export function formatLocalDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatLocalDate(d: Date): string {
  return formatLocalDateTime(d).slice(0, 10);
}

const BEIJING_OFFSET_MS = 8 * 3_600_000;
const EXPLICIT_TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const WALL_CLOCK_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;

/** 固定北京时间（UTC+8，不依赖宿主时区）可读格式化（2026-12-14 签字页时间裁定）：
 *  - 'second'（默认）：YYYY-MM-DD HH:mm:ss
 *  - 'minute'：YYYY-MM-DD HH:mm
 *  - 'monthDayMinute'：MM-DD HH:mm
 *  Date 或带显式时区（Z / ±HH:MM）的 ISO 串按绝对时刻转 +08；
 *  不带时区的墙上时间串按北京墙上时间原样解析，不随宿主 TZ 偏移；
 *  空值返回 null；无法解析的文本原样返回。 */
export function formatBeijingDateTime(
  input: Date | string | null | undefined,
  precision: 'second' | 'minute' | 'monthDayMinute' = 'second',
): string | null {
  if (input == null) return null;
  let instant: Date | null = null;
  if (input instanceof Date) {
    instant = Number.isNaN(input.getTime()) ? null : input;
  } else {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (EXPLICIT_TZ_RE.test(trimmed)) {
      const parsed = new Date(trimmed);
      instant = Number.isNaN(parsed.getTime()) ? null : parsed;
    } else {
      const m = WALL_CLOCK_RE.exec(trimmed);
      if (m) {
        const utcMs = Date.UTC(
          Number(m[1]),
          Number(m[2]) - 1,
          Number(m[3]),
          Number(m[4]),
          Number(m[5]),
          Number(m[6] ?? 0),
        ) - BEIJING_OFFSET_MS;
        instant = new Date(utcMs);
      } else {
        return trimmed;
      }
    }
  }
  if (!instant) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  const bj = new Date(instant.getTime() + BEIJING_OFFSET_MS);
  const md = `${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}`;
  const hm = `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
  if (precision === 'monthDayMinute') return `${md} ${hm}`;
  const base = `${bj.getUTCFullYear()}-${md} ${hm}`;
  return precision === 'minute' ? base : `${base}:${p(bj.getUTCSeconds())}`;
}
