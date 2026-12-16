/**
 * formatBeijingDateTime 时区确定性：开标记录签字页、评标签字包与人读 CSV 上的时间恒按北京时间
 * （UTC+8）出字，不取进程时区——本组用例在 TZ=UTC / TZ=Asia/Shanghai 下跑必须同样成立
 * （2026-12-14 签字页时间裁定；CI runner 是 UTC、开发机是 Asia/Shanghai，按宿主时区取值的
 * 实现在两地会差 8 小时，且用例在 TZ=UTC 与 Asia/Shanghai 下会各断各的）。
 */
import { formatBeijingDateTime } from './local-date-format.util';

describe('formatBeijingDateTime 北京时间确定性', () => {
  const run = require('node:vm').runInThisContext as (code: string) => unknown;

  /** 在两个进程时区下各执行一遍断言，跑完还原——函数不读宿主时区，两遍结果必须相同 */
  function underTimezones(assertions: () => void): void {
    const origTz = run('process.env.TZ') as string | undefined;
    try {
      for (const tz of ['UTC', 'Asia/Shanghai']) {
        run(`process.env.TZ = ${JSON.stringify(tz)}`);
        assertions();
      }
    } finally {
      run(origTz === undefined ? 'delete process.env.TZ' : `process.env.TZ = ${JSON.stringify(origTz)}`);
    }
  }

  it('带显式时区的串按绝对时刻转北京时间（Z / +08:00 / -05:00 是同一瞬间）', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime('2026-08-12T01:30:00.000Z')).toBe('2026-08-12 09:30:00');
      expect(formatBeijingDateTime('2026-08-12T09:30:00+08:00')).toBe('2026-08-12 09:30:00');
      expect(formatBeijingDateTime('2026-08-11T20:30:00-05:00')).toBe('2026-08-12 09:30:00');
      expect(formatBeijingDateTime('2026-08-12T01:30:15Z')).toBe('2026-08-12 09:30:15');
    });
  });

  it('不带时区的墙上时间串按北京墙上时间原样出字，不随宿主时区偏移', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime('2026-08-12 09:30')).toBe('2026-08-12 09:30:00');
      expect(formatBeijingDateTime('2026-08-12T09:30:15.250')).toBe('2026-08-12 09:30:15');
      expect(formatBeijingDateTime('2026-08-12T09:30')).toBe('2026-08-12 09:30:00');
      // 首尾空白与不补零的分量
      expect(formatBeijingDateTime(' 2026-8-2 9:05 ')).toBe('2026-08-02 09:05:00');
    });
  });

  it('跨日、跨月、跨年按北京时间进位', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime('2026-08-10T16:30:00.000Z')).toBe('2026-08-11 00:30:00');
      expect(formatBeijingDateTime('2026-08-31T18:00:00.000Z')).toBe('2026-09-01 02:00:00');
      expect(formatBeijingDateTime('2026-12-31T16:30:00.000Z')).toBe('2027-01-01 00:30:00');
    });
  });

  it('三档精度：second（默认）/ minute / monthDayMinute', () => {
    underTimezones(() => {
      const iso = '2026-08-12T01:30:45.000Z';
      expect(formatBeijingDateTime(iso)).toBe('2026-08-12 09:30:45');
      expect(formatBeijingDateTime(iso, 'second')).toBe('2026-08-12 09:30:45');
      expect(formatBeijingDateTime(iso, 'minute')).toBe('2026-08-12 09:30');
      expect(formatBeijingDateTime(iso, 'monthDayMinute')).toBe('08-12 09:30');
    });
  });

  it('Date 输入按绝对时刻转北京时间；无效 Date 返回 null', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime(new Date('2026-08-12T01:30:00.000Z'))).toBe('2026-08-12 09:30:00');
      expect(formatBeijingDateTime(new Date(0))).toBe('1970-01-01 08:00:00');
      expect(formatBeijingDateTime(new Date('not-a-date'))).toBeNull();
    });
  });

  it('空值（null / undefined / 空白）返回 null', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime(null)).toBeNull();
      expect(formatBeijingDateTime(undefined)).toBeNull();
      expect(formatBeijingDateTime('')).toBeNull();
      expect(formatBeijingDateTime('   ')).toBeNull();
    });
  });

  it('解析不了的文本原样返回，不改写证据', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime('待定')).toBe('待定');
      expect(formatBeijingDateTime('2026年8月12日 09:30')).toBe('2026年8月12日 09:30');
      expect(formatBeijingDateTime('2026/08/12 09:30')).toBe('2026/08/12 09:30');
      // 中文日期带时区后缀：首尾空白去掉后原样返回
      expect(formatBeijingDateTime(' 2026年8月12日Z ')).toBe('2026年8月12日Z');
      // 串首像时间、尾部带别的字符——不解析
      expect(formatBeijingDateTime('2026-08-12T09:30:00Zjunk')).toBe('2026-08-12T09:30:00Zjunk');
    });
  });

  it('越界数字不算解析成功（Date.UTC 会静默进位成别的日期）——原样返回', () => {
    underTimezones(() => {
      expect(formatBeijingDateTime('2026-13-05 09:30')).toBe('2026-13-05 09:30'); // 13 月
      expect(formatBeijingDateTime('2026-08-45 09:30')).toBe('2026-08-45 09:30'); // 45 日
      expect(formatBeijingDateTime('2026-08-12 24:00')).toBe('2026-08-12 24:00'); // 24 时
      expect(formatBeijingDateTime('2026-08-12 09:60')).toBe('2026-08-12 09:60'); // 60 分
      expect(formatBeijingDateTime('2026-02-30 09:30')).toBe('2026-02-30 09:30'); // 2 月 30 日
      expect(formatBeijingDateTime('2026-02-30T01:30:00.000Z')).toBe('2026-02-30T01:30:00.000Z'); // 带时区的非法日期
      // 合法边界照常解析
      expect(formatBeijingDateTime('2024-02-29 09:30')).toBe('2024-02-29 09:30:00');
      expect(formatBeijingDateTime('2026-08-12 23:59:59')).toBe('2026-08-12 23:59:59');
    });
  });
});
