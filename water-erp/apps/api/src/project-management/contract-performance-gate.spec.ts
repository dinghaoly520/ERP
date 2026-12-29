/**
 * 合同履约完成闸（spec docs/superpowers/specs/2026-12-25-contract-performance-design.md §完成闸）：
 *  - 有节点才卡：项目没有关联合同（或只剩已终止的）、合同没生成过履约节点 → 放行；
 *  - 已生成节点里还有待办（pending）→ 409 CONTRACT_PERFORMANCE_PENDING：文案列剩余条数与最近到期日、
 *    指路「合同履约」（待办节点都没有到期日时略去括号段）；
 *  - 已完成 / 异常不计（异常视同已处置）；
 *  - 豁免与归档闸同款：waiveArchiveGate=true 放行并打一行告警，理由经阶段备注（note）留痕；
 *    勾了豁免必须写理由（spec 裁定 4「显式豁免 + note 理由留痕」）——不填 400 WAIVE_NOTE_REQUIRED，与归档闸同一句；
 *  - 与合同校验闸并存、排在其后（先报校验结论）。
 * 闸按私有方法直调，只考察判定、查询口径与文案；接线、顺序与豁免通道另经 updateStage 核。
 */
import { Logger } from '@nestjs/common';
import { ProjectManagementService } from './project-management.service';
import { contractVerifyKey, type ContractVerifyRecord } from './contract-verify.util';

// 与 contract-verify.spec.ts 同款：updateStage 走到写阶段行时会碰到的 fs 函数都按「成功」回 Promise，不写真盘
jest.mock('node:fs/promises', () => ({
  mkdir: jest.fn().mockResolvedValue(undefined),
  readFile: jest.fn().mockResolvedValue(undefined),
  writeFile: jest.fn().mockResolvedValue(undefined),
  unlink: jest.fn().mockResolvedValue(undefined),
  stat: jest.fn().mockResolvedValue(undefined),
  rename: jest.fn().mockResolvedValue(undefined),
  copyFile: jest.fn().mockResolvedValue(undefined),
  access: jest.fn().mockRejectedValue(new Error('ENOENT')),
}));

const PM = 'pm-01';

const GUIDE = '请到「合同履约」逐条确认已完成；节点拆分有误可在该弹窗删除后完成，或勾选豁免并填写理由。';

/** 按本地分量构造的某个上午——闸按本地时区取年月日，用例不随宿主时区（本机北京 / CI 的 UTC）变红 */
const localDate = (y: number, m: number, d: number) => new Date(y, m - 1, d, 9, 0, 0);

/** 一份已确认写入的合同校验结论（接线用例的放行前提；本文件不考察校验本身） */
function confirmedRecord(round: number): ContractVerifyRecord {
  return {
    status: 'confirmed',
    round,
    result: null,
    checks: { signedSealedOk: true, partyAOk: true, partyBOk: true },
    expected: { partyA: '甲公司', partyB: '乙公司' },
    masterAttachmentId: 'att-1',
    masterAttachmentName: '购销合同.pdf',
    verifiedAt: '2026-12-25T00:00:00.000Z',
    verifiedBy: 'u-1',
    verifiedByName: '张三',
    performanceNodes: [],
    performanceSplit: 'none',
  };
}

