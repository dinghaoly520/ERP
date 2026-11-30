import { ExtractedFieldWriter, sameFieldValue } from './extracted-field-writer';

function makePrisma(row: Record<string, unknown>, attachment: { id: string } | null = { id: 'att-1' }) {
  // 写入闸要求 status 恰好为 ACTIVE：初始行默认补上（行自带的状态优先）
  return {
    projectManagementItem: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE', ...row }), update: jest.fn().mockResolvedValue({}) },
    attachment: { findUnique: jest.fn().mockResolvedValue(attachment) },
  };
}

describe('sameFieldValue', () => {
  it('空值互等；日期按时刻比；Decimal 与数字按数值比；字符串不等', () => {
    expect(sameFieldValue(null, undefined)).toBe(true);
    expect(sameFieldValue(new Date('2026-03-18T00:00:00'), new Date('2026-03-18T00:00:00'))).toBe(true);
    expect(sameFieldValue({ toString: () => '100.5' } as never, 100.5)).toBe(true);
    // 尾零写法不同也要判等：按字符串比的写法会在这里露馅
    expect(sameFieldValue({ toString: () => '100.50' } as never, 100.5)).toBe(true);
    expect(sameFieldValue('A', 'B')).toBe(false);
  });
});

describe('ExtractedFieldWriter', () => {
  it('字段自基线以来未变 → 写入并返回写中的字段键', async () => {
    const prisma = makePrisma({ projectOverview: '旧概况', bidOpeningTime: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1', { attachmentId: 'att-1' });
    expect(await writer.update({ projectOverview: '新概况', bidOpeningTime: '2027-01-01 09:00' }))
      .toEqual(['projectOverview', 'bidOpeningTime']);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-1' }, data: { projectOverview: '新概况', bidOpeningTime: '2027-01-01 09:00' },
    });
  });

  it('任务开始后被改过的字段不写；同一调用里没改过的照写', async () => {
    const prisma = makePrisma({ projectOverview: '旧概况', bidOpeningTime: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', projectOverview: '人工改过的概况', bidOpeningTime: null });
    expect(await writer.update({ projectOverview: '机器概况', bidOpeningTime: '2027-01-01 09:00' })).toEqual(['bidOpeningTime']);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-1' }, data: { bidOpeningTime: '2027-01-01 09:00' },
    });
  });

  it('所有字段都被改过 → 不调 update', async () => {
    const prisma = makePrisma({ expertInfo: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    prisma.projectManagementItem.findUnique.mockResolvedValue({ status: 'ACTIVE', expertInfo: '人工填的' });
    expect(await writer.update({ expertInfo: '机器提取的' })).toEqual([]);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('绑定的附件已被删除 → isAlive 为 false，不写任何字段', async () => {
    const prisma = makePrisma({ expertInfo: null }, null);
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1', { attachmentId: 'att-gone' });
    expect(await writer.isAlive()).toBe(false);
    expect(await writer.update({ expertInfo: '张三、李四' })).toEqual([]);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('不绑定附件时 isAlive 恒为 true', async () => {
    const writer = await ExtractedFieldWriter.start(makePrisma({}) as never, 'pm-1');
    expect(await writer.isAlive()).toBe(true);
  });

  // —— 以下是裁定补的边界用例 ——

  it('写前复读时项目行已不在 → 不写任何字段', async () => {
    const prisma = makePrisma({ expertInfo: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    prisma.projectManagementItem.findUnique.mockResolvedValue(null);
    expect(await writer.update({ expertInfo: '张三、李四' })).toEqual([]);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('九个字段以外的键没有基线 → 跳过不写', async () => {
    const prisma = makePrisma({ expertInfo: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    // Record<string, string> 能通过类型检查（「AI 提取」落库的 updateData 就是这个类型），拦不住白名单外的键
    const data: Record<string, string> = { expertInfo: '张三、李四', title: '不该从这里写入' };
    expect(await writer.update(data)).toEqual(['expertInfo']);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-1' }, data: { expertInfo: '张三、李四' },
    });
  });

  it('同一字段再写一次照写（自己的写入不算被改），其后再被人工改过仍然不写', async () => {
    // 内存行：findUnique 回的就是 row，update 把写入并回 row。makePrisma 回的是初始行的副本，当不了内存行
    const row: Record<string, unknown> = { status: 'ACTIVE', awardedSupplier: null };
    const prisma = makePrisma({});
    prisma.projectManagementItem.findUnique.mockResolvedValue(row);
    prisma.projectManagementItem.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(row, data);
      return {};
    });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    expect(await writer.update({ awardedSupplier: '定标审批表里的供应商' })).toEqual(['awardedSupplier']);
    expect(await writer.update({ awardedSupplier: '中标通知书里的供应商' })).toEqual(['awardedSupplier']);
    expect(row.awardedSupplier).toBe('中标通知书里的供应商');

    row.awardedSupplier = '人工修正后的供应商';
    expect(await writer.update({ awardedSupplier: '晚到的机器值' })).toEqual([]);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledTimes(2);
    expect(row.awardedSupplier).toBe('人工修正后的供应商');
  });

  it('值为 undefined 的键：不写，也不算已写入', async () => {
    const prisma = makePrisma({ expertInfo: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    expect(await writer.update({ expertInfo: '张三、李四', biddingUnits: undefined })).toEqual(['expertInfo']);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledWith({
      where: { id: 'pm-1' }, data: { expertInfo: '张三、李四' },
    });
    expect(await writer.update({ biddingUnits: undefined })).toEqual([]);
    expect(prisma.projectManagementItem.update).toHaveBeenCalledTimes(1);
  });

  it.each(['ARCHIVED', 'TERMINATED', 'RECYCLED'])('任务期间项目状态变为 %s → 不写任何字段', async (status) => {
    const prisma = makePrisma({ expertInfo: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    prisma.projectManagementItem.findUnique.mockResolvedValue({ expertInfo: null, status });
    expect(await writer.update({ expertInfo: '张三、李四' })).toEqual([]);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });

  it('项目行不带 status → 按不可写处理，不写任何字段', async () => {
    const prisma = makePrisma({ expertInfo: null });
    const writer = await ExtractedFieldWriter.start(prisma as never, 'pm-1');
    prisma.projectManagementItem.findUnique.mockResolvedValue({ expertInfo: null });
    expect(await writer.update({ expertInfo: '张三、李四' })).toEqual([]);
    expect(prisma.projectManagementItem.update).not.toHaveBeenCalled();
  });
});
