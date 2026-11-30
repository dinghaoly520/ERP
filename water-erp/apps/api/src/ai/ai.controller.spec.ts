import { AiController } from './ai.controller';

/** 日期参数校验在控制器里、取数之前：取数依赖换成一个桩，只看校验放不放行、拒绝时说什么 */
async function mobileBriefWith(start?: string, end?: string): Promise<unknown> {
  const controller: any = Object.create(AiController.prototype);
  controller.mobileBrief = { getBrief: jest.fn().mockResolvedValue({ available: true, focus: null }) };
  return controller.getMobileBrief({ sub: 'u1', role: 'leader' }, { headers: {} }, undefined, start, end, undefined);
}

// 2026-11-30 报错直出用户检查清单 漏点 11：此前提示是「startDate 须为合法的 yyyy-mm-dd 日期」
describe('AiController.getMobileBrief — 日期参数不合法时的提示', () => {
  it('说清是哪个日期、该写成什么样，不出现参数名与英文', async () => {
    for (const [start, end, which] of [
      ['2026-13-45', undefined, '开始日期'],
      [undefined, '2026-13-01', '结束日期'],
    ] as const) {
      const err: any = await mobileBriefWith(start, end).then(
        () => { throw new Error('应当被拒绝'); },
        (e) => e,
      );
      expect(err.getStatus()).toBe(400);
      expect(err.message).toContain(which);
      expect(err.message).not.toMatch(/[A-Za-z]/);
    }
  });

  it('日期合法时不因校验被拒，照常去取数', async () => {
    await expect(mobileBriefWith('2026-11-30', '2026-12-01')).resolves.toEqual({ available: true, focus: null });
  });

  // 2026-11-30 检查清单 5.4 第 5 条：new Date('2026-02-30') 不报无效，而是顺延成 3 月 2 日
  it('「日」溢出算不合法日期，不被顺延成下个月；闰年 2 月 29 照常放行', async () => {
    for (const bad of ['2026-02-30', '2026-04-31', '2025-02-29']) {
      const err: any = await mobileBriefWith(bad, undefined).then(
        () => { throw new Error('应当被拒绝'); },
        (e) => e,
      );
      expect(err.getStatus()).toBe(400);
      expect(err.message).not.toMatch(/[A-Za-z]/);
    }
    await expect(mobileBriefWith('2028-02-29', undefined)).resolves.toEqual({ available: true, focus: null });
  });
});
