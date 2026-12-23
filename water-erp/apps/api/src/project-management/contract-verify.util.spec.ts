import {
  allChecksPassed,
  buildContractVerifyChecks,
  coerceContractVerifyLlmResult,
  confirmFieldsToPmiData,
  contractSignDateToDate,
  contractVerifyKey,
  isRealCalendarDate,
  normalizeConfirmFields,
  normalizeContractSignDate,
  normalizePartyName,
  parseContractVerifyRecord,
  partyNameMatches,
  splitPartyNames,
  stripBracketNotes,
} from './contract-verify.util';

/** 合同校验的单位名归一与比对（spec 2026-12-22-contract-verify-design §5 边界表）＋模型输出收敛 */
describe('contract-verify.util 单位名归一', () => {
  it('剥全角括号注记', () => {
    expect(stripBracketNotes('四川省水利发展集团有限公司（集团本部）')).toBe('四川省水利发展集团有限公司');
  });

  it('剥半角括号注记', () => {
    expect(stripBracketNotes('四川水发建设有限公司(成都)')).toBe('四川水发建设有限公司');
  });

  it('嵌套括号由内向外逐层剥；括号不配对的残片原样保留', () => {
    expect(stripBracketNotes('甲公司（乙（丙））')).toBe('甲公司');
    expect(stripBracketNotes('甲（乙(丙)）')).toBe('甲');
    expect(stripBracketNotes('甲公司（乙')).toBe('甲公司（乙');
  });

  it('全角字母数字转半角、全角空格与识别件插入的空白去掉、首尾标点去掉', () => {
    expect(normalizePartyName('ＡＢＣ建设有限公司')).toBe('ABC建设有限公司');
    expect(normalizePartyName('四川　水发 建设\n有限公司')).toBe('四川水发建设有限公司');
    expect(normalizePartyName('。四川水发建设有限公司；')).toBe('四川水发建设有限公司');
    expect(normalizePartyName(null)).toBe('');
    expect(normalizePartyName(undefined)).toBe('');
  });

  it('多名按顿号/逗号/分号/斜杠切分，单字残片不算名字', () => {
    expect(splitPartyNames('甲公司、乙公司')).toEqual(['甲公司', '乙公司']);
    expect(splitPartyNames('甲公司，乙公司;丙公司／丁公司')).toEqual(['甲公司', '乙公司', '丙公司', '丁公司']);
    expect(splitPartyNames('甲、乙公司')).toEqual(['乙公司']);
    expect(splitPartyNames('')).toEqual([]);
  });
});

describe('contract-verify.util 单位名核对', () => {
  it('完全一致即过', () => {
    expect(partyNameMatches('四川水发建设有限公司', '四川水发建设有限公司')).toBe(true);
  });

  it('括号注记差异不影响：实取带注记、期望带注记都过', () => {
    expect(partyNameMatches('四川省水利发展集团有限公司（集团本部）', '四川省水利发展集团有限公司')).toBe(true);
    expect(partyNameMatches('四川省水利发展集团有限公司', '四川省水利发展集团有限公司(集团本部)')).toBe(true);
  });

  it('全半角差异不影响', () => {
    expect(partyNameMatches('ＡＢＣ建设有限公司', 'ABC建设有限公司')).toBe(true);
  });

  it('期望是顿号多名：实取名含任一期望名即过', () => {
    expect(partyNameMatches('甲公司', '甲公司、乙公司')).toBe(true);
    expect(partyNameMatches('乙公司', '甲公司、乙公司')).toBe(true);
    expect(partyNameMatches('丙公司', '甲公司、乙公司')).toBe(false);
  });

  it('实取是多名：含期望名即过', () => {
    expect(partyNameMatches('甲公司、乙公司', '乙公司')).toBe(true);
  });

  it('含子串即过（分公司/简称）', () => {
    expect(partyNameMatches('四川水发建设有限公司成都分公司', '四川水发建设有限公司')).toBe(true);
    expect(partyNameMatches('四川省水利发展集团', '四川省水利发展集团有限公司')).toBe(true);
  });

  it('名字不同不过；任一侧为空不过（核对无从做起不算通过）', () => {
    expect(partyNameMatches('四川水发建设有限公司', '四川水发设计有限公司')).toBe(false);
    expect(partyNameMatches('甲乙公司', '甲公司')).toBe(false);
    expect(partyNameMatches(null, '甲公司')).toBe(false);
    expect(partyNameMatches('甲公司', null)).toBe(false);
    expect(partyNameMatches('', '')).toBe(false);
  });
});