/** 每次调用都给一套全新的 prisma 与协作者替身（协作者集合与 contract-verify.spec.ts 同款） */
function makeService() {
  const verdicts = new Map<string, string>();
  const prisma: Record<string, any> = {
    systemConfig: {
      findUnique: jest.fn(async ({ where }: { where: { key: string } }) =>
        verdicts.has(where.key) ? { key: where.key, value: verdicts.get(where.key) } : null),
      upsert: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    projectManagementItem: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ id: PM }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      delete: jest.fn(),
    },
    projectManagementStage: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({ id: 'st-c', status: 'COMPLETED' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    attachment: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    user: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    bidProject: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0) },
    department: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'dept-1', name: '采购中心' }),
    },
    project: { create: jest.fn().mockResolvedValue({ id: 'project-01' }) },
    procurementRound: { create: jest.fn().mockResolvedValue({ id: 'round-01' }), findUnique: jest.fn().mockResolvedValue(null) },
    invitationRsvp: { findMany: jest.fn().mockResolvedValue([]) },
    bidSupplier: { findMany: jest.fn().mockResolvedValue([]) },
    bidExpert: { findMany: jest.fn().mockResolvedValue([]) },
    // 本闸的两处读：项目关联合同 → 这些合同名下的待办节点。缺省「没有合同」
    contract: { findMany: jest.fn().mockResolvedValue([]) },
    contractFulfillment: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.resolve(arg)),
  };
  const service = new ProjectManagementService(
    prisma as never,
    {} as never, // gbCode
    { analyzeProjectDetail: jest.fn().mockResolvedValue({ summary: {}, fileAnalyses: [] }) } as never, // aiService
    { chatJson: jest.fn() } as never, // llm
    { detectSeals: jest.fn().mockResolvedValue(null) } as never, // ocr
    { parse: jest.fn().mockResolvedValue(''), parseWithOcr: jest.fn().mockResolvedValue('') } as never, // documentParser
    {} as never, // storage
    { checkStageGate: jest.fn().mockResolvedValue([]) } as never, // archiveScope
    {
      onTerminalAttachmentUploaded: jest.fn().mockResolvedValue(undefined),
      onTerminalAttachmentRemoved: jest.fn().mockResolvedValue(undefined),
      resolveArchiveTodo: jest.fn().mockResolvedValue(undefined),
    } as never, // archiveFlow
    {} as never, // stageCompliance
    { resolveActionable: jest.fn().mockResolvedValue({ count: 0 }) } as never, // notificationService
    { assertScoreStandardComplete: jest.fn().mockResolvedValue(undefined) } as never,
    {} as never, // companyScope
    {} as never, // aiFieldExtract（2026-12-29 统一字段提取；本文件的用例不触达）
  );
  const setVerdict = (round: number, over: Partial<ContractVerifyRecord> = {}) => {
    verdicts.set(contractVerifyKey(PM, round), JSON.stringify({ ...confirmedRecord(round), ...over }));
  };
  return { service, prisma, setVerdict };
}

/** 豁免理由缺失的提示：与归档闸（updateStage 缺件豁免）同一句、同一个码 */
const WAIVE_NOTE_REQUIRED_COPY = '已选择豁免，请填写豁免理由（将记入操作日志）';

/** 私有闸直调：只考察本层的判定、查询口径与文案（第三参 = updateStage 传入的阶段备注，即豁免理由） */
const gate = (service: ProjectManagementService, waived = false, waiveNote?: string) =>
  (service as any).assertContractPerformanceDone(PM, waived, waiveNote) as Promise<void>;

