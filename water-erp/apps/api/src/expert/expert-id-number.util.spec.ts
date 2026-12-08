import {
  EXPERT_ID_NUMBER_RE,
  ID_NUMBER_INVALID_MESSAGE,
  ID_NUMBER_REQUIRED_MESSAGE,
  ID_NUMBER_MISSING_CSV_REASON,
  expertIdNumberProblem,
  normalizeExpertIdNumber,
} from './expert-id-number.util';

// 专家身份证号的格式与归一（审计第 4 处，2026-12-08）：录入与 CSV 导入都必须带证号，
// 口令缺省等于证号——所以格式这一关不能松。只做格式（15 位数字，或 18 位、末位可为 X），
// 不做 18 位校验位（用户裁定）。样本一律 99 开头（省份码不存在），不是任何人的证号。

const ID_18 = '990000199001010011';
const ID_15 = '990000900101001';

describe('normalizeExpertIdNumber', () => {
  it.each([
    ['18 位，末位数字', ID_18],
    ['18 位，末位大写 X', '99000019900101001X'],
    ['18 位，末位小写 x', '99000019900101001x'],
    ['15 位旧证号', ID_15],
  ])('%s → 原样返回', (_label, raw) => {
    expect(normalizeExpertIdNumber(raw)).toBe(raw);
  });

  it('首尾带空格 → 回去掉空格的值', () => {
    expect(normalizeExpertIdNumber('  99000019900101001X \t')).toBe('99000019900101001X');
  });

  it.each([
    ['17 位', '99000019900101001'],
    ['19 位', '9900001990010100111'],
    ['含 X 以外的字母', '9900001990010100AB'],
    ['全是 X', 'XXXXXXXXXXXXXXXXXX'],
    ['中间带空格', '9900001990 01010011'],
    ['空串', ''],
    ['纯空格', '   '],
    ['全角数字', '９９００００１９９００１０１００１'],
  ])('%s → null', (_label, raw) => {
    expect(normalizeExpertIdNumber(raw)).toBeNull();
  });

  it('null / undefined / 不是文本 → null', () => {
    expect(normalizeExpertIdNumber(null)).toBeNull();
    expect(normalizeExpertIdNumber(undefined)).toBeNull();
    expect(normalizeExpertIdNumber(990000199001010011 as unknown as string)).toBeNull();
  });
});

describe('EXPERT_ID_NUMBER_RE', () => {
  it('与归一函数是同一个判法（15 位数字，或 18 位、末位可为 X）', () => {
    expect(EXPERT_ID_NUMBER_RE.test(ID_15)).toBe(true);
    expect(EXPERT_ID_NUMBER_RE.test(ID_18)).toBe(true);
    expect(EXPERT_ID_NUMBER_RE.test('99000019900101001x')).toBe(true);
    expect(EXPERT_ID_NUMBER_RE.test('99000019900101001')).toBe(false);
    expect(EXPERT_ID_NUMBER_RE.test('99000019900101001A')).toBe(false);
  });
});

describe('expertIdNumberProblem', () => {
  it.each([
    ['没带', undefined],
    ['null', null],
    ['空串', ''],
    ['纯空格', '   '],
  ] as const)('%s → 没填：ID_NUMBER_REQUIRED「请填写身份证号」', (_label, raw) => {
    expect(expertIdNumberProblem(raw)).toEqual({ code: 'ID_NUMBER_REQUIRED', message: ID_NUMBER_REQUIRED_MESSAGE });
    expect(ID_NUMBER_REQUIRED_MESSAGE).toBe('请填写身份证号');
  });

  it.each([
    ['17 位', '99000019900101001'],
    ['含 X 以外的字母', '9900001990010100AB'],
    ['数字类型的值', 990000199001010011 as unknown as string],
  ] as const)('%s → 格式不对：ID_NUMBER_INVALID', (_label, raw) => {
    expect(expertIdNumberProblem(raw)).toEqual({ code: 'ID_NUMBER_INVALID', message: ID_NUMBER_INVALID_MESSAGE });
    expect(ID_NUMBER_INVALID_MESSAGE).toBe('身份证号格式不正确，应为 15 位数字或 18 位（末位可为 X）');
  });

  it('合规 → 没有问题', () => {
    expect(expertIdNumberProblem(ID_18)).toBeNull();
    expect(expertIdNumberProblem(` ${ID_15} `)).toBeNull();
  });

  it('CSV 结果行里「缺证号」那一句是固定的', () => {
    expect(ID_NUMBER_MISSING_CSV_REASON).toBe('缺少身份证号');
  });
});
