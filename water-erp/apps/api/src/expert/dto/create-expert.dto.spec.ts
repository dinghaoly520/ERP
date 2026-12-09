import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateExpertDto } from './create-expert.dto';

/** 录入专家的请求体：身份证号必填且格式合规（2026-12-08 审计第 4 处）。
 *  走真实的转类与校验（含去首尾空格）——接口管道就是这一套。证号样本 99 开头（省份码不存在）。 */
describe('CreateExpertDto — 身份证号必填', () => {
  const base = { displayName: '测试专家', specialty: '水利工程', idNumber: '990000199001010011' };

  const check = (body: Record<string, unknown>) => {
    const dto = plainToInstance(CreateExpertDto, body);
    const errors = validateSync(dto);
    return {
      dto,
      idMessages: errors.filter(e => e.property === 'idNumber').flatMap(e => Object.values(e.constraints ?? {})),
      otherProps: errors.filter(e => e.property !== 'idNumber').map(e => e.property),
    };
  };

  it.each([
    ['18 位', '990000199001010011'],
    ['18 位、末位 X', '99000019900101001X'],
    ['15 位旧证号', '990000900101001'],
  ])('%s → 通过', (_label, idNumber) => {
    const r = check({ ...base, idNumber });
    expect(r.idMessages).toEqual([]);
    expect(r.otherProps).toEqual([]);
  });

  it('首尾带空格 → 去掉空格后通过，传下去的也是去掉空格的值', () => {
    const r = check({ ...base, idNumber: ' 990000199001010011 ' });
    expect(r.idMessages).toEqual([]);
    expect(r.dto.idNumber).toBe('990000199001010011');
  });

  it.each<[string, unknown]>([
    ['没带', undefined],
    ['null', null],
    ['空串', ''],
    ['纯空格', '   '],
  ])('%s → 只出一句「请填写身份证号」', (_label, idNumber) => {
    const r = check({ ...base, idNumber });
    expect(r.idMessages).toEqual(['请填写身份证号']);
    expect(r.otherProps).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['17 位', '99000019900101001'],
    ['含 X 以外的字母', '9900001990010100AB'],
    ['数字类型的值', 990000199001010011],
  ])('%s → 只出一句格式提示', (_label, idNumber) => {
    const r = check({ ...base, idNumber });
    expect(r.idMessages).toEqual(['身份证号格式不正确，应为 15 位数字或 18 位（末位可为 X）']);
    expect(r.otherProps).toEqual([]);
  });
});
