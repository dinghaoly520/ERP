import { NotFoundException } from '@nestjs/common';
import { BID_DEADLINE_BEFORE_OPENING_MS, formatDurationCn } from '@water-erp/shared';
import { TimelineService } from './timeline.service';

/**
 * B3 项目时间信息轴（CTS-EBS01 A-204）：聚合各域时间节点。
 * 2026-11-03 起按轮次分组输出（流标后再采购不清第一轮记录）——单轮项目 rounds=[1]，
 * 断言辅助 nodesOf() 取首轮节点（等价旧数组形态）。
 */
describe('TimelineService（B3 A-204，按轮分组）', () => {
  const mk = (pmi: any, bps: any[] = [], contract: any = null, stage: any = null, published: any[] = [], opts: { hasPublicStage?: boolean | null; rsvpRows?: any[]; packets?: any[]; assets?: any[]; extractStamps?: string[]; intents?: any[]; rsvpAll?: any[]; bidSuppliers?: any[]; submissions?: any[]; awardLetters?: any[]; changeRecords?: any[]; supplierNames?: any[] } = {}) => ({
    projectManagementItem: { findUnique: jest.fn().mockResolvedValue(pmi) },
    // 供应商参与组合节点（2026-11-13）：意向/回执/下载/投递四源，用例经 opts 注入
    supplierBidIntent: { findMany: jest.fn().mockResolvedValue(opts.intents ?? []) },
    supplier: { findMany: jest.fn().mockResolvedValue(opts.supplierNames ?? []) },
    bidSupplier: { findMany: jest.fn().mockResolvedValue(opts.bidSuppliers ?? []) },
    supplierBidSubmission: { findMany: jest.fn().mockResolvedValue(opts.submissions ?? []) },
    // 中标通知书发布（2026-11-13）：AwardLetterDelivery 推送时刻
    awardLetterDelivery: { findMany: jest.fn().mockResolvedValue(opts.awardLetters ?? []) },
    // 资料变更（2026-11-13，红色置顶）：CHANGE 记录（补遗不计）
    projectChangeRecord: { findMany: jest.fn().mockResolvedValue(opts.changeRecords ?? []) },
    // 专家抽取落戳（2026-11-13）：默认无戳=未登记；用例可经 extractStamps 注入
    systemConfig: { findMany: jest.fn().mockResolvedValue((opts.extractStamps ?? []).map((v: string) => ({ key: v.split('|')[0], value: JSON.stringify({ at: v.split('|')[1] }) }))) },
    // 单次 findMany 取全部轮次 BidProject（round/projectCode/deadline/openTime/createdAt）
    bidProject: { findMany: jest.fn().mockResolvedValue(bps) },
    contract: { findFirst: jest.fn().mockResolvedValue(contract) },
    // 评标结束按轮：packet 带 project.round
    bidSignPacket: { findMany: jest.fn().mockResolvedValue(opts.packets ?? []) },
    fileAsset: { findMany: jest.fn().mockResolvedValue(opts.assets ?? []) },
    // findFirst 两用：PUBLIC_ANNOUNCEMENT 存在性（默认有→走公告分支）与 CONTRACT 兜底（stage）
    projectManagementStage: { findFirst: jest.fn().mockImplementation((args: any) =>
      args?.where?.stageKey === 'PUBLIC_ANNOUNCEMENT'
        ? (opts.hasPublicStage === false ? null : { id: 'pub-stage' })
        : stage) },
    announcement: { findMany: jest.fn().mockResolvedValue(published) },
    // 供应商邀请按轮：一次拉全量行，内存按 projectId 归轮
    // invitationRsvp 双消费：供应商邀请（rsvpRows）与参与组合（rsvpAll）共用 mock
    invitationRsvp: { findMany: jest.fn().mockResolvedValue(opts.rsvpAll ?? opts.rsvpRows ?? []) },
  });

  const nodesOf = async (prisma: any, pmiId = 'pmi-1') => {
    const tl = await new TimelineService(prisma as any).getTimeline(pmiId);
    expect(tl.rounds.length).toBe(1);
    return tl.rounds[0].nodes;
  };

  it('固定业务顺序（2026-09-08）：时间乱序（归档早于开标）也不重排', async () => {
    const prisma = mk(
      {
        id: 'pmi-1',
        createdAt: new Date('2026-06-30T00:00:00Z'),
        // 刻意乱序：归档(8/20)早于开标(9/12)——固定顺序下不得重排
        initiationDate: new Date('2026-07-01T00:00:00Z'),
        bidOpeningTime: null,
        archivedAt: new Date('2026-08-20T00:00:00Z'),
      },
      [{ id: 'bp-1', round: 1, projectCode: 'BP-1', deadline: new Date('2026-09-11T00:00:00Z'), openTime: new Date('2026-09-12T00:00:00Z'), createdAt: new Date('2026-08-01T00:00:00Z') }],
      { signedAt: new Date('2026-08-21T00:00:00Z') },
    );
    const nodes = await nodesOf(prisma);
    // 「采购文件获取」节点已随字段退役删除（2026-11-20）
    expect(nodes.map(n => n.key)).toEqual([
      'initiation', 'bidNoticePublish', 'bidDeadline', 'expertExtraction', 'bidOpening', 'evaluationEnd',
      'winNoticePublish', 'awardLetter', 'failedNoticePublish', 'contractSign', 'archived',
    ]);
    expect(nodes.every(n => n.label && n.source)).toBe(true);
  });

  it('部分缺失：缺值节点垫底且不抛错；开标回退 PMI 字符串时间', async () => {
    const prisma = mk(
      {
        id: 'pmi-1', currentRound: 1, initiationDate: new Date('2026-07-01T00:00:00Z'),
        documentAcquireTime: null, bidOpeningTime: '2026-08-02 10:00', archivedAt: null,
      },
      [{ id: 'bp-1', round: 1, projectCode: 'BP-1', deadline: null, openTime: null, createdAt: new Date('2026-08-01T00:00:00Z') }],
      null,
    );
    const nodes = await nodesOf(prisma);
    // BP.deadline 未登记但有开标时间 → 投标截止按开标前间隔常量（10 分钟）自动推算，不再显示未登记
    expect(nodes.filter(n => n.time).map(n => n.key)).toEqual(['initiation', 'bidDeadline', 'bidOpening']); // 未落戳的 expertExtraction 不在有时间集合中
    // Prisma DateTime 为 instant 锚定（timestamp without tz 由驱动按 UTC 读写）——
    // 时间轴 ISO 输出必须恒等。此前 toIsoFromBare 按「DB 裸值=本地时刻」假设 −8h 补偿，
    // 与写侧本地构造口径双重折算：立项 2026-10-08 显示成 10-07 16:00（2026-10-09 实录）
    expect(nodes.find(n => n.key === 'initiation')!.time).toBe('2026-07-01T00:00:00.000Z');
    // 字符串开标时间恒按北京时间解析（parseFlexibleDate，不随宿主时区）——按北京时间读回恒为 10 点，跨时区 runner 皆成立。
    // 别用本地取值方法（getFullYear/getHours…）读回：那是宿主时区，UTC runner 必漂 8 小时
    const openingTime = new Date(nodes.find(n => n.key === 'bidOpening')!.time!);
    const openingBj = new Date(openingTime.getTime() + 8 * 3600_000);
    expect(`${openingBj.getUTCFullYear()}-${openingBj.getUTCMonth() + 1}-${openingBj.getUTCDate()}`).toBe('2026-8-2');
    expect(openingBj.getUTCHours()).toBe(10);
    const deadlineNode = nodes.find(n => n.key === 'bidDeadline')!;
    expect(deadlineNode.source).toBe(`按开标时间推算（前${formatDurationCn(BID_DEADLINE_BEFORE_OPENING_MS)}）`);
    expect(new Date(deadlineNode.time!).getTime()).toBe(new Date(openingTime.getTime() - BID_DEADLINE_BEFORE_OPENING_MS).getTime());
    expect(nodes.filter(n => !n.time).map(n => n.key)).toEqual(['bidNoticePublish', 'expertExtraction', 'evaluationEnd', 'winNoticePublish', 'awardLetter', 'failedNoticePublish', 'contractSign', 'archived']);
  });

  it('兜底：立项缺 initiationDate → 建档时刻；合同缺 Contract 记录 → CONTRACT 阶段完成时刻', async () => {
    const prisma = mk(
      { id: 'pmi-1', createdAt: new Date('2026-09-07T02:00:00Z'), initiationDate: null, documentAcquireTime: null, bidOpeningTime: null, archivedAt: new Date('2026-09-07T06:00:00Z') },
      [], null,
      { completedAt: new Date('2026-09-07T05:00:00Z') }, // CONTRACT 阶段已完成
    );
    const nodes = await nodesOf(prisma);
    const init = nodes.find(n => n.key === 'initiation')!;
    expect(init.time).toBe('2026-09-07T02:00:00.000Z'); // 建档时刻 instant 恒等输出
    expect(init.source).toBe('项目建档');
    expect(nodes.find(n => n.key === 'archived')!.time).toBe('2026-09-07T06:00:00.000Z');
    const sign = nodes.find(n => n.key === 'contractSign')!;
    expect(sign.time).toBeTruthy();
    expect(sign.source).toBe('合同阶段完成');
  });

  it('「合同阶段完成」节点标签（2026-12-22 用户裁定：原「合同签订」改名，与「合同签订时间」区分）；来源仍按取数口径标「合同」或「合同阶段完成」', async () => {
    const fromRegistry = await nodesOf(mk(
      { id: 'pmi-1', createdAt: new Date('2026-06-30T00:00:00Z'), initiationDate: null, bidOpeningTime: null, archivedAt: null },
      [], { signedAt: new Date('2026-08-21T00:00:00Z') }, null,
    ));
    expect(fromRegistry.find(n => n.key === 'contractSign')).toMatchObject({ label: '合同阶段完成', source: '合同', time: '2026-08-21T00:00:00.000Z' });
    const fromStage = await nodesOf(mk(
      { id: 'pmi-1', createdAt: new Date('2026-06-30T00:00:00Z'), initiationDate: null, bidOpeningTime: null, archivedAt: null },
      [], null, { completedAt: new Date('2026-09-07T05:00:00Z') },
    ));
    expect(fromStage.find(n => n.key === 'contractSign')).toMatchObject({ label: '合同阶段完成', source: '合同阶段完成' });
    // 节点清单里不再有裸「合同签订」标签；没登记签订时间时「合同签订时间」节点不出现（两节点各自独立）
    expect(fromRegistry.map(n => n.label)).not.toContain('合同签订');
    expect(fromRegistry.some(n => n.key === 'contractSignDate')).toBe(false);
  });

  it('合同签订时间（2026-12-22）：有值 → 节点插在「合同阶段完成」之前、定标类节点之后；无值 → 整节点不出现', async () => {
    // 有值：PMI.contractSignDate 是北京零点构造的 DateTime（2026-04-02 00:00 +08 = 04-01T16:00Z）
    const prisma = mk(
      { id: 'pmi-1', createdAt: new Date('2026-06-30T00:00:00Z'), initiationDate: new Date('2026-07-01T00:00:00Z'), bidOpeningTime: null, archivedAt: null, contractSignDate: new Date('2026-04-01T16:00:00.000Z') },
      [{ id: 'bp-1', round: 1, projectCode: 'BP-1', deadline: null, openTime: new Date('2026-09-12T00:00:00Z'), createdAt: new Date('2026-08-01T00:00:00Z') }],
      { signedAt: new Date('2026-08-21T00:00:00Z') },
    );
    const nodes = await nodesOf(prisma);
    const keys = nodes.map(n => n.key);
    expect(keys.indexOf('contractSignDate')).toBe(keys.indexOf('contractSign') - 1);
    expect(keys.indexOf('contractSignDate')).toBeGreaterThan(keys.indexOf('failedNoticePublish'));
    expect(keys.indexOf('contractSignDate')).toBeLessThan(keys.indexOf('archived'));
    const node = nodes.find(n => n.key === 'contractSignDate')!;
    // instant 恒等输出：按 +08 墙钟读回恒为 2026-04-02
    expect(node).toEqual({ key: 'contractSignDate', label: '合同签订时间', time: '2026-04-01T16:00:00.000Z', source: '合同校验' });
    const bj = new Date(new Date(node.time!).getTime() + 8 * 3600_000);
    expect(`${bj.getUTCFullYear()}-${bj.getUTCMonth() + 1}-${bj.getUTCDate()}`).toBe('2026-4-2');
    // 原有「合同阶段完成」节点不受影响（合同登记优先），标签与新节点「合同签订时间」区分
    expect(nodes.find(n => n.key === 'contractSign')).toMatchObject({ label: '合同阶段完成', time: '2026-08-21T00:00:00.000Z' });

    // 无值：不出现（其他缺值节点仍占位「未登记」）
    const none = await nodesOf(mk(
      { id: 'pmi-1', createdAt: new Date('2026-06-30T00:00:00Z'), initiationDate: null, bidOpeningTime: null, archivedAt: null, contractSignDate: null },
      [], null, null,
    ));
    expect(none.some(n => n.key === 'contractSignDate')).toBe(false);
    expect(none.some(n => n.key === 'contractSign')).toBe(true);
    // 字段缺失（旧客户端/存量行）同样不出现
    const legacy = await nodesOf(mk({ id: 'pmi-1', createdAt: new Date('2026-06-30T00:00:00Z'), initiationDate: null, bidOpeningTime: null, archivedAt: null }, [], null, null));
    expect(legacy.some(n => n.key === 'contractSignDate')).toBe(false);
  });

  it('公告发布时间（2026-10-13 改口径）：采购/中标公告取关联公告的最后一次 publishDate（重发后以末次为准）', async () => {
    const prisma = mk(
      { id: 'pmi-1', projectCode: 'SWHI-TP-2026090901', initiationDate: new Date('2026-09-01T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null },
      [], null, null,
      [
        { type: 'BID_NOTICE', publishDate: new Date('2026-09-10T10:00:00Z'), createdAt: new Date('2026-09-10T10:00:00Z'), relatedProjectCode: 'SWHI-TP-2026090901' },
        { type: 'BID_NOTICE', publishDate: new Date('2026-09-12T10:00:00Z'), createdAt: new Date('2026-09-12T10:00:00Z'), relatedProjectCode: 'SWHI-TP-2026090901' },
        { type: 'PRE_WIN_NOTICE', publishDate: new Date('2026-09-20T10:00:00Z'), createdAt: new Date('2026-09-20T10:00:00Z'), relatedProjectCode: 'SWHI-TP-2026090901' },
        { type: 'WIN_NOTICE', publishDate: new Date('2026-09-25T10:00:00Z'), createdAt: new Date('2026-09-25T10:00:00Z'), relatedProjectCode: 'SWHI-TP-2026090901' },
      ],
    );
    const nodes = await nodesOf(prisma);
    const bid = nodes.find(n => n.key === 'bidNoticePublish')!;
    const win = nodes.find(n => n.key === 'winNoticePublish')!;
    expect(bid.time).toMatch(/^2026-09-12/); // 两次 BID_NOTICE，取末次（9/12）而非首发布（9/10）
    expect(bid.source).toBe('公告');
    expect(win.time).toMatch(/^2026-09-25/); // 成交(9/25)晚于预成交(9/20)，取末次
    expect(prisma.announcement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'PUBLISHED' }),
    }));
  });

  it('无公告步骤（谈判/直接采购）→ 第三节点为「供应商邀请」：有发送打戳取最早 notifiedAt（2026-10-20 口径=一键通知点击时刻）', async () => {
    const prisma = mk(
      { id: 'pmi-9', projectCode: 'SWHI-TP-2026091601', initiationDate: new Date('2026-09-16T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null },
      [], null, null, [],
      {
        hasPublicStage: false,
        // token 签发（9/16 10:00，进第 3 步自动生成）早于实际发送（9/16 15:30 点击一键通知）
        rsvpRows: [
          { projectId: 'pmi-9', notifiedAt: null, createdAt: new Date('2026-09-16T10:00:00Z') },
          { projectId: 'pmi-9', notifiedAt: new Date('2026-09-16T15:30:00Z'), createdAt: new Date('2026-09-16T10:00:00Z') },
        ],
      },
    );
    const nodes = await nodesOf(prisma, 'pmi-9');
    const invite = nodes.find(n => n.key === 'supplierInvitation')!;
    expect(invite.label).toBe('供应商邀请');
    expect(invite.source).toBe('邀请通知');
    expect(invite.time).toMatch(/^2026-09-16T15:30/);
  });

  it('供应商邀请：无发送打戳（存量行/仅生成未发送）回退 token 签发时刻 createdAt', async () => {
    const prisma = mk(
      { id: 'pmi-10', projectCode: 'SWHI-TP-2026091602', initiationDate: new Date('2026-09-16T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null },
      [], null, null, [],
      { hasPublicStage: false, rsvpRows: [{ projectId: 'pmi-10', notifiedAt: null, createdAt: new Date('2026-09-16T10:00:00Z') }] },
    );
    const nodes = await nodesOf(prisma, 'pmi-10');
    const invite = nodes.find(n => n.key === 'supplierInvitation')!;
    expect(invite.time).toMatch(/^2026-09-16/);
  });

  it('项目不存在 → 404', async () => {
    const prisma = mk(null);
    await expect(new TimelineService(prisma as any).getTimeline('nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('评标结束（2026-10-13）= :3007 回流包生成时刻（handoverFileAssetId → FileAsset.createdAt）；未回流 → 未登记', async () => {
    const base = { id: 'pmi-5', projectCode: 'SWHI-YQ-2026090703', initiationDate: new Date('2026-09-01T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null };
    const withHandover = mk(base, [], null, null, [], {
      packets: [{ handoverFileAssetId: 'asset-h1', generatedAt: new Date('2026-09-15T09:30:00Z'), project: { round: 1 } }],
      assets: [{ id: 'asset-h1', createdAt: new Date('2026-09-15T09:30:00Z') }],
    });
    let nodes = await nodesOf(withHandover, 'pmi-5');
    const ev = nodes.find(n => n.key === 'evaluationEnd')!;
    expect(ev.label).toBe('评标结束');
    expect(ev.time).toMatch(/^2026-09-15T09:30/);
    expect(ev.source).toBe('评标回流包');
    // 查询口径：仅取已回流（handoverFileAssetId 非空）的签字包，按 generatedAt 降序
    expect(withHandover.bidSignPacket.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ handoverFileAssetId: { not: null } }),
      orderBy: { generatedAt: 'desc' },
    }));

    const noHandover = mk(base);
    nodes = await nodesOf(noHandover, 'pmi-5');
    expect(nodes.find(n => n.key === 'evaluationEnd')!.time).toBeNull();

    // 边界：packet 置位但资产行已删（FileAsset 清理）→ 不抛错、未登记
    const orphanAsset = mk(base, [], null, null, [], {
      packets: [{ handoverFileAssetId: 'asset-gone', generatedAt: new Date('2026-09-15T09:30:00Z'), project: { round: 1 } }],
      assets: [],
    });
    nodes = await nodesOf(orphanAsset, 'pmi-5');
    expect(nodes.find(n => n.key === 'evaluationEnd')!.time).toBeNull();
  });

  it('流标公告发布（2026-10-13）= FAILED_BID_NOTICE 的最后一次发布时刻', async () => {
    const prisma = mk(
      { id: 'pmi-6', projectCode: 'SWHI-JJ-2026090707', initiationDate: new Date('2026-09-01T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null },
      [], null, null,
      [
        { type: 'FAILED_BID_NOTICE', publishDate: new Date('2026-09-18T10:00:00Z'), createdAt: new Date('2026-09-18T10:00:00Z'), relatedProjectCode: 'SWHI-JJ-2026090707' },
        { type: 'FAILED_BID_NOTICE', publishDate: new Date('2026-09-20T10:00:00Z'), createdAt: new Date('2026-09-20T10:00:00Z'), relatedProjectCode: 'SWHI-JJ-2026090707' },
      ],
    );
    const nodes = await nodesOf(prisma, 'pmi-6');
    const failed = nodes.find(n => n.key === 'failedNoticePublish')!;
    expect(failed.label).toBe('流标公告发布');
    expect(failed.time).toMatch(/^2026-09-20/); // 两次流标公告取末次
    expect(failed.source).toBe('公告');
  });

  it('AI 提取的中文时间可解析：bidOpeningTime 中文时刻（documentAcquireTime 节点已删，2026-11-20）', async () => {
    const prisma = mk(
      {
        id: 'pmi-1', currentRound: 1,
        initiationDate: new Date('2026-03-18T00:00:00Z'),
        bidOpeningTime: '2026年3月23日14:00',
        archivedAt: null,
      },
      [{ id: 'bp-1', round: 1, projectCode: 'BP-1', deadline: null, openTime: null, createdAt: new Date('2026-03-01T00:00:00Z') }],
      null,
    );
    const nodes = await nodesOf(prisma);
    const opening = nodes.find(n => n.key === 'bidOpening');
    expect(opening?.time).toMatch(/^2026-03-23/); // 中文时刻 → 2026-03-23 14:00（本地）
    expect(opening?.timeEnd).toBeUndefined(); // 非区间节点无终点
    expect(nodes.some(n => n.key === 'documentAcquire')).toBe(false); // 获取节点已退役
  });

  it('无获取节点残留：PMI 存量 documentAcquireTime 值不再产生节点（2026-11-20）', async () => {
    const prisma = mk(
      {
        id: 'pmi-1', currentRound: 1,
        initiationDate: new Date('2026-03-18T00:00:00Z'),
        // 存量库仍有旧值的兼容面：服务端不再 select 该列，节点恒不存在
        documentAcquireTime: '2026年03月23日09:00至2026年03月26日15:00',
        bidOpeningTime: null,
        archivedAt: null,
      },
      [{ id: 'bp-1', round: 1, projectCode: 'BP-1', deadline: null, openTime: null, createdAt: new Date('2026-03-01T00:00:00Z') }],
      null,
    );
    const nodes = await nodesOf(prisma);
    expect(nodes.some(n => n.key === 'documentAcquire')).toBe(false);
    // 立项时刻原样透传（Prisma DateTime 为时刻锚定，ISO 输出恒等）——按时刻比；
    // 别用本地取值方法读回日期：那是宿主时区，负时区 runner 会落到前一天
    expect(nodes.find(n => n.key === 'initiation')!.time).toBe('2026-03-18T00:00:00.000Z');
  });

  it('流标后第二轮（2026-11-03 用户裁定）：第一轮时间轴完整保留，第二轮独立成轴；currentRound 指向第二轮', async () => {
    const prisma = mk(
      {
        id: 'pmi-r', projectCode: 'SWHI-CG-2026103001', currentRound: 2,
        initiationDate: new Date('2026-10-01T00:00:00Z'),
        documentAcquireTime: '2026年11月20日09:00至2026年11月22日15:00', // 当前（第二）轮的单值
        bidOpeningTime: null, archivedAt: null,
      },
      [
        { id: 'bp-r1', round: 1, projectCode: 'BP-R1', deadline: new Date('2026-10-20T00:00:00Z'), openTime: new Date('2026-10-21T02:00:00Z'), createdAt: new Date('2026-10-05T00:00:00Z') },
        { id: 'bp-r2', round: 2, projectCode: 'BP-R2', deadline: null, openTime: null, createdAt: new Date('2026-11-01T00:00:00Z') },
      ],
      null, null,
      [
        { type: 'BID_NOTICE', publishDate: new Date('2026-10-08T10:00:00Z'), createdAt: new Date('2026-10-08T10:00:00Z'), relatedProjectCode: 'SWHI-CG-2026103001' },
        { type: 'FAILED_BID_NOTICE', publishDate: new Date('2026-10-25T10:00:00Z'), createdAt: new Date('2026-10-25T10:00:00Z'), relatedProjectCode: 'SWHI-CG-2026103001' },
        { type: 'BID_NOTICE', publishDate: new Date('2026-11-18T10:00:00Z'), createdAt: new Date('2026-11-18T10:00:00Z'), relatedProjectCode: 'BP-R2' },
      ],
      {
        // 第一轮回流包已生成（评标结束），第二轮未评标
        packets: [{ handoverFileAssetId: 'asset-r1', generatedAt: new Date('2026-10-24T06:00:00Z'), project: { round: 1 } }],
        assets: [{ id: 'asset-r1', createdAt: new Date('2026-10-24T06:00:00Z') }],
      },
    );
    const tl = await new TimelineService(prisma as any).getTimeline('pmi-r');
    expect(tl.currentRound).toBe(2);
    expect(tl.rounds.map(r => r.round)).toEqual([1, 2]);

    const r1 = tl.rounds[0].nodes;
    // 第一轮信息不被清理：公告/截止/开标/评标结束/流标公告 全保留
    expect(r1.find(n => n.key === 'bidNoticePublish')!.time).toMatch(/^2026-10-08/);
    expect(r1.find(n => n.key === 'bidDeadline')!.time).toMatch(/^2026-10-20/);
    expect(r1.find(n => n.key === 'bidOpening')!.time).toMatch(/^2026-10-21/);
    expect(r1.find(n => n.key === 'evaluationEnd')!.time).toMatch(/^2026-10-24/);
    expect(r1.find(n => n.key === 'failedNoticePublish')!.time).toMatch(/^2026-10-25/);
    // 立项只挂首轮
    expect(r1.find(n => n.key === 'initiation')!.time).toMatch(/^2026-10-01/);

    const r2 = tl.rounds[1].nodes;
    // 第二轮：自己的公告（BP-R2 编码归属）已登记，截止/开标未登记（轮内 BP 无值且非 PMI 开标回退——
    // PMI.bidOpeningTime 属当前轮字段但此处为空）
    expect(r2.find(n => n.key === 'bidNoticePublish')!.time).toMatch(/^2026-11-18/);
    expect(r2.find(n => n.key === 'bidDeadline')!.time).toBeNull();
    expect(r2.find(n => n.key === 'bidOpening')!.time).toBeNull();
    expect(r2.find(n => n.key === 'initiation')).toBeUndefined(); // 立项不重复挂轮
  });

  it('稳健性①：reproc 后 currentRound=2 但第二轮 BP 未建（窗口期）→ 仍列出第二轮空轴', async () => {
    const prisma = mk(
      { id: 'pmi-w', projectCode: 'SWHI-CG-2026110301', currentRound: 2, initiationDate: new Date('2026-10-01T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null },
      // 仅第一轮 BP
      [{ id: 'bp-w1', round: 1, projectCode: 'BP-W1', deadline: new Date('2026-10-20T00:00:00Z'), openTime: new Date('2026-10-21T02:00:00Z'), createdAt: new Date('2026-10-05T00:00:00Z') }],
    );
    const tl = await new TimelineService(prisma as any).getTimeline('pmi-w');
    expect(tl.rounds.map(r => r.round)).toEqual([1, 2]); // 第二轮空轴在场，不被误读为未开轮
    expect(tl.rounds[1].nodes.every(n => !n.time)).toBe(true);
  });

  it('稳健性②：同轮最新回流包的 FileAsset 被清理 → 回退同轮更早包时刻，不判未登记', async () => {
    const prisma = mk(
      { id: 'pmi-p', projectCode: 'SWHI-CG-2026110302', initiationDate: new Date('2026-10-01T00:00:00Z'), documentAcquireTime: null, bidOpeningTime: null, archivedAt: null },
      [{ id: 'bp-p1', round: 1, projectCode: 'BP-P1', deadline: null, openTime: null, createdAt: new Date('2026-10-05T00:00:00Z') }],
      null, null, [],
      {
        // 降序：最新包（资产已删）在前，更早包资产健在
        packets: [
          { handoverFileAssetId: 'asset-gone', generatedAt: new Date('2026-10-25T06:00:00Z'), project: { round: 1 } },
          { handoverFileAssetId: 'asset-ok', generatedAt: new Date('2026-10-24T06:00:00Z'), project: { round: 1 } },
        ],
        assets: [{ id: 'asset-ok', createdAt: new Date('2026-10-24T06:00:00Z') }],
      },
    );
    const tl = await new TimelineService(prisma as any).getTimeline('pmi-p');
    expect(tl.rounds[0].nodes.find(n => n.key === 'evaluationEnd')!.time).toMatch(/^2026-10-24/);
  });
  describe('新增节点（2026-11-13 二轮：供应商参与组合/中标通知书/资料变更）', () => {
    const basePmi = { id: 'pmi-1', initiationDate: new Date('2026-03-18') };
    const baseBps = [{ id: 'bp-1', round: 1, createdAt: new Date('2026-11-01') }];

    it('供应商参与=一个组合节点：位于采购公告发布后、投标截止前；三行子项=两轨去重计数+各最近时刻', async () => {
      const prisma = mk(basePmi, baseBps, null, null, [], {
        intents: [{ projectId: 'bp-1', supplierId: 's1', confirmedAt: new Date('2026-11-13T09:00:00Z'), supplier: { name: '甲公司' } }],
        rsvpAll: [{ projectId: 'bp-1', supplierId: 's1', supplierName: '甲公司', respondedAt: new Date('2026-11-13T08:00:00Z') }, // 与意向同家去重
                  { projectId: 'bp-1', supplierId: 's2', supplierName: '乙公司', respondedAt: new Date('2026-11-14T10:00:00Z') }],
        bidSuppliers: [{ projectId: 'bp-1', supplierName: '丙公司', lastDownloadAt: new Date('2026-11-15T09:00:00Z') }, { projectId: 'bp-1', supplierName: '丁公司', lastDownloadAt: null }],
        submissions: [{ projectId: 'bp-1', supplierId: 's2', createdAt: new Date('2026-11-20T16:00:00Z') }],
        supplierNames: [{ id: 's1', name: '甲公司' }, { id: 's2', name: '乙公司' }],
      });
      const nodes = await nodesOf(prisma);
      const g = nodes.find(n => n.key === 'supplierActivity');
      expect(g?.label).toBe('供应商参与');
      expect(g?.group).toEqual([
        { label: '拟参与/回执', count: 2, time: new Date('2026-11-14T10:00:00Z').toISOString(),
          detail: ['乙公司 · 2026/11/14 18:00', '甲公司 · 2026/11/13 17:00'] }, // 悬停明细：名称+时刻，时间倒序；北京时刻换算
        { label: '下载采购文件', count: 1, time: new Date('2026-11-15T09:00:00Z').toISOString(),
          detail: ['丙公司 · 2026/11/15 17:00'] },
        { label: '投递响应文件', count: 1, time: new Date('2026-11-20T16:00:00Z').toISOString(),
          detail: ['乙公司 · 2026/11/21 00:00'] },
      ]);
      const notice = nodes.findIndex(n => n.key === 'bidNoticePublish');
      const dl = nodes.findIndex(n => n.key === 'bidDeadline');
      expect(nodes.findIndex(n => n.key === 'supplierActivity')).toBeGreaterThan(notice);
      expect(nodes.findIndex(n => n.key === 'supplierActivity')).toBeLessThan(dl);
      // 全空 → 组合节点不出现
      const empty = await nodesOf(mk(basePmi, baseBps));
      expect(empty.some(n => n.key === 'supplierActivity')).toBe(false);
    });

    it('中标通知书发布：取该轮 AwardLetterDelivery.deliveredAt（缺则 createdAt），位于中标公告发布之后', async () => {
      const prisma = mk(basePmi, baseBps, null, null, [], {
        awardLetters: [{ projectId: 'bp-1', deliveredAt: new Date('2026-12-05T09:30:00Z'), createdAt: new Date('2026-12-05T09:00:00Z') }],
      });
      const nodes = await nodesOf(prisma);
      const winIdx = nodes.findIndex(n => n.key === 'winNoticePublish');
      const letter = nodes.find(n => n.key === 'awardLetter');
      expect(letter?.time).toBe(new Date('2026-12-05T09:30:00Z').toISOString());
      expect(letter?.label).toBe('中标通知书发布');
      expect(nodes.findIndex(n => n.key === 'awardLetter')).toBe(winIdx + 1);
    });

    it('资料变更：有 CHANGE 记录 → 首节点 dataChange 红色（tone=danger）时间为最近一次；补遗不计；无记录不显示', async () => {
      const withChange = mk(basePmi, baseBps, null, null, [], {
        changeRecords: [
          { type: 'CHANGE', createdAt: new Date('2026-11-12T08:00:00Z') },
          { type: 'CHANGE', createdAt: new Date('2026-11-13T10:00:00Z') },
          { type: 'ADDENDUM', createdAt: new Date('2026-11-14T10:00:00Z') },
        ],
      });
      const nodes = await nodesOf(withChange);
      expect(nodes[0]).toMatchObject({ key: 'dataChange', label: '资料变更', tone: 'danger', time: new Date('2026-11-13T10:00:00Z').toISOString() });

      const none = await nodesOf(mk(basePmi, baseBps));
      expect(none.some(n => n.key === 'dataChange')).toBe(false);
    });
  });

});