let warnSpy: jest.SpyInstance;
beforeEach(() => {
  // 只静音 Logger.log：沿途的正常日志不刷进测试输出；warn 接到桩上（豁免告警按它断言）
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

/** 告警行全集。「没打豁免告警」须写成 `.some(t => t.includes('履约豁免'))` 为 false——
 *  `not.toContain('履约豁免')` 是整串相等比较，而真实告警行是「[contract-performance] 项目 … 履约豁免：…」，永不相等、断言恒真（终审 M-f） */
const warnTexts = () => warnSpy.mock.calls.map(([message]) => String(message));

/** 取被拒的原因：没被拒（promise 兑现）直接判用例失败 */
type HttpErr = { getStatus: () => number; response: Record<string, any> };
const err = async (p: Promise<unknown>): Promise<HttpErr> =>
  p.then(
    () => {
      throw new Error('期望被拒绝，实际兑现了');
    },
    (e: unknown) => e as HttpErr,
  );

describe('履约完成闸（私有闸直调）', () => {
  it('项目没有关联合同 → 放行，不读节点；合同按项目＋未终止查', async () => {
    const { service, prisma } = makeService();
    await expect(gate(service)).resolves.toBeUndefined();
    expect(prisma.contract.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.contract.findMany).toHaveBeenCalledWith({
      where: { projectManagementItemId: PM, status: { not: 'terminated' } },
      select: { id: true },
    });
    expect(prisma.contractFulfillment.findMany).not.toHaveBeenCalled();
  });

  it('合同没生成过履约节点 → 放行（有节点才卡）；节点按合同集合＋待办查', async () => {
    const { service, prisma } = makeService();
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }, { id: 'c-2' }]);
    await expect(gate(service)).resolves.toBeUndefined();
    expect(prisma.contractFulfillment.findMany).toHaveBeenCalledWith({
      where: { contractId: { in: ['c-1', 'c-2'] }, status: 'pending' },
      select: { dueDate: true },
    });
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);
  });

  it('待办 2 条（最早到期 2026-12-30）→ 409 CONTRACT_PERFORMANCE_PENDING，文案列条数与最近到期、指路「合同履约」', async () => {
    const { service, prisma } = makeService();
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    prisma.contractFulfillment.findMany.mockResolvedValue([{ dueDate: localDate(2027, 1, 15) }, { dueDate: localDate(2026, 12, 30) }]);
    const e = await err(gate(service));
    expect(e.getStatus()).toBe(409);
    expect(e.response.code).toBe('CONTRACT_PERFORMANCE_PENDING');
    expect(e.response.error).toContain('2 个节点');
    expect(e.response.error).toContain('最近到期 2026-12-30');
    expect(e.response.error).toBe(`合同履约尚未完成：还有 2 个节点未确认（最近到期 2026-12-30）。${GUIDE}`);
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);
  });

  it('待办节点都没有到期日 → 文案略去括号段', async () => {
    const { service, prisma } = makeService();
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    prisma.contractFulfillment.findMany.mockResolvedValue([{ dueDate: null }, { dueDate: null }]);
    const e = await err(gate(service));
    expect(e.response.code).toBe('CONTRACT_PERFORMANCE_PENDING');
    expect(e.response.error).toBe(`合同履约尚未完成：还有 2 个节点未确认。${GUIDE}`);
  });

  it('最近到期取非空的最小值：没到期日的节点不参与，更晚的不算', async () => {
    const { service, prisma } = makeService();
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    prisma.contractFulfillment.findMany.mockResolvedValue([
      { dueDate: null },
      { dueDate: localDate(2026, 12, 30) },
      { dueDate: localDate(2027, 3, 1) },
    ]);
    const e = await err(gate(service));
    expect(e.response.error).toContain('还有 3 个节点未确认（最近到期 2026-12-30）');
  });

  it('待办节点清空（已完成／异常都不计，查询只认 pending）→ 放行', async () => {
    const { service, prisma } = makeService();
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    // 查询口径即「不计」：status='pending' 把 done / exception 排除在外，回空
    prisma.contractFulfillment.findMany.mockResolvedValue([]);
    await expect(gate(service)).resolves.toBeUndefined();
    expect(prisma.contractFulfillment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'pending' }) }),
    );
  });

  it('勾选豁免＋填理由 → 放行，并打一行含「履约豁免」的告警（带项目、剩余条数与理由；理由去首尾空白）', async () => {
    const { service, prisma } = makeService();
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    prisma.contractFulfillment.findMany.mockResolvedValue([{ dueDate: localDate(2026, 12, 30) }, { dueDate: null }]);
    await expect(gate(service, true, '  节点拆分有误，待重新校验后拆分  ')).resolves.toBeUndefined();
    const waived = warnTexts().filter((t) => t.includes('履约豁免'));
    expect(waived).toEqual([
      '[contract-performance] 项目 pm-01 履约豁免：合同步骤完成闸放行，剩余 2 条未确认；理由：节点拆分有误，待重新校验后拆分',
    ]);
  });

  it('勾选豁免但不填理由（空串／纯空白／不传）→ 400 WAIVE_NOTE_REQUIRED，提示与归档闸同一句；不放行、不打豁免告警', async () => {
    for (const note of [undefined, '', '   ']) {
      const { service, prisma } = makeService();
      prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
      prisma.contractFulfillment.findMany.mockResolvedValue([{ dueDate: localDate(2026, 12, 30) }]);
      const e = await err(gate(service, true, note));
      expect(e.getStatus()).toBe(400);
      expect(e.response.code).toBe('WAIVE_NOTE_REQUIRED');
      expect(e.response.error).toBe(WAIVE_NOTE_REQUIRED_COPY);
    }
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);
  });

  it('豁免理由只在真有待办节点时才要求：没有节点时勾了豁免、不填理由也照常放行，不打豁免告警（豁免说的是「放行未确认的节点」，没有节点就无从豁免）', async () => {
    const a = makeService();
    await expect(gate(a.service, true)).resolves.toBeUndefined();
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);

    const b = makeService();
    b.prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    await expect(gate(b.service, true)).resolves.toBeUndefined();
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);
  });

  it('读合同或节点时数据库出错原样上抛（不吞成放行，也不报成「未完成」）', async () => {
    const a = makeService();
    a.prisma.contract.findMany.mockRejectedValue(new Error('connection lost'));
    await expect(gate(a.service)).rejects.toThrow('connection lost');

    const b = makeService();
    b.prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    b.prisma.contractFulfillment.findMany.mockRejectedValue(new Error('connection lost'));
    await expect(gate(b.service, true, '节点拆分有误')).rejects.toThrow('connection lost');
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);
  });
});