describe('contract-verify.util 三项判定与状态', () => {
  it('三项全过才是判定通过', () => {
    expect(allChecksPassed({ signedSealedOk: true, partyAOk: true, partyBOk: true })).toBe(true);
    expect(allChecksPassed({ signedSealedOk: true, partyAOk: true, partyBOk: false })).toBe(false);
    expect(allChecksPassed({ signedSealedOk: false, partyAOk: true, partyBOk: true })).toBe(false);
  });

  it('签字盖章看布尔结论；甲方对公司、乙方对中标人', () => {
    expect(
      buildContractVerifyChecks(
        { signedSealed: true, partyA: '甲公司', partyB: '乙公司（联合体牵头人）' },
        { partyA: '甲公司', partyB: '乙公司' },
      ),
    ).toEqual({ signedSealedOk: true, partyAOk: true, partyBOk: true });
    expect(
      buildContractVerifyChecks(
        { signedSealed: false, partyA: '丙公司', partyB: '乙公司' },
        { partyA: '甲公司', partyB: '乙公司' },
      ),
    ).toEqual({ signedSealedOk: false, partyAOk: false, partyBOk: true });
  });

  it('存储键按轮隔离', () => {
    expect(contractVerifyKey('pm-01', 2)).toBe('pmi:contract-verify:pm-01:r2');
  });
});

