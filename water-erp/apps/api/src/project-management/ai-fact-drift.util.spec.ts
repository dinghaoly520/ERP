import { factDrift, factTokens, lengthRatio } from './ai-fact-drift.util';

describe('事实 token 与漂移（2026-12-29 spec §3.3）', () => {
  it('数字与编号成 token；日期两种写法归一为同 token', () => {
    const t = factTokens('2026-07-25 开标，合同编号 E202604062，金额 30.5 万元');
    expect(t).toContain('20260725');
    expect(t).toContain('e202604062');
    expect(t).toContain('30.5');
  });
  it('中文日期与连字符日期同 token（改写常见形态）', () => {
    expect(factTokens('2026年7月25日14:00')).toEqual(expect.arrayContaining(['20260725', '14:00']));
    expect(factTokens('2026-07-25 14:00')).toEqual(expect.arrayContaining(['20260725', '14:00']));
  });
  it('漂移 = 集合差：丢/增分别列出', () => {
    const d = factDrift('工期 30 天，质保期 24 个月', '工期 3 天，质保期 24 个月');
    expect(d.lost).toContain('30');
    expect(d.added).toContain('3');
  });
  it('无漂移时两数组为空', () => {
    const d = factDrift('工期 30 天', '工期三十天保持 30 天不变');
    expect(d.lost).not.toContain('30');
  });
  it('长度比', () => {
    expect(lengthRatio('abcd', 'ab')).toBe(2);
  });
});

/** 上面五条是 brief 原样用例（只断言「含有」）。这一组是实施时补的边界：时刻整段成 token
 *  （brief 用例期望 14:00，brief 的实现却拆成 14 与 00——以用例为准）、全半角同 token（spec §5 点名）、
 *  数字归一（千分位与前导零，裁定补改——换写法不算漂移），以及按「恰是这些 token」的精确断言——
 *  多拆出年月日、多夹带共有 token、丢了补零，这里都会红。 */
