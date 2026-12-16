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
/** 纯数字墙上时间（整串）：2026-08-12 09:30 / 2026-08-12T09:30:15.250 */
const WALL_CLOCK_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/;
/** 串首的年月日时分秒（其后可跟时区后缀） */
const DATETIME_HEAD_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 年月日时分秒须是日历上存在的时刻——越界数字（13 月、45 日、99 时、2 月 30 日）`new Date` /
 *  `Date.UTC` 都会静默进位成别的日期，那不算解析成功 */
function isCalendarMoment([year, month, day, hour, minute, second]: number[]): boolean {
  return month >= 1 && month <= 12
    && day >= 1 && day <= daysInMonth(year, month)
    && hour <= 23 && minute <= 59 && second <= 59;
}

/** 文本 → 绝对时刻。带显式时区（Z / ±HH:MM）按绝对语义；不带时区的数字墙上时间按北京墙上时间
 *  （减 8 小时，不随宿主 TZ 偏移）。解析不了返回 null。 */
function parseBeijingInstant(text: string): Date | null {
  const head = DATETIME_HEAD_RE.exec(text);
  if (!head) return null;
  const [year, month, day, hour, minute, second] = [head[1], head[2], head[3], head[4], head[5], head[6] ?? '0'].map(Number);
  if (!isCalendarMoment([year, month, day, hour, minute, second])) return null;
  if (EXPLICIT_TZ_RE.test(text)) {
    const direct = new Date(text);
    return Number.isNaN(direct.getTime()) ? null : direct;
  }
  if (!WALL_CLOCK_RE.test(text)) return null; // 串首像时间、尾部却有别的字符——不是纯墙上时间，不解析
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second) - BEIJING_OFFSET_MS);
}

/** 固定北京时间（UTC+8，不依赖宿主时区）可读格式化（2026-12-14 签字页时间裁定）：
 *  - 'second'（默认）：YYYY-MM-DD HH:mm:ss
 *  - 'minute'：YYYY-MM-DD HH:mm
 *  - 'monthDayMinute'：MM-DD HH:mm
 *  Date 或带显式时区（Z / ±HH:MM）的 ISO 串按绝对时刻转 +08；
 *  不带时区的墙上时间串按北京墙上时间原样解析，不随宿主 TZ 偏移；
 *  空值与无效 Date 返回 null；无法解析的文本原样返回（不改写证据）。 */
export function formatBeijingDateTime(
  input: Date | string | null | undefined,
  precision: 'second' | 'minute' | 'monthDayMinute' = 'second',
): string | null {
  let instant: Date | null;
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    instant = input;
  } else {
    if (input == null) return null;
    const trimmed = input.trim();
    if (!trimmed) return null;
    instant = parseBeijingInstant(trimmed);
    if (!instant) return trimmed;
  }
  const p = (n: number) => String(n).padStart(2, '0');
  const bj = new Date(instant.getTime() + BEIJING_OFFSET_MS);
  const md = `${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}`;
  const hm = `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
  if (precision === 'monthDayMinute') return `${md} ${hm}`;
  const base = `${bj.getUTCFullYear()}-${md} ${hm}`;
  return precision === 'minute' ? base : `${base}:${p(bj.getUTCSeconds())}`;
}