describe('contract-verify.util 模型输出收敛', () => {
  it('正常输出原样进结论；字符串金额转数字、数组要点并成多行', () => {
    expect(
      coerceContractVerifyLlmResult({
        signedSealed: true,
        signedSealedEvidence: '落款处有甲乙双方公章',
        partyA: '甲公司',
        partyB: '乙公司',
        contractNumber: 'E202604062',
        contractAmount: '123456.78元',
        paymentPerformance: ['预付款 30%', '到货款 70%'],
      }),
    ).toEqual({
      signedSealed: true,
      signedSealedEvidence: '落款处有甲乙双方公章',
      partyA: '甲公司',
      partyB: '乙公司',
      contractNumber: 'E202604062',
      contractAmount: 123456.78,
      paymentPerformance: '预付款 30%\n到货款 70%',
      contractSignDate: null,
    });
  });

  it('签订时间：模型给的写法归一为 YYYY-MM-DD；识别错字按字形纠正；纠正不了、不是真实日期的一律 null（不存脏串）', () => {
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026年4月2日' })?.contractSignDate).toBe('2026-04-02');
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026-04-02' })?.contractSignDate).toBe('2026-04-02');
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026/4/2' })?.contractSignDate).toBe('2026-04-02');
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026.04.02' })?.contractSignDate).toBe('2026-04-02');
    expect(coerceContractVerifyLlmResult({ contractSignDate: '签订日期：２０２６年０４月０２日' })?.contractSignDate).toBe('2026-04-02');
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026-04-02T00:00:00+08:00' })?.contractSignDate).toBe('2026-04-02');
    // 识别错字：数字位上的 O/l 纠正
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2o26年4月2日' })?.contractSignDate).toBe('2026-04-02');
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026-O4-02' })?.contractSignDate).toBe('2026-04-02');
    // 纠不了的：年份只剩三位（用户举例）、月日越界、年份离谱、不是日期、别的类型
    expect(coerceContractVerifyLlmResult({ contractSignDate: '7ob年4月2日' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026年13月2日' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: '2026-02-30' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: '127ob年4月2日' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: '1042年4月2日' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: '待定' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: 'E202604062' })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({ contractSignDate: 20260402 })?.contractSignDate).toBeNull();
    expect(coerceContractVerifyLlmResult({})?.contractSignDate).toBeNull();
  });

  it('签字盖章的肯定写法：true / "是" / "true" / 1；缺失或别的写法按未通过', () => {
    expect(coerceContractVerifyLlmResult({ signedSealed: '是' })?.signedSealed).toBe(true);
    expect(coerceContractVerifyLlmResult({ signedSealed: 'TRUE' })?.signedSealed).toBe(true);
    expect(coerceContractVerifyLlmResult({ signedSealed: 1 })?.signedSealed).toBe(true);
    expect(coerceContractVerifyLlmResult({ signedSealed: '否' })?.signedSealed).toBe(false);
    expect(coerceContractVerifyLlmResult({})?.signedSealed).toBe(false);
  });

  it('缺失字段按没取到（null）；金额非有限数或为负回 null；空串回 null', () => {
    expect(coerceContractVerifyLlmResult({ partyA: '  ', partyB: null, contractAmount: 'abc' })).toMatchObject({
      partyA: null,
      partyB: null,
      contractAmount: null,
      signedSealedEvidence: '',
    });
    expect(coerceContractVerifyLlmResult({ contractAmount: -1 })?.contractAmount).toBeNull();
  });

  it('不是对象回 null（调用方按服务异常处理）', () => {
    expect(coerceContractVerifyLlmResult(null)).toBeNull();
    expect(coerceContractVerifyLlmResult('yes')).toBeNull();
    expect(coerceContractVerifyLlmResult([{}])).toBeNull();
  });
});

describe('contract-verify.util 结论读写归一', () => {
  it('读结论：没有、损坏、缺 status/round 一律 null', () => {
    expect(parseContractVerifyRecord(undefined)).toBeNull();
    expect(parseContractVerifyRecord('not json')).toBeNull();
    expect(parseContractVerifyRecord(JSON.stringify({ result: {} }))).toBeNull();
    expect(parseContractVerifyRecord(JSON.stringify({ status: 'confirmed', round: 1 }))).toMatchObject({ status: 'confirmed', round: 1 });
  });

  it('确认写入只留传了且非空的；金额须为非负有限数；文本截长', () => {
    expect(normalizeConfirmFields({ contractNumber: ' E1 ', contractAmount: 12.5, paymentPerformance: '预付款 30%' })).toEqual({
      contractNumber: 'E1',
      contractAmount: 12.5,
      paymentPerformance: '预付款 30%',
    });
    expect(normalizeConfirmFields({ contractNumber: '', contractAmount: null, paymentPerformance: '   ' })).toEqual({});
    expect(normalizeConfirmFields({ contractAmount: Number.NaN })).toEqual({});
    expect(normalizeConfirmFields({ contractNumber: 'x'.repeat(100) }).contractNumber).toHaveLength(64);
  });

  it('确认写入的签订时间：只认 YYYY-MM-DD 的真实日历日（DTO 已拦 400，这里兜底）；归一结果里是字符串', () => {
    expect(normalizeConfirmFields({ contractSignDate: '2026-04-02' })).toEqual({ contractSignDate: '2026-04-02' });
    expect(normalizeConfirmFields({ contractSignDate: ' 2026-04-02 ' })).toEqual({ contractSignDate: '2026-04-02' });
    // 不是 date 控件原文的写法不认（模型/识别件的宽松归一只在 coerce 那一层做，确认写入这一层只认控件值）
    expect(normalizeConfirmFields({ contractSignDate: '2026年4月2日' })).toEqual({});
    expect(normalizeConfirmFields({ contractSignDate: '2026-4-2' })).toEqual({});
    expect(normalizeConfirmFields({ contractSignDate: '2026-02-30' })).toEqual({});
    expect(normalizeConfirmFields({ contractSignDate: '' })).toEqual({});
    expect(normalizeConfirmFields({})).toEqual({});
  });

  it('写库形态：签订时间字符串换成北京零点 Date，其余字段原样；没有签订时间时不多出键', () => {
    const data = confirmFieldsToPmiData({ contractNumber: 'E1', contractSignDate: '2026-04-02' });
    expect(data).toEqual({ contractNumber: 'E1', contractSignDate: new Date('2026-04-01T16:00:00.000Z') });
    expect(data.contractSignDate).toBeInstanceOf(Date);
    expect(confirmFieldsToPmiData({ contractAmount: 12.5 })).toEqual({ contractAmount: 12.5 });
    expect(confirmFieldsToPmiData({})).toEqual({});
    // 北京零点：2026-04-02 00:00 +08:00 = 2026-04-01T16:00:00Z（不是 UTC 午夜——那样时间轴会显示成前一天）
    expect(contractSignDateToDate('2026-04-02').toISOString()).toBe('2026-04-01T16:00:00.000Z');
  });

  it('isRealCalendarDate：YYYY-MM-DD 形状且月日真实', () => {
    expect(isRealCalendarDate('2026-04-02')).toBe(true);
    expect(isRealCalendarDate('2024-02-29')).toBe(true);
    expect(isRealCalendarDate('2026-02-29')).toBe(false);
    expect(isRealCalendarDate('2026-13-01')).toBe(false);
    expect(isRealCalendarDate('2026-00-10')).toBe(false);
    expect(isRealCalendarDate('2026-4-2')).toBe(false);
    expect(isRealCalendarDate('')).toBe(false);
  });

  it('normalizeContractSignDate 单独跑：Date 对象取 UTC 日期；空串与非字符串 null', () => {
    expect(normalizeContractSignDate(new Date('2026-04-02T00:00:00.000Z'))).toBe('2026-04-02');
    expect(normalizeContractSignDate(new Date(Number.NaN))).toBeNull();
    expect(normalizeContractSignDate('')).toBeNull();
    expect(normalizeContractSignDate('   ')).toBeNull();
    expect(normalizeContractSignDate(null)).toBeNull();
    expect(normalizeContractSignDate(true)).toBeNull();
  });
});
