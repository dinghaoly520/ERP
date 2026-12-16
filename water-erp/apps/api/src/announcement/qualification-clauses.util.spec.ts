import { BadRequestException } from '@nestjs/common';
import { normalizeQualificationClausesForCreate } from './qualification-clauses.util';

/** 资格条款确认稿归一（公告创建落库前置闸）——2026-12-11 资格条款流 Task 5 */
describe('normalizeQualificationClausesForCreate', () => {
  it('缺省/空数组 → null（不落条款表）', () => {
    expect(normalizeQualificationClausesForCreate('BID_NOTICE', undefined, undefined, 'u1')).toBeNull();
    expect(normalizeQualificationClausesForCreate('BID_NOTICE', [], undefined, 'u1')).toBeNull();
    // 仅带 provenance 不带条款同样视为未携带
    expect(normalizeQualificationClausesForCreate('BID_NOTICE', undefined, { model: 'x' }, 'u1')).toBeNull();
  });

  it('非 BID_NOTICE 携带条款 → 400 QUALIFICATION_CLAUSES_NOT_APPLICABLE', () => {
    const list = [{ content: '具备水利水电工程施工总承包二级及以上资质', origin: 'manual' as const }];
    for (const type of ['WIN_BID_NOTICE', 'CHANGE_NOTICE', 'ADDENDUM', 'FAILED_BID_NOTICE', 'POLICY', 'PLATFORM']) {
      expect(() => normalizeQualificationClausesForCreate(type, list, undefined, 'u1')).toThrow(BadRequestException);
      try {
        normalizeQualificationClausesForCreate(type, list, undefined, 'u1');
        throw new Error('should have thrown');
      } catch (e: any) {
        expect((e.getResponse() as any).code).toBe('QUALIFICATION_CLAUSES_NOT_APPLICABLE');
        expect((e.getResponse() as any).error).toContain('采购公告');
      }
    }
  });

  it('101 条 → 400 QUALIFICATION_CLAUSES_TOO_MANY；恰 100 条放行', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ content: `条款 ${i + 1}`, origin: 'manual' as const }));
    expect(() => normalizeQualificationClausesForCreate('BID_NOTICE', many(101), undefined, 'u1')).toThrow(BadRequestException);
    try {
      normalizeQualificationClausesForCreate('BID_NOTICE', many(101), undefined, 'u1');
      throw new Error('should have thrown');
    } catch (e: any) {
      expect((e.getResponse() as any).code).toBe('QUALIFICATION_CLAUSES_TOO_MANY');
      expect((e.getResponse() as any).error).toContain('100');
    }
    const boundary = normalizeQualificationClausesForCreate('BID_NOTICE', many(100), undefined, 'u1');
    expect(boundary?.clauses).toHaveLength(100);
    expect(boundary?.clauses[99]?.id).toBe('q100');
  });

  it('第 2 条空白 → 400 QUALIFICATION_CLAUSE_EMPTY（message 含「第 2 条」）', () => {
    const list = [
      { content: '具备独立法人资格', origin: 'manual' as const },
      { content: '   \n\t ', origin: 'manual' as const },
      { content: '第三条', origin: 'manual' as const },
    ];
    expect(() => normalizeQualificationClausesForCreate('BID_NOTICE', list, undefined, 'u1')).toThrow(BadRequestException);
    try {
      normalizeQualificationClausesForCreate('BID_NOTICE', list, undefined, 'u1');
      throw new Error('should have thrown');
    } catch (e: any) {
      expect((e.getResponse() as any).code).toBe('QUALIFICATION_CLAUSE_EMPTY');
      expect((e.getResponse() as any).error).toContain('第 2 条');
    }
  });

  it('单条 2001 字 → 400 QUALIFICATION_CLAUSE_TOO_LONG（message 含序号与上限）', () => {
    const list = [
      { content: '正常条款', origin: 'manual' as const },
      { content: '资'.repeat(2001), origin: 'ai' as const },
    ];
    expect(() => normalizeQualificationClausesForCreate('BID_NOTICE', list, undefined, 'u1')).toThrow(BadRequestException);
    try {
      normalizeQualificationClausesForCreate('BID_NOTICE', list, undefined, 'u1');
      throw new Error('should have thrown');
    } catch (e: any) {
      expect((e.getResponse() as any).code).toBe('QUALIFICATION_CLAUSE_TOO_LONG');
      expect((e.getResponse() as any).error).toContain('第 2 条');
      expect((e.getResponse() as any).error).toContain('2000');
    }
    // 恰 2000 字放行
    const boundary = normalizeQualificationClausesForCreate(
      'BID_NOTICE', [{ content: '资'.repeat(2000), origin: 'manual' }], undefined, 'u1',
    );
    expect(boundary?.clauses[0]?.content).toHaveLength(2000);
  });

  it('正常路径：trim、q1..qn 按序、origin 归一、isEdited 布尔化、可选字段缺省省略、确认人落值', () => {
    const before = Date.now();
    const set = normalizeQualificationClausesForCreate(
      'BID_NOTICE',
      [
        { content: '  具备水利水电工程施工总承包二级及以上资质  ', origin: 'manual' },
        {
          content: '近三年完成类似业绩不少于 2 项',
          origin: 'unexpected' as any, // 非法值按 ai 归一
          isEdited: 1 as any,
          aiOriginalContent: '近三年完成类似项目业绩不少于两个',
        },
        { content: '项目经理持有一级建造师注册证书', origin: 'ai', isEdited: false, sourceExcerpt: '……项目经理须持有一级建造师……', sourcePage: 7 },
      ],
      { model: 'deepseek-v4-flash', promptVersion: 'v3', verified: [{ id: 'q1', ok: true }] },
      'user-1',
    );
    expect(set).not.toBeNull();
    expect(set!.clauses).toHaveLength(3);
    // toStrictEqual：缺省的可选字段必须不在对象上（provenance 快照消费端按键读取）
    expect(set!.clauses[0]).toStrictEqual({
      id: 'q1', content: '具备水利水电工程施工总承包二级及以上资质', origin: 'manual', isEdited: false,
    });
    expect(set!.clauses[1]).toStrictEqual({
      id: 'q2', content: '近三年完成类似业绩不少于 2 项', origin: 'ai', isEdited: true,
      aiOriginalContent: '近三年完成类似项目业绩不少于两个',
    });
    expect(set!.clauses[2]).toStrictEqual({
      id: 'q3', content: '项目经理持有一级建造师注册证书', origin: 'ai', isEdited: false,
      sourceExcerpt: '……项目经理须持有一级建造师……', sourcePage: 7,
    });
    expect(set!.provenance).toEqual({ model: 'deepseek-v4-flash', promptVersion: 'v3', verified: [{ id: 'q1', ok: true }] });
    expect(set!.confirmedById).toBe('user-1');
    expect(set!.confirmedAt).toBeInstanceOf(Date);
    expect(set!.confirmedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(set!.confirmedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('authorId 缺省（定时任务等无登录上下文）→ confirmedById=null、provenance 缺省省略', () => {
    const set = normalizeQualificationClausesForCreate('BID_NOTICE', [{ content: '条款', origin: 'manual' }], undefined, undefined);
    expect(set).not.toBeNull();
    expect(set!.confirmedById).toBeNull();
    expect(set!.confirmedAt).toBeInstanceOf(Date);
    expect('provenance' in set!).toBe(false);
  });
});