describe('updateStage 接线：合同步骤完成前过履约闸', () => {
  const completing = { status: 'COMPLETED' } as never;
  const armContractStage = (prisma: Record<string, any>) => {
    prisma.projectManagementItem.findUnique.mockResolvedValue({
      id: PM, status: 'ACTIVE', currentStage: 'CONTRACT', currentRound: 1, procurementMethod: '谈判采购', stages: [],
    });
    prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-c', stageKey: 'CONTRACT', stageOrder: 8, round: 1 });
  };
  const armPending = (prisma: Record<string, any>) => {
    prisma.contract.findMany.mockResolvedValue([{ id: 'c-1' }]);
    prisma.contractFulfillment.findMany.mockResolvedValue([{ dueDate: localDate(2026, 12, 30) }, { dueDate: localDate(2027, 1, 20) }]);
  };

  it('校验已确认写入＋仍有待办节点、未豁免 → 409 CONTRACT_PERFORMANCE_PENDING，阶段不写', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1);
    armPending(prisma);
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.getStatus()).toBe(409);
    expect(e.response.code).toBe('CONTRACT_PERFORMANCE_PENDING');
    expect(e.response.error).toBe(`合同履约尚未完成：还有 2 个节点未确认（最近到期 2026-12-30）。${GUIDE}`);
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });

  it('校验已确认写入＋没有节点 → 放行并置完成（合同无履约内容或拆分失败，校验通过即可完成）', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1);
    await expect(service.updateStage(PM, 'CONTRACT', completing)).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(prisma.contract.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.contractFulfillment.findMany).not.toHaveBeenCalled();
  });

  it('勾选豁免＋填理由 → 放行置完成，理由经阶段备注落列，并打豁免告警', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1);
    armPending(prisma);
    await expect(
      service.updateStage(PM, 'CONTRACT', { status: 'COMPLETED', waiveArchiveGate: true, note: '节点拆分有误，待重新校验后拆分' } as never),
    ).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(prisma.projectManagementStage.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'st-c' },
        data: expect.objectContaining({ status: 'COMPLETED', note: '节点拆分有误，待重新校验后拆分' }),
      }),
    );
    expect(warnTexts()).toContain(
      '[contract-performance] 项目 pm-01 履约豁免：合同步骤完成闸放行，剩余 2 条未确认；理由：节点拆分有误，待重新校验后拆分',
    );
  });

  it('勾选豁免但不填理由 → 400 WAIVE_NOTE_REQUIRED（与归档闸同一句），阶段不写——归档材料齐全时归档闸不拦，由本闸要求理由', async () => {
    const { service, prisma, setVerdict } = makeService();
    armContractStage(prisma);
    setVerdict(1);
    armPending(prisma);
    const e = await err(service.updateStage(PM, 'CONTRACT', { status: 'COMPLETED', waiveArchiveGate: true } as never));
    expect(e.getStatus()).toBe(400);
    expect(e.response.code).toBe('WAIVE_NOTE_REQUIRED');
    expect(e.response.error).toBe(WAIVE_NOTE_REQUIRED_COPY);
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
    expect(warnTexts().some((t) => t.includes('履约豁免'))).toBe(false);
  });

  it('两闸并存、校验闸在前：没有校验结论＋有待办节点 → 先报 CONTRACT_VERIFY_REQUIRED，还没读合同', async () => {
    const { service, prisma } = makeService();
    armContractStage(prisma);
    armPending(prisma);
    const e = await err(service.updateStage(PM, 'CONTRACT', completing));
    expect(e.response.code).toBe('CONTRACT_VERIFY_REQUIRED');
    expect(prisma.contract.findMany).not.toHaveBeenCalled();
    expect(prisma.projectManagementStage.update).not.toHaveBeenCalled();
  });

  it('回退为进行中不过闸；非合同步骤不读合同', async () => {
    const a = makeService();
    armContractStage(a.prisma);
    armPending(a.prisma);
    await a.service.updateStage(PM, 'CONTRACT', { status: 'IN_PROGRESS' } as never);
    expect(a.prisma.contract.findMany).not.toHaveBeenCalled();

    const b = makeService();
    b.prisma.projectManagementItem.findUnique.mockResolvedValue({ id: PM, status: 'ACTIVE', currentStage: 'TENDER_DOCUMENT', currentRound: 1, procurementMethod: '谈判采购', stages: [] });
    b.prisma.projectManagementStage.findFirst.mockResolvedValue({ id: 'st-td', stageKey: 'TENDER_DOCUMENT', stageOrder: 3, round: 1, officialTenderAttachmentId: 'att-official' });
    await b.service.updateStage(PM, 'TENDER_DOCUMENT', completing);
    expect(b.prisma.contract.findMany).not.toHaveBeenCalled();
  });
});