describe('事实 token 与漂移：时刻、全半角与精确断言', () => {
  /** token 集合（不计先后）：断言恰是这些 token */
  const tokens = (text: string) => new Set(factTokens(text));

  it('点分、斜杠、月日补零与连字符写法同 token；归一后不再拆出年月日数字', () => {
    expect(tokens('2026.7.25')).toEqual(new Set(['20260725']));
    expect(tokens('2026/07/25')).toEqual(new Set(['20260725']));
    expect(tokens('2026年07月25日')).toEqual(new Set(['20260725']));
    // 月、日各只有一位的补成两位，与补过零的写法是同一个 token
    expect(tokens('2026年7月5日')).toEqual(new Set(['20260705']));
    expect(factDrift('2026-07-05 开标', '2026年7月5日 开标')).toEqual({ lost: [], added: [] });
    // 年份不足四位不是日期：三段数字照常是三个数字，不并成一个「日期」
    expect(tokens('123-45-67')).toEqual(new Set(['123', '45', '67']));
    // 换写法不算漂移，换了日子才算
    expect(factDrift('2026.7.25 开标', '2026年07月25日 开标')).toEqual({ lost: [], added: [] });
    expect(factDrift('2026-07-25 开标', '2026-07-26 开标')).toEqual({ lost: ['20260725'], added: ['20260726'] });
  });

  it('时刻整段成 token：不拆成时与分；时位补零，9:00 与 09:00 同 token', () => {
    expect(tokens('2026-07-25 14:00')).toEqual(new Set(['20260725', '14:00']));
    expect(tokens('2026年7月25日14:00')).toEqual(new Set(['20260725', '14:00']));
    expect(tokens('9:00-11:30')).toEqual(new Set(['09:00', '11:30']));
    expect(factDrift('开标时间 9:00', '开标时间 09:00')).toEqual({ lost: [], added: [] });
    expect(factDrift('开标 14:00', '开标 14:30')).toEqual({ lost: ['14:00'], added: ['14:30'] });
  });

  it('分钟不是两位的不是时刻（1:100、2:1 是比例）：不截成时刻，照常是两个数字', () => {
    expect(tokens('比例 1:100')).toEqual(new Set(['1', '100']));
    expect(tokens('比例 2:1')).toEqual(new Set(['2', '1']));
  });

  it('带秒的时刻：时分整段成 token，秒位另落数字 token——改了秒看得见', () => {
    expect(tokens('开标 14:00:30')).toEqual(new Set(['14:00', '30']));
    expect(factDrift('开标 14:00:30', '开标 14:00:45')).toEqual({ lost: ['30'], added: ['45'] });
  });

  it('全半角同 token：全角数字、字母与分隔符先折成半角（含识别件里的全半角混排）', () => {
    expect(tokens('工期３０天，２０２６年７月２５日１４：００开标')).toEqual(new Set(['20260725', '14:00', '30']));
    expect(tokens('合同编号 Ｅ２０２６０４０６２，金额３０．５万元')).toEqual(new Set(['202604062', '30.5', 'e202604062']));
    expect(tokens('金额 ３0.５ 万元')).toEqual(new Set(['30.5']));
    expect(factDrift('工期３０天，２０２６－０７－２５开标', '工期30天，2026-07-25开标')).toEqual({ lost: [], added: [] });
  });

  it('千分位归一：组间的逗号（含全角）剥掉后再取数字；不是千分位的逗号不剥', () => {
    expect(tokens('预算金额：1,250,000 元')).toEqual(new Set(['1250000']));
    expect(tokens('预算金额：1，250，000 元')).toEqual(new Set(['1250000']));
    expect(tokens('预算 125 万元，其中 12，500.50 元为设备费')).toEqual(new Set(['125', '12500.50']));
    expect(factDrift('预算金额：1,250,000 元', '预算金额：1250000 元')).toEqual({ lost: [], added: [] });
    expect(factDrift('预算金额：1,250,000 元', '预算金额：12,500,000 元')).toEqual({ lost: ['1250000'], added: ['12500000'] });
    // 首组超过三位、末组后面还跟数字、组间不足三位：都不是千分位，照常分开取
    expect(tokens('2026,100')).toEqual(new Set(['2026', '100']));
    expect(tokens('1,2500')).toEqual(new Set(['1', '2500']));
    expect(tokens('12,34')).toEqual(new Set(['12', '34']));
    expect(tokens('1,2,3')).toEqual(new Set(['1', '2', '3']));
  });

  it('前导零归一：整数部分的前导零剥掉（05 → 5、007 → 7），小数部分一个字符都不动', () => {
    // 不带年份的月日补零：与不补零的写法同 token，不再误报
    expect(tokens('2026年8月1日至 08月05日')).toEqual(new Set(['20260801', '8', '5']));
    expect(factDrift('2026年8月1日至8月5日', '2026年8月1日至 08月05日')).toEqual({ lost: [], added: [] });
    expect(tokens('05 007 000 0 100')).toEqual(new Set(['5', '7', '0', '100']));
    // 小数部分原样：0.05 不是 0.5，0.50 也不折成 0.5；整数部分的前导零照剥（00.5 → 0.5、07.25 → 7.25）
    expect(tokens('费率 0.05、0.5、0.50、00.5、07.25')).toEqual(new Set(['0.05', '0.5', '0.50', '7.25']));
    expect(factDrift('费率 0.05', '费率 0.5')).toEqual({ lost: ['0.05'], added: ['0.5'] });
    // 编号里的前导零不剥：SC-2026-001 与 SC-2026-01 是两个编号
    expect(factDrift('合同编号 SC-2026-001', '合同编号 SC-2026-01')).toEqual({ lost: ['sc-2026-001'], added: ['sc-2026-01'] });
  });

  it('字母开头的编号整段成 token（连字符相连、小写归一），不足 4 位的不算', () => {
    expect(tokens('项目编号 SWHI-TP-2026')).toEqual(new Set(['swhi-tp-2026', '2026']));
    expect(tokens('等级 A-1，编号 ABCD 与 ABC-1')).toEqual(new Set(['abcd', 'abc-1', '1']));
    // 数字开头的编号（统一社会信用代码）不成整段：字母段是编号 token；前面的数字段与字母段里
    // 夹着的数字各自是数字 token——数字是从整段原文里取的，不因落在编号里而漏掉
    expect(tokens('信用代码 91510100MA6C8K9L1X')).toEqual(new Set(['91510100', '6', '8', '9', '1', 'ma6c8k9l1x']));
    // 字母段改了一位：编号 token 变；段里改了一个数字：数字与编号两个 token 都变
    expect(factDrift('信用代码 91510100MA6C8K9L1X', '信用代码 91510100MA6C8K9L1Y')).toEqual({
      lost: ['ma6c8k9l1x'],
      added: ['ma6c8k9l1y'],
    });
    expect(factDrift('信用代码 91510100MA6C8K9L1X', '信用代码 91510100MA6C8K9L2X')).toEqual({
      lost: ['1', 'ma6c8k9l1x'],
      added: ['2', 'ma6c8k9l2x'],
    });
    // 编号里的数字同时是数字 token：改一位编号，数字与编号两个 token 都变
    expect(factDrift('合同编号 E202604062', '合同编号 E202604063')).toEqual({
      lost: ['202604062', 'e202604062'],
      added: ['202604063', 'e202604063'],
    });
  });

  it('差集不夹带共有的 token；同一个 token 重复出现只算一个', () => {
    expect(factDrift('工期 30 天，质保期 24 个月', '工期 3 天，质保期 24 个月')).toEqual({ lost: ['30'], added: ['3'] });
    expect(factDrift('工期 30 天', '工期三十天保持 30 天不变')).toEqual({ lost: [], added: [] });
    expect(factTokens('工期 30 天，逾期 30 天每天罚款')).toEqual(['30']);
    // 「逾期 30 天」整句删了，但 30 在改后文里还有：按集合不算丢
    expect(factDrift('工期 30 天，逾期 30 天每天罚款', '工期 30 天')).toEqual({ lost: [], added: [] });
  });

  it('空文本没有 token；运行时传来的空值同样按空文本处理', () => {
    expect(factTokens('')).toEqual([]);
    expect(factTokens(null as unknown as string)).toEqual([]);
    expect(factTokens(undefined as unknown as string)).toEqual([]);
    expect(factDrift('', '')).toEqual({ lost: [], added: [] });
  });

  it('长度比：改后为空记 0；原文为空无从比较记 1；不足一半是小数', () => {
    expect(lengthRatio('', 'abcd')).toBe(0);
    expect(lengthRatio('ab', '')).toBe(1);
    expect(lengthRatio('ab', 'abcd')).toBe(0.5);
  });
});
